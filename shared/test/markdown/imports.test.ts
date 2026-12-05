import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = fileURLToPath(new URL("../../markdown/", import.meta.url));

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = join(dir, e.name);
		if (e.isDirectory()) return sourceFiles(p);
		return /\.[cm]?[jt]s$/.test(e.name) ? [p] : [];
	});
}

function specifiers(source: string): string[] {
	const re = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;
	return [...source.matchAll(re)].map((m) => m[1] ?? "");
}

describe("shared/markdown imports (AC13)", () => {
	it("has an index.ts", () => {
		expect(sourceFiles(DIR).some((f) => f.endsWith(join("markdown", "index.ts")))).toBe(true);
	});

	it("imports nothing from src/, plugin/, cloudflare:* or obsidian", () => {
		const bad: string[] = [];
		for (const file of sourceFiles(DIR)) {
			for (const spec of specifiers(readFileSync(file, "utf8"))) {
				const forbidden =
					spec.startsWith("cloudflare:") ||
					spec === "obsidian" ||
					spec.startsWith("obsidian/") ||
					/(^|\/)(src|plugin)(\/|$)/.test(spec);
				if (forbidden) bad.push(`${file}: ${spec}`);
			}
		}
		expect(bad).toEqual([]);
	});
});
