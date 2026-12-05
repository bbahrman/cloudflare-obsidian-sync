import { describe, expect, it } from "vitest";
import { flush } from "./adapter-fakes.js";
import { SyncController, type ControllerDeps, type Settings, type Status } from "../src/adapter/controller.js";
import type { Plan } from "../src/engine/types.js";
import { OTHER, REMOTE_MTIME, World, seeded } from "./world.js";

const HOST = "vault.example.com";
const NOW = Date.UTC(2026, 11, 4, 9, 30);
const PQ = "X25519MLKEM768";
const CLASSICAL = "X25519";

interface Opts {
	world: World | null;
	kex?: string | undefined;
	settings?: Partial<Settings>;
	/** When set, the trace rejects with this error (offline). */
	traceError?: Error;
}

function harness(o: Opts) {
	const settings: Settings = { host: HOST, device: "mac", requirePq: false, paused: false, syncConfig: false, scriptFolders: [], ...o.settings };
	const h = {
		settings,
		kex: o.kex,
		traceError: o.traceError,
		traces: [] as string[],
		statuses: [] as Status[],
		guards: [] as Plan[],
		engines: 0,
		configChanged: 0,
		seedApplied: 0,
		last(): Status {
			const s = h.statuses.at(-1);
			if (s === undefined) throw new Error("no status reported");
			return s;
		},
	};
	const deps: ControllerDeps = {
		settings: () => h.settings,
		engine: async () => {
			h.engines++;
			return o.world === null ? null : o.world.engine();
		},
		trace: async (host) => {
			h.traces.push(host);
			if (h.traceError !== undefined) throw h.traceError;
			return h.kex === undefined ? {} : { kex: h.kex };
		},
		onStatus: (s) => h.statuses.push(s),
		onGuard: (p) => h.guards.push(p),
		onConfigChanged: () => {
			h.configChanged++;
		},
		seedApplied: () => {
			h.seedApplied++;
		},
		now: () => NOW,
	};
	return { h, c: new SyncController(deps) };
}

/** A synced world where the other device has edited one note since. */
async function pending(): Promise<World> {
	const w = await seeded({ "n.md": "one\n" });
	await w.server.pushText(OTHER, "n.md", "two\n", REMOTE_MTIME);
	return w;
}

/** A synced world of 100 notes where the other device deleted 11: the engine's guard trips. */
async function tripping(): Promise<World> {
	const w = await seeded({}, 100);
	for (let i = 0; i < 11; i++) w.server.removePath(OTHER, `filler/${i}.md`);
	return w;
}

describe("SyncController.pass: setup and pause (AC15)", () => {
	it("not set up: status setup, no trace and no sync call", async () => {
		const { h, c } = harness({ world: null, kex: PQ });
		await c.pass();
		expect(h.last()).toEqual({ kind: "setup" });
		expect(h.traces).toEqual([]);
		expect(h.guards).toEqual([]);
	});

	it("not set up wins over paused", async () => {
		const { h, c } = harness({ world: null, kex: PQ, settings: { paused: true } });
		await c.pass();
		expect(h.last()).toEqual({ kind: "setup" });
		expect(h.traces).toEqual([]);
	});

	it("paused: status paused, no trace and no sync call", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ, settings: { paused: true } });
		await c.pass();
		expect(h.last()).toEqual({ kind: "paused" });
		expect(h.traces).toEqual([]);
		expect(w.remote.calls).toEqual([]);
		expect(w.fs.text("n.md")).toBe("one\n");
	});
});

describe("SyncController.pass: key exchange check (AC15, AC8)", () => {
	it("requirePq with a classical kex: status blocked-pq and no /sync request", async () => {
		const w = await pending();
		const s = structuredClone(w.S);
		const { h, c } = harness({ world: w, kex: CLASSICAL, settings: { requirePq: true } });
		await c.pass();
		expect(h.last()).toEqual({ kind: "blocked-pq", kex: CLASSICAL });
		expect(h.traces).toEqual([HOST]);
		expect(w.remote.calls).toEqual([]);
		expect(w.fs.text("n.md")).toBe("one\n");
		expect(w.S).toEqual(s);
	});

	it("requirePq with no kex in the trace (trace failed): blocked-pq and no /sync request", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: undefined, settings: { requirePq: true } });
		await c.pass();
		expect(h.last().kind).toBe("blocked-pq");
		expect(w.remote.calls).toEqual([]);
	});

	it("requirePq with a post-quantum kex runs the engine: status ok, pq true", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ, settings: { requirePq: true } });
		await c.pass();
		const s = h.last();
		expect(s.kind).toBe("ok");
		if (s.kind !== "ok") return;
		expect(s.pq).toBe(true);
		expect(w.fs.text("n.md")).toBe("two\n");
	});

	it("classical kex without requirePq runs the engine: status ok, pq false", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: CLASSICAL });
		await c.pass();
		const s = h.last();
		expect(s.kind).toBe("ok");
		if (s.kind !== "ok") return;
		expect(s.pq).toBe(false);
		expect(w.fs.text("n.md")).toBe("two\n");
	});

	it("the trace is fetched for the configured host", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ, settings: { host: "other.example.org" } });
		await c.pass();
		expect(h.traces).toEqual(["other.example.org"]);
	});
});

