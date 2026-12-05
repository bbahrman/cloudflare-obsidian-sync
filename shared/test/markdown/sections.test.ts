import { describe, expect, it } from "vitest";
import { findSection, sections } from "../../markdown/index.js";
import { markdownError } from "./helpers.js";

const summary = (text: string) => sections(text).map((s) => ({ level: s.level, text: s.text, line: s.line, end: s.end, parents: s.parents }));

describe("sections (AC1)", () => {
	it("returns level, text, line, end and parents for nested headings", () => {
		const text = ["# A", "a", "## B", "b", "### C", "c", "## D", "# E", "e"].join("\n");
		expect(summary(text)).toEqual([
			{ level: 1, text: "A", line: 0, end: 7, parents: [] },
			{ level: 2, text: "B", line: 2, end: 6, parents: ["A"] },
			{ level: 3, text: "C", line: 4, end: 6, parents: ["A", "B"] },
			{ level: 2, text: "D", line: 6, end: 7, parents: ["A"] },
			{ level: 1, text: "E", line: 7, end: 9, parents: [] },
		]);
	});

	it("a deeper heading followed by a shallower one closes at the shallower one", () => {
		const text = ["### Deep", "x", "# Top", "y"].join("\n");
		expect(summary(text)).toEqual([
			{ level: 3, text: "Deep", line: 0, end: 2, parents: [] },
			{ level: 1, text: "Top", line: 2, end: 4, parents: [] },
		]);
	});

	it("skips headings inside backtick and tilde fences", () => {
		const text = ["# A", "```", "# not", "```", "~~~", "## not", "~~~", "## B"].join("\n");
		expect(sections(text).map((s) => s.text)).toEqual(["A", "B"]);
	});

	it("a fence closes only with the same character at least as long", () => {
		const text = ["# A", "````", "# not1", "```", "# not2", "~~~~", "# not3", "`````", "# B"].join("\n");
		expect(sections(text).map((s) => s.text)).toEqual(["A", "B"]);
	});

	it("skips lines inside the frontmatter and counts lines from the top of the text", () => {
		const text = ["---", "# not: a heading", "title: x", "---", "# A", "a"].join("\n");
		expect(summary(text)).toEqual([{ level: 1, text: "A", line: 4, end: 6, parents: [] }]);
	});

	it("ignores #tag lines, setext headings, 7 hashes and 4-space indents", () => {
		const text = ["#tag", "Setext", "===", "Other", "---", "####### seven", "    # indented", "   ## three spaces"].join("\n");
		expect(summary(text)).toEqual([{ level: 2, text: "three spaces", line: 7, end: 8, parents: [] }]);
	});

	it("returns an empty list for text without headings", () => {
		expect(sections("")).toEqual([]);
		expect(sections("just text\n")).toEqual([]);
	});
});

describe("heading text (AC2)", () => {
	it("removes a closing # run preceded by a space and surrounding spaces", () => {
		expect(sections("## Title ##").map((s) => s.text)).toEqual(["Title"]);
		expect(sections("#   Spaced   #   ").map((s) => s.text)).toEqual(["Spaced"]);
		expect(sections("### Trailing   ").map((s) => s.text)).toEqual(["Trailing"]);
	});

	it("keeps # runs inside the text and a run not preceded by a space", () => {
		expect(sections("## C# and F# notes").map((s) => s.text)).toEqual(["C# and F# notes"]);
		expect(sections("## Issue #12 fixed").map((s) => s.text)).toEqual(["Issue #12 fixed"]);
		expect(sections("## Foo#").map((s) => s.text)).toEqual(["Foo#"]);
	});
});

describe("findSection (AC3)", () => {
	const doc = ["# Projects", "## Alpha", "### Notes", "a", "## Beta", "### Notes", "b", "# Archive", "## Alpha", "### Tasks", "#### Notes"].join("\n");

	it("finds a nested section by path without levels", () => {
		const s = findSection(doc, [{ text: "Projects" }, { text: "Beta" }, { text: "Notes" }]);
		expect(s).toMatchObject({ text: "Notes", level: 3, line: 5, parents: ["Projects", "Beta"] });
	});

	it("matches a later path element at any depth below the previous one", () => {
		const s = findSection(doc, [{ text: "Archive" }, { text: "Notes" }]);
		expect(s).toMatchObject({ text: "Notes", level: 4, line: 10, parents: ["Archive", "Alpha", "Tasks"] });
	});

	it("uses level to disambiguate", () => {
		const text = ["# Notes", "x", "## Notes", "y"].join("\n");
		expect(findSection(text, [{ text: "Notes", level: 2 }])).toMatchObject({ line: 2, level: 2 });
		expect(findSection(text, [{ text: "Notes", level: 1 }])).toMatchObject({ line: 0, level: 1 });
	});

	it("matches case-sensitively on trimmed text", () => {
		const err = markdownError(() => findSection(doc, [{ text: "projects" }]));
		expect(err.code).toBe("section-not-found");
	});

	it("a level that does not match gives section-not-found", () => {
		const err = markdownError(() => findSection(doc, [{ text: "Projects", level: 2 }]));
		expect(err.code).toBe("section-not-found");
	});

	it("section-not-found at the first step lists all headings as candidates", () => {
		const text = ["# A", "## B", "# C"].join("\n");
		const err = markdownError(() => findSection(text, [{ text: "Z" }]));
		expect(err.code).toBe("section-not-found");
		expect([...(err.candidates ?? [])].sort()).toEqual(["A", "B", "C"]);
	});

	it("section-not-found at a later step lists the headings nested inside the previous match", () => {
		const err = markdownError(() => findSection(doc, [{ text: "Projects" }, { text: "Gamma" }]));
		expect(err.code).toBe("section-not-found");
		expect([...(err.candidates ?? [])].sort()).toEqual(["Alpha", "Beta", "Notes", "Notes"]);
	});

	it("section-ambiguous lists the matches with their parents", () => {
		const err = markdownError(() => findSection(doc, [{ text: "Alpha" }]));
		expect(err.code).toBe("section-ambiguous");
		expect([...(err.candidates ?? [])].sort()).toEqual(["Archive > Alpha", "Projects > Alpha"]);
	});

	it("section-ambiguous at a later step lists full parent paths", () => {
		const err = markdownError(() => findSection(doc, [{ text: "Projects" }, { text: "Notes" }]));
		expect(err.code).toBe("section-ambiguous");
		expect([...(err.candidates ?? [])].sort()).toEqual(["Projects > Alpha > Notes", "Projects > Beta > Notes"]);
	});

	it("a top-level ambiguous match is listed by its text alone", () => {
		const text = ["# Log", "a", "# Log", "b"].join("\n");
		const err = markdownError(() => findSection(text, [{ text: "Log" }]));
		expect(err.code).toBe("section-ambiguous");
		expect(err.candidates).toEqual(["Log", "Log"]);
	});
});
