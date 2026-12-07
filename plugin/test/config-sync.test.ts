/**
 * Task 17 (docs/tasks/17-config-sync.md): config folder sync and script folders, engine side.
 * Two devices share one FakeServer. "mac" uses configDir `.obsidian`; "phone" uses `.phone-config`,
 * so the `<configDir>/x` ↔ `.obsidian/x` mapping is visible. The FakeServer follows design 5
 * (config pushes always stored, config deletes ignore base).
 */
import { describe, expect, it } from "vitest";
import { openConfig, sealConfig } from "../../shared/e2e.js";
import { CONFIG_NEVER_SYNCED, CONFIG_PREFIX, MAX_BODY } from "../../shared/protocol.js";
import { SyncEngine, type EngineDeps } from "../src/engine/engine.js";
import type { Action, Plan, RunResult } from "../src/engine/types.js";
import { DirectRemote, FakeServer, MemFs, MemState, SERVER_CONFIG_PREFIX, bytes, sha256, text } from "./fakes.js";
import { LOCAL_MTIME, LOCAL_NOW, REMOTE_MTIME, SEED_MTIME, fillers } from "./world.js";

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const WRONG_KEY = new Uint8Array(32).fill(9);
const PHONE_DIR = ".phone-config";
const THIRD = "tablet";

type Seed = "upload" | "download";
interface EngineOpts {
	/** Default true. */
	config?: boolean;
	seed?: Seed;
	scriptFolders?: string[];
	key?: Uint8Array;
}

class Device {
	fs = new MemFs();
	store = new MemState();
	remote: DirectRemote;
	constructor(
		readonly server: FakeServer,
		readonly id: string,
		readonly dir: string,
	) {
		this.remote = new DirectRemote(server, id);
	}

	engine(o: EngineOpts = {}): SyncEngine {
		const deps: Record<string, unknown> = { fs: this.fs, remote: this.remote, state: this.store, hash: sha256, now: () => LOCAL_NOW };
		if (o.config ?? true) deps.config = o.seed === undefined ? { dir: this.dir, key: o.key ?? KEY } : { dir: this.dir, key: o.key ?? KEY, seed: o.seed };
		if (o.scriptFolders !== undefined) deps.scriptFolders = o.scriptFolders;
		return new SyncEngine(deps as unknown as EngineDeps);
	}

	async run(o: EngineOpts = {}): Promise<RunResult> {
		this.resetCalls();
		const r = await this.engine(o).run();
		expect(r.stopped, `guard tripped on ${this.id}: ${r.plan.guard.reason ?? ""}`).toBe(false);
		return r;
	}

	resetCalls(): void {
		this.fs.calls = [];
		this.remote.calls = [];
		this.store.calls = [];
	}

	/** fs write/trash and remote push/delete since the last reset. */
	transfers(): string[] {
		return [...this.fs.calls.filter((c) => c.startsWith("write ") || c.startsWith("trash ")), ...this.remote.calls.filter((c) => c.startsWith("push ") || c.startsWith("delete "))];
	}

	/** Local path in this device's config folder. */
	cfg(rel: string): string {
		return `${this.dir}/${rel}`;
	}
}

/** Server path of a config file. */
function srv(rel: string): string {
	return `${SERVER_CONFIG_PREFIX}${rel}`;
}

interface Pair {
	server: FakeServer;
	mac: Device;
	phone: Device;
}

/** Both devices synced with 40 filler notes, config sync off so far. */
async function pair(): Promise<Pair> {
	const server = new FakeServer();
	const mac = new Device(server, "mac", ".obsidian");
	const phone = new Device(server, "phone", PHONE_DIR);
	for (const [p, t] of Object.entries(fillers(40))) mac.fs.put(p, t, SEED_MTIME);
	for (const d of [mac, mac, phone, phone]) await d.run({ config: false });
	mac.resetCalls();
	phone.resetCalls();
	return { server, mac, phone };
}

/** Decrypted server content at a server config path, or undefined if absent, or null if it does not open. */
async function serverPlain(server: FakeServer, path: string, key = KEY): Promise<string | null | undefined> {
	const c = server.current(path);
	if (c === null) return undefined;
	const opened = await openConfig(key, path, server.blobs.get(c.hash!)!);
	return opened === null ? null : text(opened);
}

