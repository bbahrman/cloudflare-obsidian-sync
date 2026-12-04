import type { requestUrl } from "obsidian";
import type { Post } from "../engine/client.js";
import { parseTrace } from "../engine/pq.js";
import { exactBuffer } from "./vault-fs.js";

export function makePost(request: typeof requestUrl): Post {
	return async (url, headers, body) => {
		const r = await request({ url, method: "POST", headers, body: exactBuffer(body), contentType: "application/octet-stream", throw: false });
		return { status: r.status, body: new Uint8Array(r.arrayBuffer) };
	};
}

export async function fetchTrace(request: typeof requestUrl, host: string): Promise<{ tls?: string; kex?: string }> {
	const r = await request({ url: `https://${host}/cdn-cgi/trace`, method: "GET", throw: false });
	return r.status === 200 ? parseTrace(r.text) : {};
}
