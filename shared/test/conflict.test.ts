import { describe, expect, it } from "vitest";
import { conflictName, parseConflictName } from "../conflict.js";

const AT = Date.UTC(2026, 11, 4, 9, 5);
const STAMP = "2026-12-04 0905";

describe("conflictName (AC1)", () => {
	it("builds <dir><stem> (conflict <device> <stamp>)<ext> for the first copy", () => {
		expect(conflictName("a/b/Note.md", "mac", AT, 1)).toBe("a/b/Note (conflict mac 2026-12-04 0905).md");
	});

	it("adds the suffix n when n >= 2", () => {
		expect(conflictName("a/b/Note.md", "mac", AT, 3)).toBe("a/b/Note (conflict mac 2026-12-04 0905 3).md");
		expect(conflictName("a/b/Note.md", "mac", AT, 2)).toBe("a/b/Note (conflict mac 2026-12-04 0905 2).md");
	});

	it("formats the stamp in UTC with zero padding", () => {
		expect(conflictName("n.md", "mac", Date.UTC(2027, 0, 2, 3, 4), 1)).toBe("n (conflict mac 2027-01-02 0304).md");
		expect(conflictName("n.md", "mac", Date.UTC(2026, 11, 31, 23, 59, 59, 999), 1)).toBe("n (conflict mac 2026-12-31 2359).md");
	});

	it.each([
		["README", "README (conflict mac 2026-12-04 0905)"],
		[".gitignore", ".gitignore (conflict mac 2026-12-04 0905)"],
		["dir/.gitignore", "dir/.gitignore (conflict mac 2026-12-04 0905)"],
		[".config.json", ".config (conflict mac 2026-12-04 0905).json"],
		["a/b/x.tar.gz", "a/b/x.tar (conflict mac 2026-12-04 0905).gz"],
		["Note.MD", "Note (conflict mac 2026-12-04 0905).MD"],
	])("applies the extension rule to %s", (path, want) => {
		expect(conflictName(path, "mac", AT, 1)).toBe(want);
	});
});

describe("parseConflictName round trip (AC2)", () => {
	const originals = [
		"Note.md",
		"a/b/Note.md",
		"README",
		"dir/README",
		".gitignore",
		"dir/.gitignore",
		".config.json",
		"a/b/x.tar.gz",
		"Note.MD",
		"My Note with spaces.md",
		"folder with spaces/sub dir/Meeting notes 2026.md",
		"Note (draft).md",
		"(start) and (end).md",
		"Note (conflict other 2026-01-01 0000).md",
		"Note (conflict other 2026-01-01 0000 2)",
		"a/b/image.png",
	];
	const ns = [1, 2, 3, 12];

	for (const original of originals) {
		for (const n of ns) {
			it(`reads back ${JSON.stringify(original)} with n = ${n}`, () => {
				const name = conflictName(original, "mac", AT, n);
				expect(parseConflictName(name)).toEqual({ original, device: "mac", stamp: STAMP, n });
			});
		}
	}

	it("reads back device names other than mac", () => {
		const name = conflictName("a/Note.md", "phone-2", AT, 1);
		expect(parseConflictName(name)).toEqual({ original: "a/Note.md", device: "phone-2", stamp: STAMP, n: 1 });
	});

	it("parses a literal copy name", () => {
		expect(parseConflictName("a/b/Note (conflict mac 2026-12-04 0905 3).md")).toEqual({
			original: "a/b/Note.md",
			device: "mac",
			stamp: STAMP,
			n: 3,
		});
	});
});

describe("parseConflictName rejects non-copies (AC3)", () => {
	it.each([
		"Note.md",
		"a/b/Note.md",
		"README",
		".gitignore",
		"Note (draft).md",
		"Note (conflict).md",
		"conflict mac 2026-12-04 0905.md",
		"",
	])("ordinary name %s is null", (path) => {
		expect(parseConflictName(path)).toBeNull();
	});

	it.each([
		"Note (conflict mac 2026-12-4 0905).md",
		"Note (conflict mac 2026-12-04 905).md",
		"Note (conflict mac 2026-12-04 09:05).md",
		"Note (conflict mac 26-12-04 0905).md",
		"Note (conflict mac 2026-12-04).md",
		"Note (conflict mac 2026/12/04 0905).md",
		"Note (conflict mac abcd-ef-gh ijkl).md",
		"Note (conflict 2026-12-04 0905).md",
	])("malformed stamp or missing device %s is null", (path) => {
		expect(parseConflictName(path)).toBeNull();
	});

	it.each([
		"Note (conflict mac 2026-12-04 0905) extra.md",
		"Note (conflict mac 2026-12-04 0905)x.md",
		"x (conflict mac 2026-12-04 0905).tar.gz",
		"a/Note (conflict mac 2026-12-04 0905) (draft).md",
		"a/Note (conflict mac 2026-12-04 0905)/inside.md",
	])("a (conflict …) part not at the end of the stem is null: %s", (path) => {
		expect(parseConflictName(path)).toBeNull();
	});
});
