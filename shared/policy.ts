import { MAX_RULES, SURFACES, type Access, type PolicyRule, type PolicyRules } from "./protocol.js";
import { isFolderPath } from "./vault-rpc.js";

export const DEFAULT_RULES: PolicyRules = {
	api: [{ folder: "", access: "hidden" }],
	mcp: [{ folder: "", access: "hidden" }],
};

export const SCRIPT_EXTENSIONS: readonly string[] = [".js", ".mjs", ".cjs"];

const ACCESS: readonly string[] = ["hidden", "read", "write"];

function covers(folder: string, path: string): boolean {
	return folder === "" || path.startsWith(`${folder}/`);
}

/** The access `rules` give `path`: longest covering folder, then the fixed overrides. */
export function accessFor(rules: readonly PolicyRule[], path: string): Access {
	const segments = path.split("/");
	if (segments.some((s) => s.startsWith("."))) return "hidden";
	let best: PolicyRule | null = null;
	for (const r of rules) {
		if (covers(r.folder, path) && (best === null || r.folder.length > best.folder.length)) best = r;
	}
	const access = best === null ? "hidden" : best.access;
	if (access === "write") {
		const name = (segments[segments.length - 1] ?? "").toLowerCase();
		if (SCRIPT_EXTENSIONS.some((e) => name.endsWith(e))) return "read";
	}
	return access;
}

/** The rules, copied, or an error string. */
export function validateRules(value: unknown): PolicyRules | string {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return "policy must be an object";
	const out: PolicyRules = { api: [], mcp: [] };
	for (const surface of SURFACES) {
		const list = (value as Record<string, unknown>)[surface];
		if (!Array.isArray(list)) return `${surface} must be an array`;
		if (list.length > MAX_RULES) return `${surface} has more than ${MAX_RULES} rules`;
		const seen = new Set<string>();
		for (const item of list as unknown[]) {
			if (typeof item !== "object" || item === null || Array.isArray(item)) return `${surface} rule must be an object`;
			const { folder, access } = item as Record<string, unknown>;
			if (typeof folder !== "string" || (folder !== "" && (!isFolderPath(folder) || folder.split("/").some((s) => s.startsWith("."))))) {
				return `bad folder: ${String(folder)}`;
			}
			if (seen.has(folder)) return `duplicate folder: ${folder}`;
			seen.add(folder);
			if (typeof access !== "string" || !ACCESS.includes(access)) return `bad access: ${String(access)}`;
			out[surface].push({ folder, access: access as Access });
		}
	}
	return out;
}
