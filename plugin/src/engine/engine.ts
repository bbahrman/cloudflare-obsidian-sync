import { MAX_BODY, type Change } from "../../../shared/protocol.js";
import type { Action, FileState, LocalFile, LocalFs, Plan, Remote, RunOptions, RunResult, StateStore, SyncState } from "./types.js";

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
}

function isExcluded(path: string): boolean {
	return EXCLUDED_PREFIXES.some((p) => path.startsWith(p)) || EXCLUDED_NAMES.includes(path.slice(path.lastIndexOf("/") + 1));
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
}

export class SyncEngine {
	constructor(private readonly deps: EngineDeps) {}

	/** Reads only: no writes locally, remotely or to the state store. */
	async plan(): Promise<Plan> {
		return (await this.analyze()).plan;
	}

	async run(opts: RunOptions = {}): Promise<RunResult> {
		const work = await this.analyze();
		const { plan } = work;
		const result: RunResult = { plan, applied: 0, conflicts: [], merged: [], skipped: [], stopped: false, aborted: false };
		if (plan.guard.tripped && opts.force !== true) return { ...result, stopped: true };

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

	private async analyze(): Promise<Work> {
		const { fs, hash } = this.deps;
		const state = await this.deps.state.load();
		const { changes: remote, head } = await this.readChanges(state.lastSeq);

		const skips: Action[] = [];
		const listing = new Map<string, LocalFile>();
		const held = new Set<string>();
		for (const f of await fs.list()) {
			if (isExcluded(f.path)) skips.push({ kind: "skip", path: f.path, reason: "excluded" });
			else if (f.size > MAX_BODY) {
				skips.push({ kind: "skip", path: f.path, reason: "too-large" });
				held.add(f.path);
			} else listing.set(f.path, f);
		}

		const pulls: Action[] = [];
		const pushes: { action: Action; mtime: number }[] = [];
		const stateOnly = new Map<string, FileState | null>();

		const paths = new Set([...Object.keys(state.files), ...listing.keys(), ...remote.keys()]);
		for (const path of [...paths].sort()) {
			if (isExcluded(path) || held.has(path)) continue;
			const s = state.files[path];
			const l = listing.get(path);
			const r = remote.get(path);
			let localHash: string | undefined;
			const hashLocal = async (): Promise<string> => (localHash ??= await hash(await fs.read(path)));

			// The remote entry as a change against what this device last saw.
			const remoteLive = r !== undefined && r.hash !== null && (s === undefined || r.hash !== s.hash) ? r : undefined;
			const remoteGone = r !== undefined && r.hash === null && s !== undefined;
			const download = (c: Change): Action | null => (c.hash === null ? null : { kind: "download", path, hash: c.hash, mtime: c.mtime, seq: c.seq });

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
		return { plan: { actions, head, guard: this.guard(actions, state, listing.size + held.size) }, state, listing, stateOnly };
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
				const bytes = await this.fetch(action.hash);
				if (!(await this.guardedWrite(action.path, state.files[action.path]?.hash ?? null, bytes, action.mtime, result))) return;
				state.files[action.path] = { hash: action.hash, size: bytes.byteLength, mtime: action.mtime, seq: action.seq };
				result.applied++;
				return;
			}
			case "trash": {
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
				const r = await remote.delete({ path: action.path, base: action.base });
				result.applied++;
				if (r.result === "deleted") delete state.files[action.path];
				else await this.pull(r.current, null, state, result);
				return;
			}
			case "push": {
				const file = work.listing.get(action.path);
				if (file === undefined) return;
				const bytes = await fs.read(action.path);
				if (bytes.byteLength > MAX_BODY) return;
				const sent = await this.deps.hash(bytes);
				const r = await remote.push({ path: action.path, base: action.base, mtime: file.mtime }, bytes);
				result.applied++;
				if (r.result === "conflict") {
					await this.guardedWrite(r.copy.path, null, bytes, file.mtime, result);
					await this.pull(r.change, sent, state, result);
					result.conflicts.push(action.path);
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
}
