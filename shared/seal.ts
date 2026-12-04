import { MAX_BODY } from "./protocol.js";

export const MAX_HEADER = 64 * 1024;
export const MAX_PLAINTEXT = 4 + MAX_HEADER + MAX_BODY;

export interface KeyBytes {
	enc: Uint8Array;
	resp: Uint8Array;
}

export interface Opened {
	header: unknown;
	body: Uint8Array;
}

const ENC = new TextEncoder();
const NONCE_BYTES = 12;
const ZERO_SALT = new Uint8Array(32);

/** HKDF-SHA-256, salt = 32 zero bytes, info "vault-enc-v1" / "vault-resp-v1". */
export async function deriveKeys(deviceKey: Uint8Array): Promise<KeyBytes> {
	const base = await crypto.subtle.importKey("raw", new Uint8Array(deviceKey), "HKDF", false, ["deriveBits"]);
	const derive = async (info: string): Promise<Uint8Array> =>
		new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: ZERO_SALT, info: ENC.encode(info) }, base, 256));
	return { enc: await derive("vault-enc-v1"), resp: await derive("vault-resp-v1") };
}

function aesKey(raw: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, [usage]);
}

function checkCounter(counter: number): void {
	if (!Number.isSafeInteger(counter) || counter < 1) throw new RangeError("counter must be a safe integer >= 1");
}

export interface ResponsePlaintext {
	plaintext: Uint8Array;
	body: Uint8Array;
}

function buildPlain(header: unknown, bodySize: number): ResponsePlaintext {
	const json = ENC.encode(JSON.stringify(header));
	if (json.byteLength > MAX_HEADER) throw new RangeError("header too large");
	const length = 4 + json.byteLength + bodySize;
	if (length > MAX_PLAINTEXT) throw new RangeError("plaintext too large");
	const plaintext = new Uint8Array(length);
	new DataView(plaintext.buffer).setUint32(0, json.byteLength);
	plaintext.set(json, 4);
	return { plaintext, body: plaintext.subarray(4 + json.byteLength) };
}

async function encryptParts(key: Uint8Array, aad: string, counter: number, plain: Uint8Array): Promise<[nonce: Uint8Array, cipher: Uint8Array]> {
	checkCounter(counter);
	const nonce = new Uint8Array(NONCE_BYTES);
	crypto.getRandomValues(nonce.subarray(0, 4));
	new DataView(nonce.buffer).setBigUint64(4, BigInt(counter));
	const cipher = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: ENC.encode(aad) }, await aesKey(key, "encrypt"), plain as Uint8Array<ArrayBuffer>),
	);
	return [nonce, cipher];
}

async function encrypt(key: Uint8Array, aad: string, counter: number, plain: Uint8Array): Promise<Uint8Array> {
	const [nonce, cipher] = await encryptParts(key, aad, counter, plain);
	const out = new Uint8Array(NONCE_BYTES + cipher.byteLength);
	out.set(nonce, 0);
	out.set(cipher, NONCE_BYTES);
	return out;
}

async function seal(key: Uint8Array, aad: string, counter: number, header: unknown, body: Uint8Array): Promise<Uint8Array> {
	checkCounter(counter);
	const p = buildPlain(header, body.byteLength);
	p.body.set(body);
	return encrypt(key, aad, counter, p.plaintext);
}

async function open(key: Uint8Array, aad: string, sealed: Uint8Array): Promise<Opened | null> {
	try {
		if (sealed.byteLength < NONCE_BYTES + 16) return null;
		const plain = new Uint8Array(
			await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: sealed.subarray(0, NONCE_BYTES) as Uint8Array<ArrayBuffer>, additionalData: ENC.encode(aad) },
				await aesKey(key, "decrypt"),
				sealed.subarray(NONCE_BYTES) as Uint8Array<ArrayBuffer>,
			),
		);
		if (plain.byteLength < 4) return null;
		const headerLength = new DataView(plain.buffer).getUint32(0);
		if (headerLength > MAX_HEADER || headerLength > plain.byteLength - 4) return null;
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain.subarray(4, 4 + headerLength));
		return { header: JSON.parse(text) as unknown, body: plain.subarray(4 + headerLength) };
	} catch {
		return null;
	}
}

const requestAad = (op: string, device: string, counter: number, time: number): string => `${op}\n${device}\n${counter}\n${time}`;
const responseAad = (device: string, counter: number): string => `resp\n${device}\n${counter}`;

export function sealRequest(keys: KeyBytes, op: string, device: string, counter: number, time: number, header: unknown, body: Uint8Array): Promise<Uint8Array> {
	return seal(keys.enc, requestAad(op, device, counter, time), counter, header, body);
}

export function openRequest(keys: KeyBytes, op: string, device: string, counter: number, time: number, sealed: Uint8Array): Promise<Opened | null> {
	return open(keys.enc, requestAad(op, device, counter, time), sealed);
}

export function sealResponse(keys: KeyBytes, device: string, counter: number, header: unknown, body: Uint8Array): Promise<Uint8Array> {
	return seal(keys.resp, responseAad(device, counter), counter, header, body);
}

export function openResponse(keys: KeyBytes, device: string, counter: number, sealed: Uint8Array): Promise<Opened | null> {
	return open(keys.resp, responseAad(device, counter), sealed);
}

/** Allocates 4 + header + bodySize bytes with the length and header written; the caller fills `body`. Throws RangeError like sealResponse. */
export function responsePlaintext(header: unknown, bodySize: number): ResponsePlaintext {
	return buildPlain(header, bodySize);
}

/** Encrypts a buffer from `responsePlaintext`. Opens with `openResponse`. */
export function sealResponsePlaintext(keys: KeyBytes, device: string, counter: number, plaintext: Uint8Array): Promise<Uint8Array> {
	return encrypt(keys.resp, responseAad(device, counter), counter, plaintext);
}

/** Same encryption as `sealResponsePlaintext`, without joining: nonce (12 bytes) and ciphertext+tag. */
export function sealResponseParts(keys: KeyBytes, device: string, counter: number, plaintext: Uint8Array): Promise<[nonce: Uint8Array, cipher: Uint8Array]> {
	return encryptParts(keys.resp, responseAad(device, counter), counter, plaintext);
}
