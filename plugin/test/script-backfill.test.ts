/**
 * Task 24 (docs/tasks/24-script-folder-backfill.md): adding a script folder downloads the scripts
 * already on the server under it. Device "phone" (A) writes the server directly; "mac" (B) runs the engine.
 */
import { describe, expect, it } from "vitest";
import { SyncEngine } from "../src/engine/engine.js";
import type { Action, Plan, RunOptions, RunResult, SyncState } from "../src/engine/types.js";
import { DirectRemote, FakeServer, MemFs, MemState, sha256 } from "./fakes.js";
import { LOCAL_MTIME, LOCAL_NOW, REMOTE_MTIME, SEED_MTIME, fillers } from "./world.js";

const A = "phone";

class DeviceB {
	fs = new MemFs();
	store = new MemState();
	remote: DirectRemote;
	constructor(readonly server: FakeServer) {
		this.remote = new DirectRemote(server, "mac");
	}

	engine(scriptFolders: string[]): SyncEngine {
		return new SyncEngine({ fs: this.fs, remote: this.remote, state: this.store, hash: sha256, now: () => LOCAL_NOW, scriptFolders });
	}

	/** One pass; call logs cover this pass only. */
	async run(scriptFolders: string[], opts: RunOptions = {}): Promise<RunResult> {
		this.resetCalls();
		return this.engine(scriptFolders).run(opts);
	}

	/** One pass that must not stop at the guard. */
	async pass(scriptFolders: string[]): Promise<RunResult> {
		const r = await this.run(scriptFolders);
		expect(r.stopped, `guard tripped: ${r.plan.guard.reason ?? ""}`).toBe(false);
		return r;
	}

	resetCalls(): void {
		this.fs.calls = [];
		this.remote.calls = [];
		this.store.calls = [];
	}

	get S(): SyncState & { scriptFolders?: string[] } {
		return this.store.state;
	}

	/** True when this pass read changes from seq 0. */
	readFromZero(): boolean {
		return this.remote.calls.includes("changes 0");
	}

	/** fs write/trash and remote push/delete/blob in this pass. */
	transfers(): string[] {
		return [
			...this.fs.calls.filter((c) => c.startsWith("write ") || c.startsWith("trash ")),
			...this.remote.calls.filter((c) => c.startsWith("push ") || c.startsWith("delete ") || c.startsWith("blob ")),
		];
	}
}

function skips(plan: Plan, reason: string): string[] {
	return plan.actions.filter((a): a is Extract<Action, { kind: "skip" }> => a.kind === "skip" && a.reason === reason).map((a) => a.path);
}

function actionsOn(plan: Plan, path: string): Action[] {
	return plan.actions.filter((a) => a.path === path);
}

/** Server holds 40 filler notes from A; B has synced them twice with no script folders. */
async function setup(fillerCount = 40): Promise<{ server: FakeServer; b: DeviceB }> {
	const server = new FakeServer();
	for (const [p, t] of Object.entries(fillers(fillerCount))) await server.pushText(A, p, t, SEED_MTIME);
	const b = new DeviceB(server);
	await b.pass([]);
	await b.pass([]);
	b.resetCalls();
	return { server, b };
}

describe("AC1: adding a folder downloads a script uploaded before B synced past it", () => {
	it("t.js is skipped with script while no folders are set, then downloaded once Scripts is added", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		const seqT = server.current("Scripts/t.js")!.seq;

		const r1 = await b.pass([]);
		expect(skips(r1.plan, "script")).toEqual(["Scripts/t.js"]);
		expect(b.fs.files.has("Scripts/t.js")).toBe(false);
		expect(b.S.lastSeq).toBeGreaterThanOrEqual(seqT);

		const r2 = await b.pass(["Scripts"]);
		expect(actionsOn(r2.plan, "Scripts/t.js")).toEqual([{ kind: "download", path: "Scripts/t.js", hash: server.current("Scripts/t.js")!.hash, mtime: REMOTE_MTIME, seq: seqT }]);
		expect(b.fs.text("Scripts/t.js")).toBe("tmpl()");
		expect(b.fs.files.get("Scripts/t.js")!.mtime).toBe(REMOTE_MTIME);
		expect(b.S.files["Scripts/t.js"]?.hash).toBe(server.current("Scripts/t.js")!.hash);
	});

	it("the backfill pass reads changes from seq 0", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		await b.pass([]);
		await b.pass(["Scripts"]);
		expect(b.readFromZero()).toBe(true);
	});

	it("a folder given with a trailing slash backfills the same way", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		await b.pass([]);
		await b.pass(["Scripts/"]);
		expect(b.fs.text("Scripts/t.js")).toBe("tmpl()");
	});

	it("nested scripts under the added folder are downloaded too", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/sub/n.mjs", "nested()", REMOTE_MTIME);
		await b.pass([]);
		await b.pass(["Scripts"]);
		expect(b.fs.text("Scripts/sub/n.mjs")).toBe("nested()");
	});
});

