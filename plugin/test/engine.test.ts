import { describe, expect, it } from "vitest";
import { MAX_BODY } from "../../shared/protocol.js";
import { EXCLUDED_NAMES, EXCLUDED_PREFIXES } from "../src/engine/engine.js";
import type { Action } from "../src/engine/types.js";
import { Crash, Faults, fileState, sha256, bytes } from "./fakes.js";
import { DEVICE, LOCAL_MTIME, OTHER, REMOTE_MTIME, SEED_MTIME, World, fillers, seeded } from "./world.js";

const NOTE = "note.md";
const BASE = "a\nb\nc\n";

function current(w: World, path: string) {
	const c = w.server.current(path);
	if (c === null) throw new Error(`not on server: ${path}`);
	return c;
}

function copiesOf(w: World, stem: string): string[] {
	return Object.keys(w.server.snapshot()).filter((p) => p.startsWith(`${stem} (conflict ${DEVICE} `));
}

describe("Sync outcome table (AC1)", () => {
	it("row 1: unchanged on both sides does nothing", async () => {
		const w = await seeded({ [NOTE]: BASE });
		const before = structuredClone(w.S.files[NOTE]);
		await w.engine().run();
		expect(w.transfers()).toEqual([]);
		expect(w.fs.text(NOTE)).toBe(BASE);
		expect(w.server.textOf(NOTE)).toBe(BASE);
		expect(w.S.files[NOTE]).toEqual(before);
	});

	it("row 2: a remote edit is downloaded and written with the remote mtime", async () => {
		const w = await seeded({ [NOTE]: BASE });
		await w.server.pushText(OTHER, NOTE, "remote\n", REMOTE_MTIME);
		await w.engine().run();
		expect(w.fs.text(NOTE)).toBe("remote\n");
		expect(w.fs.files.get(NOTE)!.mtime).toBe(REMOTE_MTIME);
		expect(w.server.textOf(NOTE)).toBe("remote\n");
		expect(w.S.files[NOTE]).toEqual(fileState(current(w, NOTE)));
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 3: a remote delete moves the local file to the trash", async () => {
		const w = await seeded({ [NOTE]: BASE });
		w.server.removePath(OTHER, NOTE);
		await w.engine().run();
		expect(w.fs.files.has(NOTE)).toBe(false);
		expect(w.fs.trashed.has(NOTE)).toBe(true);
		expect(w.server.current(NOTE)).toBeNull();
		expect(w.S.files[NOTE]).toBeUndefined();
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 4: a local edit is pushed and S takes the returned change", async () => {
		const w = await seeded({ [NOTE]: BASE });
		w.fs.put(NOTE, "local\n", LOCAL_MTIME);
		await w.engine().run();
		const c = current(w, NOTE);
		expect(w.server.textOf(NOTE)).toBe("local\n");
		expect(c.device).toBe(DEVICE);
		expect(c.mtime).toBe(LOCAL_MTIME);
		expect(w.fs.text(NOTE)).toBe("local\n");
		expect(w.S.files[NOTE]).toEqual(fileState(c));
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 5, merged: edits on both sides that do not overlap end merged on both sides", async () => {
		const w = await seeded({ [NOTE]: BASE });
		await w.server.pushText(OTHER, NOTE, "A\nb\nc\n", REMOTE_MTIME);
		w.fs.put(NOTE, "a\nb\nC\n", LOCAL_MTIME);
		const r = await w.engine().run();
		const c = current(w, NOTE);
		expect(w.server.textOf(NOTE)).toBe("A\nb\nC\n");
		expect(w.fs.text(NOTE)).toBe("A\nb\nC\n");
		expect(w.fs.files.get(NOTE)!.mtime).toBe(c.mtime);
		expect(w.S.files[NOTE]).toEqual(fileState(c));
		expect(r.merged).toContain(NOTE);
		expect(copiesOf(w, "note")).toEqual([]);
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 5, conflict: overlapping edits keep the server version at the path and the local version in the copy", async () => {
		const w = await seeded({ [NOTE]: BASE });
		await w.server.pushText(OTHER, NOTE, "a\nX\nc\n", REMOTE_MTIME);
		w.fs.put(NOTE, "a\nY\nc\n", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.conflicts).toHaveLength(1);
		const copies = copiesOf(w, "note");
		expect(copies).toHaveLength(1);
		const copy = copies[0]!;
		expect(w.server.textOf(NOTE)).toBe("a\nX\nc\n");
		expect(w.server.textOf(copy)).toBe("a\nY\nc\n");
		expect(w.fs.text(NOTE)).toBe("a\nX\nc\n");
		expect(w.fs.text(copy)).toBe("a\nY\nc\n");
		expect(w.S.files[NOTE]).toEqual(fileState(current(w, NOTE)));
		// The copy arrives as a remote create on the next pass; its content is already local, so nothing moves.
		w.resetCalls();
		await w.engine().run();
		expect(w.transfers()).toEqual([]);
		expect(w.S.files[copy]).toEqual(expect.objectContaining({ hash: current(w, copy).hash, seq: current(w, copy).seq }));
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 6: a local edit wins over a remote delete", async () => {
		const w = await seeded({ [NOTE]: BASE });
		w.server.removePath(OTHER, NOTE);
		w.fs.put(NOTE, "local\n", LOCAL_MTIME);
		await w.engine().run();
		expect(w.server.textOf(NOTE)).toBe("local\n");
		expect(w.fs.text(NOTE)).toBe("local\n");
		expect(w.fs.trashed.has(NOTE)).toBe(false);
		expect(w.S.files[NOTE]).toEqual(fileState(current(w, NOTE)));
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 7: a local delete removes the file on the server", async () => {
		const w = await seeded({ [NOTE]: BASE });
		w.fs.remove(NOTE);
		await w.engine().run();
		expect(w.server.current(NOTE)).toBeNull();
		expect(w.server.latest(NOTE)!.kind).toBe("delete");
		expect(w.fs.files.has(NOTE)).toBe(false);
		expect(w.S.files[NOTE]).toBeUndefined();
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 8: a remote edit wins over a local delete and is downloaded", async () => {
		const w = await seeded({ [NOTE]: BASE });
		w.fs.remove(NOTE);
		await w.server.pushText(OTHER, NOTE, "remote\n", REMOTE_MTIME);
		await w.engine().run();
		expect(w.server.textOf(NOTE)).toBe("remote\n");
		expect(w.fs.text(NOTE)).toBe("remote\n");
		expect(w.fs.files.get(NOTE)!.mtime).toBe(REMOTE_MTIME);
		expect(w.S.files[NOTE]).toEqual(fileState(current(w, NOTE)));
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 9: deleted on both sides removes the path from S", async () => {
		const w = await seeded({ [NOTE]: BASE });
		w.fs.remove(NOTE);
		w.server.removePath(OTHER, NOTE);
		const deletes = w.server.log.filter((c) => c.kind === "delete").length;
		await w.engine().run();
		expect(w.server.current(NOTE)).toBeNull();
		expect(w.server.log.filter((c) => c.kind === "delete").length).toBe(deletes);
		expect(w.fs.files.has(NOTE)).toBe(false);
		expect(w.S.files[NOTE]).toBeUndefined();
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 10: a local create is pushed", async () => {
		const w = await seeded({});
		w.fs.put("new.md", "fresh\n", LOCAL_MTIME);
		await w.engine().run();
		expect(w.server.textOf("new.md")).toBe("fresh\n");
		expect(current(w, "new.md").mtime).toBe(LOCAL_MTIME);
		expect(w.S.files["new.md"]).toEqual(fileState(current(w, "new.md")));
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 11: a remote create is downloaded with its mtime, creating parent folders", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, "deep/er/new.md", "theirs\n", REMOTE_MTIME);
		await w.engine().run();
		expect(w.fs.text("deep/er/new.md")).toBe("theirs\n");
		expect(w.fs.files.get("deep/er/new.md")!.mtime).toBe(REMOTE_MTIME);
		expect(w.S.files["deep/er/new.md"]).toEqual(fileState(current(w, "deep/er/new.md")));
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 12, same: created on both sides with the same bytes ends as one file", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, "new.md", "same\n", REMOTE_MTIME);
		w.fs.put("new.md", "same\n", LOCAL_MTIME);
		await w.engine().run();
		expect(w.fs.text("new.md")).toBe("same\n");
		expect(w.server.textOf("new.md")).toBe("same\n");
		expect(copiesOf(w, "new")).toEqual([]);
		expect(w.S.files["new.md"]).toEqual(expect.objectContaining({ hash: current(w, "new.md").hash, seq: current(w, "new.md").seq }));
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 12, conflict: created on both sides with different bytes keeps both", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, "new.md", "theirs\n", REMOTE_MTIME);
		w.fs.put("new.md", "mine\n", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.conflicts).toHaveLength(1);
		const copies = copiesOf(w, "new");
		expect(copies).toHaveLength(1);
		expect(w.server.textOf("new.md")).toBe("theirs\n");
		expect(w.server.textOf(copies[0]!)).toBe("mine\n");
		expect(w.fs.text("new.md")).toBe("theirs\n");
		expect(w.fs.text(copies[0]!)).toBe("mine\n");
		await w.engine().run();
		expect(w.S.files["new.md"]).toEqual(fileState(current(w, "new.md")));
		expect(w.S.files[copies[0]!]).toEqual(expect.objectContaining({ hash: current(w, copies[0]!).hash }));
		expect(await w.quietPass()).toEqual([]);
	});

	it("all rows in one pass give the same result as each row alone", async () => {
		const w = await mixed();
		await w.engine().run();
		expectMixedOutcome(w);
		expect(await w.quietPass()).toEqual([]);
	});
});

