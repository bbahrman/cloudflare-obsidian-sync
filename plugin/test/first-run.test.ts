/** Task 10: interrupted first sync, guard denominator, progress and stop between files. */
import { describe, expect, it } from "vitest";
import { Crash, Faults, fileState } from "./fakes.js";
import { LOCAL_MTIME, OTHER, REMOTE_MTIME, World, fillers, seeded } from "./world.js";

function swallowCrash(e: unknown): void {
	if (!(e instanceof Crash)) throw e;
}

/** Engine call numbers (1-based) of each call to `method` in an uninterrupted run of `setup()`. */
async function callNumbers(setup: () => Promise<World> | World, method: string): Promise<number[]> {
	const probe = await setup();
	const f = new Faults();
	await probe.engine(f).run();
	return f.names.flatMap((name, i) => (name === method ? [i + 1] : []));
}

function freshUpload(n: number): World {
	const w = new World();
	for (const [p, t] of Object.entries(fillers(n))) w.fs.put(p, t, LOCAL_MTIME);
	return w;
}

async function freshDownload(n: number): Promise<World> {
	const w = new World();
	for (const [p, t] of Object.entries(fillers(n))) await w.server.pushText(OTHER, p, t, REMOTE_MTIME);
	return w;
}

/** A first sync of `n` local files that crashed before push number `done + 1`. */
async function interruptedUpload(n: number, done: number): Promise<World> {
	const pushes = await callNumbers(() => freshUpload(n), "push");
	const w = freshUpload(n);
	await w.engine(new Faults(pushes[done]!, "before")).run().catch(swallowCrash);
	expect(Object.keys(w.S.files)).toHaveLength(done);
	expect(w.S.lastSeq).toBe(0);
	w.resetCalls();
	return w;
}

/** A first sync of `n` server files that crashed before blob number `done + 1`. */
async function interruptedDownload(n: number, done: number): Promise<World> {
	const blobs = await callNumbers(() => freshDownload(n), "blob");
	const w = await freshDownload(n);
	await w.engine(new Faults(blobs[done]!, "before")).run().catch(swallowCrash);
	expect(Object.keys(w.S.files)).toHaveLength(done);
	expect(w.S.lastSeq).toBe(0);
	w.resetCalls();
	return w;
}

function writes(w: World): number {
	return w.fs.calls.filter((c) => c.startsWith("write ")).length;
}

function pushes(w: World): number {
	return w.remote.calls.filter((c) => c.startsWith("push ")).length;
}

// ---------------------------------------------------------------- AC1

describe("an interrupted first sync resumes without confirmation (AC1)", () => {
	it("a first upload that crashed after 10 of 40 files completes on the next run with no guard stop", async () => {
		const w = await interruptedUpload(40, 10);
		const head = w.server.head();
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(r.stopped).toBe(false);
		expect(Object.keys(w.server.snapshot())).toHaveLength(40);
		expect(Object.keys(w.S.files)).toHaveLength(40);
		expect(w.S.lastSeq).toBe(head);
	});

	it("a first download that crashed after 10 of 40 files completes on the next run with no guard stop", async () => {
		const w = await interruptedDownload(40, 10);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(r.stopped).toBe(false);
		expect(Object.keys(w.local())).toHaveLength(40);
		expect(w.S.lastSeq).toBe(w.server.head());
	});

	it("a first upload stopped by shouldStop after 10 of 40 files completes on the next run with no guard stop", async () => {
		const w = freshUpload(40);
		const first = await w.engine().run({ shouldStop: () => pushes(w) >= 10 });
		expect(first.aborted).toBe(true);
		expect(Object.keys(w.S.files)).toHaveLength(10);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(r.stopped).toBe(false);
		expect(Object.keys(w.server.snapshot())).toHaveLength(40);
		expect(w.S.firstSyncDone).toBe(true);
	});

	it("a resumed first sync with 10 local deletions of synced files does not trip the guard", async () => {
		const w = await interruptedUpload(40, 15);
		const synced = Object.keys(w.S.files).sort();
		for (const p of synced.slice(0, 10)) w.fs.remove(p);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(r.stopped).toBe(false);
		expect(Object.keys(w.server.snapshot())).toHaveLength(30);
	});

	it("a resumed first sync with 11 local deletions of synced files still trips the delete rule", async () => {
		const w = await interruptedUpload(40, 15);
		const synced = Object.keys(w.S.files).sort();
		for (const p of synced.slice(0, 11)) w.fs.remove(p);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.stopped).toBe(true);
		expect(r.plan.guard.reason).toBe("11 deletions planned (limit 10)");
		expect(w.remote.calls.filter((c) => c.startsWith("delete "))).toEqual([]);
	});
});

