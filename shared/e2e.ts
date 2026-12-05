const VERSION = 0x01;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const aesKey = (key: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> => crypto.subtle.importKey("raw", key as BufferSource, "AES-GCM", false, [usage]);
const aad = (path: string): Uint8Array<ArrayBuffer> => Uint8Array.from(new TextEncoder().encode(`config:${path}`));

/** AES-256-GCM with a random nonce; `0x01 || nonce || ciphertext`. The path is associated data. */
export async function sealConfig(key: Uint8Array, path: string, plaintext: Uint8Array): Promise<Uint8Array> {
	const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
	const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(path) }, await aesKey(key, "encrypt"), plaintext as BufferSource));
	const out = new Uint8Array(1 + NONCE_BYTES + cipher.length);
	out[0] = VERSION;
	out.set(nonce, 1);
	out.set(cipher, 1 + NONCE_BYTES);
	return out;
}

/** Null for a wrong key, wrong path, bad version byte or tampered bytes. */
export async function openConfig(key: Uint8Array, path: string, sealed: Uint8Array): Promise<Uint8Array | null> {
	if (sealed.length < 1 + NONCE_BYTES + TAG_BYTES || sealed[0] !== VERSION) return null;
	try {
		const iv = sealed.slice(1, 1 + NONCE_BYTES);
		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad(path) }, await aesKey(key, "decrypt"), sealed.slice(1 + NONCE_BYTES));
		return new Uint8Array(plain);
	} catch {
		return null;
	}
}
