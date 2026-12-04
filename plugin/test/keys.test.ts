import { describe, expect, it } from "vitest";
import { deriveKeys } from "../../shared/seal.js";
import { formatSetup, toBase64Url } from "../../shared/setup.js";
import { loadKeys, secretId, storeSetup } from "../src/adapter/keys.js";
import { MemSecrets } from "./adapter-fakes.js";

const HOST = "vault.example.com";
const KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
const VALID = formatSetup({ host: HOST, device: "phone-2", key: KEY });

describe("secretId", () => {
	it("is vault-sync-<device>", () => {
		expect(secretId("mac")).toBe("vault-sync-mac");
		expect(secretId("phone-2")).toBe("vault-sync-phone-2");
	});
});

describe("storeSetup (AC12, AC7)", () => {
	it("a valid setup string stores the key as base64url under vault-sync-<device> and returns host and device", () => {
		const s = new MemSecrets();
		const r = storeSetup(s, VALID);
		expect(r).toEqual({ host: HOST, device: "phone-2" });
		expect(s.sets).toEqual([{ id: "vault-sync-phone-2", secret: toBase64Url(KEY) }]);
	});

	it("the returned settings hold only host and device, and no form of the key", () => {
		const r = storeSetup(new MemSecrets(), VALID);
		expect(Object.keys(r!).sort()).toEqual(["device", "host"]);
		const saved = JSON.stringify(r);
		expect(saved).not.toContain(toBase64Url(KEY));
		expect(saved).not.toContain(VALID.split(":")[3]!);
	});

	it.each([
		["empty", ""],
		["wrong prefix", VALID.replace("vault1:", "vault2:")],
		["missing part", `vault1:${HOST}:${toBase64Url(KEY)}`],
		["short key", formatSetup({ host: HOST, device: "mac", key: KEY.subarray(0, 31) })],
		["bad device id", formatSetup({ host: HOST, device: "Mac Book", key: KEY })],
		["key not base64url", `vault1:${HOST}:mac:${"+".repeat(43)}`],
	])("an invalid setup string (%s) stores nothing and returns null", (_name, input) => {
		const s = new MemSecrets();
		expect(storeSetup(s, input)).toBeNull();
		expect(s.sets).toEqual([]);
	});
});

describe("loadKeys (AC7)", () => {
	it("derives the keys from the stored secret", async () => {
		const s = new MemSecrets();
		storeSetup(s, VALID);
		expect(await loadKeys(s, "phone-2")).toEqual(await deriveKeys(KEY));
	});

	it("returns null when no secret is stored for the device", async () => {
		const s = new MemSecrets();
		storeSetup(s, VALID);
		expect(await loadKeys(s, "mac")).toBeNull();
		expect(await loadKeys(new MemSecrets(), "phone-2")).toBeNull();
	});

	it("reads only from secret storage", async () => {
		const s = new MemSecrets();
		s.secrets.set("vault-sync-mac", toBase64Url(KEY));
		expect(await loadKeys(s, "mac")).toEqual(await deriveKeys(KEY));
		expect(s.sets).toEqual([]);
	});
});

describe("phase 2 ruling 6: storeSetup trims surrounding whitespace", () => {
	it.each([
		["trailing newline", `${VALID}\n`],
		["leading and trailing spaces", `  ${VALID}  `],
		["tabs and CRLF", `\t${VALID}\r\n`],
	])("%s: accepted and the key is stored", (_name, input) => {
		const s = new MemSecrets();
		expect(storeSetup(s, input)).toEqual({ host: HOST, device: "phone-2" });
		expect(s.sets).toEqual([{ id: "vault-sync-phone-2", secret: toBase64Url(KEY) }]);
	});

	it("whitespace only: stores nothing", () => {
		const s = new MemSecrets();
		expect(storeSetup(s, " \n\t ")).toBeNull();
		expect(s.sets).toEqual([]);
	});

	it("whitespace inside the key is not removed", () => {
		const s = new MemSecrets();
		const [pre, rest] = [VALID.slice(0, -5), VALID.slice(-5)];
		expect(storeSetup(s, `${pre} ${rest}`)).toBeNull();
		expect(s.sets).toEqual([]);
	});
});
