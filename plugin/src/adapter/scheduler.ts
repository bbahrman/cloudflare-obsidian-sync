export interface Timers {
	setTimeout(fn: () => void, ms: number): number;
	clearTimeout(id: number): void;
	setInterval(fn: () => void, ms: number): number;
	clearInterval(id: number): void;
}

export const DEBOUNCE_MS = 20_000;
export const INTERVAL_MS = 300_000;

export class Scheduler {
	private running: Promise<void> | null = null;
	private queued = false;
	private stopped = true;
	private debounce: number | null = null;
	private interval: number | null = null;

	constructor(
		private readonly run: () => Promise<void>,
		private readonly timers: Timers,
	) {}

	start(): void {
		this.stopped = false;
		this.interval ??= this.timers.setInterval(() => this.trigger(), INTERVAL_MS);
		this.trigger();
	}

	stop(): void {
		this.stopped = true;
		this.queued = false;
		if (this.interval !== null) this.timers.clearInterval(this.interval);
		if (this.debounce !== null) this.timers.clearTimeout(this.debounce);
		this.interval = null;
		this.debounce = null;
	}

	touch(): void {
		if (this.stopped) return;
		if (this.debounce !== null) this.timers.clearTimeout(this.debounce);
		this.debounce = this.timers.setTimeout(() => {
			this.debounce = null;
			this.trigger();
		}, DEBOUNCE_MS);
	}

	now(): void {
		this.trigger();
	}

	async idle(): Promise<void> {
		while (this.running !== null) await this.running;
	}

	private trigger(): void {
		if (this.stopped) return;
		if (this.running !== null) {
			this.queued = true;
			return;
		}
		this.running = this.loop();
	}

	private async loop(): Promise<void> {
		try {
			do {
				this.queued = false;
				try {
					await this.run();
				} catch {
					// The controller reports errors; a rejection must not stop later passes.
				}
			} while (this.queued && !this.stopped);
		} finally {
			this.running = null;
		}
	}
}
