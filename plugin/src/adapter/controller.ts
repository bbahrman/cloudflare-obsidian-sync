import { isPostQuantum, mayProceed } from "../engine/pq.js";
import type { SyncEngine } from "../engine/engine.js";
import type { Plan, RunOptions, RunResult } from "../engine/types.js";

export interface Settings {
	host: string;
	device: string;
	requirePq: boolean;
	paused: boolean;
	/** Sync the config folder. */
	syncConfig: boolean;
	/** Chosen in the seed modal; cleared by `seedApplied`. */
	configSeed?: "upload" | "download";
	scriptFolders: string[];
}

export type Status =
	| { kind: "setup" }
	| { kind: "paused" }
	| { kind: "confirm"; plan: Plan }
	| { kind: "syncing"; done: number; total: number }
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
	/** After an ok pass that wrote or trashed a config file. */
	onConfigChanged(): void;
	/** After an ok pass that ran with a seed; the caller clears `configSeed`. */
	seedApplied(): void;
	now(): number;
}

type Gate = { engine: SyncEngine; pq: boolean } | null;

export class SyncController {
	private awaiting = false;
	private active: Promise<unknown> | null = null;
	private stopped = false;

	constructor(private readonly deps: ControllerDeps) {}

	async pass(): Promise<void> {
		if (this.stopped || this.awaiting || this.active !== null) return;
		await this.exclusive(() => this.guarded(false));
	}

	/** Ends the running pass before its next action; later calls do nothing. */
	stop(): void {
		this.stopped = true;
	}

	async confirm(): Promise<void> {
		if (this.stopped) return;
		await this.exclusive(() => {
			if (this.stopped) return Promise.resolve();
			this.awaiting = false;
			return this.guarded(true);
		});
	}

	dismiss(): void {
		this.awaiting = false;
	}

	plan(): Promise<Plan | null> {
		if (this.stopped) return Promise.resolve(null);
		return this.exclusive(async () => {
			if (this.stopped) return null;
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
			this.deps.onStatus({ kind: "syncing", done: 0, total: 0 });
			const opts: RunOptions = {
				shouldStop: () => this.stopped,
				onProgress: (done, total) => this.deps.onStatus({ kind: "syncing", done, total }),
			};
			if (force) opts.force = true;
			const seeded = g.engine.configSeed !== undefined;
			const result = await g.engine.run(opts);
			if (result.aborted) return;
			if (result.stopped) {
				this.awaiting = true;
				this.deps.onStatus({ kind: "confirm", plan: result.plan });
				this.deps.onGuard(result.plan);
				return;
			}
			this.deps.onStatus({ kind: "ok", at: this.deps.now(), result, pq: g.pq });
			if (result.configChanged) this.deps.onConfigChanged();
			if (seeded) this.deps.seedApplied();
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
