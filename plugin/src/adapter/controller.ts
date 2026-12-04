import { isPostQuantum, mayProceed } from "../engine/pq.js";
import type { SyncEngine } from "../engine/engine.js";
import type { Plan, RunResult } from "../engine/types.js";

export interface Settings {
	host: string;
	device: string;
	requirePq: boolean;
	paused: boolean;
}

export type Status =
	| { kind: "setup" }
	| { kind: "paused" }
	| { kind: "confirm"; plan: Plan }
	| { kind: "blocked-pq"; kex?: string }
	| { kind: "error"; message: string; at: number }
	| { kind: "ok"; at: number; result: RunResult; pq: boolean };

export interface ControllerDeps {
	settings(): Settings;
	/** Null when not set up. */
	engine(): Promise<SyncEngine | null>;
	trace(host: string): Promise<{ kex?: string }>;
	onStatus(s: Status): void;
	onGuard(plan: Plan): void;
	now(): number;
}

type Gate = { engine: SyncEngine; pq: boolean } | null;

export class SyncController {
	private awaiting = false;
	private active: Promise<unknown> | null = null;

	constructor(private readonly deps: ControllerDeps) {}

	async pass(): Promise<void> {
		if (this.awaiting || this.active !== null) return;
		await this.exclusive(() => this.guarded(false));
	}

	async confirm(): Promise<void> {
		await this.exclusive(() => {
			this.awaiting = false;
			return this.guarded(true);
		});
	}

	dismiss(): void {
		this.awaiting = false;
	}

	plan(): Promise<Plan | null> {
		return this.exclusive(async () => {
			try {
				const g = await this.gate(false);
				return g === null ? null : await g.engine.plan();
			} catch (e) {
				this.fail(e);
				return null;
			}
		});
	}

	/** One of pass, confirm and plan at a time; later callers wait their turn. */
	private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
		while (this.active !== null) await this.active.catch(() => undefined);
		const p = fn();
		this.active = p;
		try {
			return await p;
		} finally {
			this.active = null;
		}
	}

	private async guarded(force: boolean): Promise<void> {
		try {
			const g = await this.gate(true);
			if (g === null) return;
			const result = await g.engine.run(force ? { force: true } : {});
			if (result.stopped) {
				this.awaiting = true;
				this.deps.onStatus({ kind: "confirm", plan: result.plan });
				this.deps.onGuard(result.plan);
				return;
			}
			this.deps.onStatus({ kind: "ok", at: this.deps.now(), result, pq: g.pq });
		} catch (e) {
			this.fail(e);
		}
	}

	/** Set-up, pause (when `respectPause`) and key-exchange checks; reports the status when blocked. */
	private async gate(respectPause: boolean): Promise<Gate> {
		const engine = await this.deps.engine();
		if (engine === null) {
			this.deps.onStatus({ kind: "setup" });
			return null;
		}
		const settings = this.deps.settings();
		if (respectPause && settings.paused) {
			this.deps.onStatus({ kind: "paused" });
			return null;
		}
		const trace = await this.deps.trace(settings.host);
		const verdict = mayProceed(trace, settings.requirePq);
		if (!verdict.ok) {
			this.deps.onStatus(trace.kex === undefined ? { kind: "blocked-pq" } : { kind: "blocked-pq", kex: trace.kex });
			return null;
		}
		return { engine, pq: isPostQuantum(trace.kex) };
	}

	private fail(e: unknown): void {
		this.deps.onStatus({ kind: "error", message: e instanceof Error ? e.message : String(e), at: this.deps.now() });
	}
}
