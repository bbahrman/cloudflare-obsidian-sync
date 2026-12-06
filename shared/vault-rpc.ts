/** Types and checks shared by `VaultDO` and `VaultService` (task 15). */

import type { Policy, Surface } from "./protocol.js";

export interface NoteMeta {
	path: string;
	size: number;
	hash: string; // SHA-256 hex of the content
	etag: string; // R2 etag, unquoted
	mtime: number; // ms
	seq: number;
}
export interface ListOptions {
	folder: string;
	recursive: boolean;
	after?: string;
	limit: number;
}
export interface ListResult {
	notes: NoteMeta[];
	folders: string[];
	next: string | null;
}
export interface NoteRead {
	meta: NoteMeta;
	body: ReadableStream<Uint8Array>;
}
/** `api:<name>` or `mcp:<name>`. */
export const ACTOR = /^(api|mcp):[a-z0-9][a-z0-9._-]{0,63}$/;
export interface SurfaceWriteOptions {
	actor: string;
	ifEtag?: string;
	ifAbsent?: boolean;
	contentType?: string;
	/** With `ifEtag`: when it is stale, three-way merge against the version it names. */
	merge?: boolean;
}
export type SurfaceWriteResult =
	| { ok: true; meta: NoteMeta; created: boolean; merged: boolean }
	| { ok: false; reason: "forbidden" | "not-found" | "precondition" | "exists" | "merge-conflict" };
export interface SurfaceDeleteOptions {
	actor: string;
	ifEtag?: string;
}
export type SurfaceDeleteResult = { ok: true } | { ok: false; reason: "forbidden" | "not-found" | "precondition" };
export interface SurfaceMoveOptions {
	actor: string;
	ifEtag?: string; // applies to the source
}
export type SurfaceMoveResult =
	| { ok: true; meta: NoteMeta }
	| { ok: false; reason: "forbidden" | "not-found" | "precondition" | "exists" };

export interface SearchQuery {
	query: string;
	folder?: string;
	limit?: number;
}
export interface SearchHit {
	path: string;
	title: string;
	snippet: string;
}
export interface SearchResult {
	results: SearchHit[];
}

/** Implemented by `VaultService` (vault-api). The gateway's `VAULT` binding has this shape. */
export interface VaultRpc {
	listNotes(surface: Surface, opts: ListOptions): Promise<ListResult>;
	readNote(surface: Surface, path: string): Promise<NoteRead | null>;
	writeNote(surface: Surface, path: string, body: ReadableStream<Uint8Array>, opts: SurfaceWriteOptions): Promise<SurfaceWriteResult>;
	deleteNote(surface: Surface, path: string, opts: SurfaceDeleteOptions): Promise<SurfaceDeleteResult>;
	moveNote(surface: Surface, from: string, to: string, opts: SurfaceMoveOptions): Promise<SurfaceMoveResult>;
	searchNotes(surface: Surface, q: SearchQuery): Promise<SearchResult>;
	policy(): Promise<Policy>;
	checkApiToken(token: string): Promise<{ name: string } | null>;
}

/** A folder path: non-empty segments, no `.` or `..`, no leading or trailing "/". */
export function isFolderPath(v: unknown): v is string {
	return typeof v === "string" && v.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

/** A note path. */
export function isNotePath(v: unknown): v is string {
	return typeof v === "string" && v !== "" && isFolderPath(v);
}
