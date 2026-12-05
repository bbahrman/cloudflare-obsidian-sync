/** A line without its terminator, plus the terminator ("" on an unterminated last line). */
export interface Line {
	text: string;
	term: string;
}

export function splitLines(text: string): Line[] {
	const out: Line[] = [];
	const re = /([^\r\n]*)(\r\n|\n|$)/gy;
	while (re.lastIndex < text.length) {
		const m = re.exec(text);
		if (!m) break;
		out.push({ text: m[1] ?? "", term: m[2] ?? "" });
	}
	return out;
}

export const joinLines = (lines: readonly Line[]): string => lines.map((l) => l.text + l.term).join("");

export const detectEol = (text: string): string => (text.includes("\r\n") ? "\r\n" : "\n");

/** Splits content into lines (ignoring one trailing newline) and terminates each with eol. */
export function contentLines(content: string, eol: string): Line[] {
	const body = content.replace(/(\r\n|\n)$/, "");
	return body.split(/\r\n|\n/).map((text) => ({ text, term: eol }));
}