// ---------------------------------------------------------------- AC2 and the flag

describe("firstSyncDone is set only when a run finishes every action (AC2)", () => {
	it("a completed first sync sets firstSyncDone and lastSeq", async () => {
		const w = freshUpload(20);
		const head = w.server.head();
		await w.engine().run();
		expect(w.S.firstSyncDone).toBe(true);
		expect(w.S.lastSeq).toBe(head);
	});

	it("a completed resumed first sync sets firstSyncDone", async () => {
		const w = await interruptedUpload(40, 10);
		await w.engine().run();
		expect(w.S.firstSyncDone).toBe(true);
	});

	it("after one completed pass, a pass changing 6 of 20 files trips the guard", async () => {
		const w = freshUpload(20);
		await w.engine().run();
		for (let i = 0; i < 3; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		for (let i = 3; i < 6; i++) w.fs.put(`filler/${i}.md`, `local ${i}\n`, LOCAL_MTIME + 1);
		w.resetCalls();
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.stopped).toBe(true);
		expect(w.transfers()).toEqual([]);
	});

	it("a crash during the first sync leaves firstSyncDone unset", async () => {
		const w = await interruptedUpload(20, 5);
		expect(w.S.firstSyncDone).not.toBe(true);
	});

	it("a guard stop does not set firstSyncDone", async () => {
		const w = await seeded({}, 20);
		delete w.store.state.firstSyncDone;
		for (let i = 0; i < 6; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		const r = await w.engine().run();
		expect(r.stopped).toBe(true);
		expect(w.S.firstSyncDone).toBeUndefined();
	});
});

// ---------------------------------------------------------------- AC3

describe("state without firstSyncDone reads it from lastSeq (AC3)", () => {
	it("no firstSyncDone and lastSeq > 0: changing 6 of 20 files trips the guard", async () => {
		const w = await seeded({}, 20);
		delete w.store.state.firstSyncDone;
		expect(w.S.lastSeq).toBeGreaterThan(0);
		for (let i = 0; i < 6; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.stopped).toBe(true);
		expect(w.fs.text("filler/0.md")).toBe("filler 0\n");
	});

	it("no firstSyncDone and lastSeq 0 with files in S: changing 6 of 20 files does not trip the guard", async () => {
		const w = await seeded({}, 20);
		delete w.store.state.firstSyncDone;
		w.store.state.lastSeq = 0;
		for (let i = 0; i < 6; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(r.stopped).toBe(false);
		expect(w.fs.text("filler/5.md")).toBe("remote 5\n");
		expect(w.S.firstSyncDone).toBe(true);
	});

	it("firstSyncDone false with lastSeq > 0: changing 6 of 20 files does not trip the guard", async () => {
		const w = await seeded({}, 20);
		w.store.state.firstSyncDone = false;
		expect(w.S.lastSeq).toBeGreaterThan(0);
		for (let i = 0; i < 6; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(w.fs.text("filler/5.md")).toBe("remote 5\n");
	});

	it("firstSyncDone not true still applies the delete rule: 11 remote deletes trip the guard", async () => {
		const w = await seeded({}, 100);
		w.store.state.firstSyncDone = false;
		for (let i = 0; i < 11; i++) w.server.removePath(OTHER, `filler/${i}.md`);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.plan.guard.reason).toBe("11 deletions planned (limit 10)");
		expect(w.fs.trashed.size).toBe(0);
	});
});

// ---------------------------------------------------------------- AC4

/**
 * Server and local hold the same 40 files; S knows only the first `known`, with lastSeq 0 and
 * firstSyncDone true, so the other 30 match by hash and plan no action.
 */
async function partlyKnown(known: number): Promise<World> {
	const w = await freshDownload(40);
	for (const [p, t] of Object.entries(fillers(40))) w.fs.put(p, t, LOCAL_MTIME);
	await w.engine().run();
	const keep = Object.keys(w.S.files).sort().slice(0, known);
	w.store.state = { lastSeq: 0, firstSyncDone: true, files: Object.fromEntries(keep.map((p) => [p, w.S.files[p]!])) };
	w.resetCalls();
	return w;
}

describe("the 25% rule counts max(1, files in S, local files not excluded) (AC4)", () => {
	it("local files above S size set the total: 20 of 40 files would change", async () => {
		const w = await seeded({}, 20);
		w.store.state.firstSyncDone = true;
		for (const [p, t] of Object.entries(fillers(20, "new"))) w.fs.put(p, t, LOCAL_MTIME);
		for (let i = 0; i < 5; i++) w.fs.put(`.obsidian/plugins/${i}.json`, "{}", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.plan.guard.reason).toBe("20 of 40 files would change (limit 25%)");
	});

	it("S above the local count sets the total: 8 of 20 files would change", async () => {
		const w = await seeded({}, 20);
		w.store.state.firstSyncDone = true;
		for (let i = 0; i < 8; i++) w.fs.remove(`filler/${i}.md`);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.plan.guard.reason).toBe("8 of 20 files would change (limit 25%)");
	});

	it("empty S and no local files: the total is 1", async () => {
		const w = new World();
		await w.server.pushText(OTHER, "old.md", "old\n", REMOTE_MTIME);
		w.server.removePath(OTHER, "old.md");
		w.store.state = { lastSeq: w.server.head(), files: {} };
		await w.server.pushText(OTHER, "new.md", "new\n", REMOTE_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.plan.guard.reason).toBe("1 of 1 files would change (limit 25%)");
	});

	it("8 changes with 10 files in S and 40 local files do not trip the guard", async () => {
		const w = await partlyKnown(10);
		const known = Object.keys(w.S.files);
		for (const p of known.slice(0, 8)) await w.server.pushText(OTHER, p, `edited ${p}\n`, REMOTE_MTIME + 1);
		const r = await w.engine().run();
		expect(r.plan.actions.filter((a) => a.kind !== "skip")).toHaveLength(8);
		expect(r.plan.guard.tripped).toBe(false);
		expect(r.stopped).toBe(false);
		expect(w.fs.text(known[0]!)).toBe(`edited ${known[0]}\n`);
	});

	it("11 changes with 12 files in S and 40 local files trip the guard: 11 of 40", async () => {
		const w = await partlyKnown(12);
		for (const p of Object.keys(w.S.files).slice(0, 11)) await w.server.pushText(OTHER, p, `edited ${p}\n`, REMOTE_MTIME + 1);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.plan.guard.reason).toBe("11 of 40 files would change (limit 25%)");
	});
});