/** Another device writes a sealed config file to the server. */
async function pushSealed(server: FakeServer, path: string, content: string, opts: { key?: Uint8Array; aadPath?: string; device?: string; mtime?: number } = {}): Promise<void> {
	const sealed = await sealConfig(opts.key ?? KEY, opts.aadPath ?? path, bytes(content));
	await server.push(opts.device ?? THIRD, { path, base: server.current(path)?.hash ?? null, mtime: opts.mtime ?? REMOTE_MTIME }, sealed);
}

function skips(plan: Plan, reason: string): string[] {
	return plan.actions.filter((a): a is Extract<Action, { kind: "skip" }> => a.kind === "skip" && a.reason === reason).map((a) => a.path);
}

function serverPaths(server: FakeServer): string[] {
	return Object.keys(server.snapshot());
}

/** Paths under the config folder on the server, or anywhere, containing a conflict marker. */
function conflictCopies(paths: string[]): string[] {
	return paths.filter((p) => p.includes("(conflict "));
}

const NEVER_LOCAL = ["community-plugins.json", "core-plugins.json", "workspace.json", "workspace-mobile.json", "plugins/vault-sync/data.json", "plugins/vault-sync/main.js", "themes/.DS_Store"];

describe("protocol constants (task 17 interfaces)", () => {
	it("CONFIG_PREFIX is .obsidian/", () => {
		expect(CONFIG_PREFIX).toBe(".obsidian/");
	});

	it("CONFIG_NEVER_SYNCED lists the workspace, plugin-list and vault-sync entries", () => {
		expect([...CONFIG_NEVER_SYNCED].sort()).toEqual(["community-plugins.json", "core-plugins.json", "plugins/vault-sync/", "workspace-mobile.json", "workspace.json"]);
	});
});

describe("config sync off (AC1)", () => {
	it("a server config change is not downloaded and a local config file is not pushed", async () => {
		const { server, mac } = await pair();
		await pushSealed(server, srv("app.json"), '{"remote":1}');
		mac.fs.put(".obsidian/app.json", '{"local":1}', LOCAL_MTIME);
		mac.fs.put(".obsidian/hotkeys.json", "{}", LOCAL_MTIME);
		const r = await mac.run({ config: false });
		expect(mac.transfers()).toEqual([]);
		expect(mac.fs.text(".obsidian/app.json")).toBe('{"local":1}');
		expect(server.current(srv("hotkeys.json"))).toBeNull();
		expect(r.configChanged).toBe(false);
	});
});

