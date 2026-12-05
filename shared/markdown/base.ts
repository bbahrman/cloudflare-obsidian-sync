import { parseDocument } from "yaml";

export type BaseCheck = { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] };

const KEYS = ["filters", "formulas", "properties", "summaries", "views"];
const OPS = ["and", "or", "not"];

const isMapLike = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function checkFilter(v: unknown, path: string, errors: string[]): void {
	if (typeof v === "string") return;
	if (!isMapLike(v)) {
		errors.push(`${path} must be a string or a map with one of and, or, not`);
		return;
	}
	const keys = Object.keys(v);
	const op = keys[0];
	if (keys.length !== 1 || op === undefined || !OPS.includes(op)) {
		errors.push(`${path} must be a map with exactly one of and, or, not`);
		return;
	}
	const list = v[op];
	if (!Array.isArray(list)) {
		errors.push(`${path}.${op} must be a list of filters`);
		return;
	}
	list.forEach((f, i) => checkFilter(f, `${path}.${op}[${i}]`, errors));
}

function checkMapOf(v: unknown, key: string, kind: "string" | "map", errors: string[]): void {
	if (!isMapLike(v)) {
		errors.push(`${key} must be a map of string to ${kind}`);
		return;
	}
	for (const [k, item] of Object.entries(v)) {
		const ok = kind === "string" ? typeof item === "string" : isMapLike(item);
		if (!ok) errors.push(`${key}.${k} must be ${kind === "string" ? "a string" : "a map"}`);
	}
}

function checkViews(v: unknown, errors: string[]): void {
	if (!Array.isArray(v)) {
		errors.push("views must be a list");
		return;
	}
	v.forEach((view, i) => {
		if (!isMapLike(view)) {
			errors.push(`views[${i}] must be a map`);
			return;
		}
		if (typeof view.type !== "string") errors.push(`views[${i}].type must be a string`);
		if (typeof view.name !== "string") errors.push(`views[${i}].name must be a string`);
	});
}

export function validateBase(yaml: string): BaseCheck {
	if (yaml.trim() === "") return { ok: true, value: {} };
	const doc = parseDocument(yaml);
	if (doc.errors.length > 0) return { ok: false, errors: doc.errors.map((e) => `YAML error: ${e.message}`) };
	const value: unknown = doc.toJS();
	if (value === null || value === undefined) return { ok: true, value: {} };
	if (!isMapLike(value)) return { ok: false, errors: ["Top level must be a map"] };
	const errors: string[] = [];
	for (const key of Object.keys(value)) if (!KEYS.includes(key)) errors.push(`Unknown top-level key: ${key}`);
	if ("filters" in value) checkFilter(value.filters, "filters", errors);
	if ("formulas" in value) checkMapOf(value.formulas, "formulas", "string", errors);
	if ("properties" in value) checkMapOf(value.properties, "properties", "map", errors);
	if ("summaries" in value) checkMapOf(value.summaries, "summaries", "map", errors);
	if ("views" in value) checkViews(value.views, errors);
	return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}