describe("SyncController.pass: success and errors (AC15)", () => {
	it("success: status ok with now() and the engine's result", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		const s = h.last();
		expect(s.kind).toBe("ok");
		if (s.kind !== "ok") return;
		expect(s.at).toBe(NOW);
		expect(s.result.stopped).toBe(false);
		expect(s.result.applied).toBe(1);
		expect(h.guards).toEqual([]);
	});

	it("an engine error: status error with the message and now(); the next pass runs again", async () => {
		const w = await pending();
		w.remote.during("changes", () => {
			throw new Error("network down");
		});
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		const s = h.last();
		expect(s.kind).toBe("error");
		if (s.kind === "error") {
			expect(s.message).toContain("network down");
			expect(s.at).toBe(NOW);
		}
		expect(w.fs.text("n.md")).toBe("one\n");
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(w.fs.text("n.md")).toBe("two\n");
	});

});

describe("SyncController guard prompt (AC15, AC4)", () => {
	it("a tripped guard: status confirm with the plan, onGuard once, nothing applied", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		const s = h.last();
		expect(s.kind).toBe("confirm");
		if (s.kind !== "confirm") return;
		expect(s.plan.guard.tripped).toBe(true);
		expect(h.guards).toHaveLength(1);
		expect(h.guards[0]).toEqual(s.plan);
		expect(w.fs.trashed.size).toBe(0);
	});

	it("later passes skip while the prompt is open: no onGuard, no trace, no sync call", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		w.resetCalls();
		const traces = h.traces.length;
		await c.pass();
		await c.pass();
		expect(h.guards).toHaveLength(1);
		expect(h.traces).toHaveLength(traces);
		expect(w.remote.calls).toEqual([]);
		expect(w.fs.trashed.size).toBe(0);
	});

	it("confirm() runs the engine with force: the plan is applied and status is ok", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		await c.confirm();
		expect(w.fs.trashed.size).toBe(11);
		expect(Object.keys(w.S.files)).toHaveLength(89);
		const s = h.last();
		expect(s.kind).toBe("ok");
		if (s.kind === "ok") expect(s.result.stopped).toBe(false);
	});

	it("after confirm() the next pass runs normally", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		await c.confirm();
		await w.server.pushText(OTHER, "late.md", "late\n", REMOTE_MTIME);
		w.resetCalls();
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(w.fs.text("late.md")).toBe("late\n");
		expect(h.guards).toHaveLength(1);
	});

	it("dismiss(): nothing is applied and the next pass plans again and prompts again", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		c.dismiss();
		expect(w.fs.trashed.size).toBe(0);
		await c.pass();
		expect(h.guards).toHaveLength(2);
		expect(h.last().kind).toBe("confirm");
		expect(w.fs.trashed.size).toBe(0);
	});
});

describe("SyncController.plan (dry run)", () => {
	it("returns the plan and sends nothing but changes and has", async () => {
		const w = await pending();
		const { c } = harness({ world: w, kex: PQ });
		const p = await c.plan();
		expect(p).not.toBeNull();
		expect(p!.actions.map((a) => `${a.kind} ${a.path}`)).toEqual(["download n.md"]);
		expect(w.remote.calls.every((x) => x.startsWith("changes ") || x.startsWith("has "))).toBe(true);
		expect(w.fs.text("n.md")).toBe("one\n");
		expect(w.store.calls.filter((x) => x.startsWith("save"))).toEqual([]);
	});

	it("returns null when not set up", async () => {
		const { c } = harness({ world: null, kex: PQ });
		expect(await c.plan()).toBeNull();
	});
});

