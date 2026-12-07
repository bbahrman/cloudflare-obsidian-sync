/**
 * Task 30 (docs/tasks/30-empty-overwrite.md) design B: an empty local file never replaces
 * non-empty server content. The plan restores the server version instead of pushing.
 */
import { describe, expect, it } from "vitest";
import type { Action, Plan } from "../src/engine/types.js";
import { bytes, fileState, sha256 } from "./fakes.js";
import { DEVICE, LOCAL_MTIME, OTHER, REMOTE_MTIME, World, seeded } from "./world.js";

/** The note wiped on 2026-12-07. */
const P = "Calendar/2026-12 December/2026-12-07 Monday.md";
const DAILY = "# Monday\n\n- [ ] plan the week\n";
const EMPTY_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function current(w: World, path: string) {
	const c = w.server.current(path);
	if (c === null) throw new Error(`not on server: ${path}`);
	return c;
}

function actionsFor(plan: Plan, path: string): Action[] {
	return plan.actions.filter((a) => a.path === path);
}

function pushes(w: World, path: string): string[] {
	return w.remote.calls.filter((c) => c === `push ${path}`);
}

function conflictCopies(w: World): string[] {
	return [...Object.keys(w.server.snapshot()), ...w.fs.files.keys()].filter((p) => p.includes(`(conflict ${DEVICE} `));
}

