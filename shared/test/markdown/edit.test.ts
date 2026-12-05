import { describe, expect, it } from "vitest";
import { appendToDocument, appendToSection, replaceExact } from "../../markdown/index.js";
import { markdownError } from "./helpers.js";

const lf = (...lines: string[]) => lines.join("\n");

describe("appendToSection at the end (AC4)", () => {
	it("places content after the last non-blank line and keeps blank lines before the next heading", () => {
		const text = lf("## A", "one", "", "", "## B", "b", "");
		expect(appendToSection(text, [{ text: "A" }], "new")).toBe(lf("## A", "one", "new", "", "", "## B", "b", ""));
	});

	it("is the default position", () => {
		const text = lf("## A", "one", "## B", "");
		expect(appendToSection(text, [{ text: "A" }], "new", { position: "end" })).toBe(appendToSection(text, [{ text: "A" }], "new"));
	});

	it("puts content after nested subsections, before the next same-level heading", () => {
		const text = lf("# P", "p", "## Child", "c", "", "# Q", "q", "");
		expect(appendToSection(text, [{ text: "P" }], "new")).toBe(lf("# P", "p", "## Child", "c", "new", "", "# Q", "q", ""));
	});

	it("stops at a higher-level heading", () => {
		const text = lf("# P", "## A", "a", "# Q", "");
		expect(appendToSection(text, [{ text: "A" }], "new")).toBe(lf("# P", "## A", "a", "new", "# Q", ""));
	});

	it("content with or without a trailing newline gives the same result", () => {
		const text = lf("## A", "one", "## B", "");
		expect(appendToSection(text, [{ text: "A" }], "new\n")).toBe(appendToSection(text, [{ text: "A" }], "new"));
	});

	it("inserts multi-line content as given", () => {
		const text = lf("## A", "one", "", "## B", "");
		expect(appendToSection(text, [{ text: "A" }], "x\ny")).toBe(lf("## A", "one", "x", "y", "", "## B", ""));
	});

	it("a section with only blank lines gets content right after the heading", () => {
		const text = lf("## A", "", "## B", "");
		expect(appendToSection(text, [{ text: "A" }], "new")).toBe(lf("## A", "new", "", "## B", ""));
	});

	it("ignores a heading-like line inside a fence when finding the section end", () => {
		const text = lf("## A", "```", "## B", "```", "## C", "");
		expect(appendToSection(text, [{ text: "A" }], "new")).toBe(lf("## A", "```", "## B", "```", "new", "## C", ""));
	});

	it("throws section-not-found for a missing section", () => {
		expect(markdownError(() => appendToSection("# A\n", [{ text: "B" }], "x")).code).toBe("section-not-found");
	});
});

describe("appendToSection at the start (AC5)", () => {
	it("places content on the line after the heading", () => {
		const text = lf("## A", "one", "two", "## B", "");
		expect(appendToSection(text, [{ text: "A" }], "new", { position: "start" })).toBe(lf("## A", "new", "one", "two", "## B", ""));
	});

	it("works for a heading on the last line without a trailing newline", () => {
		expect(appendToSection("x\n## A", [{ text: "A" }], "new", { position: "start" })).toBe("x\n## A\nnew\n");
	});
});

describe("appending to the last section (AC6)", () => {
	it("with a trailing newline the result ends with a newline", () => {
		expect(appendToSection(lf("## A", "one", ""), [{ text: "A" }], "new")).toBe(lf("## A", "one", "new", ""));
	});

	it("without a trailing newline the result ends with a newline", () => {
		expect(appendToSection(lf("## A", "one"), [{ text: "A" }], "new")).toBe(lf("## A", "one", "new", ""));
	});

	it("with trailing blank lines they stay after the content", () => {
		expect(appendToSection(lf("## A", "one", "", ""), [{ text: "A" }], "new")).toBe(lf("## A", "one", "new", "", ""));
	});
});

describe("line endings (AC7)", () => {
	it("CRLF input gets CRLF line breaks around inserted content", () => {
		const text = "## A\r\none\r\n\r\n## B\r\n";
		expect(appendToSection(text, [{ text: "A" }], "new")).toBe("## A\r\none\r\nnew\r\n\r\n## B\r\n");
		expect(appendToSection(text, [{ text: "A" }], "new", { position: "start" })).toBe("## A\r\nnew\r\none\r\n\r\n## B\r\n");
	});

	it("CRLF input without a trailing newline gains a CRLF at the end", () => {
		expect(appendToSection("## A\r\none", [{ text: "A" }], "new")).toBe("## A\r\none\r\nnew\r\n");
		expect(appendToDocument("a\r\nb", "c")).toBe("a\r\nb\r\nc\r\n");
	});

	it("LF input never gains \\r", () => {
		const out = [
			appendToSection(lf("## A", "one"), [{ text: "A" }], "x\ny"),
			appendToSection(lf("## A", "one", ""), [{ text: "A" }], "x", { position: "start" }),
			appendToDocument("a", "b\nc"),
			replaceExact("a\nb\n", "b", "c\nd"),
		];
		for (const o of out) expect(o).not.toContain("\r");
	});
});

