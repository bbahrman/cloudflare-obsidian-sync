/**
 * Task 17 ruling 2: controller hooks `onConfigChanged` and `seedApplied`, and the seed pass running with force.
 * The engine is real; `deps.engine()` builds it from the current settings the way main does.
 */
import { describe, expect, it } from "vitest";
import { sealConfig } from "../../shared/e2e.js";
import { SyncController, type ControllerDeps, type Settings, type Status } from "../src/adapter/controller.js";
import { SyncEngine, type EngineDeps } from "../src/engine/engine.js";
import type { Plan } from "../src/engine/types.js";
import { DirectRemote, FakeServer, MemFs, MemState, bytes, sha256 } from "./fakes.js";
import { LOCAL_MTIME, LOCAL_NOW, REMOTE_MTIME, SEED_MTIME, fillers } from "./world.js";

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const DIR = ".phone-config";
const NOW = Date.UTC(2026, 12 - 1, 4, 9, 30);
const PQ = "X25519MLKEM768";

/** 40 synced notes on the phone, config sync off so far. */
async function setup() {
	const server = new FakeServer();
	const fs = new MemFs();
	const store = new MemState();
	const remote = new DirectRemote(server, "phone");
	for (const [p, t] of Object.entries(fillers(40))) await server.pushText("mac", p, t, SEED_MTIME);
	const plain = new SyncEngine({ fs, remote, state: store, hash: sha256, now: () => LOCAL_NOW });
	await plain.run({ force: true });
	await plain.run();
	return { server, fs, store, remote };
}

type World = Awaited<ReturnType<typeof setup>>;

async function pushSealed(server: FakeServer, path: string, content: string): Promise<void> {
	await server.push("mac", { path, base: server.current(path)?.hash ?? null, mtime: REMOTE_MTIME }, await sealConfig(KEY, path, bytes(content)));
}

function harness(w: World, s: Partial<Settings> & Record<string, unknown> = {}) {
	const settings = { host: "vault.example.com", device: "phone", requirePq: false, paused: false, syncConfig: false, scriptFolders: [] as string[], ...s } as Settings & {
		syncConfig: boolean;
		configSeed?: "upload" | "download";
		scriptFolders: string[];
	};
	const h = {
		settings,
		statuses: [] as Status[],
		guards: [] as Plan[],
		configChanged: 0,
		seedApplied: 0,
		/** True: the device has no e2e key. */
		noKey: false,
		/** Called on each status; lets a test act mid-pass. */
		onStatus: (_s: Status): void => undefined,
		last(): Status {
			const x = h.statuses.at(-1);
			if (x === undefined) throw new Error("no status");
			return x;
		},
	};
	const deps = {
		settings: () => h.settings,
		engine: async () => {
			const d: Record<string, unknown> = { fs: w.fs, remote: w.remote, state: w.store, hash: sha256, now: () => LOCAL_NOW, scriptFolders: h.settings.scriptFolders };
			// main.ts builds the engine without config when the device has no e2e key (ruling 3 of review round 1).
			if (h.settings.syncConfig && !h.noKey) d.config = h.settings.configSeed === undefined ? { dir: DIR, key: KEY } : { dir: DIR, key: KEY, seed: h.settings.configSeed };
			return new SyncEngine(d as unknown as EngineDeps);
		},
		trace: async () => ({ kex: PQ }),
		onStatus: (st: Status) => {
			h.statuses.push(st);
			h.onStatus(st);
		},
		onGuard: (p: Plan) => h.guards.push(p),
		now: () => NOW,
		onConfigChanged: () => {
			h.configChanged++;
		},
		seedApplied: () => {
			h.seedApplied++;
			delete h.settings.configSeed;
		},
	};
	return { h, c: new SyncController(deps as unknown as ControllerDeps) };
}

/** 15 server config files: over 25% of 40, so a guarded pass trips. */
async function manyConfigFiles(server: FakeServer): Promise<void> {
	for (let i = 0; i < 15; i++) await pushSealed(server, `.obsidian/snippets/s${i}.css`, `s${i}{}`);
}

describe("the seed pass runs with force (ruling on assumptions)", () => {
	it("a download seed over the guard limit is applied without a prompt", async () => {
		const w = await setup();
		await manyConfigFiles(w.server);
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(h.guards).toEqual([]);
		for (let i = 0; i < 15; i++) expect(w.fs.text(`${DIR}/snippets/s${i}.css`)).toBe(`s${i}{}`);
	});

	it("an upload seed over the guard limit is applied without a prompt", async () => {
		const w = await setup();
		for (let i = 0; i < 15; i++) w.fs.put(`${DIR}/snippets/s${i}.css`, `s${i}{}`, LOCAL_MTIME);
		const { h, c } = harness(w, { syncConfig: true, configSeed: "upload" });
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(h.guards).toEqual([]);
		expect(w.server.current(".obsidian/snippets/s14.css")).not.toBeNull();
	});

	it("a later pass without a seed counts config actions toward the guard", async () => {
		const w = await setup();
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		await c.pass();
		await manyConfigFiles(w.server);
		await c.pass();
		expect(h.last().kind).toBe("confirm");
		expect(h.guards).toHaveLength(1);
		expect(w.fs.files.has(`${DIR}/snippets/s0.css`)).toBe(false);
	});
});

