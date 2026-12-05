import { describe, expect, it } from "vitest";
import { VaultFs, sha256Hex } from "../src/adapter/vault-fs.js";
import { MemAdapter } from "./adapter-fakes.js";
import { bytes, text } from "./fakes.js";

function vault(configDir = ".obsidian") {
	const a = new MemAdapter();
	return { a, fs: new VaultFs(a.asAdapter(), configDir) };
}

function sorted<T extends { path: string }>(xs: T[]): T[] {
	return [...xs].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

describe("VaultFs.list (AC10)", () => {
	it("returns every file in every folder with size and mtime from stat", async () => {
		const { a, fs } = vault();
		a.put("root.md", "r\n", 111);
		a.put("notes/a.md", "aaa\n", 222);
		a.put("notes/deep/er/b.pdf", new Uint8Array(10), 333, 9_999);
		a.put(".DS_Store", "x", 444);
		a.put("notes/.DS_Store", "y", 555);
		a.folder("empty");
		expect(sorted(await fs.list())).toEqual([
			{ path: ".DS_Store", size: 1, mtime: 444 },
			{ path: "notes/.DS_Store", size: 1, mtime: 555 },
			{ path: "notes/a.md", size: 4, mtime: 222 },
			{ path: "notes/deep/er/b.pdf", size: 9_999, mtime: 333 },
			{ path: "root.md", size: 2, mtime: 111 },
		]);
	});

	it("never descends into .obsidian/, .git/ or .trash/ and lists none of their files", async () => {
		const { a, fs } = vault();
		a.put("keep.md", "k", 1);
		a.put(".obsidian/app.json", "{}", 1);
		a.put(".obsidian/plugins/vault-sync/data.json", "{}", 1);
		a.put(".git/HEAD", "ref", 1);
		a.put(".git/objects/ab/cd", "x", 1);
		a.put(".trash/old.md", "o", 1);
		const listed = (await fs.list()).map((f) => f.path);
		expect(listed).toEqual(["keep.md"]);
		const arg = (c: string) => c.slice(c.indexOf(" ") + 1);
		for (const c of a.calls.filter((x) => x.startsWith("list "))) expect(arg(c)).not.toMatch(/^\/?\.(obsidian|git|trash)(\/|$)/);
		for (const c of a.calls.filter((x) => /^(stat|read|readBinary) /.test(x))) expect(arg(c)).not.toMatch(/^\/?\.(obsidian|git|trash)\//);
	});

	it("descends into folders whose names only start like an excluded folder", async () => {
		const { a, fs } = vault();
		a.put(".obsidian-notes/a.md", "a", 1);
		a.put(".github/workflows/ci.yml", "c", 1);
		a.put(".trashcan/b.md", "b", 1);
		expect((await fs.list()).map((f) => f.path).sort()).toEqual([".github/workflows/ci.yml", ".obsidian-notes/a.md", ".trashcan/b.md"]);
	});

	it("returns an empty list for an empty vault", async () => {
		const { fs } = vault();
		expect(await fs.list()).toEqual([]);
	});
});

describe("VaultFs.read and exists", () => {
	it("read returns the file's bytes", async () => {
		const { a, fs } = vault();
		a.put("n.md", "hello\n", 1);
		expect(text(await fs.read("n.md"))).toBe("hello\n");
	});

	it("read throws for a missing file", async () => {
		const { fs } = vault();
		await expect(fs.read("missing.md")).rejects.toThrow();
	});

	it("exists asks the adapter", async () => {
		const { a, fs } = vault();
		a.put("sub/n.md", "x", 1);
		expect(await fs.exists("sub/n.md")).toBe(true);
		expect(await fs.exists("sub/other.md")).toBe(false);
		expect(a.calls).toContain("exists sub/n.md");
		expect(a.calls).toContain("exists sub/other.md");
	});
});

describe("VaultFs.write (AC6, AC10)", () => {
	it("creates missing parent folders and writes the bytes with the given mtime", async () => {
		const { a, fs } = vault();
		await fs.write("a/b/c/new.md", bytes("new\n"), 1_764_000_000_123);
		expect(a.textOf("a/b/c/new.md")).toBe("new\n");
		expect(a.file("a/b/c/new.md")!.mtime).toBe(1_764_000_000_123);
		const w = a.binaryWrites.filter((x) => x.path === "a/b/c/new.md");
		expect(w).toHaveLength(1);
		expect(w[0]!.options?.mtime).toBe(1_764_000_000_123);
	});

	it("writes into an existing folder and overwrites an existing file", async () => {
		const { a, fs } = vault();
		a.put("notes/x.md", "old\n", 5);
		await fs.write("notes/x.md", bytes("newer\n"), 77);
		expect(a.textOf("notes/x.md")).toBe("newer\n");
		expect(a.file("notes/x.md")!.mtime).toBe(77);
	});

	it("writes a file at the vault root", async () => {
		const { a, fs } = vault();
		await fs.write("top.md", bytes("t"), 9);
		expect(a.textOf("top.md")).toBe("t");
	});

	it("a Uint8Array view into a larger buffer sends exactly the view's bytes", async () => {
		const { a, fs } = vault();
		const big = bytes("XXXXhello worldYYYY");
		const view = big.subarray(4, 15);
		await fs.write("v.md", view, 1);
		const w = a.binaryWrites.find((x) => x.path === "v.md")!;
		expect(w.data.byteLength).toBe(11);
		expect(text(new Uint8Array(w.data))).toBe("hello world");
		expect(a.textOf("v.md")).toBe("hello world");
	});

	it("writes binary content byte for byte", async () => {
		const { a, fs } = vault();
		const b = Uint8Array.from({ length: 256 }, (_, i) => i);
		await fs.write("bin/all.bin", b, 1);
		expect(Array.from(a.file("bin/all.bin")!.bytes)).toEqual(Array.from(b));
	});
});

describe("VaultFs.trash (AC6)", () => {
	it("moves the file to the vault's .trash with trashLocal, not the system trash or remove", async () => {
		const { a, fs } = vault();
		a.put("notes/gone.md", "bye", 1);
		await fs.trash("notes/gone.md");
		expect(a.calls).toContain("trashLocal notes/gone.md");
		expect(a.calls.filter((c) => c.startsWith("trashSystem ") || c.startsWith("remove "))).toEqual([]);
		expect(a.file("notes/gone.md")).toBeUndefined();
	});
});

describe("sha256Hex", () => {
	it("hashes the empty input", async () => {
		expect(await sha256Hex(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
	});

	it("gives lowercase hex for 'abc'", async () => {
		expect(await sha256Hex(bytes("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	});

	it("hashes only the bytes of a Uint8Array view", async () => {
		expect(await sha256Hex(bytes("--abc--").subarray(2, 5))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	});
});

describe("review round 1 ruling 4: VaultFs excludes the vault's config folder", () => {
	it("a custom configDir is not descended into and none of its files are listed", async () => {
		const { a, fs } = vault(".config-custom");
		a.put("keep.md", "k", 1);
		a.put(".config-custom/app.json", "{}", 1);
		a.put(".config-custom/plugins/vault-sync/state.json", "{}", 1);
		a.put(".config-custom/plugins/vault-sync/data.json", "{}", 1);
		expect((await fs.list()).map((f) => f.path)).toEqual(["keep.md"]);
		const arg = (c: string) => c.slice(c.indexOf(" ") + 1);
		for (const c of a.calls.filter((x) => x.startsWith("list "))) expect(arg(c)).not.toMatch(/^\/?\.config-custom(\/|$)/);
		for (const c of a.calls.filter((x) => /^(stat|read|readBinary) /.test(x))) expect(arg(c)).not.toMatch(/^\/?\.config-custom\//);
	});

	it("with a custom configDir, .obsidian/, .git/ and .trash/ are still excluded", async () => {
		const { a, fs } = vault("my-config");
		a.put("keep.md", "k", 1);
		a.put("my-config/app.json", "{}", 1);
		a.put(".obsidian/app.json", "{}", 1);
		a.put(".git/HEAD", "ref", 1);
		a.put(".trash/old.md", "o", 1);
		expect((await fs.list()).map((f) => f.path)).toEqual(["keep.md"]);
	});

	it("a folder whose name only starts like the configDir is listed", async () => {
		const { a, fs } = vault(".config-custom");
		a.put(".config-custom-notes/a.md", "a", 1);
		a.put(".config-custom/app.json", "{}", 1);
		expect((await fs.list()).map((f) => f.path)).toEqual([".config-custom-notes/a.md"]);
	});
});

describe("task 17 ruling 1: VaultFs listConfig", () => {
	function withOptions(configDir: string, listConfig: boolean) {
		const a = new MemAdapter();
		const Ctor = VaultFs as unknown as new (adapter: unknown, configDir: string, opts: { listConfig: boolean }) => VaultFs;
		return { a, fs: new Ctor(a.asAdapter(), configDir, { listConfig }) };
	}

	it("listConfig true lists the config folder's files, nested and never-synced included, under their local paths", async () => {
		const { a, fs } = withOptions(".obsidian", true);
		a.put("n.md", "n", 1);
		a.put(".obsidian/app.json", "{}", 2);
		a.put(".obsidian/plugins/other/main.js", "x", 3);
		a.put(".obsidian/plugins/vault-sync/data.json", "{}", 4);
		a.put(".obsidian/workspace.json", "{}", 5);
		expect((await fs.list()).map((f) => f.path).sort()).toEqual([
			".obsidian/app.json",
			".obsidian/plugins/other/main.js",
			".obsidian/plugins/vault-sync/data.json",
			".obsidian/workspace.json",
			"n.md",
		]);
	});

	it("listConfig true with a custom configDir lists that folder and not .obsidian/", async () => {
		const { a, fs } = withOptions(".phone-config", true);
		a.put(".phone-config/app.json", "{}", 1);
		a.put(".obsidian/app.json", "{}", 1);
		a.put("n.md", "n", 1);
		expect((await fs.list()).map((f) => f.path).sort()).toEqual([".phone-config/app.json", "n.md"]);
	});

	it("listConfig true still excludes .git/ and .trash/", async () => {
		const { a, fs } = withOptions(".obsidian", true);
		a.put(".git/HEAD", "ref", 1);
		a.put(".trash/old.md", "o", 1);
		a.put(".obsidian/app.json", "{}", 1);
		expect((await fs.list()).map((f) => f.path)).toEqual([".obsidian/app.json"]);
	});

	it("listConfig true reports size and mtime from stat for config files", async () => {
		const { a, fs } = withOptions(".obsidian", true);
		a.put(".obsidian/app.json", "{\"a\":1}", 777);
		expect(await fs.list()).toEqual([{ path: ".obsidian/app.json", size: 7, mtime: 777 }]);
	});

	for (const dir of [".obsidian", ".phone-config"]) {
		it(`listConfig false with configDir ${dir} lists none of the config folder`, async () => {
			const { a, fs } = withOptions(dir, false);
			a.put(`${dir}/app.json`, "{}", 1);
			a.put("n.md", "n", 1);
			expect((await fs.list()).map((f) => f.path)).toEqual(["n.md"]);
		});
	}
});