describe("phase 2 ruling 1: a trace that throws", () => {
	it("pass(): status error with the message and no /sync request", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ, traceError: new Error("offline") });
		await c.pass();
		const s = h.last();
		expect(s.kind).toBe("error");
		if (s.kind === "error") {
			expect(s.message).toContain("offline");
			expect(s.at).toBe(NOW);
		}
		expect(w.remote.calls).toEqual([]);
		expect(w.fs.text("n.md")).toBe("one\n");
	});

	it("pass() with requirePq off still sends nothing when the trace throws", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: CLASSICAL, traceError: new Error("offline"), settings: { requirePq: false } });
		await c.pass();
		expect(h.last().kind).toBe("error");
		expect(w.remote.calls).toEqual([]);
	});

	it("the next pass after the trace recovers runs the engine", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ, traceError: new Error("offline") });
		await c.pass();
		h.traceError = undefined;
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(w.fs.text("n.md")).toBe("two\n");
	});
});

describe("phase 2 ruling 2: plan() checks the key exchange first", () => {
	it("fetches the trace for the configured host", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.plan();
		expect(h.traces).toEqual([HOST]);
	});

	it("requirePq with a classical kex: returns null, status blocked-pq, no /sync request", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: CLASSICAL, settings: { requirePq: true } });
		expect(await c.plan()).toBeNull();
		expect(h.last()).toEqual({ kind: "blocked-pq", kex: CLASSICAL });
		expect(w.remote.calls).toEqual([]);
	});

	it("requirePq with no kex: returns null, status blocked-pq, no /sync request", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: undefined, settings: { requirePq: true } });
		expect(await c.plan()).toBeNull();
		expect(h.last().kind).toBe("blocked-pq");
		expect(w.remote.calls).toEqual([]);
	});

	it("not set up: returns null without a trace", async () => {
		const { h, c } = harness({ world: null, kex: PQ });
		expect(await c.plan()).toBeNull();
		expect(h.traces).toEqual([]);
	});

	it("paused does not block plan()", async () => {
		const w = await pending();
		const { c } = harness({ world: w, kex: PQ, settings: { paused: true } });
		const p = await c.plan();
		expect(p).not.toBeNull();
		expect(p!.actions.map((a) => `${a.kind} ${a.path}`)).toEqual(["download n.md"]);
		expect(w.fs.text("n.md")).toBe("one\n");
	});

	it("classical kex without requirePq still returns the plan", async () => {
		const w = await pending();
		const { c } = harness({ world: w, kex: CLASSICAL });
		expect(await c.plan()).not.toBeNull();
	});
});

describe("phase 2 ruling 3: confirm() rechecks pause and the trace", () => {
	it("checks the trace again before the forced run", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		const before = h.traces.length;
		await c.confirm();
		expect(h.traces.length).toBe(before + 1);
		expect(w.fs.trashed.size).toBe(11);
	});

	it("paused since the prompt: status paused and nothing applied", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		h.settings = { ...h.settings, paused: true };
		w.resetCalls();
		await c.confirm();
		expect(h.last()).toEqual({ kind: "paused" });
		expect(w.fs.trashed.size).toBe(0);
		expect(w.remote.calls).toEqual([]);
	});

	it("requirePq and a classical kex since the prompt: status blocked-pq and no /sync request", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		h.settings = { ...h.settings, requirePq: true };
		h.kex = CLASSICAL;
		w.resetCalls();
		await c.confirm();
		expect(h.last()).toEqual({ kind: "blocked-pq", kex: CLASSICAL });
		expect(w.fs.trashed.size).toBe(0);
		expect(w.remote.calls).toEqual([]);
	});

	it("a trace that throws at confirm: status error and no /sync request", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		h.traceError = new Error("offline");
		w.resetCalls();
		await c.confirm();
		expect(h.last().kind).toBe("error");
		expect(w.fs.trashed.size).toBe(0);
		expect(w.remote.calls).toEqual([]);
	});

	it("classical kex without requirePq at confirm: the forced run reports pq false", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		h.kex = CLASSICAL;
		await c.confirm();
		const s = h.last();
		expect(s.kind).toBe("ok");
		if (s.kind === "ok") expect(s.pq).toBe(false);
		expect(w.fs.trashed.size).toBe(11);
	});
});

/** A promise the test resolves; used to hold the engine inside a remote call. */
function gate() {
	let open!: () => void;
	const p = new Promise<void>((r) => {
		open = r;
	});
	return { p, open };
}

