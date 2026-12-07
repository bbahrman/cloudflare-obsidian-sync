import { openConfig, sealConfig } from "../../../shared/e2e.js";
import { CONFIG_NEVER_SYNCED, CONFIG_PREFIX, MAX_BODY, type Change } from "../../../shared/protocol.js";
import type { Action, ConfigSync, FileState, LocalFile, LocalFs, Plan, Remote, RunOptions, RunResult, StateStore, SyncState } from "./types.js";

export const EXCLUDED_PREFIXES = [".obsidian/", ".git/", ".trash/"];
export const EXCLUDED_NAMES = [".DS_Store"];

const MAX_DESTRUCTIVE = 10;
const MAX_CHANGED_FRACTION = 0.25;

export interface EngineDeps {
	fs: LocalFs;
	remote: Remote;
	state: StateStore;
	hash: (b: Uint8Array) => Promise<string>;
	/** Milliseconds. */
	now: () => number;
	/** Present when config folder sync is on. */
	config?: ConfigSync;
	/** Folders where script files sync; default none. */
	scriptFolders?: string[];
}

/** Version byte, nonce and tag that sealing adds to a config file. */
const SEAL_OVERHEAD = 29;

const SCRIPT_EXTENSIONS = [".js", ".mjs", ".cjs"];

function isExcludedName(path: string): boolean {
	return EXCLUDED_NAMES.includes(path.slice(path.lastIndexOf("/") + 1));
}

function isExcluded(path: string): boolean {
	return EXCLUDED_PREFIXES.some((p) => path.startsWith(p)) || isExcludedName(path);
}

/** Relative to the config folder. */
function neverSynced(rel: string): boolean {
	return isExcludedName(rel) || CONFIG_NEVER_SYNCED.some((n) => (n.endsWith("/") ? rel.startsWith(n) : rel === n));
}

function isScript(path: string): boolean {
	const lower = path.toLowerCase();
	return SCRIPT_EXTENSIONS.some((e) => lower.endsWith(e));
}

function trimSlashes(folder: string): string {
	return folder.replace(/\/+$/, "");
}

function under(path: string, folder: string): boolean {
	const f = folder.replace(/\/+$/, "");
	return f !== "" && path.startsWith(`${f}/`);
}

function stateOf(c: Change, mtime: number = c.mtime): FileState {
	if (c.hash === null) throw new Error(`change ${c.seq} for ${c.path} has no content`);
	return { hash: c.hash, size: c.size, mtime, seq: c.seq };
}

/** What one pass will do, plus what applying it needs. */
interface Work {
	plan: Plan;
	state: SyncState;
	listing: Map<string, LocalFile>;
	/** State changes that need no transfer; null removes the path. */
	stateOnly: Map<string, FileState | null>;
	/** Config files: the decrypted server version, by server path. */
	opened: Map<string, { bytes: Uint8Array; plain: string }>;
	/** Config files: the local plaintext hash the plan saw (null: absent), for pulls and trashes. */
	planned: Map<string, string | null>;
}

export class SyncEngine {
	/** The seed this engine runs with; undefined without config sync. */
	readonly configSeed: "upload" | "download" | undefined;

	constructor(private readonly deps: EngineDeps) {
		this.configSeed = deps.config?.seed;
	}

	/** Reads only: no writes locally, remotely or to the state store. */
	async plan(): Promise<Plan> {
		return (await this.analyze()).plan;
	}

	async run(opts: RunOptions = {}): Promise<RunResult> {
		const work = await this.analyze();
		const { plan } = work;
		const result: RunResult = { plan, applied: 0, conflicts: [], copies: [], merged: [], restored: [], skipped: [], stopped: false, aborted: false, configChanged: false };
		const force = opts.force === true || this.deps.config?.seed !== undefined;
		if (plan.guard.tripped && !force) return { ...result, stopped: true };

		const { state } = work;
		for (const [path, s] of work.stateOnly) {
			if (s === null) delete state.files[path];
			else state.files[path] = s;
		}
		const todo = plan.actions.filter((a) => a.kind !== "skip");
		opts.onProgress?.(0, todo.length);
		let done = 0;
		for (const action of todo) {
			if (opts.shouldStop?.() === true) return { ...result, aborted: true };
			await this.apply(action, work, result);
			await this.deps.state.save(state);
			opts.onProgress?.(++done, todo.length);
		}
		state.lastSeq = plan.head;
		state.scriptFolders = [...(this.deps.scriptFolders ?? [])];
		state.firstSyncDone = true;
		await this.deps.state.save(state);
		return result;
	}

