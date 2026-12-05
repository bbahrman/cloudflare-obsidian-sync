export const DEVICE_ID = /^[a-z0-9-]{1,32}$/;

export interface Setup {
	host: string;
	device: string;
	key: Uint8Array;
	e2eKey: Uint8Array;
}

const B64URL = /^[A-Za-z0-9_-]*$/;

export function toBase64Url(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Null if not base64url (no padding). */
export function fromBase64Url(s: string): Uint8Array | null {
	if (!B64URL.test(s) || s.length % 4 === 1) return null;
	try {
		const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
		return Uint8Array.from(bin, (c) => c.charCodeAt(0));
	} catch {
		return null;
	}
}

export function formatSetup(s: Setup): string {
	return `vault2:${s.host}:${s.device}:${toBase64Url(s.key)}:${toBase64Url(s.e2eKey)}`;
}

export function parseSetup(s: string): Setup | null {
	const parts = s.split(":");
	if (parts.length !== 5 || parts[0] !== "vault2") return null;
	const [, host, device, encoded, e2eEncoded] = parts as [string, string, string, string, string];
	if (host === "" || !DEVICE_ID.test(device)) return null;
	const key = fromBase64Url(encoded);
	const e2eKey = fromBase64Url(e2eEncoded);
	return key?.length === 32 && e2eKey?.length === 32 ? { host, device, key, e2eKey } : null;
}
