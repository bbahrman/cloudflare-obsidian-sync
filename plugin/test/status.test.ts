import { describe, expect, it } from "vitest";
import type { Status } from "../src/adapter/controller.js";
import { statusText } from "../src/adapter/status.js";
import type { Plan, RunResult } from "../src/engine/types.js";

const NOW = Date.UTC(2026, 11, 4, 9, 30);
const MIN = 60_000;

const PLAN: Plan = { actions: [], head: 7, guard: { tripped: false } };
const RESULT: RunResult = { plan: PLAN, applied: 2, conflicts: [], copies: [], merged: [], skipped: [], stopped: false, aborted: false, configChanged: false, restored: [] };

describe("statusText (AC16)", () => {
	it("setup: Sync: not set up", () => {
		expect(statusText({ kind: "setup" }, NOW).text).toBe("Sync: not set up");
	});

	it("paused: Sync: paused", () => {
		expect(statusText({ kind: "paused" }, NOW).text).toBe("Sync: paused");
	});

	it("confirm: Sync: needs confirmation", () => {
		const s: Status = { kind: "confirm", plan: { ...PLAN, guard: { tripped: true, reason: "11 deletes" } } };
		expect(statusText(s, NOW).text).toBe("Sync: needs confirmation");
	});

	it("blocked-pq: Sync: blocked (classical key exchange)", () => {
		expect(statusText({ kind: "blocked-pq", kex: "X25519" }, NOW).text).toBe("Sync: blocked (classical key exchange)");
		expect(statusText({ kind: "blocked-pq" }, NOW).text).toBe("Sync: blocked (classical key exchange)");
	});

	it("error: Sync: error, with the message in the tooltip", () => {
		const r = statusText({ kind: "error", message: "HTTP 503: unavailable", at: NOW - MIN }, NOW);
		expect(r.text).toBe("Sync: error");
		expect(r.tooltip).toContain("HTTP 503: unavailable");
	});

	it("the error message is not in the status bar text", () => {
		expect(statusText({ kind: "error", message: "secret detail", at: NOW }, NOW).text).not.toContain("secret detail");
	});

	it.each([
		[1, "Sync: 1 min ago"],
		[3, "Sync: 3 min ago"],
		[59, "Sync: 59 min ago"],
	])("ok %i whole minutes ago, post-quantum: %s", (mins, want) => {
		expect(statusText({ kind: "ok", at: NOW - mins * MIN, result: RESULT, pq: true }, NOW).text).toBe(want);
	});

	it("ok with a classical key exchange adds · not PQ", () => {
		expect(statusText({ kind: "ok", at: NOW - 3 * MIN, result: RESULT, pq: false }, NOW).text).toBe("Sync: 3 min ago · not PQ");
	});

	it("only ok carries the not PQ marker", () => {
		const others: Status[] = [
			{ kind: "setup" },
			{ kind: "paused" },
			{ kind: "confirm", plan: PLAN },
			{ kind: "blocked-pq", kex: "X25519" },
			{ kind: "error", message: "x", at: NOW },
			{ kind: "syncing", done: 1, total: 2 },
		];
		for (const s of others) expect(statusText(s, NOW).text).not.toContain("not PQ");
	});
});

describe("statusText syncing (task 10 AC9)", () => {
	it("shows done and total with thousands separators", () => {
		expect(statusText({ kind: "syncing", done: 556, total: 1920 }, NOW).text).toBe("Sync: 556 / 1,920");
	});

	it("separates every group of thousands", () => {
		expect(statusText({ kind: "syncing", done: 1234, total: 1234567 }, NOW).text).toBe("Sync: 1,234 / 1,234,567");
	});

	it("shows 0 / 0 when the engine has just started", () => {
		expect(statusText({ kind: "syncing", done: 0, total: 0 }, NOW).text).toBe("Sync: 0 / 0");
	});

	it("tooltip is Syncing", () => {
		expect(statusText({ kind: "syncing", done: 556, total: 1920 }, NOW).tooltip).toBe("Syncing");
	});
});

describe("statusText conflict count (task 12 AC7)", () => {
	const counted: [string, Status, string][] = [
		["paused", { kind: "paused" }, "Sync: paused"],
		["confirm", { kind: "confirm", plan: PLAN }, "Sync: needs confirmation"],
		["blocked-pq", { kind: "blocked-pq", kex: "X25519" }, "Sync: blocked (classical key exchange)"],
		["error", { kind: "error", message: "x", at: NOW }, "Sync: error"],
		["syncing", { kind: "syncing", done: 1, total: 2 }, "Sync: 1 / 2"],
		["ok", { kind: "ok", at: NOW - 3 * MIN, result: RESULT, pq: true }, "Sync: 3 min ago"],
		["ok, not PQ", { kind: "ok", at: NOW - 3 * MIN, result: RESULT, pq: false }, "Sync: 3 min ago · not PQ"],
	];

	it.each(counted)("%s with 1 conflict appends · 1 conflict", (_k, s, base) => {
		expect(statusText(s, NOW, 1).text).toBe(`${base} · 1 conflict`);
	});

	it.each(counted)("%s with 2 conflicts appends · 2 conflicts", (_k, s, base) => {
		expect(statusText(s, NOW, 2).text).toBe(`${base} · 2 conflicts`);
	});

	it.each(counted)("%s with 12 conflicts appends the count", (_k, s, base) => {
		expect(statusText(s, NOW, 12).text).toBe(`${base} · 12 conflicts`);
	});

	it.each(counted)("%s with 0 or no count is unchanged", (_k, s, base) => {
		expect(statusText(s, NOW, 0).text).toBe(base);
		expect(statusText(s, NOW).text).toBe(base);
	});

	it("setup never shows the count", () => {
		expect(statusText({ kind: "setup" }, NOW, 1).text).toBe("Sync: not set up");
		expect(statusText({ kind: "setup" }, NOW, 2).text).toBe("Sync: not set up");
	});
});
