import type { Status } from "./controller.js";

const MIN = 60_000;

export function statusText(s: Status, now: number, conflicts = 0): { text: string; tooltip: string } {
	const r = base(s, now);
	if (s.kind === "setup" || conflicts <= 0) return r;
	return { text: `${r.text} · ${conflicts} ${conflicts === 1 ? "conflict" : "conflicts"}`, tooltip: r.tooltip };
}

function base(s: Status, now: number): { text: string; tooltip: string } {
	switch (s.kind) {
		case "setup":
			return { text: "Sync: not set up", tooltip: "Run the command: Set up this device" };
		case "paused":
			return { text: "Sync: paused", tooltip: "Sync is paused" };
		case "confirm":
			return { text: "Sync: needs confirmation", tooltip: s.plan.guard.reason ?? "Large change needs confirmation" };
		case "syncing":
			return { text: `Sync: ${s.done.toLocaleString("en-US")} / ${s.total.toLocaleString("en-US")}`, tooltip: "Syncing" };
		case "blocked-pq":
			return { text: "Sync: blocked (classical key exchange)", tooltip: `Key exchange: ${s.kex ?? "unknown"}` };
		case "error":
			return { text: "Sync: error", tooltip: s.message };
		case "ok": {
			const mins = Math.max(0, Math.floor((now - s.at) / MIN));
			const text = `Sync: ${mins} min ago${s.pq ? "" : " · not PQ"}`;
			return { text, tooltip: `${s.result.applied} changed, ${s.result.conflicts.length} conflicts` };
		}
	}
}
