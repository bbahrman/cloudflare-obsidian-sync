import { parseConflictName } from "../../../shared/conflict.js";

export interface ConflictEntry { copy: string; original: string; device: string; stamp: string }

/** Conflict copies found by file name. Pure: no `obsidian` import. */
export class ConflictIndex {
	private readonly copies = new Map<string, ConflictEntry>();

	constructor(paths: Iterable<string>) {
		for (const p of paths) this.add(p);
	}

	add(path: string): void {
		const c = parseConflictName(path);
		if (c === null) return;
		this.copies.set(path, { copy: path, original: c.original, device: c.device, stamp: c.stamp });
	}

	remove(path: string): void {
		this.copies.delete(path);
	}

	rename(oldPath: string, newPath: string): void {
		this.remove(oldPath);
		this.add(newPath);
	}

	count(): number {
		return this.copies.size;
	}

	/** Sorted by original, then copy. */
	list(): ConflictEntry[] {
		const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
		return [...this.copies.values()].sort((a, b) => cmp(a.original, b.original) || cmp(a.copy, b.copy));
	}
}