// ---------------------------------------------------------------- AC5

describe("onProgress reports (0, total) and then each action (AC5)", () => {
	it("a full run reports (0, 5) through (5, 5); skips are not counted", async () => {
		const w = await seeded({}, 20);
		for (let i = 0; i < 3; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		for (let i = 3; i < 5; i++) w.fs.put(`filler/${i}.md`, `local ${i}\n`, LOCAL_MTIME);
		w.fs.put(".obsidian/app.json", "{}", LOCAL_MTIME);
		const calls: [number, number][] = [];
		const r = await w.engine().run({ onProgress: (done, total) => calls.push([done, total]) });
		expect(r.plan.actions.some((a) => a.kind === "skip")).toBe(true);
		expect(calls).toEqual([
			[0, 5],
			[1, 5],
			[2, 5],
			[3, 5],
			[4, 5],
			[5, 5],
		]);
		expect(r.aborted).toBe(false);
	});

	it("(0, total) is reported before the first action", async () => {
		const w = await seeded({}, 20);
		for (let i = 0; i < 3; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		const seen: { done: number; transfers: number }[] = [];
		await w.engine().run({ onProgress: (done) => seen.push({ done, transfers: w.transfers().length }) });
		expect(seen[0]).toEqual({ done: 0, transfers: 0 });
	});

	it("each progress call comes after its action has been applied", async () => {
		const w = await seeded({}, 20);
		for (let i = 0; i < 3; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		const seen: [number, number][] = [];
		await w.engine().run({ onProgress: (done) => seen.push([done, writes(w)]) });
		expect(seen).toEqual([
			[0, 0],
			[1, 1],
			[2, 2],
			[3, 3],
		]);
	});

	it("an action skipped because the file changed during the pass still counts", async () => {
		const w = await seeded({}, 20);
		for (let i = 0; i < 2; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		w.remote.during("blob", () => w.fs.put("filler/0.md", "typed during the pass\n", LOCAL_MTIME));
		const calls: [number, number][] = [];
		const r = await w.engine().run({ onProgress: (done, total) => calls.push([done, total]) });
		expect(r.skipped).toEqual(["filler/0.md"]);
		expect(calls).toEqual([
			[0, 2],
			[1, 2],
			[2, 2],
		]);
	});

	it("a run with no actions reports (0, 0) once", async () => {
		const w = await seeded({}, 20);
		const calls: [number, number][] = [];
		await w.engine().run({ onProgress: (done, total) => calls.push([done, total]) });
		expect(calls).toEqual([[0, 0]]);
	});
});

// ---------------------------------------------------------------- AC6

describe("shouldStop stops the run before the next action (AC6)", () => {
	async function fourEdits(): Promise<World> {
		const w = await seeded({}, 20);
		for (let i = 0; i < 4; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		w.resetCalls();
		return w;
	}

	it("stopping after 2 of 4 downloads: aborted, applied files in S, the rest untouched", async () => {
		const w = await fourEdits();
		const before = structuredClone(w.S);
		const r = await w.engine().run({ shouldStop: () => writes(w) >= 2 });
		expect(r.aborted).toBe(true);
		expect(r.applied).toBe(2);
		expect(writes(w)).toBe(2);
		expect(w.remote.calls.filter((c) => c.startsWith("blob "))).toHaveLength(2);
		for (const p of ["filler/0.md", "filler/1.md"]) {
			expect(w.fs.text(p)).toBe(`remote ${p.slice(7, 8)}\n`);
			expect(w.S.files[p]).toEqual(fileState(w.server.current(p)!));
		}
		for (const p of ["filler/2.md", "filler/3.md"]) {
			expect(w.fs.text(p)).toBe(`filler ${p.slice(7, 8)}\n`);
			expect(w.S.files[p]).toEqual(before.files[p]);
		}
		expect(w.S.lastSeq).toBe(before.lastSeq);
		expect(w.S.firstSyncDone).toBe(before.firstSyncDone);
	});

	it("shouldStop true from the start: no action runs and S does not move", async () => {
		const w = await fourEdits();
		const before = structuredClone(w.S);
		const r = await w.engine().run({ shouldStop: () => true });
		expect(r.aborted).toBe(true);
		expect(r.applied).toBe(0);
		expect(w.transfers()).toEqual([]);
		expect(w.S).toEqual(before);
	});

	it("progress stops at the last applied action", async () => {
		const w = await fourEdits();
		const calls: [number, number][] = [];
		await w.engine().run({ shouldStop: () => writes(w) >= 2, onProgress: (done, total) => calls.push([done, total]) });
		expect(calls).toEqual([
			[0, 4],
			[1, 4],
			[2, 4],
		]);
	});

	it("a first sync stopped part way keeps lastSeq 0 and leaves firstSyncDone unset", async () => {
		const w = freshUpload(10);
		const r = await w.engine().run({ shouldStop: () => pushes(w) >= 3 });
		expect(r.aborted).toBe(true);
		expect(pushes(w)).toBe(3);
		expect(Object.keys(w.S.files)).toHaveLength(3);
		expect(w.S.lastSeq).toBe(0);
		expect(w.S.firstSyncDone).not.toBe(true);
	});

	it("a run that is never told to stop is not aborted", async () => {
		const w = await fourEdits();
		const r = await w.engine().run({ shouldStop: () => false });
		expect(r.aborted).toBe(false);
		expect(r.applied).toBe(4);
		expect(w.S.lastSeq).toBe(w.server.head());
	});
});