/** Tracks whether a promise has settled. */
function track(p: Promise<unknown>) {
	const t = { done: false };
	void p.then(() => {
		t.done = true;
	});
	return t;
}

async function settleAll(): Promise<void> {
	for (let i = 0; i < 5; i++) await flush();
}

describe("review round 1 ruling 1: the controller is single-flight", () => {
	it("pass() while a pass runs returns at once and does nothing", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ });
		const g = gate();
		w.remote.during("changes", () => g.p);
		const first = c.pass();
		await settleAll();
		expect(w.remote.unfired()).toEqual([]);
		const second = track(c.pass());
		await settleAll();
		expect(second.done).toBe(true);
		expect(h.traces).toHaveLength(1);
		expect(w.remote.calls.filter((x) => x.startsWith("changes "))).toHaveLength(1);
		g.open();
		await first;
		expect(h.last().kind).toBe("ok");
		expect(h.traces).toHaveLength(1);
		expect(h.statuses.filter((s) => s.kind === "ok")).toHaveLength(1);
		expect(w.fs.text("n.md")).toBe("two\n");
	});

	it("pass() while confirm() runs returns at once and does nothing", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		const g = gate();
		w.remote.during("changes", () => g.p);
		const confirming = c.confirm();
		await settleAll();
		expect(w.remote.unfired()).toEqual([]);
		const traces = h.traces.length;
		w.resetCalls();
		const p = track(c.pass());
		await settleAll();
		expect(p.done).toBe(true);
		expect(h.traces).toHaveLength(traces);
		expect(w.remote.calls).toEqual([]);
		g.open();
		await confirming;
		expect(w.fs.trashed.size).toBe(11);
		expect(h.guards).toHaveLength(1);
		expect(h.last().kind).toBe("ok");
	});

	it("confirm() while a pass runs waits for it, then runs its forced pass", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		c.dismiss();
		const g = gate();
		w.remote.during("changes", () => g.p);
		const running = c.pass();
		await settleAll();
		expect(w.remote.unfired()).toEqual([]);
		expect(h.traces).toHaveLength(2);
		const confirming = track(c.confirm());
		await settleAll();
		expect(confirming.done).toBe(false);
		expect(h.traces).toHaveLength(2);
		expect(w.fs.trashed.size).toBe(0);
		g.open();
		await running;
		await settleAll();
		await settleAll();
		expect(confirming.done).toBe(true);
		expect(h.guards).toHaveLength(2);
		expect(h.traces).toHaveLength(3);
		expect(w.fs.trashed.size).toBe(11);
		expect(h.last().kind).toBe("ok");
	});

	it("plan() while a pass runs waits for it and plans the state after it", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ });
		const g = gate();
		w.remote.during("changes", () => g.p);
		const running = c.pass();
		await settleAll();
		expect(w.remote.unfired()).toEqual([]);
		let plan: Awaited<ReturnType<typeof c.plan>> | undefined;
		const planning = c.plan().then((p) => {
			plan = p;
		});
		await settleAll();
		expect(plan).toBeUndefined();
		expect(h.traces).toHaveLength(1);
		g.open();
		await running;
		await planning;
		expect(plan).not.toBeNull();
		expect(plan!.actions).toEqual([]);
		expect(w.fs.text("n.md")).toBe("two\n");
	});
});

// ---------------------------------------------------------------- task 10

/** A synced world of 20 notes where the other device has edited filler/0..n-1. */
async function edited(n: number): Promise<World> {
	const w = await seeded({}, 20);
	for (let i = 0; i < n; i++) await w.server.pushText(OTHER, `filler/${i}.md`, `remote ${i}\n`, REMOTE_MTIME);
	w.resetCalls();
	return w;
}

