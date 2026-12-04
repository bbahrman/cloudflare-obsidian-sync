import { describe, expect, it } from "vitest";
import { FileCounter, FileStateStore } from "../src/adapter/store.js";
import type { SyncState } from "../src/engine/types.js";
import { MemAdapter } from "./adapter-fakes.js";

const DIR = ".obsidian/plugins/vault-sync";
const STATE = `${DIR}/state.json`;
const COUNTER = `${DIR}/counter.json`;

function adapter(): MemAdapter {
	const a = new MemAdapter();
	a.folder(DIR);
	return a;
}

const SAMPLE: SyncState = {
	lastSeq: 42,
	files: {
		"a.md": { hash: "aa".repeat(32), size: 3, mtime: 1_764_000_000_000, seq: 40 },
		"sub/b é.pdf": { hash: "bb".repeat(32), size: 1_000_000, mtime: 1_764_000_000_001, seq: 42 },
	},
};

describe("FileStateStore (AC11)", () => {
	it("a missing file loads the empty state", async () => {
		expect(await new FileStateStore(adapter().asAdapter(), STATE).load()).toEqual({ lastSeq: 0, files: {} });
	});

	it("a saved state loads back equal, from a new store on the same adapter", async () => {
		const a = adapter();
		await new FileStateStore(a.asAdapter(), STATE).save(SAMPLE);
		expect(a.file(STATE)).toBeDefined();
		expect(await new FileStateStore(a.asAdapter(), STATE).load()).toEqual(SAMPLE);
	});

	it("each save replaces the whole file", async () => {
		const a = adapter();
		const s = new FileStateStore(a.asAdapter(), STATE);
		await s.save(SAMPLE);
		const next: SyncState = { lastSeq: 43, files: { "c.md": { hash: "cc".repeat(32), size: 1, mtime: 5, seq: 43 } } };
		await s.save(next);
		expect(await new FileStateStore(a.asAdapter(), STATE).load()).toEqual(next);
	});

	it("save has written the file when it resolves", async () => {
		const a = adapter();
		const s = new FileStateStore(a.asAdapter(), STATE);
		await s.save(SAMPLE);
		expect(JSON.parse(a.textOf(STATE)!)).toEqual(SAMPLE);
	});
});

describe("FileCounter (AC11)", () => {
	it("returns now() when no counter has been stored", async () => {
		const c = new FileCounter(adapter().asAdapter(), COUNTER, () => 1_764_000_000_000);
		expect(await c.next()).toBe(1_764_000_000_000);
	});

	it("is strictly increasing when now() does not move", async () => {
		const c = new FileCounter(adapter().asAdapter(), COUNTER, () => 5_000);
		const got = [await c.next(), await c.next(), await c.next()];
		expect(got).toEqual([5_000, 5_001, 5_002]);
	});

	it("follows now() when it is ahead of the last value", async () => {
		let now = 5_000;
		const c = new FileCounter(adapter().asAdapter(), COUNTER, () => now);
		expect(await c.next()).toBe(5_000);
		now = 9_000;
		expect(await c.next()).toBe(9_000);
	});

	it("is at least now() on every call", async () => {
		let now = 100;
		const c = new FileCounter(adapter().asAdapter(), COUNTER, () => now);
		for (const n of [100, 100, 50, 400, 401, 401, 10]) {
			now = n;
			const v = await c.next();
			expect(v).toBeGreaterThanOrEqual(n);
			expect(Number.isSafeInteger(v)).toBe(true);
		}
	});

	it("is persisted before next() resolves: a new counter on the same file continues above it even if the clock went back", async () => {
		const a = adapter();
		const first = new FileCounter(a.asAdapter(), COUNTER, () => 8_000);
		const v = await first.next();
		expect(a.file(COUNTER)).toBeDefined();
		const reloaded = new FileCounter(a.asAdapter(), COUNTER, () => 1);
		expect(await reloaded.next()).toBe(v + 1);
	});

	it("a counter on a different file does not see this one", async () => {
		const a = adapter();
		await new FileCounter(a.asAdapter(), COUNTER, () => 8_000).next();
		expect(await new FileCounter(a.asAdapter(), `${DIR}/other.json`, () => 3).next()).toBe(3);
	});
});

describe("phase 2 ruling 4: FileCounter serialises its own calls", () => {
	it("overlapping next() calls return distinct values, increasing in call order", async () => {
		const a = adapter();
		const c = new FileCounter(a.asAdapter(), COUNTER, () => 5_000);
		const got = await Promise.all([c.next(), c.next(), c.next(), c.next(), c.next()]);
		expect(got).toEqual([5_000, 5_001, 5_002, 5_003, 5_004]);
	});

	it("after overlapping calls the stored value is the highest, so a new counter continues above it", async () => {
		const a = adapter();
		const c = new FileCounter(a.asAdapter(), COUNTER, () => 5_000);
		const got = await Promise.all([c.next(), c.next(), c.next()]);
		expect(await new FileCounter(a.asAdapter(), COUNTER, () => 1).next()).toBe(Math.max(...got) + 1);
	});
});
