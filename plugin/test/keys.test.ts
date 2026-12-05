import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deriveKeys } from "../../shared/seal.js";
import { formatSetup, toBase64Url } from "../../shared/setup.js";
import { e2eSecretId, loadE2eKey, loadKeys, secretId, storeSetup } from "../src/adapter/keys.js";
import { MemSecrets } from "./adapter-fakes.js";

const HOST = "vault.example.com";
const KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
const E2E = Uint8Array.from({ length: 32 }, (_, i) => (i * 13 + 1) & 0xff);
const VALID = formatSetup({ host: HOST, device: "phone-2", key: KEY, e2eKey: E2E });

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
		expect(s.sets).toContainEqual({ id: "vault-sync-phone-2", secret: toBase64Url(KEY) });
	});

	it("the returned settings hold only host and device, and no form of the key", () => {
		const r = storeSetup(new MemSecrets(), VALID);
		expect(Object.keys(r!).sort()).toEqual(["device", "host"]);
		const saved = JSON.stringify(r);
		expect(saved).not.toContain(toBase64Url(KEY));
		expect(saved).not.toContain(VALID.split(":")[3]!);
		expect(saved).not.toContain(toBase64Url(E2E));
	});

	it.each([
		["empty", ""],
		["old vault1 string", `vault1:${HOST}:phone-2:${toBase64Url(KEY)}`],
		["wrong prefix", VALID.replace("vault2:", "vault3:")],
		["missing part", `vault2:${HOST}:${toBase64Url(KEY)}:${toBase64Url(E2E)}`],
		["short key", formatSetup({ host: HOST, device: "mac", key: KEY.subarray(0, 31), e2eKey: E2E })],
		["short e2e key", formatSetup({ host: HOST, device: "mac", key: KEY, e2eKey: E2E.subarray(0, 31) })],
		["bad device id", formatSetup({ host: HOST, device: "Mac Book", key: KEY, e2eKey: E2E })],
		["key not base64url", `vault2:${HOST}:mac:${"+".repeat(43)}:${toBase64Url(E2E)}`],
		["e2e key not base64url", `vault2:${HOST}:mac:${toBase64Url(KEY)}:${"+".repeat(43)}`],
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
		expect(s.sets).toHaveLength(2);
		expect(s.sets).toContainEqual({ id: "vault-sync-phone-2", secret: toBase64Url(KEY) });
		expect(s.sets).toContainEqual({ id: "vault-sync-e2e-phone-2", secret: toBase64Url(E2E) });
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

describe("task 18 AC7: e2e key storage", () => {
	it("e2eSecretId is vault-sync-e2e-<device>", () => {
		expect(e2eSecretId("mac")).toBe("vault-sync-e2e-mac");
		expect(e2eSecretId("phone-2")).toBe("vault-sync-e2e-phone-2");
	});

	it("storeSetup stores the device key and the e2e key, each base64url under its own id, and nothing else", () => {
		const s = new MemSecrets();
		storeSetup(s, VALID);
		expect(s.sets).toHaveLength(2);
		expect(s.sets).toContainEqual({ id: "vault-sync-phone-2", secret: toBase64Url(KEY) });
		expect(s.sets).toContainEqual({ id: "vault-sync-e2e-phone-2", secret: toBase64Url(E2E) });
	});

	it("loadE2eKey returns the stored e2e key bytes", () => {
		const s = new MemSecrets();
		storeSetup(s, VALID);
		const k = loadE2eKey(s, "phone-2");
		expect(k).toBeInstanceOf(Uint8Array);
		expect([...(k ?? [])]).toEqual([...E2E]);
	});

	it("loadE2eKey returns null when no e2e key is stored for the device", () => {
		const s = new MemSecrets();
		storeSetup(s, VALID);
		expect(loadE2eKey(s, "mac")).toBeNull();
		expect(loadE2eKey(new MemSecrets(), "phone-2")).toBeNull();
	});

	it("loadE2eKey does not return the device key", () => {
		const s = new MemSecrets();
		s.secrets.set("vault-sync-mac", toBase64Url(KEY));
		expect(loadE2eKey(s, "mac")).toBeNull();
	});

	it("loadE2eKey returns null when the stored secret is not base64url", () => {
		const s = new MemSecrets();
		s.secrets.set("vault-sync-e2e-mac", "+".repeat(43));
		expect(loadE2eKey(s, "mac")).toBeNull();
	});

	it("loadE2eKey reads only from secret storage", () => {
		const s = new MemSecrets();
		s.secrets.set("vault-sync-e2e-mac", toBase64Url(E2E));
		expect([...(loadE2eKey(s, "mac") ?? [])]).toEqual([...E2E]);
		expect(s.sets).toEqual([]);
	});

	it("an old vault1 setup string stores nothing", () => {
		const s = new MemSecrets();
		expect(storeSetup(s, `vault1:${HOST}:phone-2:${toBase64Url(KEY)}`)).toBeNull();
		expect(s.sets).toEqual([]);
	});

	// No interface exposes the setup modal, so this checks the plugin source holds the exact Notice text (design item 6).
	it("the plugin has the Notice for an old setup string", () => {
		const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
		expect(main.includes("Setup string is from an older version; create a new one with device:add")).toBe(true);
	});
});
