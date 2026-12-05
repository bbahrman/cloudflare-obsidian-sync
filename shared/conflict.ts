import { DEVICE_ID } from "./setup.js";

export interface ConflictName {
	original: string; // vault path of the original
	device: string;
	stamp: string; // "YYYY-MM-DD HHmm", UTC
	n: number; // 1 for the first copy; the suffix " <n>" appears only when n >= 2
}

function extensionOf(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot);
}

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

function build(path: string, device: string, stamp: string, n: number): string {
	const slash = path.lastIndexOf("/");
	const dir = path.slice(0, slash + 1);
	const name = path.slice(slash + 1);
	const ext = extensionOf(name);
	return `${dir}${name.slice(0, name.length - ext.length)} (conflict ${device} ${stamp}${n >= 2 ? ` ${n}` : ""})${ext}`;
}

/** `<dir><stem> (conflict <device> <YYYY-MM-DD HHmm>[ <n>])<ext>`. `at` is ms since epoch, formatted in UTC. */
export function conflictName(path: string, device: string, at: number, n: number): string {
	const d = new Date(at);
	const stamp = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
	return build(path, device, stamp, n);
}

const PATTERN = /^(.+) \(conflict ([^ ()]+) (\d{4})-(\d{2})-(\d{2}) (\d{2})(\d{2})(?: (\d+))?\)(.*)$/;

/** Null when `path` is not a conflict copy name. Inverse of conflictName. */
export function parseConflictName(path: string): ConflictName | null {
	const slash = path.lastIndexOf("/");
	const dir = path.slice(0, slash + 1);
	const m = PATTERN.exec(path.slice(slash + 1));
	if (m === null) return null;
	const [, stem, device, y, mo, d, h, mi, suffix, rest] = m;
	if (stem === undefined || device === undefined || rest === undefined) return null;
	if (!DEVICE_ID.test(device)) return null;
	const month = Number(mo);
	const day = Number(d);
	if (month < 1 || month > 12 || day < 1 || day > 31 || Number(h) > 23 || Number(mi) > 59) return null;
	const stamp = `${y}-${mo}-${d} ${h}${mi}`;
	const n = suffix === undefined ? 1 : Number(suffix);
	const original = `${dir}${stem}${rest}`;
	// Strict inverse: the name must be exactly what conflictName builds.
	if (build(original, device, stamp, n) !== path) return null;
	return { original, device, stamp, n };
}