describe("task 10 AC7: the controller reports syncing with progress", () => {
	it("pass() sends syncing 0/0 when the engine starts, then each progress call, then ok", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		expect(h.statuses.slice(0, 3)).toEqual([
			{ kind: "syncing", done: 0, total: 0 },
			{ kind: "syncing", done: 0, total: 1 },
			{ kind: "syncing", done: 1, total: 1 },
		]);
		expect(h.statuses).toHaveLength(4);
		expect(h.last().kind).toBe("ok");
	});

	it("pass() shows syncing while the engine is still planning", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ });
		const g = gate();
		w.remote.during("changes", () => g.p);
		const running = c.pass();
		await settleAll();
		expect(w.remote.unfired()).toEqual([]);
		expect(h.last()).toEqual({ kind: "syncing", done: 0, total: 0 });
		g.open();
		await running;
		expect(h.last().kind).toBe("ok");
	});

	it("pass() that is blocked before the engine sends no syncing status", async () => {
		const paused = harness({ world: await pending(), kex: PQ, settings: { paused: true } });
		await paused.c.pass();
		const setup = harness({ world: null, kex: PQ });
		await setup.c.pass();
		const classical = harness({ world: await pending(), kex: CLASSICAL, settings: { requirePq: true } });
		await classical.c.pass();
		for (const { h } of [paused, setup, classical]) expect(h.statuses.filter((s) => s.kind === "syncing")).toEqual([]);
	});

	it("confirm() sends syncing 0/0, then progress for each of the 11 actions, then ok", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		const from = h.statuses.length;
		await c.confirm();
		const after = h.statuses.slice(from);
		const want: Status[] = [{ kind: "syncing", done: 0, total: 0 }];
		for (let i = 0; i <= 11; i++) want.push({ kind: "syncing", done: i, total: 11 });
		expect(after.slice(0, -1)).toEqual(want);
		expect(after.at(-1)!.kind).toBe("ok");
	});

	it("after confirm() the status is syncing, not confirm, while the forced run works", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		expect(h.last().kind).toBe("confirm");
		const g = gate();
		w.remote.during("changes", () => g.p);
		const confirming = c.confirm();
		await settleAll();
		expect(w.remote.unfired()).toEqual([]);
		expect(h.last()).toEqual({ kind: "syncing", done: 0, total: 0 });
		g.open();
		await confirming;
		expect(h.last().kind).toBe("ok");
	});
});

describe("task 10 AC8: stop()", () => {
	it("a running pass stops before its next action and sends no status after the last syncing", async () => {
		const w = await edited(3);
		const lastSeq = w.S.lastSeq;
		const { h, c } = harness({ world: w, kex: PQ });
		const g = gate();
		w.remote.during("blob", () => g.p);
		const running = c.pass();
		await settleAll();
		expect(w.remote.unfired()).toEqual([]);
		c.stop();
		g.open();
		await running;
		expect(w.fs.text("filler/0.md")).toBe("remote 0\n");
		expect(w.fs.text("filler/1.md")).toBe("filler 1\n");
		expect(w.fs.text("filler/2.md")).toBe("filler 2\n");
		expect(w.remote.calls.filter((x) => x.startsWith("blob "))).toHaveLength(1);
		expect(w.S.lastSeq).toBe(lastSeq);
		expect(h.last()).toEqual({ kind: "syncing", done: 1, total: 3 });
		expect(h.statuses.filter((s) => s.kind === "ok" || s.kind === "error")).toEqual([]);
	});

	it("pass() after stop() does nothing", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ });
		c.stop();
		await c.pass();
		expect(h.statuses).toEqual([]);
		expect(h.traces).toEqual([]);
		expect(w.remote.calls).toEqual([]);
		expect(w.fs.text("n.md")).toBe("one\n");
	});

	it("confirm() after stop() does nothing", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		c.stop();
		w.resetCalls();
		const statuses = h.statuses.length;
		const traces = h.traces.length;
		await c.confirm();
		expect(h.statuses).toHaveLength(statuses);
		expect(h.traces).toHaveLength(traces);
		expect(w.remote.calls).toEqual([]);
		expect(w.fs.trashed.size).toBe(0);
	});

	it("plan() after stop() does nothing and returns null", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ });
		c.stop();
		expect(await c.plan()).toBeNull();
		expect(h.statuses).toEqual([]);
		expect(h.traces).toEqual([]);
		expect(w.remote.calls).toEqual([]);
	});

	it("confirm() queued behind a pass that is stopped does nothing", async () => {
		const w = await tripping();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		c.dismiss();
		const g = gate();
		w.remote.during("changes", () => g.p);
		const running = c.pass();
		await settleAll();
		const confirming = c.confirm();
		await settleAll();
		c.stop();
		const traces = h.traces.length;
		g.open();
		await running;
		await confirming;
		expect(h.traces).toHaveLength(traces);
		expect(w.fs.trashed.size).toBe(0);
	});
});

describe("task 17 ruling 4: config hooks with config sync off", () => {
	it("a note-only pass calls neither onConfigChanged nor seedApplied", async () => {
		const w = await pending();
		const { h, c } = harness({ world: w, kex: PQ });
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(h.configChanged).toBe(0);
		expect(h.seedApplied).toBe(0);
	});
});