describe("AC2: latest server version only, and no deleted scripts", () => {
	it("a script edited after upload downloads at its latest version", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/edit.js", "v1()", REMOTE_MTIME);
		await server.pushText(A, "Scripts/edit.js", "v2()", REMOTE_MTIME + 1);
		await b.pass([]);
		await b.pass(["Scripts"]);
		expect(b.fs.text("Scripts/edit.js")).toBe("v2()");
		expect(b.S.files["Scripts/edit.js"]?.seq).toBe(server.current("Scripts/edit.js")!.seq);
	});

	it("a script deleted on the server is not downloaded", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/gone.js", "old()", REMOTE_MTIME);
		server.removePath(A, "Scripts/gone.js");
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		await b.pass([]);
		const r = await b.pass(["Scripts"]);
		expect(b.fs.text("Scripts/t.js")).toBe("tmpl()");
		expect(b.fs.files.has("Scripts/gone.js")).toBe(false);
		expect(b.fs.calls).not.toContain("write Scripts/gone.js");
		expect(actionsOn(r.plan, "Scripts/gone.js").filter((a) => a.kind !== "skip")).toEqual([]);
		expect(b.S.files["Scripts/gone.js"]).toBeUndefined();
	});
});

describe("AC3: scripts outside the added folder stay skipped", () => {
	it("server scripts outside Scripts, including a look-alike prefix, are not downloaded", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		await server.pushText(A, "Other/x.js", "x()", REMOTE_MTIME);
		await server.pushText(A, "ScriptsX/y.js", "y()", REMOTE_MTIME);
		await b.pass([]);
		const r = await b.pass(["Scripts"]);
		expect(b.fs.text("Scripts/t.js")).toBe("tmpl()");
		for (const p of ["Other/x.js", "ScriptsX/y.js"]) {
			expect(b.fs.files.has(p)).toBe(false);
			for (const a of actionsOn(r.plan, p)) expect(a).toEqual({ kind: "skip", path: p, reason: "script" });
		}
	});

	it("a local script outside Scripts is skipped with script in the backfill pass", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		b.fs.put("Other/z.js", "z()", LOCAL_MTIME);
		await b.pass([]);
		const r = await b.pass(["Scripts"]);
		expect(skips(r.plan, "script")).toContain("Other/z.js");
		expect(server.current("Other/z.js")).toBeNull();
	});
});

describe("AC4: the folder list is saved after a completed pass", () => {
	it("state.scriptFolders equals the current folders after a completed pass", async () => {
		const { b } = await setup();
		await b.pass(["Scripts", "Tools/js"]);
		expect(b.S.scriptFolders).toEqual(["Scripts", "Tools/js"]);
	});

	it("state.scriptFolders is an empty list after a completed pass with no folders", async () => {
		const { b } = await setup();
		await b.pass([]);
		expect(b.S.scriptFolders).toEqual([]);
	});

	it("a later pass with the same folders does not read changes from 0", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		await b.pass([]);
		await b.pass(["Scripts"]);
		expect(b.readFromZero()).toBe(true);
		await b.pass(["Scripts"]);
		expect(b.readFromZero()).toBe(false);
		expect(b.transfers()).toEqual([]);
	});

	it("a trailing slash on a saved folder does not count as an added folder", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		await b.pass(["Scripts/"]);
		await b.pass(["Scripts"]);
		expect(b.readFromZero()).toBe(false);
	});

	it("a pass with no added folders does not read changes from 0", async () => {
		const { b } = await setup();
		await b.pass([]);
		expect(b.readFromZero()).toBe(false);
	});
});

