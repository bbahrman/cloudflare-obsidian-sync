/**
 * Runtime stand-in for the `obsidian` package under vitest (aliased in `plugin/vitest.config.ts`).
 * Types come from the real package under tsc. The adapter modules take Obsidian objects as
 * parameters, so tests pass fakes and nothing here is meant to be reached.
 */

/** Same result as Obsidian's for vault paths: forward slashes, no leading, trailing or doubled slashes. */
export function normalizePath(path: string): string {
	const p = path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
	return p === "" ? "/" : p;
}

/** Tests pass a fake `requestUrl`; reaching this one is a test bug. */
export function requestUrl(): never {
	throw new Error("obsidian stand-in: requestUrl is not available in tests; pass a fake");
}