	private async readChanges(since: number): Promise<{ changes: Map<string, Change>; head: number }> {
		const changes = new Map<string, Change>();
		let head = 0;
		let from = since;
		for (let first = true; ; first = false) {
			const page = await this.deps.remote.changes(from);
			if (first) head = page.head;
			let last = from;
			for (const c of page.changes) {
				const seen = changes.get(c.path);
				if (seen === undefined || seen.seq < c.seq) changes.set(c.path, c);
				last = Math.max(last, c.seq);
			}
			if (!page.more || last === from) return { changes, head };
			from = last;
		}
	}

	/** Local path of a server path. */
	private localOf(path: string): string {
		const c = this.deps.config;
		return c !== undefined && path.startsWith(CONFIG_PREFIX) ? `${c.dir}/${path.slice(CONFIG_PREFIX.length)}` : path;
	}

	private isConfig(path: string): boolean {
		return this.deps.config !== undefined && path.startsWith(CONFIG_PREFIX);
	}

	private async open(path: string, c: Change, work: Work): Promise<{ bytes: Uint8Array; plain: string } | null> {
		const cfg = this.deps.config;
		if (cfg === undefined || c.hash === null) return null;
		const cached = work.opened.get(path);
		if (cached !== undefined) return cached;
		const bytes = await openConfig(cfg.key, path, await this.fetch(c.hash));
		if (bytes === null) return null;
		const o = { bytes, plain: await this.deps.hash(bytes) };
		work.opened.set(path, o);
		return o;
	}

	private async analyze(): Promise<Work> {
		const { fs, hash } = this.deps;
		const cfg = this.deps.config;
		const scriptFolders = this.deps.scriptFolders ?? [];
		const state = await this.deps.state.load();
		const { changes: remote, head } = await this.readChanges(state.lastSeq);
		const saved = (state.scriptFolders ?? []).map(trimSlashes);
		const added = scriptFolders.map(trimSlashes).filter((f) => f !== "" && !saved.includes(f));
		if (added.length > 0) {
			for (const [p, c] of (await this.readChanges(0)).changes) if (isScript(p) && added.some((f) => under(p, f))) remote.set(p, c);
		}
		if (cfg?.seed !== undefined) {
			for (const [p, c] of (await this.readChanges(0)).changes) if (p.startsWith(CONFIG_PREFIX)) remote.set(p, c);
		}

		const skips: Action[] = [];
		const skipped = new Set<string>();
		const skip = (path: string, reason: "script" | "undecryptable"): void => {
			if (skipped.has(path)) return;
			skipped.add(path);
			skips.push({ kind: "skip", path, reason });
		};
		/** Script files outside the script folders do not sync. */
		const scriptBlocked = (path: string): boolean => !this.isConfig(path) && isScript(path) && !scriptFolders.some((f) => under(path, f));

		/** Keyed by server path; each file keeps its local path. */
		const listing = new Map<string, LocalFile>();
		const held = new Set<string>();
		for (const f of await fs.list()) {
			let key = f.path;
			if (cfg !== undefined && f.path.startsWith(`${cfg.dir}/`)) {
				const rel = f.path.slice(cfg.dir.length + 1);
				if (neverSynced(rel)) {
					skips.push({ kind: "skip", path: f.path, reason: "excluded" });
					continue;
				}
				key = `${CONFIG_PREFIX}${rel}`;
			} else if (isExcluded(f.path)) {
				skips.push({ kind: "skip", path: f.path, reason: "excluded" });
				continue;
			} else if (scriptBlocked(f.path)) {
				skip(f.path, "script");
				continue;
			}
			if (f.size + (key.startsWith(CONFIG_PREFIX) && cfg !== undefined ? SEAL_OVERHEAD : 0) > MAX_BODY) {
				skips.push({ kind: "skip", path: f.path, reason: "too-large" });
				held.add(key);
			} else listing.set(key, f);
		}

		const pulls: Action[] = [];
		const pushes: { action: Action; mtime: number }[] = [];
		const stateOnly = new Map<string, FileState | null>();
		const opened: Work["opened"] = new Map();
		const planned: Work["planned"] = new Map();
		const work: Work = { plan: { actions: [], head, guard: { tripped: false } }, state, listing, stateOnly, opened, planned };

		const paths = new Set([...Object.keys(state.files), ...listing.keys(), ...remote.keys()]);
		for (const path of [...paths].sort()) {
			if (held.has(path)) continue;
			const isCfg = this.isConfig(path);
			if (isCfg) {
				if (neverSynced(path.slice(CONFIG_PREFIX.length))) continue;
			} else if (isExcluded(path)) continue;
			const s = state.files[path];
			const l = listing.get(path);
			const r = remote.get(path);
			if (scriptBlocked(path)) {
				if (l !== undefined || (r !== undefined && r.hash !== null)) skip(path, "script");
				continue;
			}
			const lp = this.localOf(path);
			let localHash: string | undefined;
			const hashLocal = async (): Promise<string> => (localHash ??= await hash(await fs.read(lp)));

			if (isCfg) {
				await this.planConfig({ path, s, l, r, hashLocal, work, pulls, pushes, skip });
				continue;
			}

			// The remote entry as a change against what this device last saw.
			const remoteLive = r !== undefined && r.hash !== null && (s === undefined || r.hash !== s.hash) ? r : undefined;
			const remoteGone = r !== undefined && r.hash === null && s !== undefined;
			const download = (c: Change): Action | null => (c.hash === null ? null : { kind: "download", path, hash: c.hash, mtime: c.mtime, seq: c.seq });

			if (l !== undefined && l.size === 0 && (s === undefined || s.size > 0)) {
				const keep = remoteLive !== undefined ? remoteLive : s !== undefined && !remoteGone ? { hash: s.hash, size: s.size, mtime: s.mtime, seq: s.seq } : undefined;
				if (keep !== undefined && keep.hash !== null && keep.size > 0) {
					pulls.push({ kind: "restore", path, hash: keep.hash, mtime: keep.mtime, seq: keep.seq });
					continue;
				}
			}

			if (s !== undefined) {
				if (l === undefined) {
					if (remoteGone) stateOnly.set(path, null);
					else pushes.push({ action: { kind: "delete", path, base: s.hash }, mtime: s.mtime });
					continue;
				}
				let edited = l.size !== s.size || l.mtime !== s.mtime;
				if (edited && (await hashLocal()) === s.hash) edited = false;
				if (!edited) {
					const a = remoteLive === undefined ? null : download(remoteLive);
					if (a !== null) pulls.push(a);
					else if (remoteGone) pulls.push({ kind: "trash", path });
					else if (l.mtime !== s.mtime) stateOnly.set(path, { ...s, mtime: l.mtime });
				} else if (remoteLive !== undefined && remoteLive.hash === (await hashLocal())) {
					stateOnly.set(path, stateOf(remoteLive, l.mtime));
				} else pushes.push({ action: { kind: "push", path, base: s.hash }, mtime: l.mtime });
			} else if (l !== undefined) {
				const live = r !== undefined && r.hash !== null ? r : undefined;
				if (live !== undefined && live.hash === (await hashLocal())) stateOnly.set(path, stateOf(live, l.mtime));
				else pushes.push({ action: { kind: "push", path, base: null }, mtime: l.mtime });
			} else if (remoteLive !== undefined) {
				const a = download(remoteLive);
				if (a !== null) pulls.push(a);
			}
		}

		pushes.sort((a, b) => a.mtime - b.mtime || a.action.path.localeCompare(b.action.path));
		const actions = [...pulls, ...pushes.map((p) => p.action), ...skips];
		work.plan = { actions, head, guard: this.guard(actions, state, listing.size + held.size) };
		return work;
	}

