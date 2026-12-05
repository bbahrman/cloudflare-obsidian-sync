import { MarkdownError } from "./errors.js";
import { splitLines, type Line } from "./lines.js";

export interface HeadingRef {
	text: string;
	level?: number;
}

export interface Section {
	level: number;
	text: string;
	line: number;
	end: number;
	parents: string[];
}

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Number of lines taken by a frontmatter block at the top (0 if none). */
export function frontmatterLineCount(lines: readonly Line[]): number {
	if (lines[0]?.text !== "---") return 0;
	for (let i = 1; i < lines.length; i++) if (lines[i]?.text === "---") return i + 1;
	return 0;
}

function headingText(raw: string): string {
	return raw.trim().replace(/(?:^|[ \t]+)#+$/, "").trim();
}

export function sectionsOfLines(lines: readonly Line[]): Section[] {
	const found: Section[] = [];
	const stack: Section[] = [];
	let fence: string | null = null;
	for (let i = frontmatterLineCount(lines); i < lines.length; i++) {
		const line = lines[i]?.text ?? "";
		if (fence !== null) {
			const close = FENCE.exec(line);
			const run = close?.[1] ?? "";
			if (close && run[0] === fence[0] && run.length >= fence.length && (close[2] ?? "").trim() === "") fence = null;
			continue;
		}
		const open = FENCE.exec(line);
		if (open) {
			fence = open[1] ?? null;
			continue;
		}
		const m = HEADING.exec(line);
		if (!m) continue;
		const level = (m[1] ?? "").length;
		while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level) stack.pop();
		const section: Section = { level, text: headingText(m[2] ?? ""), line: i, end: lines.length, parents: stack.map((s) => s.text) };
		found.push(section);
		stack.push(section);
	}
	// Close each section at the next heading of the same or higher level.
	for (let a = 0; a < found.length; a++) {
		const s = found[a];
		if (!s) continue;
		for (let b = a + 1; b < found.length; b++) {
			const n = found[b];
			if (n && n.level <= s.level) {
				s.end = n.line;
				break;
			}
		}
	}
	return found;
}

export function sections(text: string): Section[] {
	return sectionsOfLines(splitLines(text));
}

const label = (s: Section): string => [...s.parents, s.text].join(" > ");

export function findSectionIn(all: readonly Section[], path: readonly HeadingRef[]): Section {
	let scope: readonly Section[] = all;
	let found: Section | undefined;
	for (const ref of path) {
		const matches = scope.filter((s) => s.text === ref.text.trim() && (ref.level === undefined || s.level === ref.level));
		if (matches.length === 0) {
			throw new MarkdownError("section-not-found", `Section not found: ${ref.text}`, { candidates: scope.map((s) => s.text) });
		}
		if (matches.length > 1) {
			throw new MarkdownError("section-ambiguous", `Section is ambiguous: ${ref.text}`, { candidates: matches.map(label) });
		}
		found = matches[0];
		const prev = found as Section;
		scope = all.filter((s) => s.line > prev.line && s.line < prev.end);
	}
	if (!found) throw new MarkdownError("section-not-found", "Empty section path", { candidates: all.map((s) => s.text) });
	return found;
}

export function findSection(text: string, path: readonly HeadingRef[]): Section {
	return findSectionIn(sectionsOfLines(splitLines(text)), path);
}
