import { describe, expect, it } from "vitest";
import type { Policy, PolicyRule, PolicyRules, PolicySetResponse } from "../../shared/protocol.js";
import { deriveKeys, openRequest, sealResponse, type KeyBytes } from "../../shared/seal.js";
import { PolicyEditor } from "../src/adapter/policy.js";
import { sealedPolicy, type PolicyRemote } from "../src/engine/client.js";

const HOST = "vault.example.com";
const DEVICE = "mac";
const NOW = Date.UTC(2026, 11, 4, 12, 0);
const ENC = new TextEncoder();
const DEC = new TextDecoder();

const V1: Policy = {
	api: [{ folder: "", access: "read" }],
	mcp: [{ folder: "", access: "hidden" }],
	version: 1,
	updated: NOW,
	device: "phone",
};

interface Seen {
	url: string;
	headers: Record<string, string>;
	op: string;
	counter: number;
	header: unknown;
	request: unknown;
}

/** A sealed server stub: opens each request and answers with `answer(op, request)` sealed for the same counter. */
async function wire(answer: (op: string, request: unknown) => { status: number; json: unknown }) {
	const keys: KeyBytes = await deriveKeys(crypto.getRandomValues(new Uint8Array(32)));
	const seen: Seen[] = [];
	const post = async (url: string, headers: Record<string, string>, body: Uint8Array) => {
		const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
		const op = new URL(url).pathname.slice("/sync/".length);
		const counter = Number(h["x-vault-counter"]);
		const opened = await openRequest(keys, op, h["x-vault-device"] ?? "", counter, Number(h["x-vault-time"]), body);
		if (opened === null) return { status: 401, body: new Uint8Array() };
		const request = JSON.parse(DEC.decode(opened.body)) as unknown;
		seen.push({ url, headers: h, op, counter, header: opened.header, request });
		const a = answer(op, request);
		return { status: a.status, body: await sealResponse(keys, DEVICE, counter, {}, ENC.encode(JSON.stringify(a.json))) };
	};
	let n = 0;
	const remote = sealedPolicy({ host: HOST, device: DEVICE, keys, counter: { next: async () => ++n }, post, now: () => NOW });
	return { remote, seen };
}

describe("sealedPolicy (AC17)", () => {
	it("get: seals policy-get with header {} and body {} and returns the Policy", async () => {
		const { remote, seen } = await wire(() => ({ status: 200, json: V1 }));
		expect(await remote.get()).toEqual(V1);
		expect(seen).toHaveLength(1);
		const s = seen[0]!;
		expect(s.url).toBe(`https://${HOST}/sync/policy-get`);
		expect(s.op).toBe("policy-get");
		expect(s.headers["x-vault-device"]).toBe(DEVICE);
		expect(s.headers["x-vault-counter"]).toBe("1");
		expect(s.headers["x-vault-time"]).toBe(String(Math.floor(NOW / 1000)));
		expect(s.header).toEqual({});
		expect(s.request).toEqual({});
	});

	it("set: seals policy-set with the rules and base in the body and returns stored", async () => {
		const rules: PolicyRules = { api: [{ folder: "Projects", access: "write" }], mcp: [] };
		const stored: PolicySetResponse = { result: "stored", policy: { ...rules, version: 2, updated: NOW, device: DEVICE } };
		const { remote, seen } = await wire(() => ({ status: 200, json: stored }));
		expect(await remote.set(rules, 1)).toEqual(stored);
		expect(seen[0]!.url).toBe(`https://${HOST}/sync/policy-set`);
		expect(seen[0]!.header).toEqual({});
		expect(seen[0]!.request).toEqual({ api: rules.api, mcp: rules.mcp, base: 1 });
	});

	it("set: returns a stale reply as is", async () => {
		const stale: PolicySetResponse = { result: "stale", policy: V1 };
		const { remote } = await wire(() => ({ status: 200, json: stale }));
		expect(await remote.set({ api: [], mcp: [] }, 0)).toEqual(stale);
	});

	it("each call takes the next counter", async () => {
		const { remote, seen } = await wire(() => ({ status: 200, json: V1 }));
		await remote.get();
		await remote.get();
		expect(seen.map((s) => s.counter)).toEqual([1, 2]);
	});

	it("a non-2xx reply throws with the status and the server's error", async () => {
		const { remote } = await wire(() => ({ status: 400, json: { error: "bad folder: /x" } }));
		const e = await remote.set({ api: [{ folder: "/x", access: "read" }], mcp: [] }, 0).then(
			() => null,
			(x: unknown) => x,
		);
		expect(e).toBeInstanceOf(Error);
		expect((e as Error).message).toMatch(/400/);
		expect((e as Error).message).toMatch(/bad folder: \/x/);
	});

	it("a 401 throws", async () => {
		const keys = await deriveKeys(crypto.getRandomValues(new Uint8Array(32)));
		const remote = sealedPolicy({
			host: HOST,
			device: DEVICE,
			keys,
			counter: { next: async () => 1 },
			post: async () => ({ status: 401, body: new Uint8Array() }),
			now: () => NOW,
		});
		await expect(remote.get()).rejects.toThrow(/401/);
	});
});

