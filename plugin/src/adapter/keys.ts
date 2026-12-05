import { deriveKeys, type KeyBytes } from "../../../shared/seal.js";
import { fromBase64Url, parseSetup, toBase64Url } from "../../../shared/setup.js";

export interface Secrets {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

export function secretId(device: string): string {
	return `vault-sync-${device}`;
}

export function e2eSecretId(device: string): string {
	return `vault-sync-e2e-${device}`;
}

/** Stores the keys in secret storage only; returns what may go in settings. */
export function storeSetup(secrets: Secrets, text: string): { host: string; device: string } | null {
	const s = parseSetup(text.trim());
	if (s === null) return null;
	secrets.setSecret(secretId(s.device), toBase64Url(s.key));
	secrets.setSecret(e2eSecretId(s.device), toBase64Url(s.e2eKey));
	return { host: s.host, device: s.device };
}

export async function loadKeys(secrets: Secrets, device: string): Promise<KeyBytes | null> {
	const enc = secrets.getSecret(secretId(device));
	if (enc === null) return null;
	const key = fromBase64Url(enc);
	return key === null ? null : deriveKeys(key);
}

export function loadE2eKey(secrets: Secrets, device: string): Uint8Array | null {
	const enc = secrets.getSecret(e2eSecretId(device));
	if (enc === null) return null;
	const key = fromBase64Url(enc);
	return key?.length === 32 ? key : null;
}