describe("plan() lists the action each row requires and writes nothing", () => {
	// Rows 9 and 12-same are left out: pass-order step 3 (remote hash equals local hash) may settle them without an action.
	it("gives download, trash, push and delete actions with the fields from S and the remote entry", async () => {
		const w = await mixed();
		const s = structuredClone(w.S);
		const log = w.server.log.length;
		const plan = await w.engine().plan();
		const byPath = new Map<string, Action[]>();
		for (const a of plan.actions) byPath.set(a.path, [...(byPath.get(a.path) ?? []), a]);
		const r2 = current(w, "r2.md");
		const n11 = current(w, "n11.md");
		expect(byPath.get("r2.md")).toEqual([{ kind: "download", path: "r2.md", hash: r2.hash, mtime: r2.mtime, seq: r2.seq }]);
		expect(byPath.get("r3.md")).toEqual([{ kind: "trash", path: "r3.md" }]);
		expect(byPath.get("r4.md")).toEqual([{ kind: "push", path: "r4.md", base: s.files["r4.md"]!.hash }]);
		expect(byPath.get("r5.md")).toEqual([{ kind: "push", path: "r5.md", base: s.files["r5.md"]!.hash }]);
		expect(byPath.get("r6.md")).toEqual([{ kind: "push", path: "r6.md", base: s.files["r6.md"]!.hash }]);
		expect(byPath.get("r7.md")).toEqual([{ kind: "delete", path: "r7.md", base: s.files["r7.md"]!.hash }]);
		expect(byPath.get("r8.md")).toEqual([{ kind: "delete", path: "r8.md", base: s.files["r8.md"]!.hash }]);
		expect(byPath.get("n10.md")).toEqual([{ kind: "push", path: "n10.md", base: null }]);
		expect(byPath.get("n11.md")).toEqual([{ kind: "download", path: "n11.md", hash: n11.hash, mtime: n11.mtime, seq: n11.seq }]);
		expect(byPath.get("r1.md")).toBeUndefined();
		expect(plan.head).toBe(w.server.head());
		expect(plan.guard.tripped).toBe(false);
		// Reads only.
		expect(w.fs.calls.filter((c) => c.startsWith("write ") || c.startsWith("trash "))).toEqual([]);
		expect(w.remote.calls.filter((c) => c.startsWith("push ") || c.startsWith("delete "))).toEqual([]);
		expect(w.store.calls).not.toContain("save");
		expect(w.server.log.length).toBe(log);
		expect(w.S).toEqual(s);
	});

	it("lists nothing for a remote entry whose hash equals the local file", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, "same.md", "x\n", REMOTE_MTIME);
		w.fs.put("same.md", "x\n", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(plan.actions.filter((a) => a.path === "same.md")).toEqual([]);
	});
});

