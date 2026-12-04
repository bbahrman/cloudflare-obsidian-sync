/** One device ("mac") running the engine against a fake server; a second device ("phone") edits the server directly. */
import { SyncEngine } from "../src/engine/engine.js";
import type { SyncState } from "../src/engine/types.js";
import { DirectRemote, Faults, FakeServer, MemFs, MemState, sha256 } from "./fakes.js";

export const DEVICE = "mac";
export const OTHER = "phone";
export const LOCAL_NOW = Date.UTC(2026, 11, 3, 12, 0);
/** mtime of files created by `seeded`. */
export const SEED_MTIME = 1_000;
/** mtime used for local edits in tests. */
export const LOCAL_MTIME = 2_000;
/** mtime used for edits made on the other device. */
export const REMOTE_MTIME = 5_000;

export class World {
	server = new FakeServer();
	fs = new MemFs();
	store: MemState;
	remote: DirectRemote;

	constructor(initial?: SyncState) {
		this.store = new MemState(initial);
		this.remote = new DirectRemote(this.server, DEVICE);
	}

	engine(faults?: Faults): SyncEngine {
		const w = <T extends object>(x: T): T => (faults === undefined ? x : faults.wrap(x));
		return new SyncEngine({ fs: w(this.fs), remote: w(this.remote), state: w(this.store), hash: sha256, now: () => LOCAL_NOW });
	}

	get S(): SyncState {
		return this.store.state;
	}

	resetCalls(): void {
		this.fs.calls = [];
		this.remote.calls = [];
		this.store.calls = [];
	}

	/** Content-moving and destructive calls since the last reset: fs write/trash, remote push/delete/blob. */
	transfers(): string[] {
		return [
			...this.fs.calls.filter((c) => c.startsWith("write ") || c.startsWith("trash ")),
			...this.remote.calls.filter((c) => c.startsWith("push ") || c.startsWith("delete ") || c.startsWith("blob ")),
		];
	}

	/** Local path → text, sorted. */
	local(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const p of [...this.fs.files.keys()].sort()) out[p] = this.fs.text(p)!;
		return out;
	}

	/** S path → hash, sorted. */
	stateHashes(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const p of Object.keys(this.S.files).sort()) out[p] = this.S.files[p]!.hash;
		return out;
	}

	/** Runs one more pass and returns its transfers. Empty when the vault had converged. */
	async quietPass(): Promise<string[]> {
		this.resetCalls();
		await this.engine().run();
		return this.transfers();
	}
}

export function fillers(n: number, prefix = "filler"): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < n; i++) out[`${prefix}/${i}.md`] = `filler ${i}\n`;
	return out;
}

/**
 * A world where the device has synced `files` (plus `fillerCount` filler notes, so single-file
 * actions stay under the 25% guard). Two passes settle S; call logs are reset.
 */
export async function seeded(files: Record<string, string>, fillerCount = 10): Promise<World> {
	const w = new World();
	for (const [p, t] of Object.entries({ ...fillers(fillerCount), ...files })) w.fs.put(p, t, SEED_MTIME);
	await w.engine().run();
	await w.engine().run();
	w.resetCalls();
	return w;
}
