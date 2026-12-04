import { describe, expect, it } from "vitest";
import type { ChangesResponse, DeleteResult, PushResult } from "../../shared/protocol.js";
import { deriveKeys, openResponse, sealResponse, type KeyBytes } from "../../shared/seal.js";
import { sealedRemote } from "../src/engine/client.js";
import { SyncEngine } from "../src/engine/engine.js";
import type { Remote } from "../src/engine/types.js";
import { FakeServer, MemFs, MemState, bytes, fileState, sealedServer, sha256, text, type SealedServerOpts } from "./fakes.js";

const HOST = "vault.example.com";
const DEVICE = "mac";
const NOW = Date.UTC(2026, 11, 3, 12, 0);

async function keys(): Promise<KeyBytes> {
	return deriveKeys(crypto.getRandomValues(new Uint8Array(32)));
}

function counterFrom(start: number) {
	let n = start;
	return { next: async () => ++n };
}

async function setup(opts: Partial<SealedServerOpts> & { counterStart?: number } = {}) {
	const server = new FakeServer();
	const k = await keys();
	const wire = sealedServer(server, { device: DEVICE, keys: k, ...opts });
	const remote: Remote = sealedRemote({ host: HOST, device: DEVICE, keys: k, counter: counterFrom(opts.counterStart ?? 0), post: wire.post, now: () => NOW });
	return { server, keys: k, remote, posts: wire.posts };
}

function json(b: Uint8Array | null): unknown {
	return JSON.parse(text(b!));
}

describe("sealedRemote speaks the sealed wire format (task 03 ruling 1)", () => {
	it("changes: POSTs to https://<host>/sync/changes with the device headers and the request JSON in the body", async () => {
		const { server, remote, posts } = await setup();
		await server.pushText("phone", "a.md", "a\n", 1);
		const r = await remote.changes(0, 50);
		expect(r).toEqual<ChangesResponse>(server.changes(0, 50));
		expect(posts).toHaveLength(1);
		const p = posts[0]!;
		expect(p.url).toBe(`https://${HOST}/sync/changes`);
		const h = Object.fromEntries(Object.entries(p.headers).map(([k, v]) => [k.toLowerCase(), v]));
		expect(h["x-vault-device"]).toBe(DEVICE);
		expect(h["x-vault-counter"]).toBe("1");
		expect(h["x-vault-time"]).toMatch(/^\d+$/);
		expect(p.status).toBe(200);
		expect(p.header).toEqual({});
		expect(json(p.body)).toEqual({ since: 0, limit: 50 });
	});

	it("changes without a limit sends only since", async () => {
		const { remote, posts } = await setup();
		await remote.changes(7);
		expect(json(posts[0]!.body)).toEqual({ since: 7 });
	});

	it("push: the PushRequest is the sealed header and the file bytes are the body", async () => {
		const { server, remote, posts } = await setup();
		const r = await remote.push({ path: "n.md", base: null, mtime: 123 }, bytes("hello\n"));
		expect(posts[0]!.url).toBe(`https://${HOST}/sync/push`);
		expect(posts[0]!.header).toEqual({ path: "n.md", base: null, mtime: 123 });
		expect(text(posts[0]!.body!)).toBe("hello\n");
		expect(r).toEqual<PushResult>({ result: "stored", change: server.current("n.md")! });
	});

	it("delete: the DeleteRequest is the body and the DeleteResult is returned", async () => {
		const { server, remote, posts } = await setup();
		await server.pushText("phone", "d.md", "d\n", 1);
		const base = server.current("d.md")!.hash!;
		const r = await remote.delete({ path: "d.md", base });
		expect(posts[0]!.url).toBe(`https://${HOST}/sync/delete`);
		expect(posts[0]!.header).toEqual({});
		expect(json(posts[0]!.body)).toEqual({ path: "d.md", base });
		expect(r).toEqual<DeleteResult>({ result: "deleted", change: server.latest("d.md")! });
	});

	it("has: sends { hashes } and returns the missing list", async () => {
		const { server, remote, posts } = await setup();
		await server.pushText("phone", "h.md", "held\n", 1);
		const held = await sha256(bytes("held\n"));
		const absent = await sha256(bytes("absent\n"));
		expect(await remote.has([held, absent])).toEqual([absent]);
		expect(json(posts[0]!.body)).toEqual({ hashes: [held, absent] });
	});

	it("blob: sends { hash } and returns the bytes from the reply body", async () => {
		const { server, remote, posts } = await setup();
		await server.pushText("phone", "b.md", "blob bytes\n", 1);
		const hash = server.current("b.md")!.hash!;
		expect(text(await remote.blob(hash))).toBe("blob bytes\n");
		expect(json(posts[0]!.body)).toEqual({ hash });
	});

	it("blob: a 404 throws with the status and the error from the sealed header", async () => {
		const { remote } = await setup();
		const missing = await sha256(bytes("nope"));
		await expect(remote.blob(missing)).rejects.toThrow(/404/);
		await expect(remote.blob(missing)).rejects.toThrow(/not found/);
	});

	it("each request takes the next value from the counter", async () => {
		const { remote, posts } = await setup({ counterStart: 41 });
		await remote.changes(0);
		await remote.changes(0);
		await remote.has([await sha256(bytes("x"))]);
		expect(posts.map((p) => p.counter)).toEqual([42, 43, 44]);
		expect(posts.map((p) => p.status)).toEqual([200, 200, 200]);
	});

	it("a non-2xx JSON reply throws an Error with the status and the opened error", async () => {
		const { remote } = await setup({ fail: { op: "changes", status: 400, error: "limit out of range" } });
		const e = await remote.changes(0).then(
			() => null,
			(x: unknown) => x,
		);
		expect(e).toBeInstanceOf(Error);
		expect((e as Error).message).toMatch(/400/);
		expect((e as Error).message).toMatch(/limit out of range/);
	});

	it("a 413 on push throws with the status", async () => {
		const { remote } = await setup({ fail: { op: "push", status: 413, error: "body too large" } });
		await expect(remote.push({ path: "x.md", base: null, mtime: 1 }, bytes("x"))).rejects.toThrow(/413/);
	});

	it("a 401 with an empty body throws without opening it", async () => {
		const k = await keys();
		let calls = 0;
		const remote = sealedRemote({
			host: HOST,
			device: DEVICE,
			keys: k,
			counter: counterFrom(0),
			post: async () => {
				calls++;
				return { status: 401, body: new Uint8Array() };
			},
			now: () => NOW,
		});
		await expect(remote.changes(0)).rejects.toThrow(/401/);
		expect(calls).toBe(1);
	});

	it("a request sealed with other keys is refused by the server and the client throws", async () => {
		const server = new FakeServer();
		const wire = sealedServer(server, { device: DEVICE, keys: await keys() });
		const remote = sealedRemote({ host: HOST, device: DEVICE, keys: await keys(), counter: counterFrom(0), post: wire.post, now: () => NOW });
		await expect(remote.changes(0)).rejects.toThrow(/401/);
	});

	it("a 200 reply that does not open throws", async () => {
		const { remote } = await setup({
			tamper: (r) => {
				const b = new Uint8Array(r.body);
				b[b.length - 1]! ^= 1;
				return { status: r.status, body: b };
			},
		});
		await expect(remote.changes(0)).rejects.toThrow();
	});

	it("a 200 reply sealed for a different counter throws", async () => {
		let k!: KeyBytes;
		const { remote, keys: kk } = await setup({
			tamper: async (r, call) => {
				const opened = await openResponse(k, DEVICE, call.counter, r.body);
				return { status: r.status, body: await sealResponse(k, DEVICE, call.counter + 1, opened!.header, opened!.body) };
			},
		});
		k = kk;
		await expect(remote.changes(0)).rejects.toThrow();
	});
});