	/** Plans one config file: no merge, the local change wins over a server change, change detection on the plaintext hash. */
	private async planConfig(c: {
		path: string;
		s: FileState | undefined;
		l: LocalFile | undefined;
		r: Change | undefined;
		hashLocal: () => Promise<string>;
		work: Work;
		pulls: Action[];
		pushes: { action: Action; mtime: number }[];
		skip: (path: string, reason: "script" | "undecryptable") => void;
	}): Promise<void> {
		const { path, s, l, r, hashLocal, work, pulls, pushes } = c;
		const seed = this.deps.config?.seed;
		const live = r !== undefined && r.hash !== null ? r : undefined;
		const remoteLive = live !== undefined && (s === undefined || live.hash !== s.hash) ? live : undefined;
		const remoteState = (ch: Change, o: { bytes: Uint8Array; plain: string }, mtime: number): FileState => ({ ...stateOf(ch, mtime), size: o.bytes.byteLength, plain: o.plain });
		const pull = (ch: Change, expected: string | null): void => {
			if (ch.hash === null) return;
			work.planned.set(path, expected);
			pulls.push({ kind: "download", path, hash: ch.hash, mtime: ch.mtime, seq: ch.seq });
		};

		if (seed === "upload") {
			if (l !== undefined) {
				pushes.push({ action: { kind: "push", path, base: s?.hash ?? live?.hash ?? null }, mtime: l.mtime });
				return;
			}
			if (live !== undefined && live.hash !== null) {
				pushes.push({ action: { kind: "delete", path, base: live.hash }, mtime: s?.mtime ?? 0 });
				return;
			}
		}
		if (seed === "download") {
			if (live === undefined) {
				if (l !== undefined) {
					work.planned.set(path, await hashLocal());
					pulls.push({ kind: "trash", path });
				} else if (s !== undefined) work.stateOnly.set(path, null);
				return;
			}
			const o = await this.open(path, live, work);
			if (o === null) return c.skip(path, "undecryptable");
			const local = l === undefined ? null : await hashLocal();
			if (l !== undefined && local === o.plain) work.stateOnly.set(path, remoteState(live, o, l.mtime));
			else pull(live, local);
			return;
		}

		if (s !== undefined) {
			if (l === undefined) {
				if (r !== undefined && r.hash === null) work.stateOnly.set(path, null);
				else pushes.push({ action: { kind: "delete", path, base: s.hash }, mtime: s.mtime });
				return;
			}
			let edited = l.size !== s.size || l.mtime !== s.mtime;
			if (edited && (await hashLocal()) === s.plain) edited = false;
			if (!edited) {
				if (remoteLive !== undefined) {
					const o = await this.open(path, remoteLive, work);
					if (o === null) c.skip(path, "undecryptable");
					else pull(remoteLive, s.plain ?? null);
				} else if (r !== undefined && r.hash === null) {
					work.planned.set(path, s.plain ?? null);
					pulls.push({ kind: "trash", path });
				} else if (l.mtime !== s.mtime) work.stateOnly.set(path, { ...s, mtime: l.mtime });
				return;
			}
			const o = remoteLive === undefined ? null : await this.open(path, remoteLive, work);
			if (remoteLive !== undefined && o !== null && o.plain === (await hashLocal())) work.stateOnly.set(path, remoteState(remoteLive, o, l.mtime));
			else pushes.push({ action: { kind: "push", path, base: s.hash }, mtime: l.mtime });
			return;
		}
		if (l !== undefined) {
			const o = live === undefined ? null : await this.open(path, live, work);
			if (live !== undefined && o !== null && o.plain === (await hashLocal())) work.stateOnly.set(path, remoteState(live, o, l.mtime));
			else pushes.push({ action: { kind: "push", path, base: live?.hash ?? null }, mtime: l.mtime });
			return;
		}
		if (remoteLive !== undefined) {
			const o = await this.open(path, remoteLive, work);
			if (o === null) c.skip(path, "undecryptable");
			else pull(remoteLive, null);
		}
	}

