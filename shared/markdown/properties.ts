import { Document, isMap, isScalar, parseDocument, type YAMLMap } from "yaml";
import { MarkdownError } from "./errors.js";
import { detectEol, splitLines } from "./lines.js";
import { frontmatterLineCount } from "./sections.js";

interface Frontmatter {
	yaml: string;
	body: string;
}

function extract(text: string): Frontmatter | null {
	const lines = splitLines(text);
	const n = frontmatterLineCount(lines);
	if (n === 0) return null;
	const yaml = lines.slice(1, n - 1).map((l) => l.text + l.term).join("");
	const body = lines.slice(n).map((l) => l.text + l.term).join("");
	return { yaml, body };
}

/** Finds a pair by the string form of its key, so `1: a` and `true: a` match "1" and "true". */
function findPair(map: YAMLMap, key: string) {
	return map.items.find((p) => (isScalar(p.key) ? String(p.key.value) === key : String(p.key) === key));
}

const isPrimitive = (v: unknown): v is string | number | boolean => ["string", "number", "boolean"].includes(typeof v);

function parseMap(yaml: string): Document {
	const doc = parseDocument(yaml);
	if (doc.errors.length > 0) {
		throw new MarkdownError("frontmatter-invalid", `Invalid frontmatter: ${doc.errors[0]?.message ?? "parse error"}`);
	}
	if (doc.contents === null) return new Document({});
	if (!isMap(doc.contents)) throw new MarkdownError("frontmatter-invalid", "Frontmatter is not a map");
	return doc;
}

export function getProperties(text: string): Record<string, unknown> {
	const fm = extract(text);
	if (!fm) return {};
	return (parseMap(fm.yaml).toJS() ?? {}) as Record<string, unknown>;
}

export function setProperties(text: string, patch: Record<string, unknown>): string {
	const fm = extract(text);
	const eol = detectEol(text);
	const wrap = (doc: Document, body: string): string => {
		const map = doc.contents;
		if (!isMap(map) || map.items.length === 0) return body;
		const yaml = doc.toString({ lineWidth: 0 }).replace(/\n/g, eol);
		return `---${eol}${yaml}---${eol}${body}`;
	};
	if (!fm) {
		const doc = new Document({});
		for (const [k, v] of Object.entries(patch)) if (v !== null && v !== undefined) doc.set(k, v);
		return wrap(doc, text);
	}
	const doc = parseMap(fm.yaml);
	if (Object.keys(patch).length === 0) return text;
	for (const [k, v] of Object.entries(patch)) {
		const map = doc.contents as YAMLMap;
		const pair = findPair(map, k);
		if (v === null || v === undefined) {
			if (pair) map.items.splice(map.items.indexOf(pair), 1);
		} else if (pair && isScalar(pair.value) && isPrimitive(v)) pair.value.value = v;
		else if (pair) pair.value = doc.createNode(v);
		else doc.set(k, v);
	}
	return wrap(doc, fm.body);
}
