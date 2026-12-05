import type { Access, Policy, PolicyRule, PolicyRules, Surface } from "../../../shared/protocol.js";
import type { PolicyRemote } from "../engine/client.js";

export type EditResult = { ok: true; policy: Policy } | { ok: false; message: string; policy: Policy };

const STALE = "Policy changed on another device. Reloaded.";
const WHOLE_VAULT = "The whole-vault rule cannot be removed; change its access instead.";

/** Holds the loaded policy and sends each change at once, based on the loaded version. */
export class PolicyEditor {
	private policy: Policy | null = null;

	constructor(private readonly remote: PolicyRemote) {}

	async load(): Promise<Policy> {
		this.policy = await this.remote.get();
		return this.policy;
	}

	current(): Policy | null {
		return this.policy;
	}

	setAccess(surface: Surface, folder: string, access: Access): Promise<EditResult> {
		return this.edit(surface, (rules) => [...rules.filter((r) => r.folder !== folder), { folder, access }]);
	}

	async removeRule(surface: Surface, folder: string): Promise<EditResult> {
		if (folder === "") return { ok: false, message: WHOLE_VAULT, policy: await this.loaded() };
		return this.edit(surface, (rules) => rules.filter((r) => r.folder !== folder));
	}

	private async loaded(): Promise<Policy> {
		return this.policy ?? (await this.load());
	}

	private async edit(surface: Surface, change: (rules: PolicyRule[]) => PolicyRule[]): Promise<EditResult> {
		const base = await this.loaded();
		const rules: PolicyRules = { api: [...base.api], mcp: [...base.mcp] };
		rules[surface] = change(rules[surface]);
		const reply = await this.remote.set(rules, base.version);
		this.policy = reply.policy;
		return reply.result === "stored" ? { ok: true, policy: reply.policy } : { ok: false, message: STALE, policy: reply.policy };
	}
}