describe("content line endings are normalised to the note's (AC7, ruling 2)", () => {
	it("appendToSection in a CRLF note turns LF and CRLF content breaks into CRLF without doubling \\r", () => {
		const text = "## A\r\none\r\n\r\n## B\r\n";
		const want = "## A\r\none\r\nx\r\ny\r\nz\r\n\r\n## B\r\n";
		expect(appendToSection(text, [{ text: "A" }], "x\ny\nz")).toBe(want);
		expect(appendToSection(text, [{ text: "A" }], "x\r\ny\r\nz\r\n")).toBe(want);
		expect(appendToSection(text, [{ text: "A" }], "x\ny\r\nz\n")).toBe(want);
		expect(appendToSection(text, [{ text: "A" }], "x\ny", { position: "start" })).toBe("## A\r\nx\r\ny\r\none\r\n\r\n## B\r\n");
	});

	it("appendToSection in an LF note turns CRLF content breaks into LF", () => {
		const text = "## A\none\n\n## B\n";
		expect(appendToSection(text, [{ text: "A" }], "x\r\ny\r\n")).toBe("## A\none\nx\ny\n\n## B\n");
		expect(appendToSection(text, [{ text: "A" }], "x\r\ny", { position: "start" })).toBe("## A\nx\ny\none\n\n## B\n");
	});

	it("appendToDocument normalises content to the note's ending in both directions", () => {
		expect(appendToDocument("a\r\n", "b\nc\n")).toBe("a\r\nb\r\nc\r\n");
		expect(appendToDocument("a\r\n", "b\r\nc")).toBe("a\r\nb\r\nc\r\n");
		expect(appendToDocument("a\n", "b\r\nc\r\n")).toBe("a\nb\nc\n");
		expect(appendToDocument("a", "b\r\nc")).toBe("a\nb\nc\n");
	});

	it("replaceExact normalises the new text to the note's ending in both directions", () => {
		expect(replaceExact("a\r\nOLD\r\nz\r\n", "OLD", "b\nc")).toBe("a\r\nb\r\nc\r\nz\r\n");
		expect(replaceExact("a\r\nOLD\r\nz\r\n", "OLD", "b\r\nc")).toBe("a\r\nb\r\nc\r\nz\r\n");
		expect(replaceExact("a\nOLD\nz\n", "OLD", "b\r\nc")).toBe("a\nb\nc\nz\n");
	});
});

describe("appendToDocument (AC8)", () => {
	it("empty text gives the content, ending with a newline", () => {
		expect(appendToDocument("", "x\n")).toBe("x\n");
		expect(appendToDocument("", "x")).toBe("x\n");
	});

	it("text ending in a newline gives text + content", () => {
		expect(appendToDocument("a\n", "b\n")).toBe("a\nb\n");
	});

	it("text without a trailing newline gives text + newline + content", () => {
		expect(appendToDocument("a", "b\n")).toBe("a\nb\n");
	});

	it("empty content returns the text unchanged (R3)", () => {
		expect(appendToDocument("", "")).toBe("");
		expect(appendToDocument("a\n", "")).toBe("a\n");
		expect(appendToDocument("a", "")).toBe("a");
		expect(appendToDocument("a\r\nb", "")).toBe("a\r\nb");
	});

	it("the result always ends with a newline", () => {
		expect(appendToDocument("a\n", "b")).toBe("a\nb\n");
		expect(appendToDocument("a", "b")).toBe("a\nb\n");
	});
});

describe("replaceExact (AC9)", () => {
	it("replaces a single occurrence", () => {
		expect(replaceExact("one two three\n", "two", "2")).toBe("one 2 three\n");
	});

	it("replaces with an empty string", () => {
		expect(replaceExact("a-b", "-", "")).toBe("ab");
	});

	it("counts non-overlapping occurrences", () => {
		expect(replaceExact("aaa", "aa", "X")).toBe("Xa");
	});

	it("throws match-count with count 0 when old is absent", () => {
		const err = markdownError(() => replaceExact("abc", "z", "y"));
		expect(err.code).toBe("match-count");
		expect(err.count).toBe(0);
	});

	it("throws match-count with the count when old occurs twice or more", () => {
		const two = markdownError(() => replaceExact("x y x", "x", "z"));
		expect(two.code).toBe("match-count");
		expect(two.count).toBe(2);
		const three = markdownError(() => replaceExact("aaaaaa", "aa", "z"));
		expect(three.count).toBe(3);
	});

	it("throws match-count for an empty old", () => {
		expect(markdownError(() => replaceExact("abc", "", "z")).code).toBe("match-count");
	});
});
