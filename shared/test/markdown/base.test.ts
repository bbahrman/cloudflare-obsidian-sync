import { describe, expect, it } from "vitest";
import { validateBase } from "../../markdown/index.js";

const FULL = `filters:
  and:
    - file.hasTag("project")
    - or:
        - status == "open"
        - not:
            - file.inFolder("Archive")
formulas:
  double: price * 2
properties:
  note.status:
    displayName: Status
summaries:
  total:
    formula: sum
views:
  - type: table
    name: All
    order:
      - file.name
  - type: cards
    name: Cards
`;

function errorsOf(yaml: string): string[] {
	const r = validateBase(yaml);
	expect(r.ok).toBe(false);
	return r.ok ? [] : r.errors;
}

function expectErrorNaming(yaml: string, name: string): void {
	const errors = errorsOf(yaml);
	expect(errors.length).toBeGreaterThan(0);
	expect(errors.some((e) => e.includes(name)), `errors ${JSON.stringify(errors)} should name ${name}`).toBe(true);
}

describe("validateBase accepts (AC12)", () => {
	it("an empty or whitespace-only file", () => {
		expect(validateBase("").ok).toBe(true);
		expect(validateBase("  \n\t\n").ok).toBe(true);
	});

	it("a base with all five keys, returning the parsed value", () => {
		const r = validateBase(FULL);
		expect(r).toEqual({
			ok: true,
			value: {
				filters: { and: ['file.hasTag("project")', { or: ['status == "open"', { not: ['file.inFolder("Archive")'] }] }] },
				formulas: { double: "price * 2" },
				properties: { "note.status": { displayName: "Status" } },
				summaries: { total: { formula: "sum" } },
				views: [
					{ type: "table", name: "All", order: ["file.name"] },
					{ type: "cards", name: "Cards" },
				],
			},
		});
	});

	it("a string filter and a base with only some keys", () => {
		expect(validateBase('filters: file.hasTag("x")\n').ok).toBe(true);
		expect(validateBase("views:\n  - type: table\n    name: T\n").ok).toBe(true);
	});
});

describe("validateBase rejects (AC12)", () => {
	it("an unknown top-level key, naming it", () => {
		expectErrorNaming("views: []\nsortBy: name\n", "sortBy");
	});

	it("a top level that is not a map", () => {
		expect(errorsOf("- a\n- b\n").length).toBeGreaterThan(0);
		expect(errorsOf("just text\n").length).toBeGreaterThan(0);
	});

	it("a YAML parse error", () => {
		expect(errorsOf("views: [\nfilters: : x\n").length).toBeGreaterThan(0);
	});

	it("filters that is neither a string nor a map", () => {
		expectErrorNaming("filters: 5\n", "filters");
		expectErrorNaming("filters:\n  - a\n", "filters");
	});

	it("a filters map without exactly one of and, or, not", () => {
		expectErrorNaming("filters:\n  and: [a]\n  or: [b]\n", "filters");
		expectErrorNaming("filters: {}\n", "filters");
		expectErrorNaming("filters:\n  xor: [a]\n", "filters");
	});

	it("a filters operator whose value is not a list", () => {
		expectErrorNaming("filters:\n  and: a\n", "filters");
	});

	it("a bad nested filter", () => {
		expectErrorNaming("filters:\n  and:\n    - a\n    - 5\n", "filters");
		expectErrorNaming("filters:\n  or:\n    - not: b\n", "filters");
	});

	it("formulas that is not a map of string to string", () => {
		expectErrorNaming("formulas: [a]\n", "formulas");
		expectErrorNaming("formulas:\n  f: 1\n", "formulas");
		expectErrorNaming("formulas:\n  f:\n    x: y\n", "formulas");
	});

	it("properties that is not a map of string to map", () => {
		expectErrorNaming("properties: x\n", "properties");
		expectErrorNaming("properties:\n  p: x\n", "properties");
	});

	it("summaries that is not a map of string to map", () => {
		expectErrorNaming("summaries: [a]\n", "summaries");
		expectErrorNaming("summaries:\n  s: 1\n", "summaries");
	});

	it("views that is not a list", () => {
		expectErrorNaming("views:\n  type: table\n  name: T\n", "views");
	});

	it("a view that is not a map, naming its index", () => {
		expectErrorNaming("views:\n  - table\n", "views[0]");
	});

	it("a view without a string type, naming views[i].type", () => {
		expectErrorNaming("views:\n  - type: table\n    name: A\n  - type: 1\n    name: B\n", "views[1].type");
		expectErrorNaming("views:\n  - name: A\n", "views[0].type");
	});

	it("a view without a string name, naming views[i].name", () => {
		expectErrorNaming("views:\n  - type: table\n", "views[0].name");
		expectErrorNaming("views:\n  - type: table\n    name: [x]\n", "views[0].name");
	});
});
