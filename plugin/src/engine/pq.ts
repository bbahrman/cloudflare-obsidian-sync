/** Parses the `key=value` lines of a `/cdn-cgi/trace` body. */
export function parseTrace(text: string): { tls?: string; kex?: string } {
	const out: { tls?: string; kex?: string } = {};
	for (const line of text.split("\n")) {
		const i = line.indexOf("=");
		if (i < 0) continue;
		const key = line.slice(0, i).trim();
		const value = line.slice(i + 1).trim();
		if (key === "tls") out.tls = value;
		else if (key === "kex") out.kex = value;
	}
	return out;
}

export function isPostQuantum(kex: string | undefined): boolean {
	return kex !== undefined && /mlkem/i.test(kex);
}

/** Post-quantum proceeds. Otherwise proceeds with a warning unless post-quantum is required. */
export function mayProceed(trace: { kex?: string | undefined }, requirePq: boolean): { ok: boolean; warn: boolean } {
	if (isPostQuantum(trace.kex)) return { ok: true, warn: false };
	return requirePq ? { ok: false, warn: false } : { ok: true, warn: true };
}
