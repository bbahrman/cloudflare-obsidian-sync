import type { ChangesResponse, DeleteRequest, DeleteResult, Policy, PolicyRules, PolicySetResponse, PushRequest, PushResult } from "../../../shared/protocol.js";
import { openResponse, sealRequest, type KeyBytes } from "../../../shared/seal.js";
import type { Remote } from "./types.js";

export interface Post {
	(url: string, headers: Record<string, string>, body: Uint8Array): Promise<{ status: number; body: Uint8Array }>;
}

/** Persisted and strictly increasing. */
export interface Counter {
	next(): Promise<number>;
}

const HAS_BATCH = 1000;
const ENC = new TextEncoder();
const DEC = new TextDecoder();

function errorOf(header: unknown, body: Uint8Array): string {
	if (typeof header === "object" && header !== null && "error" in header && typeof header.error === "string") return header.error;
	try {
		const parsed = JSON.parse(DEC.decode(body)) as unknown;
		if (typeof parsed === "object" && parsed !== null && "error" in parsed && typeof parsed.error === "string") return parsed.error;
	} catch {
		// Not JSON: fall through.
	}
	return "no error given";
}

interface Sealed {
	call(op: string, header: unknown, body: Uint8Array): Promise<Uint8Array>;
	json<T>(op: string, request: unknown): Promise<T>;
}

type ClientOptions = { host: string; device: string; keys: KeyBytes; counter: Counter; post: Post; now: () => number };

function sealing(opts: ClientOptions): Sealed {
	const call = async (op: string, header: unknown, body: Uint8Array): Promise<Uint8Array> => {
		const counter = await opts.counter.next();
		const time = Math.floor(opts.now() / 1000);
		const sealed = await sealRequest(opts.keys, op, opts.device, counter, time, header, body);
		const reply = await opts.post(
			`https://${opts.host}/sync/${op}`,
			{ "X-Vault-Device": opts.device, "X-Vault-Counter": String(counter), "X-Vault-Time": String(time) },
			sealed,
		);
		if (reply.status === 401) throw new Error(`${op}: 401 unauthorized`);
		const opened = await openResponse(opts.keys, opts.device, counter, reply.body);
		if (opened === null) throw new Error(`${op}: reply (status ${reply.status}) did not open`);
		if (reply.status < 200 || reply.status > 299) throw new Error(`${op}: ${reply.status} ${errorOf(opened.header, opened.body)}`);
		return opened.body;
	};
	const json = async <T>(op: string, request: unknown): Promise<T> => JSON.parse(DEC.decode(await call(op, {}, ENC.encode(JSON.stringify(request))))) as T;
	return { call, json };
}

export function sealedRemote(opts: ClientOptions): Remote {
	const { call, json } = sealing(opts);
	return {
		changes: (since, limit) => json<ChangesResponse>("changes", limit === undefined ? { since } : { since, limit }),
		push: async (req: PushRequest, body: Uint8Array) => JSON.parse(DEC.decode(await call("push", req, body))) as PushResult,
		delete: (req: DeleteRequest) => json<DeleteResult>("delete", req),
		blob: (hash) => call("blob", {}, ENC.encode(JSON.stringify({ hash }))),
		has: async (hashes) => {
			const missing: string[] = [];
			for (let i = 0; i < hashes.length; i += HAS_BATCH) {
				const r = await json<{ missing: string[] }>("has", { hashes: hashes.slice(i, i + HAS_BATCH) });
				missing.push(...r.missing);
			}
			return missing;
		},
	};
}

export interface PolicyRemote {
	get(): Promise<Policy>;
	set(rules: PolicyRules, base: number): Promise<PolicySetResponse>;
}

export function sealedPolicy(opts: ClientOptions): PolicyRemote {
	const { json } = sealing(opts);
	return {
		get: () => json<Policy>("policy-get", {}),
		set: (rules, base) => json<PolicySetResponse>("policy-set", { api: rules.api, mcp: rules.mcp, base }),
	};
}
