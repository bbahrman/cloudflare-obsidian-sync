import { describe, expect, it } from "vitest";
import { fetchTrace, makePost } from "../src/adapter/http.js";
import { fakeRequest } from "./adapter-fakes.js";
import { bytes, text } from "./fakes.js";

const URL_ = "https://vault.example.com/sync/push";
const HEADERS = { "X-Vault-Device": "mac", "X-Vault-Counter": "17", "X-Vault-Time": "1764756000" };

const TRACE = "fl=1\nh=vault.example.com\ntls=TLSv1.3\nkex=X25519MLKEM768\n";

describe("makePost (AC13)", () => {
	it("POSTs the url and headers with throw: false and an octet-stream body", async () => {
		const { request, calls } = fakeRequest(() => ({ status: 200, body: bytes("ok") }));
		await makePost(request)(URL_, HEADERS, bytes("payload"));
		expect(calls).toHaveLength(1);
		const p = calls[0]!;
		expect(p.url).toBe(URL_);
		expect(p.method).toBe("POST");
		expect(p.headers).toEqual(HEADERS);
		expect(p.contentType).toBe("application/octet-stream");
		expect(p.throw).toBe(false);
	});

	it("sends exactly the bytes of a Uint8Array view, as an ArrayBuffer", async () => {
		const { request, calls } = fakeRequest(() => ({ status: 200 }));
		const big = bytes("<<<sealed-bytes>>>");
		await makePost(request)(URL_, HEADERS, big.subarray(3, 15));
		const body = calls[0]!.body;
		expect(body).toBeInstanceOf(ArrayBuffer);
		expect((body as ArrayBuffer).byteLength).toBe(12);
		expect(text(new Uint8Array(body as ArrayBuffer))).toBe("sealed-bytes");
	});

	it("returns the status and the reply bytes on 200", async () => {
		const reply = Uint8Array.from([0, 1, 2, 250, 255]);
		const { request } = fakeRequest(() => ({ status: 200, body: reply }));
		const r = await makePost(request)(URL_, HEADERS, bytes("x"));
		expect(r.status).toBe(200);
		expect(r.body).toBeInstanceOf(Uint8Array);
		expect(Array.from(r.body)).toEqual([0, 1, 2, 250, 255]);
	});

	it.each([400, 401, 404, 409, 413, 429, 500, 503])("returns status %i and its bytes without throwing", async (status) => {
		const { request } = fakeRequest(() => ({ status, body: status === 401 ? undefined : bytes(`err ${status}`) }));
		const r = await makePost(request)(URL_, HEADERS, bytes("x"));
		expect(r.status).toBe(status);
		expect(text(r.body)).toBe(status === 401 ? "" : `err ${status}`);
	});
});

describe("fetchTrace (AC13)", () => {
	it("GETs https://<host>/cdn-cgi/trace with throw: false", async () => {
		const { request, calls } = fakeRequest(() => ({ status: 200, body: TRACE }));
		await fetchTrace(request, "vault.example.com");
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toBe("https://vault.example.com/cdn-cgi/trace");
		expect(calls[0]!.method ?? "GET").toBe("GET");
		expect(calls[0]!.throw).toBe(false);
	});

	it("parses tls and kex from a 200 reply", async () => {
		const { request } = fakeRequest(() => ({ status: 200, body: TRACE }));
		expect(await fetchTrace(request, "vault.example.com")).toEqual({ tls: "TLSv1.3", kex: "X25519MLKEM768" });
	});

	it("parses a classical kex", async () => {
		const { request } = fakeRequest(() => ({ status: 200, body: TRACE.replace("X25519MLKEM768", "X25519") }));
		expect((await fetchTrace(request, "vault.example.com")).kex).toBe("X25519");
	});

	it.each([204, 301, 403, 404, 500, 503])("returns {} for status %i, even when the body looks like a trace", async (status) => {
		const { request } = fakeRequest(() => ({ status, body: TRACE }));
		const t = await fetchTrace(request, "vault.example.com");
		expect(t.kex).toBeUndefined();
		expect(t.tls).toBeUndefined();
	});
});