describe("change detection and pass order", () => {
	it("a file whose mtime changed but whose content did not is not pushed, and S takes the new mtime", async () => {
		const w = await seeded({ [NOTE]: BASE });
		w.fs.put(NOTE, BASE, LOCAL_MTIME);
		await w.engine().run();
		expect(w.remote.calls.filter((c) => c.startsWith("push "))).toEqual([]);
		expect(w.S.files[NOTE]!.mtime).toBe(LOCAL_MTIME);
		expect(w.S.files[NOTE]!.hash).toBe(await sha256(bytes(BASE)));
	});

	it("a file whose size and mtime equal S is treated as unchanged without reading it", async () => {
		const w = await seeded({ [NOTE]: BASE });
		w.fs.put(NOTE, "x\ny\nz\n", SEED_MTIME); // same size and mtime, different bytes
		await w.engine().run();
		expect(w.fs.calls).not.toContain(`read ${NOTE}`);
		expect(w.remote.calls.filter((c) => c.startsWith("push "))).toEqual([]);
	});

	it("reads every page of changes and sets lastSeq to the head of the pass", async () => {
		const w = new World();
		for (let i = 0; i < 1005; i++) await w.server.pushText(OTHER, `bulk/${i}.md`, `n${i}\n`, REMOTE_MTIME);
		const head = w.server.head();
		await w.engine().run();
		expect(Object.keys(w.S.files)).toHaveLength(1005);
		expect(w.fs.text("bulk/1004.md")).toBe("n1004\n");
		expect(w.S.lastSeq).toBe(head);
	});

	it("lastSeq becomes the head read at the start of the pass, not the head after its own pushes", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, "r.md", "r\n", REMOTE_MTIME);
		const head = w.server.head();
		w.fs.put("l.md", "l\n", LOCAL_MTIME);
		await w.engine().run();
		expect(w.server.head()).toBeGreaterThan(head);
		expect(w.S.lastSeq).toBe(head);
	});
});

// ---------------------------------------------------------------- AC2

/** One file per row (r1–r9, n10–n12) plus 40 fillers, mutated as each row describes. 11 actions. */
async function mixed(): Promise<World> {
	const w = await seeded(
		{
			"r1.md": "r1\n",
			"r2.md": "r2\n",
			"r3.md": "r3\n",
			"r4.md": "r4\n",
			"r5.md": BASE,
			"r6.md": "r6\n",
			"r7.md": "r7\n",
			"r8.md": "r8\n",
			"r9.md": "r9\n",
		},
		40,
	);
	await w.server.pushText(OTHER, "r2.md", "r2 remote\n", REMOTE_MTIME);
	w.server.removePath(OTHER, "r3.md");
	w.fs.put("r4.md", "r4 local\n", LOCAL_MTIME);
	await w.server.pushText(OTHER, "r5.md", "A\nb\nc\n", REMOTE_MTIME);
	w.fs.put("r5.md", "a\nb\nC\n", LOCAL_MTIME);
	w.server.removePath(OTHER, "r6.md");
	w.fs.put("r6.md", "r6 local\n", LOCAL_MTIME);
	w.fs.remove("r7.md");
	w.fs.remove("r8.md");
	await w.server.pushText(OTHER, "r8.md", "r8 remote\n", REMOTE_MTIME);
	w.fs.remove("r9.md");
	w.server.removePath(OTHER, "r9.md");
	w.fs.put("n10.md", "n10 local\n", LOCAL_MTIME);
	await w.server.pushText(OTHER, "n11.md", "n11 remote\n", REMOTE_MTIME);
	await w.server.pushText(OTHER, "n12.md", "n12\n", REMOTE_MTIME);
	w.fs.put("n12.md", "n12\n", LOCAL_MTIME);
	w.resetCalls();
	return w;
}

function expectMixedOutcome(w: World): void {
	const expected: Record<string, string | undefined> = {
		"r1.md": "r1\n",
		"r2.md": "r2 remote\n",
		"r3.md": undefined,
		"r4.md": "r4 local\n",
		"r5.md": "A\nb\nC\n",
		"r6.md": "r6 local\n",
		"r7.md": undefined,
		"r8.md": "r8 remote\n",
		"r9.md": undefined,
		"n10.md": "n10 local\n",
		"n11.md": "n11 remote\n",
		"n12.md": "n12\n",
	};
	for (const [p, t] of Object.entries(expected)) {
		expect(w.fs.text(p), `local ${p}`).toBe(t);
		expect(w.server.textOf(p), `server ${p}`).toBe(t);
		if (t === undefined) expect(w.S.files[p], `S ${p}`).toBeUndefined();
		else expect(w.S.files[p]?.hash, `S ${p}`).toBe(w.server.current(p)!.hash);
	}
}

