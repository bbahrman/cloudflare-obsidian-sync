export type MarkdownErrorCode = "section-not-found" | "section-ambiguous" | "match-count" | "frontmatter-invalid";

export class MarkdownError extends Error {
	readonly code: MarkdownErrorCode;
	readonly candidates?: string[];
	readonly count?: number;

	constructor(code: MarkdownErrorCode, message: string, extra: { candidates?: string[]; count?: number } = {}) {
		super(message);
		this.name = "MarkdownError";
		this.code = code;
		if (extra.candidates !== undefined) this.candidates = extra.candidates;
		if (extra.count !== undefined) this.count = extra.count;
	}
}
