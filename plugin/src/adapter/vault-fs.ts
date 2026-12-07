import type { DataAdapter, DataWriteOptions, TAbstractFile, TFile, TFolder } from "obsidian";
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

/** The part of Obsidian's Vault that VaultFs uses. */
export interface VaultApi {
	getFileByPath(path: string): TFile | null;
	getFolderByPath(path: string): TFolder | null;
	createFolder(path: string): Promise<TFolder>;
	createBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<TFile>;
	modifyBinary(file: TFile, data: ArrayBuffer, options?: DataWriteOptions): Promise<void>;
	trash(file: TAbstractFile, system: boolean): Promise<void>;
}

export class VaultFs implements LocalFs {
	constructor(
		private readonly adapter: DataAdapter,
		private readonly vault: VaultApi,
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

	/** Obsidian does not index the config folder or dot-folders and files. */
	private unindexed(path: string): boolean {
		return path === this.configDir || path.startsWith(`${this.configDir}/`) || path.split("/").some((s) => s.startsWith("."));
	}

	private async adapterWrite(path: string, bytes: Uint8Array, mtime: number): Promise<void> {
		const i = path.lastIndexOf("/");
		if (i > 0) await this.adapter.mkdir(path.slice(0, i));
		await this.adapter.writeBinary(path, exactBuffer(bytes), { mtime });
	}

	async write(path: string, bytes: Uint8Array, mtime: number): Promise<void> {
		if (this.unindexed(path)) return this.adapterWrite(path, bytes, mtime);
		const file = this.vault.getFileByPath(path);
		if (file !== null) {
			await this.vault.modifyBinary(file, exactBuffer(bytes), { mtime });
			return;
		}
		if (await this.adapter.exists(path)) return this.adapterWrite(path, bytes, mtime);
		const parts = path.split("/").slice(0, -1);
		const missing: string[] = [];
		for (let n = 1; n <= parts.length; n++) {
			const dir = parts.slice(0, n).join("/");
			if (this.vault.getFolderByPath(dir) === null) missing.push(dir);
		}
		// A folder on disk but not in the index: createFolder would throw.
		for (const dir of missing) if (await this.adapter.exists(dir)) return this.adapterWrite(path, bytes, mtime);
		for (const dir of missing) await this.vault.createFolder(dir);
		await this.vault.createBinary(path, exactBuffer(bytes), { mtime });
	}

	async trash(path: string): Promise<void> {
		const file = this.vault.getFileByPath(path);
		if (file !== null) await this.vault.trash(file, false);
		else await this.adapter.trashLocal(path);
	}
}
