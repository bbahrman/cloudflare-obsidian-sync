import { describe, expect, it } from "vitest";
import { ConflictIndex } from "../src/adapter/conflicts.js";

const C1 = "a/Note (conflict mac 2026-12-04 0905).md";
const C2 = "a/Note (conflict phone 2026-12-04 1010 2).md";
const C3 = "b/Other (conflict mac 2026-12-03 0800).md";
const PLAIN = ["a/Note.md", "b/Other.md", "README", "Note (draft).md", "Note (conflict mac 2026-12-04 0905) extra.md"];

describe("ConflictIndex (AC6)", () => {
	it("counts the copies among the paths it was built with", () => {
		expect(new ConflictIndex([...PLAIN, C1, C3]).count()).toBe(2);
	});

	it("counts zero with no copies", () => {
		expect(new ConflictIndex(PLAIN).count()).toBe(0);
		expect(new ConflictIndex([]).count()).toBe(0);
	});

	it("accepts any iterable", () => {
		expect(new ConflictIndex(new Set([C1, "a/Note.md"])).count()).toBe(1);
	});

	it("add of a copy raises the count", () => {
		const idx = new ConflictIndex(PLAIN);
		idx.add(C1);
		expect(idx.count()).toBe(1);
		idx.add(C2);
		expect(idx.count()).toBe(2);
	});

	it("add of an ordinary path does not change the count", () => {
		const idx = new ConflictIndex([C1]);
		for (const p of PLAIN) idx.add(p);
		expect(idx.count()).toBe(1);
	});

	it("remove of a copy lowers the count", () => {
		const idx = new ConflictIndex([...PLAIN, C1, C2]);
		idx.remove(C1);
		expect(idx.count()).toBe(1);
		expect(idx.list().map((e) => e.copy)).toEqual([C2]);
	});

	it("remove of an ordinary path does not change the count", () => {
		const idx = new ConflictIndex([...PLAIN, C1]);
		idx.remove("a/Note.md");
		expect(idx.count()).toBe(1);
	});

	it("renaming a copy to an ordinary name removes it", () => {
		const idx = new ConflictIndex([C1, C3]);
		idx.rename(C1, "a/Note merged.md");
		expect(idx.count()).toBe(1);
		expect(idx.list().map((e) => e.copy)).toEqual([C3]);
	});

	it("renaming an ordinary file to a copy name adds it", () => {
		const idx = new ConflictIndex(["a/Draft.md"]);
		idx.rename("a/Draft.md", C1);
		expect(idx.count()).toBe(1);
		expect(idx.list().map((e) => e.copy)).toEqual([C1]);
	});

	it("renaming a copy to another copy name keeps one entry under the new name", () => {
		const idx = new ConflictIndex([C1]);
		const moved = "z/Note (conflict mac 2026-12-04 0905).md";
		idx.rename(C1, moved);
		expect(idx.count()).toBe(1);
		expect(idx.list()).toEqual([{ copy: moved, original: "z/Note.md", device: "mac", stamp: "2026-12-04 0905" }]);
	});

	it("renaming between ordinary names does not change the count", () => {
		const idx = new ConflictIndex([C1, "a/x.md"]);
		idx.rename("a/x.md", "a/y.md");
		expect(idx.count()).toBe(1);
	});

	it("list gives copy, original, device and stamp for each copy", () => {
		const idx = new ConflictIndex([C2, "a/Note.md"]);
		expect(idx.list()).toEqual([{ copy: C2, original: "a/Note.md", device: "phone", stamp: "2026-12-04 1010" }]);
	});

	it("list is sorted by original, then copy", () => {
		const idx = new ConflictIndex([C3, C2, ...PLAIN, C1]);
		expect(idx.list().map((e) => [e.original, e.copy])).toEqual([
			["a/Note.md", C1],
			["a/Note.md", C2],
			["b/Other.md", C3],
		]);
	});

	it("list reflects later add, remove and rename", () => {
		const idx = new ConflictIndex([C3]);
		idx.add(C2);
		idx.add(C1);
		idx.remove(C3);
		expect(idx.list().map((e) => e.copy)).toEqual([C1, C2]);
	});
});