interface Snapshot {
	local: Record<string, string>;
	server: Record<string, string>;
	state: Record<string, string>;
}

function snap(w: World): Snapshot {
	return { local: w.local(), server: w.server.snapshot(), state: w.stateHashes() };
}

async function countCalls(): Promise<number> {
	const w = await mixed();
	const f = new Faults();
	await w.engine(f).run();
	return f.count;
}

describe("an interrupted pass converges when re-run (AC2)", () => {
	for (const mode of ["before", "after"] as const) {
		it(`a crash ${mode} any engine call, then a re-run, gives the same files as an uninterrupted pass`, async () => {
			const clean = await mixed();
			await clean.engine().run();
			const want = snap(clean);
			const n = await countCalls();
			expect(n).toBeGreaterThan(0);
			for (let k = 1; k <= n; k++) {
				const w = await mixed();
				await w
					.engine(new Faults(k, mode))
					.run()
					.catch((e: unknown) => {
						if (!(e instanceof Crash)) throw e;
					});
				await w.engine().run();
				expect(snap(w), `crash ${mode} call ${k} of ${n}`).toEqual(want);
				expect(await w.quietPass(), `crash ${mode} call ${k}: a further pass is quiet`).toEqual([]);
			}
		});
	}

	it("a crash leaves lastSeq unchanged unless every step had finished", async () => {
		const clean = await mixed();
		await clean.engine().run();
		const want = snap(clean);
		const n = await countCalls();
		for (const mode of ["before", "after"] as const) {
			for (let k = 1; k <= n; k++) {
				const w = await mixed();
				const lastSeq = w.S.lastSeq;
				const crashed = await w
					.engine(new Faults(k, mode))
					.run()
					.then(
						() => false,
						(e: unknown) => {
							if (!(e instanceof Crash)) throw e;
							return true;
						},
					);
				if (crashed && w.S.lastSeq !== lastSeq) expect(snap(w), `crash ${mode} call ${k}: lastSeq moved before the pass finished`).toEqual(want);
			}
		}
	});

	it("S is saved after each file: a crash keeps the state of files already applied", async () => {
		const setup = async (): Promise<World> => {
			const w = await seeded({}, 20);
			for (let i = 0; i < 3; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
			w.resetCalls();
			return w;
		};
		const probe = await setup();
		const f = new Faults();
		await probe.engine(f).run();
		const writes = f.names.flatMap((name, i) => (name === "write" ? [i + 1] : []));
		expect(writes).toHaveLength(3);
		const w = await setup();
		await w
			.engine(new Faults(writes[1]!, "before"))
			.run()
			.catch((e: unknown) => {
				if (!(e instanceof Crash)) throw e;
			});
		const done = [0, 1, 2].map((i) => `filler/${i}.md`).filter((p) => w.fs.text(p)!.startsWith("remote"));
		expect(done).toHaveLength(1);
		expect(w.S.files[done[0]!]).toEqual(fileState(current(w, done[0]!)));
	});

	it("a crash during a conflicting push loses neither version", async () => {
		const setup = async (): Promise<World> => {
			const w = await seeded({ [NOTE]: BASE });
			await w.server.pushText(OTHER, NOTE, "a\nX\nc\n", REMOTE_MTIME);
			w.fs.put(NOTE, "a\nY\nc\n", LOCAL_MTIME);
			w.resetCalls();
			return w;
		};
		const probe = await setup();
		const f = new Faults();
		await probe.engine(f).run();
		for (const mode of ["before", "after"] as const) {
			for (let k = 1; k <= f.count; k++) {
				const w = await setup();
				await w
					.engine(new Faults(k, mode))
					.run()
					.catch((e: unknown) => {
						if (!(e instanceof Crash)) throw e;
					});
				await w.engine().run();
				await w.engine().run();
				const local = Object.values(w.local());
				const server = Object.values(w.server.snapshot());
				expect(w.fs.text(NOTE), `crash ${mode} call ${k}`).toBe("a\nX\nc\n");
				expect(local, `crash ${mode} call ${k}`).toContain("a\nY\nc\n");
				expect(server, `crash ${mode} call ${k}`).toContain("a\nY\nc\n");
			}
		}
	});
});

// ---------------------------------------------------------------- AC3

describe("connecting a vault that already matches the server (AC3)", () => {
	it("uploads and downloads no content and fills S from the server", async () => {
		const w = new World();
		const files = fillers(30, "notes");
		for (const [p, t] of Object.entries(files)) await w.server.pushText(OTHER, p, t, REMOTE_MTIME);
		for (const [p, t] of Object.entries(files)) w.fs.put(p, t, 7_777); // local copies have their own mtimes
		const head = w.server.head();
		const r = await w.engine().run();
		expect(r.stopped).toBe(false);
		expect(w.remote.calls.filter((c) => c.startsWith("push ") || c.startsWith("blob ") || c.startsWith("delete "))).toEqual([]);
		expect(w.fs.calls.filter((c) => c.startsWith("write ") || c.startsWith("trash "))).toEqual([]);
		for (const p of Object.keys(files)) {
			const c = current(w, p);
			expect(w.S.files[p], p).toEqual(expect.objectContaining({ hash: c.hash, size: c.size, seq: c.seq }));
		}
		expect(w.S.lastSeq).toBe(head);
		expect(await w.quietPass()).toEqual([]);
	});
});

// ---------------------------------------------------------------- AC4

describe("the guard stops large passes and reports a plan (AC4)", () => {
	it("11 remote deletes trip the guard: nothing is trashed and S is unchanged", async () => {
		const w = await seeded({}, 100);
		for (let i = 0; i < 11; i++) w.server.removePath(OTHER, `filler/${i}.md`);
		const s = structuredClone(w.S);
		const r = await w.engine().run();
		expect(r.stopped).toBe(true);
		expect(r.applied).toBe(0);
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.plan.guard.reason).toEqual(expect.any(String));
		expect(r.plan.actions.filter((a) => a.kind === "trash")).toHaveLength(11);
		expect(w.fs.trashed.size).toBe(0);
		expect(w.S).toEqual(s);
	});

	it("run({ force: true }) applies a plan the guard stopped", async () => {
		const w = await seeded({}, 100);
		for (let i = 0; i < 11; i++) w.server.removePath(OTHER, `filler/${i}.md`);
		const r = await w.engine().run({ force: true });
		expect(r.stopped).toBe(false);
		expect(w.fs.trashed.size).toBe(11);
		expect(Object.keys(w.S.files)).toHaveLength(89);
	});

	it("11 local deletes trip the guard: nothing is deleted on the server", async () => {
		const w = await seeded({}, 100);
		for (let i = 0; i < 11; i++) w.fs.remove(`filler/${i}.md`);
		const r = await w.engine().run();
		expect(r.stopped).toBe(true);
		expect(r.plan.guard.tripped).toBe(true);
		expect(w.remote.calls.filter((c) => c.startsWith("delete "))).toEqual([]);
		expect(Object.keys(w.server.snapshot())).toHaveLength(100);
	});

	it("10 deletes out of 100 files do not trip the guard", async () => {
		const w = await seeded({}, 100);
		for (let i = 0; i < 5; i++) w.server.removePath(OTHER, `filler/${i}.md`);
		for (let i = 5; i < 10; i++) w.fs.remove(`filler/${i}.md`);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(r.stopped).toBe(false);
		expect(Object.keys(w.server.snapshot())).toHaveLength(90);
		expect(w.fs.trashed.size).toBe(5);
	});

	it("changing 6 of 20 files (over 25%) trips the guard, counting downloads and pushes", async () => {
		const w = await seeded({}, 20);
		for (let i = 0; i < 3; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
		for (let i = 3; i < 6; i++) w.fs.put(`filler/${i}.md`, `local ${i}\n`, LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.stopped).toBe(true);
		expect(r.plan.guard.tripped).toBe(true);
		expect(w.transfers()).toEqual([]);
		expect(w.fs.text("filler/0.md")).toBe("filler 0\n");
		expect(w.server.textOf("filler/3.md")).toBe("filler 3\n");
	});

	it("changing 5 of 20 files (exactly 25%) does not trip the guard", async () => {
		const w = await seeded({}, 20);
		for (let i = 0; i < 5; i++) w.fs.put(`filler/${i}.md`, `local ${i}\n`, LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(w.server.textOf("filler/4.md")).toBe("local 4\n");
	});

	it("skip actions do not count toward the guard", async () => {
		const w = await seeded({}, 20);
		for (let i = 0; i < 12; i++) w.fs.put(`.obsidian/plugins/${i}.json`, "{}", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(plan.guard.tripped).toBe(false);
	});

	it("a first sync is exempt from the 25% rule: 30 remote files download", async () => {
		const w = new World();
		for (const [p, t] of Object.entries(fillers(30))) await w.server.pushText(OTHER, p, t, REMOTE_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(Object.keys(w.local())).toHaveLength(30);
	});

	it("a first sync is exempt from the 25% rule: 30 local files upload", async () => {
		const w = new World();
		for (const [p, t] of Object.entries(fillers(30))) w.fs.put(p, t, LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(false);
		expect(Object.keys(w.server.snapshot())).toHaveLength(30);
	});

	it("with S empty but lastSeq above 0 the 25% rule applies against max(1, 0)", async () => {
		const w = new World();
		await w.server.pushText(OTHER, "old.md", "old\n", REMOTE_MTIME);
		w.server.removePath(OTHER, "old.md");
		w.store.state = { lastSeq: w.server.head(), files: {} };
		await w.server.pushText(OTHER, "new.md", "new\n", REMOTE_MTIME);
		const r = await w.engine().run();
		expect(r.plan.guard.tripped).toBe(true);
		expect(r.stopped).toBe(true);
		expect(w.fs.files.has("new.md")).toBe(false);
	});
});

// ---------------------------------------------------------------- AC5

describe("large files and excluded paths are never sent or deleted (AC5)", () => {
	it("the exclusion lists are as designed", () => {
		expect(EXCLUDED_PREFIXES).toEqual([".obsidian/", ".git/", ".trash/"]);
		expect(EXCLUDED_NAMES).toEqual([".DS_Store"]);
	});

	it("a local file over MAX_BODY is a too-large skip and is not pushed", async () => {
		const w = await seeded({});
		w.fs.put("big.pdf", new Uint8Array(MAX_BODY + 1), LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(plan.actions).toContainEqual({ kind: "skip", path: "big.pdf", reason: "too-large" });
		expect(plan.actions.filter((a) => a.path === "big.pdf" && a.kind !== "skip")).toEqual([]);
		await w.engine().run();
		expect(w.remote.calls).not.toContain("push big.pdf");
		expect(w.server.current("big.pdf")).toBeNull();
	});

	it("a synced file that grew over MAX_BODY is not trashed when the server deletes it", async () => {
		const w = await seeded({ "doc.pdf": "small" });
		w.fs.put("doc.pdf", new Uint8Array(MAX_BODY + 1), LOCAL_MTIME);
		w.server.removePath(OTHER, "doc.pdf");
		await w.engine().run();
		expect(w.fs.trashed.has("doc.pdf")).toBe(false);
		expect(w.fs.files.get("doc.pdf")!.bytes.byteLength).toBe(MAX_BODY + 1);
		expect(w.remote.calls).not.toContain("push doc.pdf");
	});

	it("a synced file that grew over MAX_BODY is not overwritten by a remote edit", async () => {
		const w = await seeded({ "doc.pdf": "small" });
		w.fs.put("doc.pdf", new Uint8Array(MAX_BODY + 1), LOCAL_MTIME);
		await w.server.pushText(OTHER, "doc.pdf", "remote", REMOTE_MTIME);
		await w.engine().run();
		expect(w.fs.files.get("doc.pdf")!.bytes.byteLength).toBe(MAX_BODY + 1);
		expect(w.fs.calls).not.toContain("write doc.pdf");
		expect(w.remote.calls).not.toContain("push doc.pdf");
	});

	it.each([".obsidian/app.json", ".git/HEAD", ".trash/old.md", ".DS_Store", "sub/.DS_Store"])("local %s is an excluded skip and is never pushed", async (path) => {
		const w = await seeded({});
		w.fs.put(path, "local", LOCAL_MTIME);
		const plan = await w.engine().plan();
		expect(plan.actions).toContainEqual({ kind: "skip", path, reason: "excluded" });
		await w.engine().run();
		expect(w.remote.calls).not.toContain(`push ${path}`);
		expect(w.server.current(path)).toBeNull();
		expect(w.S.files[path]).toBeUndefined();
	});

	it("a remote create at an excluded path is not downloaded", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, ".obsidian/workspace.json", "{}", REMOTE_MTIME);
		await w.engine().run();
		expect(w.fs.files.has(".obsidian/workspace.json")).toBe(false);
		expect(w.fs.calls).not.toContain("write .obsidian/workspace.json");
	});

	it("a remote edit at an excluded path does not overwrite the local file", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, ".obsidian/app.json", '{"a":1}', REMOTE_MTIME);
		w.fs.put(".obsidian/app.json", '{"local":true}', LOCAL_MTIME);
		await w.engine().run();
		await w.server.pushText(OTHER, ".obsidian/app.json", '{"a":2}', REMOTE_MTIME);
		await w.engine().run();
		expect(w.fs.text(".obsidian/app.json")).toBe('{"local":true}');
	});

	it("a remote delete at an excluded path does not trash the local file", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, ".obsidian/app.json", "{}", REMOTE_MTIME);
		w.fs.put(".obsidian/app.json", "{}", LOCAL_MTIME);
		await w.engine().run();
		w.server.removePath(OTHER, ".obsidian/app.json");
		await w.engine().run();
		expect(w.fs.trashed.has(".obsidian/app.json")).toBe(false);
		expect(w.fs.text(".obsidian/app.json")).toBe("{}");
	});
});