describe("sealedRemote time and has batching (phase 1 rulings 1 and 4)", () => {
	it("X-Vault-Time is now() in milliseconds floored to unix seconds (ruling 1)", async () => {
		const server = new FakeServer();
		const k = await keys();
		const wire = sealedServer(server, { device: DEVICE, keys: k });
		const ms = NOW + 999;
		const remote = sealedRemote({ host: HOST, device: DEVICE, keys: k, counter: counterFrom(0), post: wire.post, now: () => ms });
		await remote.changes(0);
		const h = Object.fromEntries(Object.entries(wire.posts[0]!.headers).map(([key, v]) => [key.toLowerCase(), v]));
		expect(h["x-vault-time"]).toBe(String(Math.floor(ms / 1000)));
		expect(wire.posts[0]!.status).toBe(200);
	});

	it("has with more than 1,000 hashes is split into calls of at most 1,000 and the missing lists are joined (ruling 4)", async () => {
		const { server, remote, posts } = await setup();
		await server.pushText("phone", "h.md", "held\n", 1);
		const held = await sha256(bytes("held\n"));
		const hashes = Array.from({ length: 2500 }, (_, i) => i.toString(16).padStart(64, "0"));
		hashes[1500] = held;
		const missing = await remote.has(hashes);
		expect(posts.map((p) => (json(p.body) as { hashes: string[] }).hashes.length)).toEqual([1000, 1000, 500]);
		expect(posts.flatMap((p) => (json(p.body) as { hashes: string[] }).hashes)).toEqual(hashes);
		expect(posts.every((p) => p.status === 200)).toBe(true);
		expect(missing).toEqual(hashes.filter((h) => h !== held));
	});

	it("has with exactly 1,000 hashes makes one call (ruling 4)", async () => {
		const { remote, posts } = await setup();
		const hashes = Array.from({ length: 1000 }, (_, i) => i.toString(16).padStart(64, "0"));
		expect(await remote.has(hashes)).toEqual(hashes);
		expect(posts).toHaveLength(1);
	});

	it("has with no hashes returns [] without a request (ruling 4)", async () => {
		const { remote, posts } = await setup();
		expect(await remote.has([])).toEqual([]);
		expect(posts).toHaveLength(0);
	});
});

describe("the engine syncs over sealedRemote", () => {
	it("pushes a local create and downloads a remote create through the sealed transport", async () => {
		const { server, keys: k } = await setup();
		const wire = sealedServer(server, { device: DEVICE, keys: k });
		const remote = sealedRemote({ host: HOST, device: DEVICE, keys: k, counter: counterFrom(0), post: wire.post, now: () => NOW });
		const fs = new MemFs();
		const state = new MemState();
		fs.put("mine.md", "mine\n", 2_000);
		await server.pushText("phone", "theirs/t.md", "theirs\n", 5_000);
		const engine = new SyncEngine({ fs, remote, state, hash: sha256, now: () => NOW });
		const r = await engine.run();
		expect(r.stopped).toBe(false);
		expect(server.textOf("mine.md")).toBe("mine\n");
		expect(fs.text("theirs/t.md")).toBe("theirs\n");
		expect(fs.files.get("theirs/t.md")!.mtime).toBe(5_000);
		expect(state.state.files["mine.md"]).toEqual(fileState(server.current("mine.md")!));
		expect(state.state.files["theirs/t.md"]).toEqual(fileState(server.current("theirs/t.md")!));
		expect(wire.posts.every((p) => p.status === 200)).toBe(true);
	});
});
