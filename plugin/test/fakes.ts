/**
 * Test doubles for the engine: an in-memory vault, an in-memory state store, and a fake
 * server that follows the task 04 contract (push and delete tables, latest-per-path changes)
 * and, through `sealedPost`, the sealed wire format of task 03 review ruling 1.
 */
import { diff3Merge } from "node-diff3";
import { MAX_BODY, TEXT_EXTENSIONS, type Change, type ChangeKind, type ChangesResponse, type DeleteRequest, type DeleteResult, type PushRequest, type PushResult } from "../../shared/protocol.js";
import { openRequest, sealResponse, type KeyBytes } from "../../shared/seal.js";
import type { FileState, LocalFile, LocalFs, Remote, StateStore, SyncState } from "../src/engine/types.js";

const ENC = new TextEncoder();
const DEC = new TextDecoder();

export function bytes(text: string): Uint8Array {
	return ENC.encode(text);
}

export function text(b: Uint8Array): string {
	return DEC.decode(b);
}

export async function sha256(b: Uint8Array): Promise<string> {
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(b)));
	return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Fixed server clock: 2026-12-03 10:00 UTC. */
export const SERVER_NOW = Date.UTC(2026, 11, 3, 10, 0);

// ---------------------------------------------------------------- local vault

export interface CallLog {
	calls: string[];
}

export class MemFs implements LocalFs, CallLog {
	files = new Map<string, { bytes: Uint8Array; mtime: number }>();
	trashed = new Map<string, Uint8Array>();
	calls: string[] = [];

	/** A user edit: sets content and mtime directly, not through the engine. */
	put(path: string, content: string | Uint8Array, mtime: number): void {
		this.files.set(path, { bytes: typeof content === "string" ? bytes(content) : content, mtime });
	}

	/** A user delete, not through the engine. */
	remove(path: string): void {
		this.files.delete(path);
	}

	text(path: string): string | undefined {
		const f = this.files.get(path);
		return f === undefined ? undefined : text(f.bytes);
	}

	async list(): Promise<LocalFile[]> {
		this.calls.push("list");
		return [...this.files].map(([path, f]) => ({ path, size: f.bytes.byteLength, mtime: f.mtime }));
	}

	async exists(path: string): Promise<boolean> {
		this.calls.push(`exists ${path}`);
		return this.files.has(path);
	}

	async read(path: string): Promise<Uint8Array> {
		this.calls.push(`read ${path}`);
		const f = this.files.get(path);
		if (f === undefined) throw new Error(`no such file: ${path}`);
		return new Uint8Array(f.bytes);
	}

	async write(path: string, b: Uint8Array, mtime: number): Promise<void> {
		this.calls.push(`write ${path}`);
		this.files.set(path, { bytes: new Uint8Array(b), mtime });
	}

	async trash(path: string): Promise<void> {
		this.calls.push(`trash ${path}`);
		const f = this.files.get(path);
		if (f === undefined) throw new Error(`no such file: ${path}`);
		this.trashed.set(path, f.bytes);
		this.files.delete(path);
	}
}

export class MemState implements StateStore, CallLog {
	state: SyncState;
	calls: string[] = [];
	constructor(initial: SyncState = { lastSeq: 0, files: {} }) {
		this.state = structuredClone(initial);
	}
	async load(): Promise<SyncState> {
		this.calls.push("load");
		return structuredClone(this.state);
	}
	async save(state: SyncState): Promise<void> {
		this.calls.push("save");
		this.state = structuredClone(state);
	}
}

// ---------------------------------------------------------------- fake server

export class HttpError extends Error {
	constructor(
		readonly status: number,
		readonly error: string,
	) {
		super(`${status} ${error}`);
	}
}

function extensionOf(path: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot);
}