describe("an empty local file over a synced note is restored, not pushed (task 30 AC6)", () => {
	it("plan has restore with the state's hash, mtime and seq, and no push", async () => {
		const w = await seeded({ [P]: DAILY });
		const s = structuredClone(w.S.files[P]!);
		w.fs.put(P, "", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(actionsFor(plan, P)).toEqual([{ kind: "restore", path: P, hash: s.hash, mtime: s.mtime, seq: s.seq }]);
		expect(plan.guard.tripped).toBe(false);
	});

	it("run writes the server bytes back, reports the path in restored, and pushes nothing", async () => {
		const w = await seeded({ [P]: DAILY });
		const before = current(w, P);
		const log = w.server.log.length;
		w.fs.put(P, "", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(w.fs.text(P)).toBe(DAILY);
		expect(w.fs.files.get(P)!.mtime).toBe(before.mtime);
		expect(r.restored).toEqual([P]);
		expect(r.applied).toBe(1);
		expect(r.skipped).toEqual([]);
		expect(pushes(w, P)).toEqual([]);
		expect(w.server.log.length).toBe(log);
		expect(w.server.textOf(P)).toBe(DAILY);
		expect(w.S.files[P]).toEqual(fileState(before));
		expect(conflictCopies(w)).toEqual([]);
	});

	it("the restored blob is fetched from the server", async () => {
		const w = await seeded({ [P]: DAILY });
		const h = current(w, P).hash;
		w.fs.put(P, "", LOCAL_MTIME);
		await w.engine().run();
		expect(w.remote.calls).toContain(`blob ${h}`);
	});

	it("the next pass is quiet", async () => {
		const w = await seeded({ [P]: DAILY });
		w.fs.put(P, "", LOCAL_MTIME);
		await w.engine().run();
		expect(await w.quietPass()).toEqual([]);
	});

	it("a pass with no empty files reports restored as []", async () => {
		const w = await seeded({ [P]: DAILY });
		w.fs.put(P, "edited\n", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.restored).toEqual([]);
		expect(w.server.textOf(P)).toBe("edited\n");
	});
});

describe("restore uses the server's newer version when it changed (task 30 AC7)", () => {
	it("plan has restore with the remote change's hash, mtime and seq", async () => {
		const w = await seeded({ [P]: DAILY });
		await w.server.pushText(OTHER, P, "edited on the phone\n", REMOTE_MTIME);
		const h2 = current(w, P);
		w.fs.put(P, "", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(actionsFor(plan, P)).toEqual([{ kind: "restore", path: P, hash: h2.hash, mtime: h2.mtime, seq: h2.seq }]);
	});

	it("run writes H2's bytes, pushes nothing, makes no conflict copy, and S takes H2", async () => {
		const w = await seeded({ [P]: DAILY });
		await w.server.pushText(OTHER, P, "edited on the phone\n", REMOTE_MTIME);
		const h2 = current(w, P);
		w.fs.put(P, "", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(w.fs.text(P)).toBe("edited on the phone\n");
		expect(w.fs.files.get(P)!.mtime).toBe(REMOTE_MTIME);
		expect(r.restored).toEqual([P]);
		expect(r.conflicts).toEqual([]);
		expect(pushes(w, P)).toEqual([]);
		expect(w.server.textOf(P)).toBe("edited on the phone\n");
		expect(w.S.files[P]).toEqual(fileState(h2));
		expect(conflictCopies(w)).toEqual([]);
		expect(await w.quietPass()).toEqual([]);
	});
});

describe("an empty local file with no state over non-empty server content is restored (task 30 AC8)", () => {
	it("plan has restore for the remote change and no push", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, P, DAILY, REMOTE_MTIME);
		const c = current(w, P);
		w.fs.put(P, "", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(actionsFor(plan, P)).toEqual([{ kind: "restore", path: P, hash: c.hash, mtime: c.mtime, seq: c.seq }]);
	});

	it("run restores the server version with no push and no conflict copy", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, P, DAILY, REMOTE_MTIME);
		const c = current(w, P);
		w.fs.put(P, "", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(w.fs.text(P)).toBe(DAILY);
		expect(r.restored).toEqual([P]);
		expect(r.conflicts).toEqual([]);
		expect(r.copies).toEqual([]);
		expect(pushes(w, P)).toEqual([]);
		expect(conflictCopies(w)).toEqual([]);
		expect(w.S.files[P]).toEqual(fileState(c));
		expect(await w.quietPass()).toEqual([]);
	});
});

describe("an empty local file is still pushed when the server has nothing worth keeping (task 30 AC9)", () => {
	it("(a) the server has no entry for P: the empty file is pushed with base null", async () => {
		const w = await seeded({});
		w.fs.put(P, "", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(actionsFor(plan, P)).toEqual([{ kind: "push", path: P, base: null }]);
		const r = await w.engine().run();
		expect(r.restored).toEqual([]);
		expect(w.server.textOf(P)).toBe("");
		expect(current(w, P).size).toBe(0);
		expect(w.S.files[P]!.hash).toBe(EMPTY_HASH);
		expect(await w.quietPass()).toEqual([]);
	});

	it("(b) the server's P is empty and the device last saw it non-empty: nothing is restored and P stays empty", async () => {
		const w = await seeded({ [P]: DAILY });
		await w.server.pushText(OTHER, P, "", REMOTE_MTIME);
		w.fs.put(P, "", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(actionsFor(plan, P).filter((a) => a.kind === "restore")).toEqual([]);
		const r = await w.engine().run();
		expect(r.restored).toEqual([]);
		expect(w.fs.text(P)).toBe("");
		expect(w.server.textOf(P)).toBe("");
		expect(w.S.files[P]!.hash).toBe(EMPTY_HASH);
		expect(conflictCopies(w)).toEqual([]);
		expect(await w.quietPass()).toEqual([]);
	});

	it("(b) the server's P is empty and there is no state: nothing is restored and P stays empty", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, P, "", REMOTE_MTIME);
		w.fs.put(P, "", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.restored).toEqual([]);
		expect(w.fs.text(P)).toBe("");
		expect(w.server.textOf(P)).toBe("");
		expect(conflictCopies(w)).toEqual([]);
	});

	it("(c) the state for P has size 0 and the server is unchanged: nothing is restored", async () => {
		const w = await seeded({ [P]: "" });
		expect(w.S.files[P]!.size).toBe(0);
		w.fs.put(P, "", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(actionsFor(plan, P).filter((a) => a.kind === "restore")).toEqual([]);
		const r = await w.engine().run();
		expect(r.restored).toEqual([]);
		expect(w.fs.text(P)).toBe("");
		expect(w.server.textOf(P)).toBe("");
	});

	it("the server deleted P and the local copy was emptied: the empty file is pushed", async () => {
		const w = await seeded({ [P]: DAILY });
		w.server.removePath(OTHER, P);
		w.fs.put(P, "", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(actionsFor(plan, P).map((a) => a.kind)).toEqual(["push"]);
		const r = await w.engine().run();
		expect(r.restored).toEqual([]);
		expect(w.server.textOf(P)).toBe("");
		expect(w.fs.text(P)).toBe("");
	});

	it("a non-empty local edit over a non-empty server version is pushed as before", async () => {
		const w = await seeded({ [P]: DAILY });
		w.fs.put(P, "x", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(actionsFor(plan, P)).toEqual([{ kind: "push", path: P, base: w.S.files[P]!.hash }]);
	});
});

describe("restore does not overwrite a file that is no longer empty (task 30 AC10)", () => {
	it("an edit made while the blob downloads is kept, the path is skipped, and S is unchanged", async () => {
		const w = await seeded({ [P]: DAILY });
		const before = structuredClone(w.S.files[P]);
		w.fs.put(P, "", LOCAL_MTIME);
		w.remote.during(`blob ${current(w, P).hash}`, () => w.fs.put(P, "typed meanwhile\n", LOCAL_MTIME + 1));
		const r = await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(w.fs.text(P)).toBe("typed meanwhile\n");
		expect(r.skipped).toEqual([P]);
		expect(r.restored).toEqual([]);
		expect(r.applied).toBe(0);
		expect(w.S.files[P]).toEqual(before);
		expect(pushes(w, P)).toEqual([]);
	});

	it("the edit is pushed on the next pass", async () => {
		const w = await seeded({ [P]: DAILY });
		w.fs.put(P, "", LOCAL_MTIME);
		w.remote.during(`blob ${current(w, P).hash}`, () => w.fs.put(P, "typed meanwhile\n", LOCAL_MTIME + 1));
		await w.engine().run();
		await w.engine().run();
		expect(w.server.textOf(P)).toBe("typed meanwhile\n");
		expect(await w.quietPass()).toEqual([]);
	});

	it("a file deleted while the blob downloads is not re-created", async () => {
		const w = await seeded({ [P]: DAILY });
		const before = structuredClone(w.S.files[P]);
		w.fs.put(P, "", LOCAL_MTIME);
		w.remote.during(`blob ${current(w, P).hash}`, () => w.fs.remove(P));
		const r = await w.engine().run();
		expect(w.fs.files.has(P)).toBe(false);
		expect(r.skipped).toEqual([P]);
		expect(r.restored).toEqual([]);
		expect(w.S.files[P]).toEqual(before);
	});
});

describe("restore and the guard (task 30 design B)", () => {
	it("restores are not destructive: 11 restores among 100 files do not trip the guard", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 11; i++) files[`daily/${i}.md`] = `day ${i}\n`;
		const w = await seeded(files, 89);
		for (let i = 0; i < 11; i++) w.fs.put(`daily/${i}.md`, "", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(r.restored.slice().sort()).toEqual(Object.keys(files).sort());
		for (let i = 0; i < 11; i++) expect(w.fs.text(`daily/${i}.md`)).toBe(`day ${i}\n`);
	});

	it("restores count as changes: 6 restores of 20 files trip the guard and nothing is written", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 6; i++) files[`daily/${i}.md`] = `day ${i}\n`;
		const w = await seeded(files, 14);
		for (let i = 0; i < 6; i++) w.fs.put(`daily/${i}.md`, "", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.restored).toEqual([]);
		expect(w.fs.calls.filter((c) => c.startsWith("write "))).toEqual([]);
		expect(w.remote.calls.filter((c) => c.startsWith("push "))).toEqual([]);
	});
});

describe("restore checks the blob's hash (task 30 design B)", () => {
	it("a blob whose bytes do not match the hash is not written", async () => {
		const w = await seeded({ [P]: DAILY });
		const h = current(w, P).hash!;
		w.server.blobs.set(h, bytes("tampered\n"));
		w.fs.put(P, "", LOCAL_MTIME);
		await expect(w.engine().run()).rejects.toThrow();
		expect(w.fs.text(P)).toBe("");
		expect(await sha256(w.fs.files.get(P)!.bytes)).toBe(EMPTY_HASH);
	});
});