describe("a config file moves between devices encrypted (AC2)", () => {
	it("a file pushed by one device appears decrypted at the other device's configDir", async () => {
		const { server, mac, phone } = await pair();
		mac.fs.put(".obsidian/app.json", '{"theme":"dark"}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		await phone.run({ seed: "download" });
		expect(phone.fs.text(phone.cfg("app.json"))).toBe('{"theme":"dark"}');
		expect(phone.fs.files.has(".obsidian/app.json")).toBe(false);
		expect(await serverPlain(server, srv("app.json"))).toBe('{"theme":"dark"}');
	});

	it("the server object is ciphertext, not the plaintext", async () => {
		const { server, mac } = await pair();
		const plain = '{"theme":"dark","marker":"plaintext-marker"}';
		mac.fs.put(".obsidian/app.json", plain, LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		const c = server.current(srv("app.json"));
		expect(c).not.toBeNull();
		expect(c!.hash).not.toBe(await sha256(bytes(plain)));
		const stored = server.blobs.get(c!.hash!)!;
		expect(text(stored)).not.toContain("plaintext-marker");
		expect(await openConfig(KEY, srv("app.json"), stored)).not.toBeNull();
	});

	it("a file pushed from a non-default configDir lands under .obsidian/ on the server", async () => {
		const { server, mac, phone } = await pair();
		await mac.run({ seed: "upload" });
		await phone.run({ seed: "download" });
		phone.fs.put(phone.cfg("hotkeys.json"), '{"k":1}', LOCAL_MTIME);
		await phone.run();
		expect(await serverPlain(server, srv("hotkeys.json"))).toBe('{"k":1}');
		expect(serverPaths(server).filter((p) => p.startsWith(`${PHONE_DIR}/`))).toEqual([]);
		await mac.run();
		expect(mac.fs.text(".obsidian/hotkeys.json")).toBe('{"k":1}');
	});

	it("an edit after setup reaches the other device on its next pass", async () => {
		const { mac, phone } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		await phone.run({ seed: "download" });
		mac.fs.put(".obsidian/app.json", '{"v":2}', LOCAL_MTIME + 1);
		await mac.run();
		await phone.run();
		expect(phone.fs.text(phone.cfg("app.json"))).toBe('{"v":2}');
	});

	it("a config file deleted on one device is trashed on the other", async () => {
		const { server, mac, phone } = await pair();
		mac.fs.put(".obsidian/snippets/a.css", "a{}", LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		await phone.run({ seed: "download" });
		mac.fs.remove(".obsidian/snippets/a.css");
		await mac.run();
		expect(server.current(srv("snippets/a.css"))).toBeNull();
		await phone.run();
		expect(phone.fs.files.has(phone.cfg("snippets/a.css"))).toBe(false);
		expect(phone.fs.trashed.has(phone.cfg("snippets/a.css"))).toBe(true);
	});
});

describe("never-synced config files (AC3)", () => {
	for (const seed of ["upload", "download"] as const) {
		it(`${seed} seed: never-synced local files are not pushed and stay untouched`, async () => {
			const { server, mac } = await pair();
			for (const rel of NEVER_LOCAL) mac.fs.put(mac.cfg(rel), `local ${rel}`, LOCAL_MTIME);
			mac.fs.put(".obsidian/plugins/other/data.json", "{}", LOCAL_MTIME);
			if (seed === "download") await pushSealed(server, srv("plugins/other/data.json"), "{}");
			await mac.run({ seed });
			expect(serverPaths(server).filter((p) => p.startsWith(SERVER_CONFIG_PREFIX))).toEqual([srv("plugins/other/data.json")]);
			for (const rel of NEVER_LOCAL) {
				expect(mac.fs.text(mac.cfg(rel))).toBe(`local ${rel}`);
				expect(mac.fs.trashed.has(mac.cfg(rel))).toBe(false);
			}
		});

		it(`${seed} seed: never-synced server files are not pulled`, async () => {
			const { server, phone } = await pair();
			for (const rel of NEVER_LOCAL) await pushSealed(server, srv(rel), `server ${rel}`);
			await pushSealed(server, srv("app.json"), "{}");
			phone.fs.put(phone.cfg("workspace.json"), "phone workspace", LOCAL_MTIME);
			await phone.run({ seed });
			for (const rel of NEVER_LOCAL) expect(phone.fs.calls).not.toContain(`write ${phone.cfg(rel)}`);
			expect(phone.fs.text(phone.cfg("workspace.json"))).toBe("phone workspace");
			expect(phone.fs.files.has(phone.cfg("community-plugins.json"))).toBe(false);
		});
	}

	it("after setup, edits to never-synced files on either side move nothing", async () => {
		const { server, mac } = await pair();
		await mac.run({ seed: "upload" });
		for (const rel of NEVER_LOCAL) {
			mac.fs.put(mac.cfg(rel), `edited ${rel}`, LOCAL_MTIME + 5);
			await pushSealed(server, srv(rel), `server ${rel}`);
		}
		await mac.run();
		expect(mac.fs.calls.filter((c) => c.startsWith("write ") || c.startsWith("trash "))).toEqual([]);
		expect(mac.remote.calls.filter((c) => c.startsWith("push ") || c.startsWith("delete "))).toEqual([]);
		for (const rel of NEVER_LOCAL) expect(mac.fs.text(mac.cfg(rel))).toBe(`edited ${rel}`);
	});

	it("plugins/vault-sync/ is matched as a folder: plugins/vault-sync-extra/ syncs", async () => {
		const { server, mac } = await pair();
		mac.fs.put(".obsidian/plugins/vault-sync-extra/data.json", '{"x":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		expect(await serverPlain(server, srv("plugins/vault-sync-extra/data.json"))).toBe('{"x":1}');
	});

	it("a non-default configDir's vault-sync folder is not pushed", async () => {
		const { server, phone } = await pair();
		phone.fs.put(phone.cfg("plugins/vault-sync/data.json"), "{}", LOCAL_MTIME);
		await phone.run({ seed: "upload" });
		expect(server.current(srv("plugins/vault-sync/data.json"))).toBeNull();
	});
});

describe("seed modes (AC4)", () => {
	it("upload pushes every local config file and overwrites a differing server version", async () => {
		const { server, mac } = await pair();
		await pushSealed(server, srv("app.json"), '{"server":1}');
		mac.fs.put(".obsidian/app.json", '{"local":1}', LOCAL_MTIME);
		mac.fs.put(".obsidian/appearance.json", '{"a":1}', LOCAL_MTIME);
		mac.fs.put(".obsidian/themes/Min/theme.css", "body{}", LOCAL_MTIME);
		const r = await mac.run({ seed: "upload" });
		expect(await serverPlain(server, srv("app.json"))).toBe('{"local":1}');
		expect(await serverPlain(server, srv("appearance.json"))).toBe('{"a":1}');
		expect(await serverPlain(server, srv("themes/Min/theme.css"))).toBe("body{}");
		expect(mac.fs.text(".obsidian/app.json")).toBe('{"local":1}');
		expect(r.conflicts).toEqual([]);
		expect(conflictCopies(serverPaths(server))).toEqual([]);
	});

	it("download pulls every server config file and trashes local ones not on the server", async () => {
		const { server, phone } = await pair();
		await pushSealed(server, srv("app.json"), '{"server":1}');
		await pushSealed(server, srv("snippets/s.css"), "s{}");
		phone.fs.put(phone.cfg("app.json"), '{"phone":1}', LOCAL_MTIME);
		phone.fs.put(phone.cfg("snippets/old.css"), "old{}", LOCAL_MTIME);
		phone.fs.put(phone.cfg("workspace.json"), "ws", LOCAL_MTIME);
		await phone.run({ seed: "download" });
		expect(phone.fs.text(phone.cfg("app.json"))).toBe('{"server":1}');
		expect(phone.fs.text(phone.cfg("snippets/s.css"))).toBe("s{}");
		expect(phone.fs.files.has(phone.cfg("snippets/old.css"))).toBe(false);
		expect(phone.fs.trashed.has(phone.cfg("snippets/old.css"))).toBe(true);
		expect(phone.fs.text(phone.cfg("workspace.json"))).toBe("ws");
		expect(await serverPlain(server, srv("app.json"))).toBe('{"server":1}');
		expect(server.current(srv("snippets/old.css"))).toBeNull();
	});

	it("download pushes nothing to the server", async () => {
		const { server, phone } = await pair();
		await pushSealed(server, srv("app.json"), '{"server":1}');
		phone.fs.put(phone.cfg("app.json"), '{"phone":1}', LOCAL_MTIME);
		const head = server.head();
		await phone.run({ seed: "download" });
		expect(phone.remote.calls.filter((c) => c.startsWith("push ") || c.startsWith("delete "))).toEqual([]);
		expect(server.head()).toBe(head);
	});

	for (const seed of ["upload", "download"] as const) {
		it(`after a ${seed} seed, the next pass without a seed moves nothing`, async () => {
			const { server, mac } = await pair();
			await pushSealed(server, srv("app.json"), '{"server":1}');
			mac.fs.put(".obsidian/app.json", '{"local":1}', LOCAL_MTIME);
			mac.fs.put(".obsidian/hotkeys.json", "{}", LOCAL_MTIME);
			await mac.run({ seed });
			await mac.run();
			expect(mac.transfers()).toEqual([]);
		});
	}
});

describe("change detection uses the plaintext hash (AC5)", () => {
	it("an unchanged config file is not pushed again", async () => {
		const { mac } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		await mac.run();
		expect(mac.transfers()).toEqual([]);
	});

	it("a config file whose mtime changed but whose content did not is not pushed", async () => {
		const { mac } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME + 100);
		await mac.run();
		expect(mac.transfers()).toEqual([]);
	});

	it("a changed config file is pushed", async () => {
		const { server, mac } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		mac.fs.put(".obsidian/app.json", '{"v":22}', LOCAL_MTIME + 100);
		await mac.run();
		expect(mac.transfers()).toEqual(["push .obsidian/app.json"]);
		expect(await serverPlain(server, srv("app.json"))).toBe('{"v":22}');
	});

	it("a downloaded config file is not pushed back", async () => {
		const { mac, phone } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		await phone.run({ seed: "download" });
		await phone.run();
		expect(phone.transfers()).toEqual([]);
		mac.fs.put(".obsidian/app.json", '{"v":2}', LOCAL_MTIME + 1);
		await mac.run();
		await phone.run();
		await phone.run();
		expect(phone.transfers()).toEqual([]);
		await mac.run();
		expect(mac.transfers()).toEqual([]);
	});

	it("FileState keeps the server hash in hash and the plaintext SHA-256 in plain", async () => {
		const { server, mac } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		const s = mac.store.state.files[".obsidian/app.json"];
		expect(s).toBeDefined();
		expect(s!.hash).toBe(server.current(srv("app.json"))!.hash);
		expect((s as { plain?: string }).plain).toBe(await sha256(bytes('{"v":1}')));
	});

	it("saved state is keyed by server path on a device with a custom configDir (ruling)", async () => {
		const { server, mac, phone } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		await phone.run({ seed: "download" });
		const keys = Object.keys(phone.store.state.files);
		expect(keys).toContain(".obsidian/app.json");
		expect(keys.filter((k) => k.startsWith(`${PHONE_DIR}/`))).toEqual([]);
		const s = phone.store.state.files[".obsidian/app.json"]!;
		expect(s.hash).toBe(server.current(srv("app.json"))!.hash);
		expect((s as { plain?: string }).plain).toBe(await sha256(bytes('{"v":1}')));
		phone.fs.put(phone.cfg("hotkeys.json"), "{}", LOCAL_MTIME);
		await phone.run();
		expect(Object.keys(phone.store.state.files)).toContain(".obsidian/hotkeys.json");
		expect(Object.keys(phone.store.state.files).filter((k) => k.startsWith(`${PHONE_DIR}/`))).toEqual([]);
	});

	it("a note keeps today's FileState without plain", async () => {
		const { mac } = await pair();
		mac.fs.put("n.md", "n\n", LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		expect("plain" in mac.store.state.files["n.md"]!).toBe(false);
	});
});

describe("a server config object that does not open (AC6)", () => {
	const cases: [string, { key?: Uint8Array; aadPath?: string }][] = [
		["sealed with another key", { key: WRONG_KEY }],
		["sealed for another path", { aadPath: srv("other.json") }],
	];
	for (const [name, opts] of cases) {
		it(`${name}: skipped with undecryptable, local file untouched`, async () => {
			const { server, mac } = await pair();
			mac.fs.put(".obsidian/app.json", '{"mine":1}', LOCAL_MTIME);
			await mac.run({ seed: "upload" });
			await pushSealed(server, srv("app.json"), '{"bad":1}', opts);
			const r = await mac.run();
			expect(skips(r.plan, "undecryptable")).toContain(".obsidian/app.json");
			expect(mac.fs.text(".obsidian/app.json")).toBe('{"mine":1}');
			expect(mac.fs.calls).not.toContain("write .obsidian/app.json");
			expect(r.configChanged).toBe(false);
		});
	}

	it("bytes that are not a sealed object are skipped with undecryptable on a new path", async () => {
		const { server, mac } = await pair();
		await mac.run({ seed: "upload" });
		await server.push(THIRD, { path: srv("plain.json"), base: null, mtime: REMOTE_MTIME }, bytes('{"not":"sealed"}'));
		const r = await mac.run();
		expect(skips(r.plan, "undecryptable")).toContain(".obsidian/plain.json");
		expect(mac.fs.files.has(".obsidian/plain.json")).toBe(false);
	});

	it("download seed: an undecryptable server file leaves the local file in place", async () => {
		const { server, phone } = await pair();
		await pushSealed(server, srv("app.json"), '{"bad":1}', { key: WRONG_KEY });
		phone.fs.put(phone.cfg("app.json"), '{"phone":1}', LOCAL_MTIME);
		const r = await phone.run({ seed: "download" });
		expect(phone.fs.text(phone.cfg("app.json"))).toBe('{"phone":1}');
		expect(phone.fs.trashed.has(phone.cfg("app.json"))).toBe(false);
		expect(skips(r.plan, "undecryptable").length).toBe(1);
	});
});

describe("concurrent changes to one config file (AC7)", () => {
	it("the later push is stored, no conflict copy exists, and the earlier version is in history", async () => {
		const { server, mac, phone } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":0}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		await phone.run({ seed: "download" });
		mac.fs.put(".obsidian/app.json", '{"v":"mac"}', LOCAL_MTIME + 1);
		phone.fs.put(phone.cfg("app.json"), '{"v":"phone"}', LOCAL_MTIME + 2);
		await mac.run();
		const macChange = server.current(srv("app.json"))!;
		const r = await phone.run();
		expect(r.conflicts).toEqual([]);
		expect(r.copies).toEqual([]);
		expect(r.merged).toEqual([]);
		expect(await serverPlain(server, srv("app.json"))).toBe('{"v":"phone"}');
		expect(phone.fs.text(phone.cfg("app.json"))).toBe('{"v":"phone"}');
		await mac.run();
		expect(mac.fs.text(".obsidian/app.json")).toBe('{"v":"phone"}');
		expect(conflictCopies(serverPaths(server))).toEqual([]);
		expect(conflictCopies([...mac.fs.files.keys(), ...phone.fs.files.keys()])).toEqual([]);
		expect(server.log.some((c) => c.kind === "conflict-copy")).toBe(false);
		const earlier = server.log.find((c) => c.seq === macChange.seq)!;
		expect(text((await openConfig(KEY, srv("app.json"), server.blobs.get(earlier.hash!)!))!)).toBe('{"v":"mac"}');
	});
});

describe("RunResult.configChanged (AC9)", () => {
	it("is true after a pass that downloaded a config file", async () => {
		const { mac, phone } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		expect((await phone.run({ seed: "download" })).configChanged).toBe(true);
	});

	it("is true after a pass that trashed a config file", async () => {
		const { mac, phone } = await pair();
		mac.fs.put(".obsidian/snippets/a.css", "a{}", LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		await phone.run({ seed: "download" });
		mac.fs.remove(".obsidian/snippets/a.css");
		await mac.run();
		expect((await phone.run()).configChanged).toBe(true);
	});

	it("is false after a pass that only pushed config files", async () => {
		const { mac } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		expect((await mac.run({ seed: "upload" })).configChanged).toBe(false);
	});

	it("is false after a pass that only downloaded notes", async () => {
		const { mac, phone } = await pair();
		await mac.run({ seed: "upload" });
		await phone.run({ seed: "download" });
		mac.fs.put("n.md", "n\n", LOCAL_MTIME);
		await mac.run();
		const r = await phone.run();
		expect(phone.fs.text("n.md")).toBe("n\n");
		expect(r.configChanged).toBe(false);
	});

	it("is false after a pass that moved nothing", async () => {
		const { mac } = await pair();
		await mac.run({ seed: "upload" });
		expect((await mac.run()).configChanged).toBe(false);
	});
});

describe("script folders (AC10)", () => {
	it("local script files outside the script folders are skipped with script and not pushed", async () => {
		const { server, mac } = await pair();
		for (const p of ["Other/b.js", "Other/c.mjs", "d.cjs", "ScriptsX/e.js"]) mac.fs.put(p, "x", LOCAL_MTIME);
		const r = await mac.run({ config: false, scriptFolders: ["Scripts"] });
		expect(skips(r.plan, "script").sort()).toEqual(["Other/b.js", "Other/c.mjs", "ScriptsX/e.js", "d.cjs"]);
		for (const p of ["Other/b.js", "Other/c.mjs", "d.cjs", "ScriptsX/e.js"]) expect(server.current(p)).toBeNull();
	});

	it("local script files inside a script folder, nested included, sync", async () => {
		const { server, mac } = await pair();
		mac.fs.put("Scripts/a.js", "a", LOCAL_MTIME);
		mac.fs.put("Scripts/sub/b.mjs", "b", LOCAL_MTIME);
		mac.fs.put("Tools/js/c.cjs", "c", LOCAL_MTIME);
		const r = await mac.run({ config: false, scriptFolders: ["Scripts", "Tools/js"] });
		expect(skips(r.plan, "script")).toEqual([]);
		expect(server.textOf("Scripts/a.js")).toBe("a");
		expect(server.textOf("Scripts/sub/b.mjs")).toBe("b");
		expect(server.textOf("Tools/js/c.cjs")).toBe("c");
	});

	it("server script files outside the script folders are skipped with script and not downloaded", async () => {
		const { server, mac } = await pair();
		await server.pushText(THIRD, "Other/e.js", "evil()", REMOTE_MTIME);
		await server.pushText(THIRD, "Scripts/f.js", "ok()", REMOTE_MTIME);
		const r = await mac.run({ config: false, scriptFolders: ["Scripts"] });
		expect(skips(r.plan, "script")).toEqual(["Other/e.js"]);
		expect(mac.fs.files.has("Other/e.js")).toBe(false);
		expect(mac.fs.text("Scripts/f.js")).toBe("ok()");
	});

	it("with no script folders set, every script file outside the config folder is skipped both ways", async () => {
		const { server, mac } = await pair();
		mac.fs.put("a.js", "a", LOCAL_MTIME);
		await server.pushText(THIRD, "b.js", "b", REMOTE_MTIME);
		const r = await mac.run({ config: false });
		expect(skips(r.plan, "script").sort()).toEqual(["a.js", "b.js"]);
		expect(server.current("a.js")).toBeNull();
		expect(mac.fs.files.has("b.js")).toBe(false);
	});

	it("non-script files outside the script folders sync as before", async () => {
		const { server, mac } = await pair();
		mac.fs.put("Other/n.md", "n", LOCAL_MTIME);
		mac.fs.put("Other/data.json", "{}", LOCAL_MTIME);
		const r = await mac.run({ config: false, scriptFolders: [] });
		expect(skips(r.plan, "script")).toEqual([]);
		expect(server.textOf("Other/n.md")).toBe("n");
		expect(server.textOf("Other/data.json")).toBe("{}");
	});

	it("script files in the config folder follow config rules, not the script folders", async () => {
		const { server, mac, phone } = await pair();
		mac.fs.put(".obsidian/plugins/other/main.js", "plugin()", LOCAL_MTIME);
		const r = await mac.run({ seed: "upload", scriptFolders: [] });
		expect(skips(r.plan, "script")).toEqual([]);
		expect(await serverPlain(server, srv("plugins/other/main.js"))).toBe("plugin()");
		const p = await phone.run({ seed: "download", scriptFolders: [] });
		expect(skips(p.plan, "script")).toEqual([]);
		expect(phone.fs.text(phone.cfg("plugins/other/main.js"))).toBe("plugin()");
	});
});

describe("review round 1 ruling 1: upload seed deletes server-only config files", () => {
	it("server config files with no local copy are deleted; never-synced server files stay", async () => {
		const { server, mac } = await pair();
		await pushSealed(server, srv("themes/Old/theme.css"), "old{}");
		await pushSealed(server, srv("snippets/gone.css"), "gone{}");
		await pushSealed(server, srv("workspace.json"), "server ws");
		await pushSealed(server, srv("plugins/vault-sync/data.json"), "server vs");
		mac.fs.put(".obsidian/app.json", '{"local":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		expect(server.current(srv("themes/Old/theme.css"))).toBeNull();
		expect(server.current(srv("snippets/gone.css"))).toBeNull();
		expect(server.latest(srv("snippets/gone.css"))).toEqual(expect.objectContaining({ kind: "delete", device: "mac" }));
		expect(await serverPlain(server, srv("workspace.json"))).toBe("server ws");
		expect(await serverPlain(server, srv("plugins/vault-sync/data.json"))).toBe("server vs");
		expect(await serverPlain(server, srv("app.json"))).toBe('{"local":1}');
	});

	it("the deleted versions stay in history", async () => {
		const { server, mac } = await pair();
		await pushSealed(server, srv("snippets/gone.css"), "gone{}");
		const before = server.current(srv("snippets/gone.css"))!;
		await mac.run({ seed: "upload" });
		expect(server.blobs.has(before.hash!)).toBe(true);
		expect(server.log.some((c) => c.seq === before.seq)).toBe(true);
	});

	it("the upload seed writes and trashes nothing locally", async () => {
		const { server, mac } = await pair();
		await pushSealed(server, srv("snippets/gone.css"), "gone{}");
		mac.fs.put(".obsidian/app.json", "{}", LOCAL_MTIME);
		const r = await mac.run({ seed: "upload" });
		expect(mac.fs.calls.filter((c) => c.startsWith("write ") || c.startsWith("trash "))).toEqual([]);
		expect(r.configChanged).toBe(false);
	});

	it("the next pass after the upload seed moves nothing", async () => {
		const { server, mac } = await pair();
		await pushSealed(server, srv("snippets/gone.css"), "gone{}");
		await mac.run({ seed: "upload" });
		await mac.run();
		expect(mac.transfers()).toEqual([]);
	});
});

describe("review round 1 ruling 2: a config file whose sealed bytes exceed MAX_BODY", () => {
	// Sealed size = plaintext + 29 (version byte, 12-byte nonce, 16-byte tag).
	it("is a too-large skip and is not pushed", async () => {
		const { server, mac } = await pair();
		mac.fs.put(".obsidian/big.bin", new Uint8Array(MAX_BODY), LOCAL_MTIME);
		const r = await mac.run({ seed: "upload" });
		expect(skips(r.plan, "too-large")).toContain(".obsidian/big.bin");
		expect(server.current(srv("big.bin"))).toBeNull();
		expect(mac.remote.calls).not.toContain("push .obsidian/big.bin");
	});

	it("a plaintext whose sealed size is exactly MAX_BODY is pushed", async () => {
		const { server, mac } = await pair();
		mac.fs.put(".obsidian/fits.bin", new Uint8Array(MAX_BODY - 29), LOCAL_MTIME);
		const r = await mac.run({ seed: "upload" });
		expect(skips(r.plan, "too-large")).toEqual([]);
		expect(server.current(srv("fits.bin"))?.size).toBe(MAX_BODY);
	});
});

describe("task 30 AC11: an empty config file behaves as before", () => {
	it("a config file emptied locally is pushed, not restored", async () => {
		const { server, mac } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		mac.fs.put(".obsidian/app.json", "", LOCAL_MTIME + 100);
		const plan = await mac.engine().plan();
		expect(plan.actions.filter((a) => a.path === ".obsidian/app.json").map((a) => a.kind)).toEqual(["push"]);
		const r = await mac.run();
		expect(mac.transfers()).toEqual(["push .obsidian/app.json"]);
		expect(r.restored).toEqual([]);
		expect(mac.fs.text(".obsidian/app.json")).toBe("");
		expect(await serverPlain(server, srv("app.json"))).toBe("");
	});

	it("an empty config file with no state over a non-empty server version follows the download seed as before", async () => {
		const { server, mac, phone } = await pair();
		mac.fs.put(".obsidian/app.json", '{"v":1}', LOCAL_MTIME);
		await mac.run({ seed: "upload" });
		phone.fs.put(phone.cfg("app.json"), "", LOCAL_MTIME);
		const r = await phone.run({ seed: "download" });
		expect(r.restored).toEqual([]);
		expect(phone.fs.text(phone.cfg("app.json"))).toBe('{"v":1}');
		expect(await serverPlain(server, srv("app.json"))).toBe('{"v":1}');
	});
});