function isPath(p: unknown): p is string {
	return typeof p === "string" && p.length > 0 && !p.startsWith("/") && !p.endsWith("/") && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

const HASH = /^[0-9a-f]{64}$/;

/** Server-side config prefix (task 17 design 1). */
export const SERVER_CONFIG_PREFIX = ".obsidian/";

function isConfigPath(path: string): boolean {
	return path.startsWith(SERVER_CONFIG_PREFIX);
}

function splitLines(t: string): string[] {
	return t.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function decodeStrict(b: Uint8Array): string | null {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
	} catch {
		return null;
	}
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** In-process server following docs/tasks/04-sync-protocol.md. */
export class FakeServer {
	log: Change[] = [];
	blobs = new Map<string, Uint8Array>();
	now: () => number = () => SERVER_NOW;

	head(): number {
		return this.log.length === 0 ? 0 : this.log[this.log.length - 1]!.seq;
	}

	/** Latest change for a path, deletes included. */
	latest(path: string): Change | null {
		for (let i = this.log.length - 1; i >= 0; i--) if (this.log[i]!.path === path) return this.log[i]!;
		return null;
	}

	/** Current live change (absent or deleted is null). */
	current(path: string): Change | null {
		const c = this.latest(path);
		return c === null || c.hash === null ? null : c;
	}

	/** Live paths → content text. */
	snapshot(): Record<string, string> {
		const out: Record<string, string> = {};
		const paths = new Set(this.log.map((c) => c.path));
		for (const p of [...paths].sort()) {
			const c = this.current(p);
			if (c !== null) out[p] = text(this.blobs.get(c.hash!)!);
		}
		return out;
	}

	textOf(path: string): string | undefined {
		const c = this.current(path);
		return c === null ? undefined : text(this.blobs.get(c.hash!)!);
	}

	private record(path: string, hash: string | null, size: number, mtime: number, device: string, kind: ChangeKind): Change {
		const c: Change = { seq: this.head() + 1, path, hash, size, mtime, device, kind, at: this.now() };
		this.log.push(c);
		return c;
	}

	private async store(b: Uint8Array): Promise<string> {
		const h = await sha256(b);
		this.blobs.set(h, new Uint8Array(b));
		return h;
	}

	changes(since: number, limit = 1000): ChangesResponse {
		if (!Number.isSafeInteger(since) || since < 0) throw new HttpError(400, "bad since");
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new HttpError(400, "limit out of range");
		const latest = this.log.filter((c) => c.seq > since && this.latest(c.path)!.seq === c.seq);
		return { changes: latest.slice(0, limit), head: this.head(), more: latest.length > limit };
	}

	async push(device: string, req: PushRequest, body: Uint8Array): Promise<PushResult> {
		if (!isPath(req.path)) throw new HttpError(400, "bad path");
		if (req.base !== null && (typeof req.base !== "string" || !HASH.test(req.base))) throw new HttpError(400, "bad base");
		if (typeof req.mtime !== "number") throw new HttpError(400, "bad mtime");
		if (body.byteLength > MAX_BODY) throw new HttpError(413, "body too large");
		const { path, base, mtime } = req;
		const hash = await this.store(body);
		const server = this.current(path);
		if (server !== null && server.hash === hash) return { result: "same", change: server };
		// Task 17 design 5: config pushes are always stored, whatever the base.
		if (server === null || base === server.hash || isConfigPath(path)) return { result: "stored", change: this.record(path, hash, body.byteLength, mtime, device, "write") };
		const conflict = (): PushResult => ({ result: "conflict", change: server, copy: this.writeCopy(path, hash, body.byteLength, mtime, device) });
		if (base === null) return conflict();
		const ext = extensionOf(path).toLowerCase();
		const baseBytes = this.blobs.get(base);
		if (!TEXT_EXTENSIONS.includes(ext) || baseBytes === undefined) return conflict();
		const b = decodeStrict(baseBytes);
		const s = decodeStrict(this.blobs.get(server.hash!)!);
		const p = decodeStrict(body);
		if (b === null || s === null || p === null) return conflict();
		let merged = "";
		for (const r of diff3Merge(splitLines(s), splitLines(b), splitLines(p), { excludeFalseConflicts: true })) {
			if (r.ok === undefined) return conflict();
			merged += r.ok.join("");
		}
		if (ext === ".canvas" || ext === ".json") {
			try {
				JSON.parse(merged);
			} catch {
				return conflict();
			}
		}
		const mergedBytes = bytes(merged);
		const mergedHash = await this.store(mergedBytes);
		if (mergedHash === server.hash) return { result: "merged", change: server };
		return { result: "merged", change: this.record(path, mergedHash, mergedBytes.byteLength, this.now(), device, "merge") };
	}

	private writeCopy(path: string, hash: string, size: number, mtime: number, device: string): Change {
		const slash = path.lastIndexOf("/");
		const dir = path.slice(0, slash + 1);
		const name = path.slice(slash + 1);
		const ext = extensionOf(path);
		const d = new Date(this.now());
		const stamp = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
		const prefix = `${dir}${name.slice(0, name.length - ext.length)} (conflict ${device} ${stamp}`;
		for (let n = 1; ; n++) {
			const copyPath = `${prefix}${n === 1 ? "" : ` ${n}`})${ext}`;
			if (this.current(copyPath) !== null) continue;
			return this.record(copyPath, hash, size, mtime, device, "conflict-copy");
		}
	}

	remove(device: string, req: DeleteRequest): DeleteResult {
		if (!isPath(req.path)) throw new HttpError(400, "bad path");
		if (typeof req.base !== "string" || !HASH.test(req.base)) throw new HttpError(400, "bad base");
		const current = this.current(req.path);
		if (current === null) return { result: "deleted", change: null };
		if (current.hash !== req.base && !isConfigPath(req.path)) return { result: "kept", current };
		return { result: "deleted", change: this.record(req.path, null, 0, this.now(), device, "delete") };
	}

	blob(hash: string): Uint8Array {
		if (typeof hash !== "string" || !HASH.test(hash)) throw new HttpError(400, "bad hash");
		const b = this.blobs.get(hash);
		if (b === undefined) throw new HttpError(404, "not found");
		return new Uint8Array(b);
	}

	has(hashes: string[]): string[] {
		if (!Array.isArray(hashes) || hashes.length < 1 || hashes.length > 1000 || !hashes.every((h) => typeof h === "string" && HASH.test(h))) {
			throw new HttpError(400, "bad hashes");
		}
		return [...new Set(hashes)].filter((h) => !this.blobs.has(h));
	}

	// Another device editing the server directly.

	async pushText(device: string, path: string, content: string, mtime: number): Promise<PushResult> {
		const base = this.current(path)?.hash ?? null;
		return this.push(device, { path, base, mtime }, bytes(content));
	}

	removePath(device: string, path: string): DeleteResult {
		const c = this.current(path);
		if (c === null) throw new Error(`not on server: ${path}`);
		return this.remove(device, { path, base: c.hash! });
	}
}

/** A `Remote` that calls the fake server in process. `calls` records `<op> <detail>`. */
export class DirectRemote implements Remote, CallLog {
	calls: string[] = [];
	private hooks: { prefix: string; fn: () => void | Promise<void> }[] = [];
	constructor(
		readonly server: FakeServer,
		readonly device: string,
	) {}

	/**
	 * Runs `fn` once, before the server handles the first call whose log entry starts with `prefix`.
	 * Simulates the user acting while that request is in flight.
	 */
	during(prefix: string, fn: () => void | Promise<void>): void {
		this.hooks.push({ prefix, fn });
	}

	/** Prefixes of hooks that have not fired. */
	unfired(): string[] {
		return this.hooks.map((h) => h.prefix);
	}

	private async log(call: string): Promise<void> {
		this.calls.push(call);
		const i = this.hooks.findIndex((h) => call.startsWith(h.prefix));
		if (i < 0) return;
		const [hook] = this.hooks.splice(i, 1);
		await hook!.fn();
	}

	async changes(since: number, limit?: number): Promise<ChangesResponse> {
		await this.log(`changes ${since}`);
		return structuredClone(this.server.changes(since, limit));
	}
	async push(req: PushRequest, body: Uint8Array): Promise<PushResult> {
		await this.log(`push ${req.path}`);
		return structuredClone(await this.server.push(this.device, { ...req }, new Uint8Array(body)));
	}
	async delete(req: DeleteRequest): Promise<DeleteResult> {
		await this.log(`delete ${req.path}`);
		return structuredClone(this.server.remove(this.device, { ...req }));
	}
	async blob(hash: string): Promise<Uint8Array> {
		await this.log(`blob ${hash}`);
		return this.server.blob(hash);
	}
	async has(hashes: string[]): Promise<string[]> {
		await this.log(`has ${hashes.length}`);
		return this.server.has([...hashes]);
	}
}

// ---------------------------------------------------------------- sealed transport

export interface PostCall {
	url: string;
	headers: Record<string, string>;
	op: string;
	counter: number;
	time: number;
	/** Opened request header and body. Null when the request did not open. */
	header: unknown;
	body: Uint8Array | null;
	status: number;
}

export interface SealedServerOpts {
	device: string;
	keys: KeyBytes;
	/** Rewrites a reply before it is returned (for forged-reply tests). */
	tamper?: (reply: { status: number; body: Uint8Array }, call: PostCall) => Promise<{ status: number; body: Uint8Array }> | { status: number; body: Uint8Array };
	/** Forces a status and error for an op instead of calling the server. */
	fail?: { op: string; status: number; error: string };
}

const BYTE_OPS = ["blob", "version"];
const OPS = ["changes", "push", "delete", "blob", "has"];

/**
 * A `Post` that acts as the `/sync/<op>` route of task 05 with the wire format of task 03 review ruling 1:
 * - push: sealed header = PushRequest, body = file bytes. Other ops: header `{}`, body = request JSON.
 * - Replies: header `{}` and JSON body, except blob: header `{ hash }` or `{ error }`, body = bytes or empty.
 * - 401 with an empty body for bad headers, unknown op, counter not above the last one, or a request that does not open.
 */
export function sealedServer(server: FakeServer, opts: SealedServerOpts) {
	let lastCounter = 0;
	const posts: PostCall[] = [];
	const post = async (url: string, headers: Record<string, string>, body: Uint8Array): Promise<{ status: number; body: Uint8Array }> => {
		const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
		const u = new URL(url);
		const op = u.pathname.startsWith("/sync/") ? u.pathname.slice("/sync/".length) : "";
		const counterText = h["x-vault-counter"] ?? "";
		const timeText = h["x-vault-time"] ?? "";
		const counter = /^\d+$/.test(counterText) ? Number(counterText) : NaN;
		const time = /^\d+$/.test(timeText) ? Number(timeText) : NaN;
		const call: PostCall = { url, headers: { ...headers }, op, counter, time, header: null, body: null, status: 401 };
		posts.push(call);
		const unauthorized = { status: 401, body: new Uint8Array() };
		if (h["x-vault-device"] !== opts.device || !OPS.includes(op) || !Number.isSafeInteger(counter) || counter < 1 || !Number.isSafeInteger(time)) return unauthorized;
		if (counter <= lastCounter) return unauthorized;
		const opened = await openRequest(opts.keys, op, opts.device, counter, time, body);
		if (opened === null) return unauthorized;
		lastCounter = counter;
		call.header = opened.header;
		call.body = new Uint8Array(opened.body);

		const reply = async (status: number, header: unknown, replyBody: Uint8Array): Promise<{ status: number; body: Uint8Array }> => {
			call.status = status;
			const r = { status, body: await sealResponse(opts.keys, opts.device, counter, header, replyBody) };
			return opts.tamper ? opts.tamper(r, call) : r;
		};
		const fail = (status: number, error: string) => (BYTE_OPS.includes(op) ? reply(status, { error }, new Uint8Array()) : reply(status, {}, bytes(JSON.stringify({ error }))));
		if (opts.fail !== undefined && opts.fail.op === op) return fail(opts.fail.status, opts.fail.error);

		try {
			if (op === "push") return reply(200, {}, bytes(JSON.stringify(await server.push(opts.device, opened.header as PushRequest, opened.body))));
			let request: Record<string, unknown>;
			try {
				const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(opened.body)) as unknown;
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
				request = parsed as Record<string, unknown>;
			} catch {
				return fail(400, "body must be a JSON object");
			}
			switch (op) {
				case "changes":
					return reply(200, {}, bytes(JSON.stringify(server.changes(request.since as number, (request.limit as number | undefined) ?? 1000))));
				case "delete":
					return reply(200, {}, bytes(JSON.stringify(server.remove(opts.device, request as unknown as DeleteRequest))));
				case "has":
					return reply(200, {}, bytes(JSON.stringify({ missing: server.has(request.hashes as string[]) })));
				case "blob": {
					const b = server.blob(request.hash as string);
					return reply(200, { hash: request.hash }, b);
				}
			}
			return fail(400, "unknown op");
		} catch (e) {
			if (e instanceof HttpError) return fail(e.status, e.error);
			throw e;
		}
	};
	return { post, posts };
}

// ---------------------------------------------------------------- fault injection

const ENGINE_METHODS = ["list", "exists", "read", "write", "trash", "changes", "push", "delete", "blob", "has", "load", "save"];

export class Crash extends Error {
	constructor(readonly at: number) {
		super(`injected crash at call ${at}`);
	}
}

/**
 * Counts every call to the engine's fs, remote and state methods. With `crashAt` = k and
 * mode "before", call k throws without running; with "after", it runs and then throws.
 */
export class Faults {
	count = 0;
	/** Method name of each counted call, in order. */
	names: string[] = [];
	constructor(
		readonly crashAt: number | null = null,
		readonly mode: "before" | "after" = "before",
	) {}

	wrap<T extends object>(target: T): T {
		return new Proxy(target, {
			get: (obj, key, receiver) => {
				const v = Reflect.get(obj, key, receiver) as unknown;
				if (typeof v !== "function" || typeof key !== "string" || !ENGINE_METHODS.includes(key)) return v;
				return async (...args: unknown[]) => {
					const n = ++this.count;
					this.names.push(key);
					if (n === this.crashAt && this.mode === "before") throw new Crash(n);
					const r = (await (v as (...a: unknown[]) => Promise<unknown>).apply(obj, args)) as unknown;
					if (n === this.crashAt && this.mode === "after") throw new Crash(n);
					return r;
				};
			},
		});
	}
}

export function fileState(c: Change): FileState {
	return { hash: c.hash!, size: c.size, mtime: c.mtime, seq: c.seq };
}
