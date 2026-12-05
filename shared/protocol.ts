export type ChangeKind = "write" | "merge" | "conflict-copy" | "delete" | "restore" | "external";
export interface Change {
	seq: number;
	path: string;
	hash: string | null;
	size: number;
	mtime: number;
	device: string;
	kind: ChangeKind;
	at: number;
}

export type SyncOp = "changes" | "push" | "delete" | "blob" | "has" | "history" | "version" | "restore" | "restore-vault" | "policy-get" | "policy-set";

/** `limit` is 1-1000, default 1000. */
export interface ChangesRequest {
	since: number;
	limit?: number;
}
export interface ChangesResponse {
	changes: Change[];
	head: number;
	more: boolean;
}
/** Body is the file bytes. */
export interface PushRequest {
	path: string;
	base: string | null;
	mtime: number;
}
export type PushResult =
	| { result: "stored"; change: Change }
	| { result: "same"; change: Change }
	| { result: "merged"; change: Change }
	| { result: "conflict"; change: Change; copy: Change };
export interface DeleteRequest {
	path: string;
	base: string;
}
export type DeleteResult = { result: "deleted"; change: Change | null } | { result: "kept"; current: Change };
/** Response body is the bytes. */
export interface BlobRequest {
	hash: string;
}
/** 1-1000 lowercase hex SHA-256. */
export interface HasRequest {
	hashes: string[];
}
export interface HasResponse {
	missing: string[];
}

/** `limit` is 1-1000, default 100; `before` is a seq, exclusive. */
export interface HistoryRequest {
	path: string;
	limit?: number;
	before?: number;
}
/** Newest first, deletes included. */
export interface HistoryResponse {
	versions: Change[];
	more: boolean;
}
/** Response body is the bytes. */
export interface VersionRequest {
	path: string;
	seq: number;
}
export interface RestoreRequest {
	path: string;
	seq: number;
}
/** The current change if nothing changed. */
export interface RestoreResponse {
	change: Change;
}
/** `at` is ISO 8601 with an offset (`Z` counts). */
export interface RestoreVaultRequest {
	at: string;
	prefix?: string;
	dryRun: boolean;
}
/** Hashes; null is absent. */
export interface PlanEntry {
	path: string;
	from: string | null;
	to: string | null;
}
/** `started` is false on a dry run. */
export interface RestoreVaultResponse {
	plan: PlanEntry[];
	started: boolean;
}

export const MAX_BODY = 32 * 1024 * 1024;
export const TEXT_EXTENSIONS = [".md", ".txt", ".canvas", ".base", ".json"];

export type Surface = "api" | "mcp";
export const SURFACES: readonly Surface[] = ["api", "mcp"];
export type Access = "hidden" | "read" | "write";
/** `folder`: "" for the whole vault, else a folder path without leading or trailing "/". */
export interface PolicyRule {
	folder: string;
	access: Access;
}
export interface PolicyRules {
	api: PolicyRule[];
	mcp: PolicyRule[];
}
export interface Policy extends PolicyRules {
	version: number; // 0 = never set
	updated: number | null; // ms
	device: string | null;
}
export interface PolicySetRequest extends PolicyRules {
	base: number;
}
export type PolicySetResponse = { result: "stored"; policy: Policy } | { result: "stale"; policy: Policy };
export const MAX_RULES = 200;

/** Where config files live on the server, whatever each device's config folder is called. */
export const CONFIG_PREFIX = ".obsidian/";
/** Relative to the config folder; a trailing `/` marks a folder. */
export const CONFIG_NEVER_SYNCED: readonly string[] = ["community-plugins.json", "core-plugins.json", "workspace.json", "workspace-mobile.json", "plugins/vault-sync/"];