describe("AC5: a stopped or aborted pass leaves the folder list unchanged", () => {
	it("a pass stopped by the guard does not save the folders, and the next pass backfills", async () => {
		const { server, b } = await setup();
		for (let i = 0; i < 11; i++) await server.pushText(A, `Scripts/s${i}.js`, `s${i}()`, REMOTE_MTIME);
		await b.pass([]);
		const before = structuredClone(b.S);

		const stopped = await b.run(["Scripts"]);
		expect(stopped.stopped).toBe(true);
		expect(stopped.plan.actions.filter((a) => a.kind === "download")).toHaveLength(11);
		expect(b.S).toEqual(before);
		expect(b.S.scriptFolders).toEqual(before.scriptFolders);

		const r = await b.run(["Scripts"], { force: true });
		expect(r.stopped).toBe(false);
		expect(b.readFromZero()).toBe(true);
		for (let i = 0; i < 11; i++) expect(b.fs.text(`Scripts/s${i}.js`)).toBe(`s${i}()`);
		expect(b.S.scriptFolders).toEqual(["Scripts"]);
	});

	it("an aborted pass does not save the folders, and the next pass downloads the rest", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/a.js", "a()", REMOTE_MTIME);
		await server.pushText(A, "Scripts/b.js", "b()", REMOTE_MTIME);
		await b.pass([]);
		const savedFolders = structuredClone(b.S.scriptFolders);

		let checks = 0;
		const aborted = await b.run(["Scripts"], { shouldStop: () => checks++ >= 1 });
		expect(aborted.aborted).toBe(true);
		expect(b.fs.text("Scripts/a.js")).toBe("a()");
		expect(b.fs.files.has("Scripts/b.js")).toBe(false);
		expect(b.S.scriptFolders).toEqual(savedFolders);

		await b.pass(["Scripts"]);
		expect(b.readFromZero()).toBe(true);
		expect(b.fs.text("Scripts/b.js")).toBe("b()");
		expect(b.S.scriptFolders).toEqual(["Scripts"]);
	});
});

describe("AC6: saved state without scriptFolders", () => {
	it("backfills once when the current list is not empty", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		await b.pass([]);
		delete b.store.state.scriptFolders;

		await b.pass(["Scripts"]);
		expect(b.readFromZero()).toBe(true);
		expect(b.fs.text("Scripts/t.js")).toBe("tmpl()");
		expect(b.S.scriptFolders).toEqual(["Scripts"]);

		await b.pass(["Scripts"]);
		expect(b.readFromZero()).toBe(false);
	});

	it("scripts already in state with the same hash cause no action", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/a.js", "a()", REMOTE_MTIME);
		await b.pass(["Scripts"]);
		await b.pass(["Scripts"]);
		expect(b.fs.text("Scripts/a.js")).toBe("a()");
		const before = structuredClone(b.S.files["Scripts/a.js"]);
		delete b.store.state.scriptFolders;

		const r = await b.pass(["Scripts"]);
		expect(b.readFromZero()).toBe(true);
		expect(actionsOn(r.plan, "Scripts/a.js")).toEqual([]);
		expect(b.transfers()).toEqual([]);
		expect(b.S.files["Scripts/a.js"]).toEqual(before);
	});
});

describe("AC7: local copies under the added folder", () => {
	it("a local script with the server's hash becomes state-only with no transfer", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/same.js", "same()", REMOTE_MTIME);
		b.fs.put("Scripts/same.js", "same()", LOCAL_MTIME);
		await b.pass([]);
		const serverChange = server.current("Scripts/same.js")!;

		const r = await b.pass(["Scripts"]);
		expect(actionsOn(r.plan, "Scripts/same.js")).toEqual([]);
		expect(b.transfers()).toEqual([]);
		expect(server.current("Scripts/same.js")).toEqual(serverChange);
		expect(b.S.files["Scripts/same.js"]).toEqual({ hash: serverChange.hash, size: serverChange.size, mtime: LOCAL_MTIME, seq: serverChange.seq });
	});

	it("a local script with a different hash is pushed with base null", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/diff.js", "server()", REMOTE_MTIME);
		b.fs.put("Scripts/diff.js", "local()", LOCAL_MTIME);
		await b.pass([]);

		const r = await b.pass(["Scripts"]);
		expect(actionsOn(r.plan, "Scripts/diff.js")).toEqual([{ kind: "push", path: "Scripts/diff.js", base: null }]);
		expect(b.remote.calls).toContain("push Scripts/diff.js");
	});
});

describe("AC8: removing a folder and adding it back backfills again", () => {
	it("a script uploaded while the folder was removed downloads when it is added back", async () => {
		const { server, b } = await setup();
		await server.pushText(A, "Scripts/t.js", "tmpl()", REMOTE_MTIME);
		await b.pass(["Scripts"]);
		expect(b.fs.text("Scripts/t.js")).toBe("tmpl()");

		await b.pass([]);
		await server.pushText(A, "Scripts/n.js", "later()", REMOTE_MTIME);
		const removed = await b.pass([]);
		expect(skips(removed.plan, "script")).toContain("Scripts/n.js");
		expect(b.fs.files.has("Scripts/n.js")).toBe(false);
		expect(b.S.lastSeq).toBeGreaterThanOrEqual(server.current("Scripts/n.js")!.seq);

		await b.pass(["Scripts"]);
		expect(b.readFromZero()).toBe(true);
		expect(b.fs.text("Scripts/n.js")).toBe("later()");
	});
});