describe("local changes made during a pass are never overwritten (review rulings 1-3)", () => {
	// Seven lines, so edits to lines 1, 4 and 7 merge without overlapping.
	const SEVEN = "1\n2\n3\n4\n5\n6\n7\n";
	const REMOTE7 = "R\n2\n3\n4\n5\n6\n7\n";
	const USER7 = "1\n2\n3\nU\n5\n6\n7\n";
	const MERGED7 = "R\n2\n3\nU\n5\n6\n7\n";
	/** The server's conflict-copy name for note.md pushed by this device at SERVER_NOW. */
	const COPY = `note (conflict ${DEVICE} 2026-12-03 1000).md`;

	it("row 2: an edit made while the remote version downloads is kept, S is unchanged, and the next pass merges it", async () => {
		const w = await seeded({ [NOTE]: SEVEN });
		const before = structuredClone(w.S.files[NOTE]);
		await w.server.pushText(OTHER, NOTE, REMOTE7, REMOTE_MTIME);
		w.remote.during(`blob ${current(w, NOTE).hash}`, () => w.fs.put(NOTE, USER7, LOCAL_MTIME));
		const r = await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(w.fs.text(NOTE)).toBe(USER7);
		expect(w.S.files[NOTE]).toEqual(before);
		expect(r.skipped).toEqual([NOTE]);
		expect(r.applied).toBe(0);
		await w.engine().run();
		expect(w.fs.text(NOTE)).toBe(MERGED7);
		expect(w.server.textOf(NOTE)).toBe(MERGED7);
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 3: a file edited during the pass is not trashed for a remote delete, and the next pass pushes it", async () => {
		const w = await seeded({ "a.md": "a\n", "z.md": "z\n" });
		const before = structuredClone(w.S.files["z.md"]);
		await w.server.pushText(OTHER, "a.md", "a remote\n", REMOTE_MTIME);
		w.server.removePath(OTHER, "z.md");
		w.remote.during(`blob ${current(w, "a.md").hash}`, () => w.fs.put("z.md", "z user\n", LOCAL_MTIME));
		const r = await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(w.fs.trashed.has("z.md")).toBe(false);
		expect(w.fs.text("z.md")).toBe("z user\n");
		expect(w.S.files["z.md"]).toEqual(before);
		expect(r.skipped).toEqual(["z.md"]);
		await w.engine().run();
		expect(w.server.textOf("z.md")).toBe("z user\n");
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 8: a file re-created after the local delete was planned is not overwritten by the kept remote version", async () => {
		const w = await seeded({ [NOTE]: SEVEN });
		const before = structuredClone(w.S.files[NOTE]);
		w.fs.remove(NOTE);
		await w.server.pushText(OTHER, NOTE, REMOTE7, REMOTE_MTIME);
		w.remote.during(`blob ${current(w, NOTE).hash}`, () => w.fs.put(NOTE, USER7, LOCAL_MTIME));
		const r = await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(w.fs.text(NOTE)).toBe(USER7);
		expect(w.S.files[NOTE]).toEqual(before);
		expect(r.skipped).toEqual([NOTE]);
		await w.engine().run();
		expect(w.fs.text(NOTE)).toBe(MERGED7);
		expect(w.server.textOf(NOTE)).toBe(MERGED7);
		expect(await w.quietPass()).toEqual([]);
	});

	it("row 11: a file created at the path while the remote create downloads is kept, and both versions survive the next pass", async () => {
		const w = await seeded({});
		await w.server.pushText(OTHER, "new.md", "theirs\n", REMOTE_MTIME);
		w.remote.during(`blob ${current(w, "new.md").hash}`, () => w.fs.put("new.md", "mine\n", LOCAL_MTIME));
		const r = await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(w.fs.text("new.md")).toBe("mine\n");
		expect(w.S.files["new.md"]).toBeUndefined();
		expect(r.skipped).toEqual(["new.md"]);
		expect(r.applied).toBe(0);
		await w.engine().run();
		expect(Object.values(w.local())).toEqual(expect.arrayContaining(["mine\n", "theirs\n"]));
		expect(Object.values(w.server.snapshot())).toEqual(expect.arrayContaining(["mine\n", "theirs\n"]));
		expect(await w.quietPass()).toEqual([]);
	});

	it("merged: an edit made after the push read the file is not overwritten by the merge result; S keeps the old base and the next pass merges again", async () => {
		const w = await seeded({ [NOTE]: SEVEN });
		await w.server.pushText(OTHER, NOTE, REMOTE7, REMOTE_MTIME);
		w.fs.put(NOTE, "1\n2\n3\n4\n5\n6\nL\n", LOCAL_MTIME);
		const later = "1\n2\n3\nU\n5\n6\nL\n";
		w.remote.during(`push ${NOTE}`, () => w.fs.put(NOTE, later, LOCAL_MTIME + 1));
		const r = await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(w.server.textOf(NOTE)).toBe("R\n2\n3\n4\n5\n6\nL\n");
		expect(w.fs.text(NOTE)).toBe(later);
		expect(w.S.files[NOTE]!.hash).toBe(await sha256(bytes(SEVEN)));
		expect(r.skipped).toEqual([NOTE]);
		await w.engine().run();
		expect(w.fs.text(NOTE)).toBe("R\n2\n3\nU\n5\n6\nL\n");
		expect(w.server.textOf(NOTE)).toBe("R\n2\n3\nU\n5\n6\nL\n");
		expect(await w.quietPass()).toEqual([]);
	});

	it("conflict: an edit made after the push read the file is not overwritten by the server version; the copy is still written", async () => {
		const w = await seeded({ [NOTE]: BASE });
		await w.server.pushText(OTHER, NOTE, "a\nX\nc\n", REMOTE_MTIME);
		w.fs.put(NOTE, "a\nY\nc\n", LOCAL_MTIME);
		const later = "a\nY\nc\nmore\n";
		w.remote.during(`push ${NOTE}`, () => w.fs.put(NOTE, later, LOCAL_MTIME + 1));
		const r = await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(r.conflicts).toHaveLength(1);
		expect(w.server.textOf(NOTE)).toBe("a\nX\nc\n");
		expect(w.server.textOf(COPY)).toBe("a\nY\nc\n");
		expect(w.fs.text(COPY)).toBe("a\nY\nc\n");
		expect(w.fs.text(NOTE)).toBe(later);
		expect(w.S.files[NOTE]!.hash).toBe(await sha256(bytes(BASE)));
		expect(r.skipped).toEqual([NOTE]);
		await w.engine().run();
		expect(Object.values(w.local())).toEqual(expect.arrayContaining(["a\nX\nc\n", "a\nY\nc\n", later]));
		expect(Object.values(w.server.snapshot())).toEqual(expect.arrayContaining(["a\nX\nc\n", "a\nY\nc\n", later]));
		expect(await w.quietPass()).toEqual([]);
	});

	it("conflict copy: a file created at the copy path during the push is not overwritten", async () => {
		const w = await seeded({ [NOTE]: BASE });
		await w.server.pushText(OTHER, NOTE, "a\nX\nc\n", REMOTE_MTIME);
		w.fs.put(NOTE, "a\nY\nc\n", LOCAL_MTIME);
		w.remote.during(`push ${NOTE}`, () => w.fs.put(COPY, "mine\n", LOCAL_MTIME + 1));
		await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(w.server.textOf(COPY)).toBe("a\nY\nc\n");
		expect(w.fs.text(COPY)).toBe("mine\n");
		await w.engine().run();
		expect(Object.values(w.local())).toEqual(expect.arrayContaining(["a\nX\nc\n", "a\nY\nc\n", "mine\n"]));
		expect(Object.values(w.server.snapshot())).toEqual(expect.arrayContaining(["a\nX\nc\n", "a\nY\nc\n", "mine\n"]));
		expect(await w.quietPass()).toEqual([]);
	});

	it("conflict copy: an unpushed local file already at the copy path is not lost", async () => {
		const w = await seeded({ [NOTE]: BASE });
		await w.server.pushText(OTHER, NOTE, "a\nX\nc\n", REMOTE_MTIME);
		w.fs.put(NOTE, "a\nY\nc\n", LOCAL_MTIME);
		// Newer than the note, so it is pushed after the note's conflict picks this name.
		w.fs.put(COPY, "mine\n", LOCAL_MTIME + 1);
		await w.engine().run();
		expect(w.server.latest(COPY)!.kind).toBe("conflict-copy");
		await w.engine().run();
		expect(Object.values(w.local())).toEqual(expect.arrayContaining(["a\nX\nc\n", "a\nY\nc\n", "mine\n"]));
		expect(Object.values(w.server.snapshot())).toEqual(expect.arrayContaining(["a\nX\nc\n", "a\nY\nc\n", "mine\n"]));
		expect(await w.quietPass()).toEqual([]);
	});
});