	private guard(actions: Action[], state: SyncState, localCount: number): Plan["guard"] {
		const destructive = actions.filter((a) => a.kind === "trash" || a.kind === "delete").length;
		if (destructive > MAX_DESTRUCTIVE) return { tripped: true, reason: `${destructive} deletions planned (limit ${MAX_DESTRUCTIVE})` };
		const changed = actions.filter((a) => a.kind !== "skip").length;
		const known = Object.keys(state.files).length;
		const total = Math.max(1, known, localCount);
		const firstSyncDone = state.firstSyncDone ?? state.lastSeq > 0;
		if (firstSyncDone && changed > MAX_CHANGED_FRACTION * total) {
			return { tripped: true, reason: `${changed} of ${total} files would change (limit ${MAX_CHANGED_FRACTION * 100}%)` };
		}
		return { tripped: false };
	}

	private async fetch(hash: string): Promise<Uint8Array> {
		const bytes = await this.deps.remote.blob(hash);
		if ((await this.deps.hash(bytes)) !== hash) throw new Error(`blob ${hash} failed its integrity check`);
		return bytes;
	}

	/** True when the path still holds what the plan saw: that hash, or null for absent. */
	private async unchanged(path: string, expected: string | null): Promise<boolean> {
		const { fs, hash } = this.deps;
		if (!(await fs.exists(path))) return expected === null;
		return expected !== null && (await hash(await fs.read(path))) === expected;
	}

	/** Writes bytes if the path still matches `expected`; otherwise records a skip. */
	private async guardedWrite(path: string, expected: string | null, bytes: Uint8Array, mtime: number, result: RunResult): Promise<boolean> {
		if (!(await this.unchanged(path, expected))) {
			result.skipped.push(path);
			return false;
		}
		await this.deps.fs.write(path, bytes, mtime);
		return true;
	}

	/** Writes the server's version of a change over the local file and records it. */
	private async pull(change: Change, expected: string | null, state: SyncState, result: RunResult): Promise<boolean> {
		if (change.hash === null) throw new Error(`change ${change.seq} for ${change.path} has no content`);
		const bytes = await this.fetch(change.hash);
		if (!(await this.guardedWrite(change.path, expected, bytes, change.mtime, result))) return false;
		state.files[change.path] = stateOf(change);
		return true;
	}

