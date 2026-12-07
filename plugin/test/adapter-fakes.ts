/** Test doubles for Obsidian objects used by the phase 2 adapter modules. */
import type { DataAdapter, DataWriteOptions, ListedFiles, RequestUrlParam, RequestUrlResponse, RequestUrlResponsePromise, Stat, TAbstractFile, TFile, TFolder, requestUrl } from "obsidian";
import type { Timers } from "../src/adapter/scheduler.js";
import type { VaultApi } from "../src/adapter/vault-fs.js";
import type { Secrets } from "../src/adapter/keys.js";

const ENC = new TextEncoder();
const DEC = new TextDecoder();

/** Lets queued promise callbacks and one macrotask run. */
export function flush(): Promise<void> {
	return new Promise((r) => globalThis.setTimeout(r, 0));
}

type Entry = { type: "file"; bytes: Uint8Array; mtime: number; ctime: number } | { type: "folder" };

function parentOf(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}

function root(path: string): string {
	return path === "/" ? "" : path;
}

/**
 * In-memory `DataAdapter` with vault-relative paths ("" or "/" is the root).
 * Writes need an existing parent folder and complete after a macrotask, so an unawaited write is
 * not visible when the caller resolves. `calls` records `<method> <path>`.
 */
export class MemAdapter {
	entries = new Map<string, Entry>();
	calls: string[] = [];
	/** Each writeBinary: the exact buffer and options received. */
	binaryWrites: { path: string; data: ArrayBuffer; options: DataWriteOptions | undefined }[] = [];
	clock = 1_000_000;

	/** Seeds a file and its parent folders, not through the adapter API. */
	put(path: string, content: string | Uint8Array, mtime: number, size?: number): void {
		this.mkdirs(parentOf(path));
		const b = typeof content === "string" ? ENC.encode(content) : content;
		this.entries.set(path, { type: "file", bytes: b, mtime, ctime: mtime });
		if (size !== undefined) this.sizes.set(path, size);
	}

	/** Size override for `stat`, to prove the size comes from `stat`. */
	sizes = new Map<string, number>();

	folder(path: string): void {
		this.mkdirs(path);
	}

	file(path: string): { bytes: Uint8Array; mtime: number } | undefined {
		const e = this.entries.get(path);
		return e?.type === "file" ? { bytes: e.bytes, mtime: e.mtime } : undefined;
	}

	textOf(path: string): string | undefined {
		const f = this.file(path);
		return f === undefined ? undefined : DEC.decode(f.bytes);
	}

	asAdapter(): DataAdapter {
		return this as unknown as DataAdapter;
	}

	private mkdirs(path: string): void {
		if (path === "") return;
		this.mkdirs(parentOf(path));
		if (!this.entries.has(path)) this.entries.set(path, { type: "folder" });
	}

	private hasFolder(path: string): boolean {
		return path === "" || this.entries.get(path)?.type === "folder";
	}

	private store(path: string, b: Uint8Array, options: DataWriteOptions | undefined): void {
		if (!this.hasFolder(parentOf(path))) throw new Error(`ENOENT: parent folder missing for ${path}`);
		const mtime = options?.mtime ?? this.clock;
		this.entries.set(path, { type: "file", bytes: b, mtime, ctime: options?.ctime ?? mtime });
		this.sizes.delete(path);
	}

	getName(): string {
		return "mem";
	}

	async exists(path: string): Promise<boolean> {
		this.calls.push(`exists ${path}`);
		const p = root(path);
		return p === "" || this.entries.has(p);
	}

	async stat(path: string): Promise<Stat | null> {
		this.calls.push(`stat ${path}`);
		const e = this.entries.get(root(path));
		if (e === undefined) return null;
		if (e.type === "folder") return { type: "folder", ctime: 0, mtime: 0, size: 0 };
		return { type: "file", ctime: e.ctime, mtime: e.mtime, size: this.sizes.get(path) ?? e.bytes.byteLength };
	}

	async list(path: string): Promise<ListedFiles> {
		this.calls.push(`list ${path}`);
		const p = root(path);
		if (!this.hasFolder(p)) throw new Error(`ENOENT: no folder ${path}`);
		const out: ListedFiles = { files: [], folders: [] };
		for (const [k, e] of this.entries) {
			if (parentOf(k) !== p) continue;
			(e.type === "file" ? out.files : out.folders).push(k);
		}
		return out;
	}

	async read(path: string): Promise<string> {
		this.calls.push(`read ${path}`);
		const f = this.file(path);
		if (f === undefined) throw new Error(`ENOENT: ${path}`);
		return DEC.decode(f.bytes);
	}

	async readBinary(path: string): Promise<ArrayBuffer> {
		this.calls.push(`readBinary ${path}`);
		const f = this.file(path);
		if (f === undefined) throw new Error(`ENOENT: ${path}`);
		return f.bytes.slice().buffer;
	}

