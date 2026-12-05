import { describe, expect, it } from "vitest";
import { openConfig, sealConfig } from "../e2e.js";

/** Task 18 AC8 (docs/tasks/18-encryption-at-rest.md, design item 8). */

const KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
const OTHER_KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 4) & 0xff);
const PATH = ".obsidian/app.json";
const TEXT = new TextEncoder().encode('{"vimMode":true}');
/** Version byte + 12-byte nonce + 16-byte AES-GCM tag. */
const OVERHEAD = 1 + 12 + 16;

describe("sealConfig / openConfig (task 18 AC8)", () => {
	it("openConfig returns the plaintext for the right key and path", async () => {
		const sealed = await sealConfig(KEY, PATH, TEXT);
		const opened = await openConfig(KEY, PATH, sealed);
		expect(opened).toBeInstanceOf(Uint8Array);
		expect([...(opened ?? [])]).toEqual([...TEXT]);
	});

	it("round-trips an empty plaintext", async () => {
		const opened = await openConfig(KEY, PATH, await sealConfig(KEY, PATH, new Uint8Array(0)));
		expect(opened).not.toBeNull();
		expect(opened?.length).toBe(0);
	});

	it("round-trips 1 MiB of every byte value", async () => {
		const big = Uint8Array.from({ length: 1 << 20 }, (_, i) => i & 0xff);
		const opened = await openConfig(KEY, PATH, await sealConfig(KEY, PATH, big));
		expect(opened?.length).toBe(big.length);
		expect(opened !== null && opened.every((b, i) => b === big[i])).toBe(true);
	});

	it("round-trips a path with non-ASCII characters", async () => {
		const p = ".obsidian/plugins/café/data.json";
		expect([...((await openConfig(KEY, p, await sealConfig(KEY, p, TEXT))) ?? [])]).toEqual([...TEXT]);
	});

	it("the sealed form is 0x01 || 12-byte nonce || ciphertext and tag, and does not contain the plaintext", async () => {
		const sealed = await sealConfig(KEY, PATH, TEXT);
		expect(sealed[0]).toBe(0x01);
		expect(sealed.length).toBe(TEXT.length + OVERHEAD);
		const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
		expect(hex(sealed)).not.toContain(hex(TEXT));
	});

	it("two seals of the same input differ, including the nonce", async () => {
		const a = await sealConfig(KEY, PATH, TEXT);
		const b = await sealConfig(KEY, PATH, TEXT);
		expect([...a]).not.toEqual([...b]);
		expect([...a.subarray(1, 13)]).not.toEqual([...b.subarray(1, 13)]);
	});

	it("returns null for another key", async () => {
		expect(await openConfig(OTHER_KEY, PATH, await sealConfig(KEY, PATH, TEXT))).toBeNull();
	});

	it("returns null for another path", async () => {
		const sealed = await sealConfig(KEY, PATH, TEXT);
		for (const p of [".obsidian/app.json ", ".obsidian/appearance.json", "", "app.json", ".Obsidian/app.json"]) {
			expect(await openConfig(KEY, p, sealed), JSON.stringify(p)).toBeNull();
		}
	});

	it("returns null for a wrong version byte", async () => {
		const sealed = await sealConfig(KEY, PATH, TEXT);
		for (const v of [0x00, 0x02, 0xff]) {
			const bad = sealed.slice();
			bad[0] = v;
			expect(await openConfig(KEY, PATH, bad), `version ${v}`).toBeNull();
		}
	});

	it("returns null when any one byte of the nonce, ciphertext or tag is changed", async () => {
		const sealed = await sealConfig(KEY, PATH, TEXT);
		for (let i = 1; i < sealed.length; i++) {
			const bad = sealed.slice();
			bad[i] = (bad[i] ?? 0) ^ 0x01;
			expect(await openConfig(KEY, PATH, bad), `byte ${i}`).toBeNull();
		}
	});

	it("returns null for truncated or extended input", async () => {
		const sealed = await sealConfig(KEY, PATH, TEXT);
		const extended = new Uint8Array(sealed.length + 1);
		extended.set(sealed);
		for (const bad of [new Uint8Array(0), sealed.subarray(0, 1), sealed.subarray(0, 13), sealed.subarray(0, OVERHEAD - 1), sealed.subarray(0, sealed.length - 1), extended]) {
			expect(await openConfig(KEY, PATH, bad), `length ${bad.length}`).toBeNull();
		}
	});

	it("does not open a sealed config moved to another path even with the same plaintext", async () => {
		const a = await sealConfig(KEY, "a.json", TEXT);
		expect(await openConfig(KEY, "b.json", a)).toBeNull();
		expect([...((await openConfig(KEY, "a.json", a)) ?? [])]).toEqual([...TEXT]);
	});
});
