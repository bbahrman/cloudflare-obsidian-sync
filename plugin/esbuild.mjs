import { build } from "esbuild";
import { copyFile } from "node:fs/promises";

await build({
	entryPoints: ["plugin/src/main.ts"],
	bundle: true,
	format: "cjs",
	platform: "browser",
	target: "es2022",
	external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
	outfile: "plugin/dist/main.js",
	logLevel: "info",
});
await copyFile("plugin/manifest.json", "plugin/dist/manifest.json");