	private async apply(action: Action, work: Work, result: RunResult): Promise<void> {
		const { fs, remote } = this.deps;
		const { state } = work;
		switch (action.kind) {
			case "skip":
				return;
			case "download": {
				if (this.isConfig(action.path)) return this.applyConfigDownload(action, work, result);
				const bytes = await this.fetch(action.hash);
				if (!(await this.guardedWrite(action.path, state.files[action.path]?.hash ?? null, bytes, action.mtime, result))) return;
				state.files[action.path] = { hash: action.hash, size: bytes.byteLength, mtime: action.mtime, seq: action.seq };
				result.applied++;
				return;
			}
			case "restore": {
				const bytes = await this.fetch(action.hash);
				const empty = await this.deps.hash(new Uint8Array(0));
				if (!(await this.guardedWrite(action.path, empty, bytes, action.mtime, result))) return;
				state.files[action.path] = { hash: action.hash, size: bytes.byteLength, mtime: action.mtime, seq: action.seq };
				result.applied++;
				result.restored.push(action.path);
				return;
			}
			case "trash": {
				if (this.isConfig(action.path)) return this.applyConfigTrash(action.path, work, result);
				if (!(await this.unchanged(action.path, state.files[action.path]?.hash ?? null))) {
					result.skipped.push(action.path);
					return;
				}
				await fs.trash(action.path);
				delete state.files[action.path];
				result.applied++;
				return;
			}
			case "delete": {
				if (this.isConfig(action.path)) {
					const d = await remote.delete({ path: action.path, base: action.base });
					result.applied++;
					if (d.result === "deleted") delete state.files[action.path];
					return;
				}
				const r = await remote.delete({ path: action.path, base: action.base });
				result.applied++;
				if (r.result === "deleted") delete state.files[action.path];
				else await this.pull(r.current, null, state, result);
				return;
			}
			case "push": {
				const file = work.listing.get(action.path);
				if (file === undefined) return;
				if (this.isConfig(action.path)) return this.applyConfigPush(action.path, action.base, file, work, result);
				const bytes = await fs.read(action.path);
				if (bytes.byteLength > MAX_BODY) return;
				const sent = await this.deps.hash(bytes);
				const r = await remote.push({ path: action.path, base: action.base, mtime: file.mtime }, bytes);
				result.applied++;
				if (r.result === "conflict") {
					await this.guardedWrite(r.copy.path, null, bytes, file.mtime, result);
					await this.pull(r.change, sent, state, result);
					result.conflicts.push(action.path);
					result.copies.push({ original: action.path, copy: r.copy.path });
				} else if (r.change.hash === sent) {
					state.files[action.path] = stateOf(r.change, file.mtime);
				} else {
					await this.pull(r.change, sent, state, result);
					result.merged.push(action.path);
				}
				return;
			}
		}
	}

	private async applyConfigDownload(action: Extract<Action, { kind: "download" }>, work: Work, result: RunResult): Promise<void> {
		const o = work.opened.get(action.path);
		if (o === undefined) return;
		const local = this.localOf(action.path);
		if (!(await this.unchanged(local, work.planned.get(action.path) ?? null))) {
			result.skipped.push(local);
			return;
		}
		await this.deps.fs.write(local, o.bytes, action.mtime);
		work.state.files[action.path] = { hash: action.hash, size: o.bytes.byteLength, mtime: action.mtime, seq: action.seq, plain: o.plain };
		result.applied++;
		result.configChanged = true;
	}

	private async applyConfigTrash(path: string, work: Work, result: RunResult): Promise<void> {
		const local = this.localOf(path);
		if (!(await this.unchanged(local, work.planned.get(path) ?? null))) {
			result.skipped.push(local);
			return;
		}
		await this.deps.fs.trash(local);
		delete work.state.files[path];
		result.applied++;
		result.configChanged = true;
	}

	private async applyConfigPush(path: string, base: string | null, file: LocalFile, work: Work, result: RunResult): Promise<void> {
		const cfg = this.deps.config;
		if (cfg === undefined) return;
		const bytes = await this.deps.fs.read(file.path);
		const sealed = await sealConfig(cfg.key, path, bytes);
		if (sealed.byteLength > MAX_BODY) return;
		const r = await this.deps.remote.push({ path, base, mtime: file.mtime }, sealed);
		result.applied++;
		if (r.result === "conflict") return;
		work.state.files[path] = { ...stateOf(r.change, file.mtime), size: bytes.byteLength, plain: await this.deps.hash(bytes) };
	}
}
