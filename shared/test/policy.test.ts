import { describe, expect, it } from "vitest";
import { DEFAULT_RULES, SCRIPT_EXTENSIONS, accessFor, validateRules } from "../policy.js";
import { MAX_RULES, type PolicyRule, type PolicyRules } from "../protocol.js";

const NESTED: PolicyRule[] = [
	{ folder: "", access: "read" },
	{ folder: "Projects", access: "write" },
	{ folder: "Projects/Secret", access: "hidden" },
];

describe("DEFAULT_RULES and SCRIPT_EXTENSIONS", () => {
	it("DEFAULT_RULES hides the whole vault on both surfaces", () => {
		expect(DEFAULT_RULES).toEqual({ api: [{ folder: "", access: "hidden" }], mcp: [{ folder: "", access: "hidden" }] });
	});

	it("SCRIPT_EXTENSIONS is .js, .mjs and .cjs", () => {
		expect([...SCRIPT_EXTENSIONS].sort()).toEqual([".cjs", ".js", ".mjs"]);
	});
});

describe("accessFor (AC1)", () => {
	it("the longest covering folder wins", () => {
		expect(accessFor(NESTED, "a.md")).toBe("read");
		expect(accessFor(NESTED, "Projects/a.md")).toBe("write");
		expect(accessFor(NESTED, "Projects/sub/a.md")).toBe("write");
		expect(accessFor(NESTED, "Projects/Secret/x.md")).toBe("hidden");
		expect(accessFor(NESTED, "Projects/Secret/deep/x.md")).toBe("hidden");
	});

	it("the result does not depend on rule order", () => {
		const reversed = [...NESTED].reverse();
		for (const p of ["a.md", "Projects/a.md", "Projects/Secret/x.md"]) expect(accessFor(reversed, p)).toBe(accessFor(NESTED, p));
	});

	it("respects the segment boundary: Projects does not cover Projects2/ or Projects/Secretive/ by the Secret rule", () => {
		expect(accessFor(NESTED, "Projects2/a.md")).toBe("read");
		expect(accessFor(NESTED, "Projects/Secretive/x.md")).toBe("write");
		expect(accessFor([{ folder: "Projects", access: "write" }], "Projects2/a.md")).toBe("hidden");
	});

	it("no covering rule gives hidden", () => {
		expect(accessFor([], "a.md")).toBe("hidden");
		expect(accessFor([{ folder: "Projects", access: "write" }], "Notes/a.md")).toBe("hidden");
		expect(accessFor([{ folder: "Projects", access: "write" }], "a.md")).toBe("hidden");
	});

	it("any segment starting with . is hidden, even under a write rule on the whole vault", () => {
		const all: PolicyRule[] = [{ folder: "", access: "write" }];
		expect(accessFor(all, ".obsidian/app.json")).toBe("hidden");
		expect(accessFor(all, ".trash/old.md")).toBe("hidden");
		expect(accessFor(all, ".git/config")).toBe("hidden");
		expect(accessFor(all, "a/.trash/x.md")).toBe("hidden");
		expect(accessFor(all, "a/b/.hidden.md")).toBe("hidden");
		expect(accessFor(all, ".env")).toBe("hidden");
	});

	it("a dot inside a segment is not a dot segment", () => {
		const all: PolicyRule[] = [{ folder: "", access: "write" }];
		expect(accessFor(all, "a.b/c.md")).toBe("write");
		expect(accessFor(all, "v1.2/notes.md")).toBe("write");
	});

	it(".js, .mjs and .cjs in any case under write give read", () => {
		const all: PolicyRule[] = [{ folder: "", access: "write" }];
		for (const p of ["s.js", "a/b.mjs", "x.cjs", "S.JS", "a/b.MJS", "x.Cjs"]) expect(accessFor(all, p)).toBe("read");
	});

	it("scripts under read stay read and under hidden stay hidden", () => {
		expect(accessFor([{ folder: "", access: "read" }], "s.js")).toBe("read");
		expect(accessFor([{ folder: "", access: "read" }], "s.MJS")).toBe("read");
		expect(accessFor([{ folder: "", access: "hidden" }], "s.js")).toBe("hidden");
	});

	it("other extensions that only look like scripts keep write", () => {
		const all: PolicyRule[] = [{ folder: "", access: "write" }];
		for (const p of ["notes.js.md", "x.json", "x.jsx", "x.ts", "js", "a/mjs"]) expect(accessFor(all, p)).toBe("write");
	});
});

