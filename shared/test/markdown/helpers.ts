import { expect } from "vitest";
import { MarkdownError } from "../../markdown/index.js";

/** Runs fn, asserts it throws a MarkdownError, and returns the error. */
export function markdownError(fn: () => unknown): MarkdownError {
	try {
		fn();
	} catch (err) {
		expect(err).toBeInstanceOf(MarkdownError);
		return err as MarkdownError;
	}
	throw new Error("expected a MarkdownError, nothing was thrown");
}
