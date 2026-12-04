import { describe, expect, it } from "vitest";
import { isPostQuantum, mayProceed, parseTrace } from "../src/engine/pq.js";

const TRACE = `fl=123f45
h=vault.example.com
ip=203.0.113.7
ts=1764756000.123
visit_scheme=https
uag=Mozilla/5.0
colo=ORD
sliver=none
http=http/2
loc=US
tls=TLSv1.3
sni=plaintext
warp=off
gateway=off
rbi=off
kex=X25519MLKEM768
`;

describe("parseTrace", () => {
	it("reads tls and kex from a /cdn-cgi/trace body", () => {
		expect(parseTrace(TRACE)).toEqual({ tls: "TLSv1.3", kex: "X25519MLKEM768" });
	});

	it("leaves kex undefined when the trace has no kex line", () => {
		const t = parseTrace(TRACE.replace("kex=X25519MLKEM768\n", ""));
		expect(t.kex).toBeUndefined();
		expect(t.tls).toBe("TLSv1.3");
	});

	it("returns neither field for an empty body", () => {
		const t = parseTrace("");
		expect(t.tls).toBeUndefined();
		expect(t.kex).toBeUndefined();
	});

	it("reads a classical kex", () => {
		expect(parseTrace(TRACE.replace("X25519MLKEM768", "X25519")).kex).toBe("X25519");
	});
});

describe("isPostQuantum", () => {
	it.each(["X25519MLKEM768", "x25519mlkem768", "SecP256r1MLKEM768", "MLKEM1024"])("%s is post-quantum", (kex) => {
		expect(isPostQuantum(kex)).toBe(true);
	});

	it.each(["X25519", "P-256", "X25519Kyber768Draft00", ""])("%s is not post-quantum", (kex) => {
		expect(isPostQuantum(kex)).toBe(false);
	});

	it("undefined is not post-quantum", () => {
		expect(isPostQuantum(undefined)).toBe(false);
	});
});

describe("mayProceed (AC8 decision logic)", () => {
	it("post-quantum kex with the requirement on proceeds without a warning", () => {
		expect(mayProceed({ kex: "X25519MLKEM768" }, true)).toEqual({ ok: true, warn: false });
	});

	it("post-quantum kex with the requirement off proceeds without a warning", () => {
		expect(mayProceed({ kex: "X25519MLKEM768" }, false)).toEqual({ ok: true, warn: false });
	});

	it("classical kex with the requirement on does not proceed", () => {
		expect(mayProceed({ kex: "X25519" }, true).ok).toBe(false);
	});

	it("classical kex with the requirement off proceeds with a warning", () => {
		expect(mayProceed({ kex: "X25519" }, false)).toEqual({ ok: true, warn: true });
	});

	it("missing kex with the requirement on does not proceed", () => {
		expect(mayProceed({}, true).ok).toBe(false);
	});

	it("missing kex with the requirement off proceeds with a warning", () => {
		expect(mayProceed({}, false)).toEqual({ ok: true, warn: true });
	});
});
