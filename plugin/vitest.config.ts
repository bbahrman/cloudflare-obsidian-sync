import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: { alias: { obsidian: fileURLToPath(new URL("./test/obsidian.ts", import.meta.url)) } },
	test: { root: "plugin", include: ["test/**/*.test.ts"], environment: "node" },
});
