import type { ChangesResponse, DeleteRequest, DeleteResult, PushRequest, PushResult } from "../../../shared/protocol.js";

export interface LocalFile {
	path: string;
	size: number;
	mtime: number;
}

export interface LocalFs {
	/** Every file, excluded paths included; the engine filters. */
	list(): Promise<LocalFile[]>;
	read(path: string): Promise<Uint8Array>;
	exists(path: string): Promise<boolean>;
	/** Creates parent folders. */
	write(path: string, bytes: Uint8Array, mtime: number): Promise<void>;
	trash(path: string): Promise<void>;
}

export interface Remote {
	changes(since: number, limit?: number): Promise<ChangesResponse>;
	push(req: PushRequest, body: Uint8Array): Promise<PushResult>;
	delete(req: DeleteRequest): Promise<DeleteResult>;
	/** Throws on 404. */
	blob(hash: string): Promise<Uint8Array>;
	/** Returns the hashes the server does not hold. */
	has(hashes: string[]): Promise<string[]>;
}

export interface FileState {
	hash: string;
	size: number;
	mtime: number;
	seq: number;
}

export interface SyncState {
	lastSeq: number;
	files: Record<string, FileState>;
	firstSyncDone?: boolean;
}

export interface StateStore {
	load(): Promise<SyncState>;
	save(state: SyncState): Promise<void>;
}

export type Action =
	| { kind: "download"; path: string; hash: string; mtime: number; seq: number }
	| { kind: "trash"; path: string }
	| { kind: "push"; path: string; base: string | null }
	| { kind: "delete"; path: string; base: string }
	| { kind: "skip"; path: string; reason: "too-large" | "excluded" };

export interface Plan {
	actions: Action[];
	head: number;
	guard: { tripped: boolean; reason?: string };
}

export interface RunResult {
	plan: Plan;
	applied: number;
	conflicts: string[];
	merged: string[];
	/** Files left alone because they changed locally during the pass. */
	skipped: string[];
	stopped: boolean;
	/** True when `shouldStop` ended the run early. */
	aborted: boolean;
}

export interface RunOptions {
	force?: boolean;
	shouldStop?: () => boolean;
	onProgress?: (done: number, total: number) => void;
}