/** A PolicyRemote that records each set and answers from a queue or by storing. */
class FakeRemote implements PolicyRemote {
	sets: Array<{ rules: PolicyRules; base: number }> = [];
	gets = 0;
	next: PolicySetResponse | null = null;
	constructor(public policy: Policy) {}
	async get(): Promise<Policy> {
		this.gets++;
		return this.policy;
	}
	async set(rules: PolicyRules, base: number): Promise<PolicySetResponse> {
		this.sets.push({ rules: { api: [...rules.api], mcp: [...rules.mcp] }, base });
		if (this.next !== null) {
			const r = this.next;
			this.next = null;
			return r;
		}
		if (base !== this.policy.version) return { result: "stale", policy: this.policy };
		this.policy = { api: rules.api, mcp: rules.mcp, version: this.policy.version + 1, updated: NOW, device: DEVICE };
		return { result: "stored", policy: this.policy };
	}
}

function byFolder(rules: PolicyRule[]): PolicyRule[] {
	return [...rules].sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));
}

describe("PolicyEditor (AC18)", () => {
	it("load fetches the policy and current holds it; before load current is null", async () => {
		const remote = new FakeRemote(V1);
		const ed = new PolicyEditor(remote);
		expect(ed.current()).toBeNull();
		expect(await ed.load()).toEqual(V1);
		expect(ed.current()).toEqual(V1);
	});

	it("setAccess adds a rule, sends the full rules with the loaded version as base, and holds the stored policy", async () => {
		const remote = new FakeRemote(V1);
		const ed = new PolicyEditor(remote);
		await ed.load();
		const r = await ed.setAccess("api", "Projects", "write");
		expect(remote.sets).toHaveLength(1);
		expect(remote.sets[0]!.base).toBe(1);
		expect(byFolder(remote.sets[0]!.rules.api)).toEqual([
			{ folder: "", access: "read" },
			{ folder: "Projects", access: "write" },
		]);
		expect(remote.sets[0]!.rules.mcp).toEqual(V1.mcp);
		expect(r).toEqual({ ok: true, policy: remote.policy });
		expect(ed.current()).toEqual(remote.policy);
		expect(ed.current()!.version).toBe(2);
	});

	it("setAccess replaces the rule for an existing folder", async () => {
		const remote = new FakeRemote(V1);
		const ed = new PolicyEditor(remote);
		await ed.load();
		await ed.setAccess("api", "", "write");
		expect(remote.sets[0]!.rules.api).toEqual([{ folder: "", access: "write" }]);
	});

	it("a second change uses the version of the policy stored by the first", async () => {
		const remote = new FakeRemote(V1);
		const ed = new PolicyEditor(remote);
		await ed.load();
		await ed.setAccess("api", "A", "read");
		const r = await ed.setAccess("mcp", "B", "write");
		expect(remote.sets.map((s) => s.base)).toEqual([1, 2]);
		expect(byFolder(remote.sets[1]!.rules.api)).toEqual([
			{ folder: "", access: "read" },
			{ folder: "A", access: "read" },
		]);
		expect(byFolder(remote.sets[1]!.rules.mcp)).toEqual([
			{ folder: "", access: "hidden" },
			{ folder: "B", access: "write" },
		]);
		expect(r.ok).toBe(true);
		expect(ed.current()!.version).toBe(3);
	});

	it("on stale it holds the returned policy and reports the reload message", async () => {
		const remote = new FakeRemote(V1);
		const ed = new PolicyEditor(remote);
		await ed.load();
		const newer: Policy = { api: [{ folder: "", access: "write" }], mcp: [], version: 7, updated: NOW + 1, device: "phone" };
		remote.next = { result: "stale", policy: newer };
		const r = await ed.setAccess("api", "Projects", "read");
		expect(r).toEqual({ ok: false, message: "Policy changed on another device. Reloaded.", policy: newer });
		expect(ed.current()).toEqual(newer);
	});

	it("after a stale reply the next change is based on the reloaded version", async () => {
		const remote = new FakeRemote(V1);
		const ed = new PolicyEditor(remote);
		await ed.load();
		remote.policy = { ...V1, version: 4 };
		expect((await ed.setAccess("api", "X", "read")).ok).toBe(false);
		await ed.setAccess("api", "X", "read");
		expect(remote.sets.map((s) => s.base)).toEqual([1, 4]);
		expect(ed.current()!.version).toBe(5);
	});

	it("removeRule sends the rules without that folder", async () => {
		const start: Policy = { ...V1, api: [{ folder: "", access: "read" }, { folder: "Projects", access: "write" }] };
		const remote = new FakeRemote(start);
		const ed = new PolicyEditor(remote);
		await ed.load();
		const r = await ed.removeRule("api", "Projects");
		expect(remote.sets).toHaveLength(1);
		expect(remote.sets[0]).toEqual({ rules: { api: [{ folder: "", access: "read" }], mcp: V1.mcp }, base: 1 });
		expect(r.ok).toBe(true);
		expect(ed.current()!.api).toEqual([{ folder: "", access: "read" }]);
	});

	it('removeRule on "" sends nothing and returns ok false with the unchanged policy', async () => {
		const remote = new FakeRemote(V1);
		const ed = new PolicyEditor(remote);
		await ed.load();
		const r = await ed.removeRule("api", "");
		expect(r).toEqual({ ok: false, message: "The whole-vault rule cannot be removed; change its access instead.", policy: V1 });
		expect(remote.sets).toHaveLength(0);
		expect(ed.current()).toEqual(V1);
	});
});
