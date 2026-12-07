import { describe, expect, it } from "vitest";
import { VaultFs, sha256Hex } from "../src/adapter/vault-fs.js";
import { MemAdapter, MemVault } from "./adapter-fakes.js";
import { bytes, text } from "./fakes.js";

function vault(configDir = ".obsidian") {
	const a = new MemAdapter();
	const v = new MemVault(a);
	return { a, v, fs: new VaultFs(a.asAdapter(), v.asVault(), configDir) };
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

describe("VaultFs.write: a new vault path goes through the Vault API (task 30 AC1)", () => {
	it("creates the file with vault.createBinary and the given mtime, not through the adapter", async () => {
		const { a, v, fs } = vault();
		a.folder("notes");
		await fs.write("notes/new.md", bytes("new\n"), 1_764_000_000_123);
		expect(a.textOf("notes/new.md")).toBe("new\n");
		expect(a.file("notes/new.md")!.mtime).toBe(1_764_000_000_123);
		const w = v.writes.filter((x) => x.path === "notes/new.md");
		expect(w.map((x) => x.method)).toEqual(["createBinary"]);
		expect(w[0]!.options?.mtime).toBe(1_764_000_000_123);
		expect(a.calls.filter((c) => c.startsWith("writeBinary ") || c.startsWith("write "))).toEqual([]);
	});

	it("creates each missing parent folder with vault.createFolder before the file", async () => {
		const { a, v, fs } = vault();
		await fs.write("a/b/c/new.md", bytes("new\n"), 5);
		expect(v.calls.filter((c) => c.startsWith("createFolder ")).sort()).toEqual(["createFolder a", "createFolder a/b", "createFolder a/b/c"]);
		expect(a.textOf("a/b/c/new.md")).toBe("new\n");
		expect(a.calls.filter((c) => c.startsWith("mkdir "))).toEqual([]);
	});

	it("does not create parent folders that already exist", async () => {
		const { a, v, fs } = vault();
		a.folder("Calendar");
		await fs.write("Calendar/2026-12 December/2026-12-07 Monday.md", bytes("day\n"), 5);
		expect(v.calls.filter((c) => c.startsWith("createFolder "))).toEqual(["createFolder Calendar/2026-12 December"]);
		expect(a.textOf("Calendar/2026-12 December/2026-12-07 Monday.md")).toBe("day\n");
		expect(v.indexed.has("Calendar/2026-12 December/2026-12-07 Monday.md")).toBe(true);
	});

	it("creates a file at the vault root without creating folders", async () => {
		const { a, v, fs } = vault();
		await fs.write("top.md", bytes("t"), 9);
		expect(a.textOf("top.md")).toBe("t");
		expect(v.calls.filter((c) => c.startsWith("createFolder "))).toEqual([]);
		expect(v.writes.map((x) => `${x.method} ${x.path}`)).toEqual(["createBinary top.md"]);
	});

	it("a Uint8Array view into a larger buffer sends exactly the view's bytes to createBinary", async () => {
		const { a, v, fs } = vault();
		const view = bytes("XXXXhello worldYYYY").subarray(4, 15);
		await fs.write("v.md", view, 1);
		const w = v.writes.find((x) => x.path === "v.md")!;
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

describe("VaultFs.write: an indexed file is modified through the Vault API (task 30 AC2)", () => {
	it("uses vault.modifyBinary with the given mtime and never adapter.writeBinary", async () => {
		const { a, v, fs } = vault();
		v.put("notes/x.md", "old\n", 5);
		await fs.write("notes/x.md", bytes("newer\n"), 77);
		expect(a.textOf("notes/x.md")).toBe("newer\n");
		expect(a.file("notes/x.md")!.mtime).toBe(77);
		const w = v.writes.filter((x) => x.path === "notes/x.md");
		expect(w.map((x) => x.method)).toEqual(["modifyBinary"]);
		expect(w[0]!.options?.mtime).toBe(77);
		expect(a.calls.filter((c) => c.startsWith("writeBinary ") || c.startsWith("write ") || c.startsWith("mkdir "))).toEqual([]);
	});

	it("a Uint8Array view sends exactly the view's bytes to modifyBinary", async () => {
		const { a, v, fs } = vault();
		v.put("m.md", "old", 1);
		await fs.write("m.md", bytes("--abc--").subarray(2, 5), 2);
		const w = v.writes.find((x) => x.path === "m.md")!;
		expect(w.method).toBe("modifyBinary");
		expect(w.data.byteLength).toBe(3);
		expect(a.textOf("m.md")).toBe("abc");
	});
});

describe("VaultFs.write: config-dir and dot-segment paths use the adapter (task 30 AC3)", () => {
	const cases: [string, string][] = [
		[".obsidian", ".obsidian/plugins/other/data.json"],
		["my-config", "my-config/app.json"],
		[".obsidian", ".github/workflows/ci.yml"],
		[".obsidian", "notes/.hidden/x.md"],
		[".obsidian", "notes/.dotfile"],
	];
	for (const [dir, path] of cases) {
		it(`configDir ${dir}: ${path} is written with adapter mkdir and writeBinary, not the vault`, async () => {
			const { a, v, fs } = vault(dir);
			await fs.write(path, bytes("{}"), 42);
			expect(a.textOf(path)).toBe("{}");
			expect(a.file(path)!.mtime).toBe(42);
			const w = a.binaryWrites.filter((x) => x.path === path);
			expect(w).toHaveLength(1);
			expect(w[0]!.options?.mtime).toBe(42);
			expect(v.calls.filter((c) => /^(createBinary|modifyBinary|createFolder|trash) /.test(c))).toEqual([]);
		});
	}

	it("an existing config file is overwritten through the adapter", async () => {
		const { a, v, fs } = vault();
		a.put(".obsidian/app.json", "{\"a\":1}", 1);
		await fs.write(".obsidian/app.json", bytes("{\"a\":2}"), 3);
		expect(a.textOf(".obsidian/app.json")).toBe("{\"a\":2}");
		expect(a.calls).toContain("writeBinary .obsidian/app.json");
		expect(v.writes).toEqual([]);
	});
});

describe("VaultFs.write: a file on disk but not in the index uses the adapter (task 30 AC4)", () => {
	it("overwrites with adapter.writeBinary and the given mtime, not the vault", async () => {
		const { a, v, fs } = vault();
		a.put("notes/x.md", "old\n", 5);
		await fs.write("notes/x.md", bytes("newer\n"), 77);
		expect(a.textOf("notes/x.md")).toBe("newer\n");
		expect(a.file("notes/x.md")!.mtime).toBe(77);
		const w = a.binaryWrites.filter((x) => x.path === "notes/x.md");
		expect(w).toHaveLength(1);
		expect(w[0]!.options?.mtime).toBe(77);
		expect(v.writes).toEqual([]);
	});

	it("a Uint8Array view sends exactly the view's bytes to writeBinary", async () => {
		const { a, fs } = vault();
		a.put("v.md", "old", 1);
		await fs.write("v.md", bytes("XXXXhello worldYYYY").subarray(4, 15), 1);
		const w = a.binaryWrites.find((x) => x.path === "v.md")!;
		expect(w.data.byteLength).toBe(11);
		expect(a.textOf("v.md")).toBe("hello world");
	});
});

describe("VaultFs.write: a new file under a folder on disk but not in the index uses the adapter (task 30 AC13)", () => {
	const vaultCreates = (v: MemVault) => v.calls.filter((c) => c.startsWith("createFolder ") || c.startsWith("createBinary "));

	it("fake check: createFolder throws for a folder on disk that is not indexed", async () => {
		const { v } = vault();
		v.folderNotIndexed("notes");
		expect(v.asVault().getFolderByPath("notes")).toBeNull();
		await expect(v.asVault().createFolder("notes")).rejects.toThrow(/already exists/);
	});

	it("the direct parent is unindexed: adapter writeBinary with the given mtime, no createFolder or createBinary", async () => {
		const { a, v, fs } = vault();
		v.folderNotIndexed("notes");
		await fs.write("notes/new.md", bytes("new\n"), 1_764_000_000_123);
		expect(a.textOf("notes/new.md")).toBe("new\n");
		expect(a.file("notes/new.md")!.mtime).toBe(1_764_000_000_123);
		const w = a.binaryWrites.filter((x) => x.path === "notes/new.md");
		expect(w).toHaveLength(1);
		expect(w[0]!.options?.mtime).toBe(1_764_000_000_123);
		expect(vaultCreates(v)).toEqual([]);
		expect(v.writes).toEqual([]);
	});

	it("the 2026-12-07 path: an unindexed month folder under an indexed Calendar uses the adapter", async () => {
		const { a, v, fs } = vault();
		a.folder("Calendar");
		v.folderNotIndexed("Calendar/2026-12 December");
		const p = "Calendar/2026-12 December/2026-12-07 Monday.md";
		await fs.write(p, bytes("day\n"), 5);
		expect(a.textOf(p)).toBe("day\n");
		expect(a.binaryWrites.map((x) => x.path)).toEqual([p]);
		expect(vaultCreates(v)).toEqual([]);
	});

	it("an unindexed ancestor with missing folders below it: the whole file goes through the adapter, no folder is created through the vault", async () => {
		const { a, v, fs } = vault();
		v.folderNotIndexed("a/b");
		await fs.write("a/b/c/d/new.md", bytes("deep\n"), 7);
		expect(a.textOf("a/b/c/d/new.md")).toBe("deep\n");
		expect(a.file("a/b/c/d/new.md")!.mtime).toBe(7);
		expect(a.binaryWrites.map((x) => x.path)).toEqual(["a/b/c/d/new.md"]);
		expect(vaultCreates(v)).toEqual([]);
	});

	it("an unindexed top-level folder with a missing child folder uses the adapter", async () => {
		const { a, v, fs } = vault();
		v.folderNotIndexed("top");
		await fs.write("top/sub/new.md", bytes("x"), 3);
		expect(a.textOf("top/sub/new.md")).toBe("x");
		expect(vaultCreates(v)).toEqual([]);
	});

	it("a second write to the same path succeeds too (no repeated failure on the next pass)", async () => {
		const { a, v, fs } = vault();
		v.folderNotIndexed("notes");
		await fs.write("notes/new.md", bytes("one"), 1);
		await fs.write("notes/new.md", bytes("two"), 2);
		expect(a.textOf("notes/new.md")).toBe("two");
		expect(a.file("notes/new.md")!.mtime).toBe(2);
		expect(vaultCreates(v)).toEqual([]);
	});

	it("an indexed parent folder still goes through the Vault API (AC1 unchanged)", async () => {
		const { a, v, fs } = vault();
		a.folder("notes");
		await fs.write("notes/new.md", bytes("new\n"), 4);
		expect(v.writes.map((x) => `${x.method} ${x.path}`)).toEqual(["createBinary notes/new.md"]);
		expect(a.binaryWrites).toEqual([]);
	});
});

describe("VaultFs.trash (AC6, task 30 AC5)", () => {
	it("an indexed file is trashed with vault.trash(file, false), not the adapter", async () => {
		const { a, v, fs } = vault();
		v.put("notes/gone.md", "bye", 1);
		await fs.trash("notes/gone.md");
		expect(v.trashes).toEqual([{ path: "notes/gone.md", system: false }]);
		expect(a.calls.filter((c) => /^(trashLocal|trashSystem|remove) /.test(c))).toEqual([]);
		expect(a.file("notes/gone.md")).toBeUndefined();
	});

	it("a file not in the index moves to the vault's .trash with trashLocal, not the system trash or remove", async () => {
		const { a, v, fs } = vault();
		a.put("notes/gone.md", "bye", 1);
		await fs.trash("notes/gone.md");
		expect(a.calls).toContain("trashLocal notes/gone.md");
		expect(a.calls.filter((c) => c.startsWith("trashSystem ") || c.startsWith("remove "))).toEqual([]);
		expect(v.trashes).toEqual([]);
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
		return { a, fs: new VaultFs(a.asAdapter(), new MemVault(a).asVault(), configDir, { listConfig }) };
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
