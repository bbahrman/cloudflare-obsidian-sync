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
	/** Config files only: SHA-256 of the local plaintext. `hash` is the server's (ciphertext). */
	plain?: string;
}

export interface SyncState {
	lastSeq: number;
	files: Record<string, FileState>;
	firstSyncDone?: boolean;
	/** Script folders in effect at the last completed pass. Missing: none. */
	scriptFolders?: string[];
}

export interface StateStore {
	load(): Promise<SyncState>;
	save(state: SyncState): Promise<void>;
}

export type Action =
	| { kind: "download"; path: string; hash: string; mtime: number; seq: number }
	| { kind: "restore"; path: string; hash: string; mtime: number; seq: number }
	| { kind: "trash"; path: string }
	| { kind: "push"; path: string; base: string | null }
	| { kind: "delete"; path: string; base: string }
	| { kind: "skip"; path: string; reason: SkipReason };

export type SkipReason = "too-large" | "excluded" | "script" | "undecryptable";

export interface ConfigSync {
	/** This device's configDir. */
	dir: string;
	/** The e2e key. */
	key: Uint8Array;
	/** Set for the first pass after turning config sync on. */
	seed?: "upload" | "download";
}

export interface Plan {
	actions: Action[];
	head: number;
	guard: { tripped: boolean; reason?: string };
}

export interface RunResult {
	plan: Plan;
	applied: number;
	conflicts: string[];
	/** One entry per conflict in the run: the original and the copy path. */
	copies: { original: string; copy: string }[];
	merged: string[];
	/** Paths where an empty local file was replaced by the server's non-empty version. */
	restored: string[];
	/** Files left alone because they changed locally during the pass. */
	skipped: string[];
	stopped: boolean;
	/** True when `shouldStop` ended the run early. */
	aborted: boolean;
	/** True when a config file was written or trashed locally. */
	configChanged: boolean;
}

export interface RunOptions {
	force?: boolean;
	shouldStop?: () => boolean;
	onProgress?: (done: number, total: number) => void;
}
