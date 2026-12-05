import { MarkdownError } from "./errors.js";
import { contentLines, detectEol, joinLines, splitLines } from "./lines.js";
import { findSectionIn, sectionsOfLines, type HeadingRef } from "./sections.js";

export function appendToSection(text: string, path: readonly HeadingRef[], content: string, opts: { position?: "end" | "start" } = {}): string {
	const eol = detectEol(text);
	const lines = splitLines(text);
	const section = findSectionIn(sectionsOfLines(lines), path);
	let at = section.line + 1;
	if (opts.position !== "start") {
		let last = section.line;
		for (let i = section.line + 1; i < section.end; i++) if ((lines[i]?.text ?? "").trim() !== "") last = i;
		at = last + 1;
	}
	const before = lines[at - 1];
	if (before && before.term === "") before.term = eol;
	lines.splice(at, 0, ...contentLines(content, eol));
	return joinLines(lines);
}

export function appendToDocument(text: string, content: string): string {
	if (content === "") return text;
	if (text === "") return joinLines(contentLines(content, detectEol(content)));
	const eol = detectEol(text);
	const added = joinLines(contentLines(content, eol));
	return /\n$/.test(text) ? text + added : text + eol + added;
}

export function replaceExact(text: string, oldText: string, newText: string): string {
	if (oldText === "") throw new MarkdownError("match-count", "Text to replace must not be empty", { count: 0 });
	let count = 0;
	let first = -1;
	for (let i = text.indexOf(oldText); i !== -1; i = text.indexOf(oldText, i + oldText.length)) {
		if (count === 0) first = i;
		count++;
	}
	if (count !== 1) throw new MarkdownError("match-count", `Expected exactly one match, found ${count}`, { count });
	const replacement = newText.replace(/\r\n|\n/g, detectEol(text));
	return text.slice(0, first) + replacement + text.slice(first + oldText.length);
}
