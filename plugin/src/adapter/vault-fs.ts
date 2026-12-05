import type { DataAdapter } from "obsidian";
import { EXCLUDED_PREFIXES } from "../engine/engine.js";
import type { LocalFile, LocalFs } from "../engine/types.js";

/** The bytes of a view as a standalone ArrayBuffer. */
export function exactBuffer(b: Uint8Array): ArrayBuffer {
	return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", exactBuffer(bytes)));
	return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

export class VaultFs implements LocalFs {
	constructor(
		private readonly adapter: DataAdapter,
		private readonly configDir: string,
		private readonly opts: { listConfig: boolean } = { listConfig: false },
	) {}

	async list(): Promise<LocalFile[]> {
		const out: LocalFile[] = [];
		const walk = async (dir: string): Promise<void> => {
			const l = await this.adapter.list(dir);
			for (const path of l.files) {
				const st = await this.adapter.stat(path);
				if (st !== null && st.type === "file") out.push({ path, size: st.size, mtime: st.mtime });
			}
			for (const f of l.folders) {
				if (f === this.configDir) {
					if (this.opts.listConfig) await walk(f);
					continue;
				}
				if (EXCLUDED_PREFIXES.includes(`${f}/`)) continue;
				await walk(f);
			}
		};
		await walk("");
		return out;
	}

	async read(path: string): Promise<Uint8Array> {
		return new Uint8Array(await this.adapter.readBinary(path));
	}

	exists(path: string): Promise<boolean> {
		return this.adapter.exists(path);
	}

	async write(path: string, bytes: Uint8Array, mtime: number): Promise<void> {
		const i = path.lastIndexOf("/");
		if (i > 0) await this.adapter.mkdir(path.slice(0, i));
		await this.adapter.writeBinary(path, exactBuffer(bytes), { mtime });
	}

	async trash(path: string): Promise<void> {
		await this.adapter.trashLocal(path);
	}
}