	async write(path: string, data: string, options?: DataWriteOptions): Promise<void> {
		this.calls.push(`write ${path}`);
		await flush();
		this.store(path, ENC.encode(data), options);
	}

	async writeBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
		this.calls.push(`writeBinary ${path}`);
		this.binaryWrites.push({ path, data, options });
		await flush();
		this.store(path, new Uint8Array(data.slice(0)), options);
	}

	/** Recursive, like Obsidian's adapters; an existing folder is not an error. */
	async mkdir(path: string): Promise<void> {
		this.calls.push(`mkdir ${path}`);
		this.mkdirs(root(path));
	}

	async trashLocal(path: string): Promise<void> {
		this.calls.push(`trashLocal ${path}`);
		const e = this.entries.get(path);
		if (e === undefined) throw new Error(`ENOENT: ${path}`);
		this.entries.delete(path);
		this.mkdirs(".trash");
		this.entries.set(`.trash/${path.slice(path.lastIndexOf("/") + 1)}`, e);
	}

	async trashSystem(path: string): Promise<boolean> {
		this.calls.push(`trashSystem ${path}`);
		return false;
	}

	async remove(path: string): Promise<void> {
		this.calls.push(`remove ${path}`);
		this.entries.delete(path);
	}
}

/**
 * In-memory stand-in for the `app.vault` subset `VaultApi`, sharing storage with a `MemAdapter`.
 * Only paths in `indexed` are known to the vault (Obsidian's file index); files seeded with
 * `MemAdapter.put` alone are on disk but not indexed. Folders on disk count as indexed unless
 * listed in `unindexedFolders` (seed with `folderNotIndexed`). Like Obsidian:
 * - `createBinary` fails if the file exists or its parent folder is missing.
 * - `createFolder` fails if the path is already on disk, indexed or not.
 * `calls` records `<method> <path>`; `writes` records each createBinary/modifyBinary.
 */
export class MemVault {
	indexed = new Set<string>();
	/** Folders on disk that the index does not know (`getFolderByPath` returns null). */
	unindexedFolders = new Set<string>();
	calls: string[] = [];
	writes: { method: "createBinary" | "modifyBinary"; path: string; data: ArrayBuffer; options: DataWriteOptions | undefined }[] = [];
	/** Each trash call: the file's path and the `system` flag. */
	trashes: { path: string; system: boolean }[] = [];
	private files = new Map<string, TFile>();
	private folders = new Map<string, TFolder>();

	constructor(readonly a: MemAdapter) {}

	/** Seeds a file on disk and in the index (as if the user had created it in Obsidian). */
	put(path: string, content: string | Uint8Array, mtime: number): void {
		this.a.put(path, content, mtime);
		this.indexed.add(path);
	}

	/** Seeds a folder (and its parents) on disk, with `path` itself not in the index. */
	folderNotIndexed(path: string): void {
		this.a.folder(path);
		this.unindexedFolders.add(path);
	}

	asVault(): VaultApi {
		return this as unknown as VaultApi;
	}

	private fileObj(path: string): TFile {
		let f = this.files.get(path);
		if (f === undefined) {
			f = { path, name: path.slice(path.lastIndexOf("/") + 1) } as unknown as TFile;
			this.files.set(path, f);
		}
		return f;
	}

	private folderObj(path: string): TFolder {
		let f = this.folders.get(path);
		if (f === undefined) {
			f = { path, name: path.slice(path.lastIndexOf("/") + 1), children: [] } as unknown as TFolder;
			this.folders.set(path, f);
		}
		return f;
	}

	private isFolder(path: string): boolean {
		return path === "" || this.a.entries.get(path)?.type === "folder";
	}

	private store(path: string, data: ArrayBuffer, options: DataWriteOptions | undefined): void {
		const mtime = options?.mtime ?? this.a.clock;
		this.a.entries.set(path, { type: "file", bytes: new Uint8Array(data.slice(0)), mtime, ctime: options?.ctime ?? mtime });
		this.a.sizes.delete(path);
	}

	getFileByPath(path: string): TFile | null {
		this.calls.push(`getFileByPath ${path}`);
		return this.indexed.has(path) && this.a.entries.get(path)?.type === "file" ? this.fileObj(path) : null;
	}

	getFolderByPath(path: string): TFolder | null {
		this.calls.push(`getFolderByPath ${path}`);
		return this.isFolder(path) && !this.unindexedFolders.has(path) ? this.folderObj(path) : null;
	}

	async createFolder(path: string): Promise<TFolder> {
		this.calls.push(`createFolder ${path}`);
		await flush();
		if (this.a.entries.has(path)) throw new Error(`Folder already exists: ${path}`);
		this.a.entries.set(path, { type: "folder" });
		return this.folderObj(path);
	}

	async createBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<TFile> {
		this.calls.push(`createBinary ${path}`);
		this.writes.push({ method: "createBinary", path, data, options });
		await flush();
		if (this.a.entries.has(path)) throw new Error(`File already exists: ${path}`);
		if (!this.isFolder(parentOf(path))) throw new Error(`ENOENT: parent folder missing for ${path}`);
		this.store(path, data, options);
		this.indexed.add(path);
		return this.fileObj(path);
	}

