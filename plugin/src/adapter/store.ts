import type { DataAdapter } from "obsidian";
import type { Counter } from "../engine/client.js";
import type { StateStore, SyncState } from "../engine/types.js";

export class FileStateStore implements StateStore {
	constructor(
		private readonly adapter: DataAdapter,
		private readonly path: string,
	) {}

	async load(): Promise<SyncState> {
		if (!(await this.adapter.exists(this.path))) return { lastSeq: 0, files: {} };
		return JSON.parse(await this.adapter.read(this.path)) as SyncState;
	}

	async save(state: SyncState): Promise<void> {
		await this.adapter.write(this.path, JSON.stringify(state));
	}
}

export class FileCounter implements Counter {
	private chain: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly adapter: DataAdapter,
		private readonly path: string,
		private readonly now: () => number,
	) {}

	next(): Promise<number> {
		const p = this.chain.then(() => this.advance());
		this.chain = p.catch(() => undefined);
		return p;
	}

	private async advance(): Promise<number> {
		let last = 0;
		if (await this.adapter.exists(this.path)) {
			const v = (JSON.parse(await this.adapter.read(this.path)) as { last?: unknown }).last;
			if (typeof v === "number") last = v;
		}
		const n = Math.max(last + 1, this.now());
		await this.adapter.write(this.path, JSON.stringify({ last: n }));
		return n;
	}
}
