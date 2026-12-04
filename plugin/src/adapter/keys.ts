import { deriveKeys, type KeyBytes } from "../../../shared/seal.js";
import { fromBase64Url, parseSetup, toBase64Url } from "../../../shared/setup.js";

export interface Secrets {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

export function secretId(device: string): string {
	return `vault-sync-${device}`;
}

/** Stores the key in secret storage only; returns what may go in settings. */
export function storeSetup(secrets: Secrets, text: string): { host: string; device: string } | null {
	const s = parseSetup(text.trim());
	if (s === null) return null;
	secrets.setSecret(secretId(s.device), toBase64Url(s.key));
	return { host: s.host, device: s.device };
}

export async function loadKeys(secrets: Secrets, device: string): Promise<KeyBytes | null> {
	const enc = secrets.getSecret(secretId(device));
	if (enc === null) return null;
	const key = fromBase64Url(enc);
	return key === null ? null : deriveKeys(key);
}