describe("seedApplied (ruling 2)", () => {
	it("is called once after a seed pass that ends ok", async () => {
		const w = await setup();
		await pushSealed(w.server, ".obsidian/app.json", "{}");
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(h.seedApplied).toBe(1);
		await c.pass();
		expect(h.seedApplied).toBe(1);
	});

	it("is called after a seed pass that moved nothing", async () => {
		const w = await setup();
		const { h, c } = harness(w, { syncConfig: true, configSeed: "upload" });
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(h.seedApplied).toBe(1);
	});

	it("is not called after a pass without a seed", async () => {
		const w = await setup();
		const { h, c } = harness(w, { syncConfig: true });
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(h.seedApplied).toBe(0);
	});

	it("is not called with config sync off", async () => {
		const w = await setup();
		const { h, c } = harness(w);
		await c.pass();
		expect(h.seedApplied).toBe(0);
	});

	it("is not called after a seed pass that fails; the next pass retries the seed", async () => {
		const w = await setup();
		await pushSealed(w.server, ".obsidian/app.json", "{}");
		w.remote.during("changes", () => {
			throw new Error("network down");
		});
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		await c.pass();
		expect(h.last().kind).toBe("error");
		expect(h.seedApplied).toBe(0);
		expect(h.configChanged).toBe(0);
		expect(h.settings.configSeed).toBe("download");
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(h.seedApplied).toBe(1);
		expect(w.fs.text(`${DIR}/app.json`)).toBe("{}");
	});

	it("is not called after a seed pass ended by stop()", async () => {
		const w = await setup();
		for (let i = 0; i < 3; i++) await pushSealed(w.server, `.obsidian/snippets/s${i}.css`, "x{}");
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		h.onStatus = (s) => {
			if (s.kind === "syncing" && s.done === 1) c.stop();
		};
		await c.pass();
		expect(h.statuses.filter((s) => s.kind === "ok")).toEqual([]);
		expect(h.seedApplied).toBe(0);
		expect(h.configChanged).toBe(0);
	});
});

describe("onConfigChanged (ruling 2)", () => {
	it("is called once after an ok pass that wrote config files", async () => {
		const w = await setup();
		await pushSealed(w.server, ".obsidian/app.json", "{}");
		await pushSealed(w.server, ".obsidian/hotkeys.json", "{}");
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		await c.pass();
		expect(h.configChanged).toBe(1);
	});

	it("is called after an ok pass that trashed a config file", async () => {
		const w = await setup();
		await pushSealed(w.server, ".obsidian/snippets/a.css", "a{}");
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		await c.pass();
		w.server.removePath("mac", ".obsidian/snippets/a.css");
		h.configChanged = 0;
		await c.pass();
		expect(w.fs.files.has(`${DIR}/snippets/a.css`)).toBe(false);
		expect(h.configChanged).toBe(1);
	});

	it("is not called after a pass that changed no config file", async () => {
		const w = await setup();
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		await c.pass();
		await w.server.pushText("mac", "n.md", "n\n", REMOTE_MTIME);
		w.fs.put(`${DIR}/app.json`, '{"local":1}', LOCAL_MTIME);
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(w.fs.text("n.md")).toBe("n\n");
		expect(h.configChanged).toBe(0);
	});

	it("is not called while the guard prompt is open or after dismiss; it is called after confirm", async () => {
		const w = await setup();
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		await c.pass();
		await manyConfigFiles(w.server);
		await c.pass();
		expect(h.last().kind).toBe("confirm");
		expect(h.configChanged).toBe(0);
		c.dismiss();
		expect(h.configChanged).toBe(0);
		await c.pass();
		expect(h.last().kind).toBe("confirm");
		await c.confirm();
		expect(h.last().kind).toBe("ok");
		expect(h.configChanged).toBe(1);
		expect(h.seedApplied).toBe(1);
	});

	it("is not called after an error", async () => {
		const w = await setup();
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		await c.pass();
		await pushSealed(w.server, ".obsidian/app.json", "{}");
		w.remote.during("blob", () => {
			throw new Error("network down");
		});
		await c.pass();
		expect(h.last().kind).toBe("error");
		expect(h.configChanged).toBe(0);
	});
});

describe("review round 1 ruling 3: config sync on without an e2e key", () => {
	it("the pass runs without config, seedApplied is not called and the seed stays set", async () => {
		const w = await setup();
		await pushSealed(w.server, ".obsidian/app.json", "{}");
		await w.server.pushText("mac", "n.md", "n\n", REMOTE_MTIME);
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		h.noKey = true;
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(w.fs.text("n.md")).toBe("n\n");
		expect(w.fs.files.has(`${DIR}/app.json`)).toBe(false);
		expect(h.seedApplied).toBe(0);
		expect(h.configChanged).toBe(0);
		expect(h.settings.configSeed).toBe("download");
	});

	it("once the key is present, the next pass applies the kept seed and calls seedApplied", async () => {
		const w = await setup();
		await pushSealed(w.server, ".obsidian/app.json", "{}");
		const { h, c } = harness(w, { syncConfig: true, configSeed: "download" });
		h.noKey = true;
		await c.pass();
		h.noKey = false;
		await c.pass();
		expect(h.last().kind).toBe("ok");
		expect(w.fs.text(`${DIR}/app.json`)).toBe("{}");
		expect(h.seedApplied).toBe(1);
		expect(h.settings.configSeed).toBeUndefined();
	});
});
