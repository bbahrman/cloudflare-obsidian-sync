import { describe, expect, it } from "vitest";
import { DEBOUNCE_MS, INTERVAL_MS, Scheduler } from "../src/adapter/scheduler.js";
import { FakeTimers, flush } from "./adapter-fakes.js";

/** A pass function that counts runs and concurrency. With `hold`, each run waits for `release()`. */
class Runs {
	count = 0;
	active = 0;
	maxActive = 0;
	private waiting: (() => void)[] = [];
	/** Run numbers (1-based) that reject after starting. */
	failOn = new Set<number>();
	constructor(readonly hold = false) {}

	run = async (): Promise<void> => {
		this.count++;
		const n = this.count;
		this.active++;
		this.maxActive = Math.max(this.maxActive, this.active);
		if (this.hold) await new Promise<void>((r) => this.waiting.push(r));
		else await flush();
		this.active--;
		if (this.failOn.has(n)) throw new Error(`run ${n} failed`);
	};

	/** Lets the oldest held run finish. */
	async release(): Promise<void> {
		const r = this.waiting.shift();
		if (r === undefined) throw new Error("no run is waiting");
		r();
		await flush();
		await flush();
	}
}

function setup(hold = false) {
	const timers = new FakeTimers();
	const runs = new Runs(hold);
	const s = new Scheduler(runs.run, timers);
	return { timers, runs, s };
}

/** Fires anything due now and waits for the pass queue to drain. */
async function settle(t: FakeTimers, s: Scheduler): Promise<void> {
	await t.advance(0);
	await s.idle();
}

describe("Scheduler constants (AC14)", () => {
	it("debounce is 20 s and the interval 5 minutes", () => {
		expect(DEBOUNCE_MS).toBe(20_000);
		expect(INTERVAL_MS).toBe(300_000);
	});
});

describe("Scheduler triggers (AC14)", () => {
	it("start runs one pass now", async () => {
		const { timers, runs, s } = setup();
		s.start();
		await settle(timers, s);
		expect(runs.count).toBe(1);
	});

	it("the interval runs a pass every 5 minutes after start", async () => {
		const { timers, runs, s } = setup();
		s.start();
		await settle(timers, s);
		await timers.advance(INTERVAL_MS - 1);
		await s.idle();
		expect(runs.count).toBe(1);
		await timers.advance(1);
		await s.idle();
		expect(runs.count).toBe(2);
		await timers.advance(INTERVAL_MS);
		await s.idle();
		expect(runs.count).toBe(3);
		await timers.advance(2 * INTERVAL_MS);
		await s.idle();
		expect(runs.count).toBe(5);
	});

	it("touch runs one pass 20 s after the last touch", async () => {
		const { timers, runs, s } = setup();
		s.start();
		await settle(timers, s);
		s.touch();
		await timers.advance(DEBOUNCE_MS - 1);
		expect(runs.count).toBe(1);
		s.touch();
		await timers.advance(DEBOUNCE_MS - 1);
		await s.idle();
		expect(runs.count).toBe(1);
		await timers.advance(1);
		await s.idle();
		expect(runs.count).toBe(2);
		await timers.advance(DEBOUNCE_MS * 3);
		await s.idle();
		expect(runs.count).toBe(2);
	});

	it("many touches in a burst give one pass", async () => {
		const { timers, runs, s } = setup();
		s.start();
		await settle(timers, s);
		for (let i = 0; i < 50; i++) {
			s.touch();
			await timers.advance(100);
		}
		await timers.advance(DEBOUNCE_MS);
		await s.idle();
		expect(runs.count).toBe(2);
	});

	it("now() runs a pass without waiting for a timer", async () => {
		const { timers, runs, s } = setup();
		s.start();
		await settle(timers, s);
		s.now();
		await settle(timers, s);
		expect(runs.count).toBe(2);
	});
});