function rules(api: unknown, mcp: unknown = [{ folder: "", access: "hidden" }]): unknown {
	return { api, mcp };
}

function many(n: number): PolicyRule[] {
	return Array.from({ length: n }, (_, i) => ({ folder: `f${i}`, access: "read" as const }));
}

describe("validateRules accepts valid input (AC2)", () => {
	it("accepts DEFAULT_RULES", () => {
		expect(validateRules(DEFAULT_RULES)).toEqual(DEFAULT_RULES);
	});

	it("accepts a valid list with nested folders, all three access values and the same folder on both surfaces", () => {
		const valid: PolicyRules = {
			api: [
				{ folder: "", access: "read" },
				{ folder: "Projects", access: "write" },
				{ folder: "Projects/Secret", access: "hidden" },
				{ folder: "Daily Notes/2026", access: "read" },
			],
			mcp: [{ folder: "Projects", access: "read" }],
		};
		expect(validateRules(valid)).toEqual(valid);
	});

	it("accepts empty lists", () => {
		expect(validateRules({ api: [], mcp: [] })).toEqual({ api: [], mcp: [] });
	});

	it("accepts exactly MAX_RULES rules on a surface", () => {
		const r = rules(many(MAX_RULES));
		expect(typeof validateRules(r)).toBe("object");
	});
});

describe("validateRules returns an error string for invalid input (AC2)", () => {
	const cases: Array<{ name: string; value: unknown }> = [
		{ name: "null", value: null },
		{ name: "a string", value: "rules" },
		{ name: "a number", value: 5 },
		{ name: "an array", value: [] },
		{ name: "a missing api", value: { mcp: [] } },
		{ name: "a missing mcp", value: { api: [] } },
		{ name: "a surface that is not an array", value: rules({ folder: "", access: "read" }) },
		{ name: "more than MAX_RULES rules", value: rules(many(MAX_RULES + 1)) },
		{ name: "more than MAX_RULES rules on mcp", value: { api: [], mcp: many(MAX_RULES + 1) } },
		{ name: "a rule that is not an object", value: rules(["Projects"]) },
		{ name: "a folder that is not a string", value: rules([{ folder: 3, access: "read" }]) },
		{ name: "a missing folder", value: rules([{ access: "read" }]) },
		{ name: "a leading /", value: rules([{ folder: "/Projects", access: "read" }]) },
		{ name: "a trailing /", value: rules([{ folder: "Projects/", access: "read" }]) },
		{ name: "a lone /", value: rules([{ folder: "/", access: "read" }]) },
		{ name: "an empty segment", value: rules([{ folder: "a//b", access: "read" }]) },
		{ name: "a . segment", value: rules([{ folder: "a/./b", access: "read" }]) },
		{ name: "a .. segment", value: rules([{ folder: "a/../b", access: "read" }]) },
		{ name: "a lone ..", value: rules([{ folder: "..", access: "read" }]) },
		{ name: "a dot folder", value: rules([{ folder: ".obsidian", access: "read" }]) },
		{ name: "a nested dot segment", value: rules([{ folder: "a/.trash", access: "read" }]) },
		{
			name: "a duplicate folder",
			value: rules([
				{ folder: "Projects", access: "read" },
				{ folder: "Projects", access: "write" },
			]),
		},
		{
			name: "a duplicate whole-vault rule",
			value: rules([
				{ folder: "", access: "read" },
				{ folder: "", access: "read" },
			]),
		},
		{ name: "an unknown access value", value: rules([{ folder: "", access: "none" }]) },
		{ name: "a missing access", value: rules([{ folder: "" }]) },
		{ name: "an access in another case", value: rules([{ folder: "", access: "Read" }]) },
		{ name: "an invalid mcp rule with a valid api", value: { api: [], mcp: [{ folder: "/x", access: "read" }] } },
	];
	for (const c of cases) {
		it(`rejects ${c.name}`, () => {
			const r = validateRules(c.value);
			expect(typeof r).toBe("string");
			expect((r as string).length).toBeGreaterThan(0);
		});
	}
});