describe("applied counts only files the pass changed; skipped lists re-check skips (review ruling 3)", () => {
	it("one download, trash, push and delete give applied 4 and skipped []", async () => {
		const w = await seeded({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n", "d.md": "d\n" }, 20);
		await w.server.pushText(OTHER, "a.md", "a remote\n", REMOTE_MTIME);
		w.server.removePath(OTHER, "b.md");
		w.fs.put("c.md", "c local\n", LOCAL_MTIME);
		w.fs.remove("d.md");
		const r = await w.engine().run();
		expect(r.applied).toBe(4);
		expect(r.skipped).toEqual([]);
	});

	it("a download skipped by the re-check is in skipped and not counted in applied", async () => {
		const w = await seeded({ "a.md": "a\n", "b.md": "b\n" });
		await w.server.pushText(OTHER, "a.md", "a remote\n", REMOTE_MTIME);
		await w.server.pushText(OTHER, "b.md", "b remote\n", REMOTE_MTIME);
		w.remote.during(`blob ${current(w, "a.md").hash}`, () => w.fs.put("b.md", "b user\n", LOCAL_MTIME));
		const r = await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(w.fs.text("a.md")).toBe("a remote\n");
		expect(w.fs.text("b.md")).toBe("b user\n");
		expect(r.applied).toBe(1);
		expect(r.skipped).toEqual(["b.md"]);
	});

	it("a file that grows over MAX_BODY before its push is not pushed and not counted in applied", async () => {
		const w = await seeded({ "a.md": "a\n", "doc.pdf": "small" });
		await w.server.pushText(OTHER, "a.md", "a remote\n", REMOTE_MTIME);
		w.fs.put("doc.pdf", "edited", LOCAL_MTIME);
		w.remote.during(`blob ${current(w, "a.md").hash}`, () => w.fs.put("doc.pdf", new Uint8Array(MAX_BODY + 1), LOCAL_MTIME + 1));
		const r = await w.engine().run();
		expect(w.remote.unfired()).toEqual([]);
		expect(w.remote.calls).not.toContain("push doc.pdf");
		expect(w.server.textOf("doc.pdf")).toBe("small");
		expect(r.applied).toBe(1);
	});
});

describe("RunResult.copies (task 12 AC5)", () => {
	it("a conflicting push reports the original and the copy path the server returned", async () => {
		const w = await seeded({ [NOTE]: BASE });
		await w.server.pushText(OTHER, NOTE, "a\nX\nc\n", REMOTE_MTIME);
		w.fs.put(NOTE, "a\nY\nc\n", LOCAL_MTIME);
		const r = await w.engine().run();
		const copies = copiesOf(w, "note");
		expect(copies).toHaveLength(1);
		expect(r.copies).toEqual([{ original: NOTE, copy: copies[0]! }]);
		expect(w.fs.text(copies[0]!)).toBe("a\nY\nc\n");
		expect(r.conflicts).toEqual([NOTE]);
	});

	it("each conflicting push in a pass has its own entry", async () => {
		const w = await seeded({ [NOTE]: BASE, "other.md": BASE });
		await w.server.pushText(OTHER, NOTE, "a\nX\nc\n", REMOTE_MTIME);
		await w.server.pushText(OTHER, "other.md", "a\nX\nc\n", REMOTE_MTIME);
		w.fs.put(NOTE, "a\nY\nc\n", LOCAL_MTIME);
		w.fs.put("other.md", "a\nZ\nc\n", LOCAL_MTIME);
		const r = await w.engine().run();
		const want = [
			{ original: NOTE, copy: copiesOf(w, "note")[0]! },
			{ original: "other.md", copy: copiesOf(w, "other")[0]! },
		];
		expect(r.copies).toHaveLength(2);
		expect(r.copies).toEqual(expect.arrayContaining(want));
		expect(w.fs.text(want[0]!.copy)).toBe("a\nY\nc\n");
		expect(w.fs.text(want[1]!.copy)).toBe("a\nZ\nc\n");
	});

	it("a merged push reports no copies", async () => {
		const w = await seeded({ [NOTE]: BASE });
		await w.server.pushText(OTHER, NOTE, "A\nb\nc\n", REMOTE_MTIME);
		w.fs.put(NOTE, "a\nb\nC\n", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.merged).toContain(NOTE);
		expect(r.copies).toEqual([]);
	});

	it("a pass without conflicts reports no copies", async () => {
		const w = await seeded({ [NOTE]: BASE });
		w.fs.put(NOTE, "local\n", LOCAL_MTIME);
		const r = await w.engine().run();
		expect(r.copies).toEqual([]);
	});

	it("the next pass, which downloads nothing new, reports no copies", async () => {
		const w = await seeded({ [NOTE]: BASE });
		await w.server.pushText(OTHER, NOTE, "a\nX\nc\n", REMOTE_MTIME);
		w.fs.put(NOTE, "a\nY\nc\n", LOCAL_MTIME);
		await w.engine().run();
		const r = await w.engine().run();
		expect(r.copies).toEqual([]);
	});
});