	async modifyBinary(file: TFile, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
		this.calls.push(`modifyBinary ${file.path}`);
		this.writes.push({ method: "modifyBinary", path: file.path, data, options });
		await flush();
		if (this.files.get(file.path) !== file || !this.indexed.has(file.path)) throw new Error(`not an indexed TFile: ${file.path}`);
		this.store(file.path, data, options);
	}

	async trash(file: TAbstractFile, system: boolean): Promise<void> {
		this.calls.push(`trash ${file.path}`);
		this.trashes.push({ path: file.path, system });
		const e = this.a.entries.get(file.path);
		if (e === undefined) throw new Error(`ENOENT: ${file.path}`);
		this.a.entries.delete(file.path);
		this.indexed.delete(file.path);
		this.a.entries.set(".trash", { type: "folder" });
		this.a.entries.set(`.trash/${file.path.slice(file.path.lastIndexOf("/") + 1)}`, e);
	}
}

/** In-memory `app.secretStorage`. */
export class MemSecrets implements Secrets {
	secrets = new Map<string, string>();
	sets: { id: string; secret: string }[] = [];
	getSecret(id: string): string | null {
		return this.secrets.get(id) ?? null;
	}
	setSecret(id: string, secret: string): void {
		this.sets.push({ id, secret });
		this.secrets.set(id, secret);
	}
}

export interface Reply {
	status: number;
	body?: Uint8Array | string | undefined;
}

/**
 * A fake `requestUrl` that records each request and answers with `reply`.
 * Like the real one, it rejects a status >= 400 unless `throw: false` is set.
 */
export function fakeRequest(reply: (p: RequestUrlParam) => Reply) {
	const calls: RequestUrlParam[] = [];
	const fn = (req: RequestUrlParam | string): RequestUrlResponsePromise => {
		const p: RequestUrlParam = typeof req === "string" ? { url: req } : req;
		calls.push(p);
		const r = reply(p);
		const b = r.body === undefined ? new Uint8Array(0) : typeof r.body === "string" ? ENC.encode(r.body) : r.body;
		const ab = b.slice().buffer;
		const t = DEC.decode(b);
		const resp: RequestUrlResponse = { status: r.status, headers: {}, arrayBuffer: ab, json: undefined, text: t };
		const base: Promise<RequestUrlResponse> =
			r.status >= 400 && p.throw !== false ? Promise.reject(new Error(`Request failed, status ${r.status}`)) : Promise.resolve(resp);
		return Object.defineProperties(base, {
			arrayBuffer: { get: () => base.then((x) => x.arrayBuffer) },
			json: { get: () => base.then((x) => x.json as unknown) },
			text: { get: () => base.then((x) => x.text) },
		}) as RequestUrlResponsePromise;
	};
	return { request: fn as typeof requestUrl, calls };
}

/** Manual clock implementing `Timers`. `advance` fires due timers in time order and lets each callback settle. */
export class FakeTimers implements Timers {
	t = 0;
	private nextId = 1;
	private timeouts = new Map<number, { at: number; fn: () => void }>();
	private intervals = new Map<number, { every: number; next: number; fn: () => void }>();
	/** Delay of every setTimeout and setInterval call. */
	timeoutDelays: number[] = [];
	intervalDelays: number[] = [];

	setTimeout(fn: () => void, ms: number): number {
		const id = this.nextId++;
		this.timeoutDelays.push(ms);
		this.timeouts.set(id, { at: this.t + ms, fn });
		return id;
	}
	clearTimeout(id: number): void {
		this.timeouts.delete(id);
	}
	setInterval(fn: () => void, ms: number): number {
		const id = this.nextId++;
		this.intervalDelays.push(ms);
		this.intervals.set(id, { every: ms, next: this.t + ms, fn });
		return id;
	}
	clearInterval(id: number): void {
		this.intervals.delete(id);
	}

	/** Timers not yet fired or cleared. */
	pending(): number {
		return this.timeouts.size + this.intervals.size;
	}

	async advance(ms: number): Promise<void> {
		const end = this.t + ms;
		await flush();
		for (;;) {
			let due: { at: number; fire: () => void } | null = null;
			for (const [id, x] of this.timeouts) {
				if (x.at <= end && (due === null || x.at < due.at))
					due = {
						at: x.at,
						fire: () => {
							this.timeouts.delete(id);
							x.fn();
						},
					};
			}
			for (const x of this.intervals.values()) {
				if (x.next <= end && (due === null || x.next < due.at))
					due = {
						at: x.next,
						fire: () => {
							x.next += x.every;
							x.fn();
						},
					};
			}
			if (due === null) break;
			this.t = due.at;
			due.fire();
			await flush();
		}
		this.t = end;
		await flush();
	}
}
