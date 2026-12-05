import { describe, expect, it } from "vitest";
import { getProperties, setProperties } from "../../markdown/index.js";
import { markdownError } from "./helpers.js";

const BODY = "# Note\n\nBody  with trailing spaces  \n---\nnot frontmatter: x\n";

/** Splits a note into its frontmatter lines (without the --- fences) and the body after the closing fence. */
function split(note: string): { fm: string[]; body: string } {
	const lines = note.split("\n");
	expect(lines[0]).toBe("---");
	const close = lines.indexOf("---", 1);
	expect(close).toBeGreaterThan(0);
	return { fm: lines.slice(1, close), body: lines.slice(close + 1).join("\n") };
}

const keyOrder = (fm: string[]) => fm.filter((l) => /^[A-Za-z_]\w*:/.test(l)).map((l) => l.slice(0, l.indexOf(":")));

describe("getProperties (AC10)", () => {
	it("returns {} without frontmatter", () => {
		expect(getProperties("# Title\n\ntext\n")).toEqual({});
		expect(getProperties("")).toEqual({});
	});

	it("returns {} when --- is not on line 1", () => {
		expect(getProperties("\n---\na: 1\n---\n")).toEqual({});
	});

	it("returns the frontmatter map", () => {
		const note = "---\ntitle: Hello\ncount: 3\ntags:\n  - a\n  - b\n---\nbody\n";
		expect(getProperties(note)).toEqual({ title: "Hello", count: 3, tags: ["a", "b"] });
	});

	it("throws frontmatter-invalid for broken YAML", () => {
		expect(markdownError(() => getProperties("---\na: [1, 2\nb: : c\n---\nbody\n")).code).toBe("frontmatter-invalid");
	});

	it("throws frontmatter-invalid for a non-map", () => {
		expect(markdownError(() => getProperties("---\n- a\n- b\n---\nbody\n")).code).toBe("frontmatter-invalid");
		expect(markdownError(() => getProperties("---\njust a string\n---\nbody\n")).code).toBe("frontmatter-invalid");
	});
});

describe("setProperties (AC11)", () => {
	const NOTE = ["---", "# leading comment", "title: 'Quoted' # keep me", "status: draft", "tags:", "  - a", "  - b", "count: 3", "---", ""].join("\n") + BODY;

	it("changes one value and keeps key order, comments and untouched values", () => {
		const out = setProperties(NOTE, { status: "done" });
		const { fm, body } = split(out);
		expect(getProperties(out)).toEqual({ title: "Quoted", status: "done", tags: ["a", "b"], count: 3 });
		expect(keyOrder(fm)).toEqual(["title", "status", "tags", "count"]);
		expect(fm).toContain("# leading comment");
		expect(fm).toContain("title: 'Quoted' # keep me");
		expect(fm.join("\n")).toContain("tags:\n  - a\n  - b");
		expect(fm).toContain("count: 3");
		expect(body).toBe(BODY);
	});

	it("keeps the inline comment on a key whose scalar value changes (review round 2)", () => {
		const out = setProperties("---\na: 'x' # c\nn: 1 # count\nb: 1\n---\n" + BODY, { a: "y", n: 2 });
		expect(getProperties(out)).toEqual({ a: "y", n: 2, b: 1 });
		const { fm, body } = split(out);
		expect(fm[0]).toMatch(/^a: .*y.* # c$/);
		expect(fm[1]).toBe("n: 2 # count");
		expect(fm[2]).toBe("b: 1");
		expect(body).toBe(BODY);
	});

	it("keeps the quote style of a quoted value replaced by another scalar (review round 2)", () => {
		const out = setProperties("---\na: 'x' # c\nd: \"x\"\n---\n" + BODY, { a: "y", d: "z" });
		const { fm } = split(out);
		expect(fm).toEqual(["a: 'y' # c", 'd: "z"']);
	});

	it("deletes a key whose patch value is null", () => {
		const out = setProperties(NOTE, { tags: null });
		expect(getProperties(out)).toEqual({ title: "Quoted", status: "draft", count: 3 });
		const { fm, body } = split(out);
		expect(keyOrder(fm)).toEqual(["title", "status", "count"]);
		expect(fm).toContain("title: 'Quoted' # keep me");
		expect(body).toBe(BODY);
	});

	it("adds new keys last", () => {
		const out = setProperties(NOTE, { added: "yes", more: [1, 2] });
		expect(getProperties(out)).toEqual({ title: "Quoted", status: "draft", tags: ["a", "b"], count: 3, added: "yes", more: [1, 2] });
		const { fm, body } = split(out);
		expect(keyOrder(fm)).toEqual(["title", "status", "tags", "count", "added", "more"]);
		expect(body).toBe(BODY);
	});

	it("an empty patch keeps the note unchanged", () => {
		expect(setProperties(NOTE, {})).toBe(NOTE);
	});

	it("creates frontmatter at the top when absent and keeps the body", () => {
		const out = setProperties(BODY, { title: "New", n: 1 });
		expect(getProperties(out)).toEqual({ title: "New", n: 1 });
		const { fm, body } = split(out);
		expect(keyOrder(fm)).toEqual(["title", "n"]);
		expect(body).toBe(BODY);
	});

	it("creates frontmatter for an empty note", () => {
		const out = setProperties("", { a: 1 });
		expect(getProperties(out)).toEqual({ a: 1 });
		expect(split(out).body).toBe("");
	});

	it("removes the block when every key is removed", () => {
		const note = "---\na: 1\nb: two\n---\n" + BODY;
		expect(setProperties(note, { a: null, b: null })).toBe(BODY);
	});

	it("keeps the body byte for byte, including CRLF and no trailing newline", () => {
		const body = "line one\r\n\r\nline two  ";
		const note = "---\r\na: 1\r\n---\r\n" + body;
		const out = setProperties(note, { a: 2 });
		expect(getProperties(out)).toEqual({ a: 2 });
		expect(out.endsWith("---\r\n" + body)).toBe(true);
	});

	it("replaces keys that YAML reads as number or boolean instead of adding duplicates (R1)", () => {
		const note = "---\n1: a\ntrue: b\nname: c\n---\n" + BODY;
		const out = setProperties(note, { "1": "x", true: "y" });
		expect(getProperties(out)).toEqual({ "1": "x", true: "y", name: "c" });
		const { fm, body } = split(out);
		expect(fm.filter((l) => /^1:/.test(l))).toHaveLength(1);
		expect(fm.filter((l) => /^true:/.test(l))).toHaveLength(1);
		expect(fm.map((l) => l.slice(0, l.indexOf(":")))).toEqual(["1", "true", "name"]);
		expect(body).toBe(BODY);
	});

	it("deletes keys that YAML reads as number or boolean (R1)", () => {
		const note = "---\n1: a\ntrue: b\nname: c\n---\n" + BODY;
		const out = setProperties(note, { "1": null, true: null });
		expect(getProperties(out)).toEqual({ name: "c" });
		const { fm, body } = split(out);
		expect(fm).toEqual(["name: c"]);
		expect(body).toBe(BODY);
	});

	it("removes the block when the only keys are number and boolean keys (R1)", () => {
		expect(setProperties("---\n1: a\nfalse: b\n---\n" + BODY, { "1": null, false: null })).toBe(BODY);
	});

	it("throws frontmatter-invalid when the existing frontmatter is broken", () => {
		expect(markdownError(() => setProperties("---\na: [1\n---\nbody\n", { b: 1 })).code).toBe("frontmatter-invalid");
	});
});