describe("Scheduler runs one pass at a time (AC14)", () => {
	it("triggers during a pass queue exactly one more pass", async () => {
		const { timers, runs, s } = setup(true);
		s.start();
		await timers.advance(0);
		expect(runs.count).toBe(1);
		s.now();
		s.now();
		s.now();
		await timers.advance(0);
		expect(runs.count).toBe(1);
		await runs.release();
		expect(runs.count).toBe(2);
		await runs.release();
		await s.idle();
		expect(runs.count).toBe(2);
		expect(runs.maxActive).toBe(1);
	});

	it("interval, debounce and now() firing during a pass still queue only one more", async () => {
		const { timers, runs, s } = setup(true);
		s.start();
		await timers.advance(0);
		s.touch();
		await timers.advance(INTERVAL_MS);
		s.now();
		await timers.advance(0);
		expect(runs.count).toBe(1);
		await runs.release();
		expect(runs.count).toBe(2);
		await runs.release();
		await s.idle();
		expect(runs.count).toBe(2);
		expect(runs.maxActive).toBe(1);
	});

	it("a trigger during the queued pass queues one more after it", async () => {
		const { timers, runs, s } = setup(true);
		s.start();
		await timers.advance(0);
		s.now();
		await runs.release();
		expect(runs.count).toBe(2);
		s.now();
		s.now();
		await runs.release();
		expect(runs.count).toBe(3);
		await runs.release();
		await s.idle();
		expect(runs.count).toBe(3);
		expect(runs.maxActive).toBe(1);
	});

	it("idle resolves only when no pass is running or queued", async () => {
		const { timers, runs, s } = setup(true);
		s.start();
		await timers.advance(0);
		s.now();
		let idle = false;
		void s.idle().then(() => {
			idle = true;
		});
		await flush();
		expect(idle).toBe(false);
		await runs.release();
		expect(idle).toBe(false);
		await runs.release();
		await flush();
		expect(idle).toBe(true);
	});

	it("idle resolves at once when nothing has started", async () => {
		const { s } = setup();
		await expect(s.idle()).resolves.toBeUndefined();
	});
});

describe("Scheduler.stop (AC14)", () => {
	it("cancels the interval and a pending debounce", async () => {
		const { timers, runs, s } = setup();
		s.start();
		await settle(timers, s);
		s.touch();
		s.stop();
		expect(timers.pending()).toBe(0);
		await timers.advance(INTERVAL_MS * 3);
		await s.idle();
		expect(runs.count).toBe(1);
	});
});

describe("phase 2 ruling 5: after stop, and when a run rejects", () => {
	it("touch() after stop() starts nothing", async () => {
		const { timers, runs, s } = setup();
		s.start();
		await settle(timers, s);
		s.stop();
		s.touch();
		await timers.advance(INTERVAL_MS * 3);
		await s.idle();
		expect(runs.count).toBe(1);
	});

	it("now() after stop() starts nothing", async () => {
		const { timers, runs, s } = setup();
		s.start();
		await settle(timers, s);
		s.stop();
		s.now();
		await settle(timers, s);
		expect(runs.count).toBe(1);
	});

	it("a run that rejects does not stop later triggers: now(), touch and the interval still run", async () => {
		const { timers, runs, s } = setup();
		runs.failOn.add(1);
		runs.failOn.add(2);
		s.start();
		await settle(timers, s);
		expect(runs.count).toBe(1);
		s.now();
		await settle(timers, s);
		expect(runs.count).toBe(2);
		s.touch();
		await timers.advance(DEBOUNCE_MS);
		await s.idle();
		expect(runs.count).toBe(3);
		await timers.advance(INTERVAL_MS);
		await s.idle();
		expect(runs.count).toBe(4);
	});

	it("a rejected run with a queued trigger still runs the queued pass", async () => {
		const { timers, runs, s } = setup(true);
		runs.failOn.add(1);
		s.start();
		await timers.advance(0);
		s.now();
		await runs.release();
		expect(runs.count).toBe(2);
		await runs.release();
		await s.idle();
		expect(runs.count).toBe(2);
	});
});

describe("review round 1 ruling 2: nothing runs before start()", () => {
	it("now() before start() runs nothing", async () => {
		const { timers, runs, s } = setup();
		s.now();
		await settle(timers, s);
		expect(runs.count).toBe(0);
	});

	it("touch() before start() runs nothing, before or after start", async () => {
		const { timers, runs, s } = setup();
		s.touch();
		await timers.advance(DEBOUNCE_MS * 2);
		await s.idle();
		expect(runs.count).toBe(0);
		s.start();
		await settle(timers, s);
		expect(runs.count).toBe(1);
		await timers.advance(DEBOUNCE_MS * 2);
		await s.idle();
		expect(runs.count).toBe(1);
	});

	it("start() after an early now() runs exactly one pass", async () => {
		const { timers, runs, s } = setup();
		s.now();
		s.now();
		s.start();
		await settle(timers, s);
		expect(runs.count).toBe(1);
	});
});
