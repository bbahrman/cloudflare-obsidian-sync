import { App, FuzzySuggestModal, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, requestUrl } from "obsidian";
import { SyncController, type Settings, type Status } from "./adapter/controller.js";
import { ConflictIndex, type ConflictEntry } from "./adapter/conflicts.js";
import { fetchTrace, makePost } from "./adapter/http.js";
import { loadE2eKey, loadKeys, storeSetup } from "./adapter/keys.js";
import { Scheduler, type Timers } from "./adapter/scheduler.js";
import { statusText } from "./adapter/status.js";
import { FileCounter, FileStateStore } from "./adapter/store.js";
import { VaultFs, sha256Hex } from "./adapter/vault-fs.js";
import { PolicyEditor } from "./adapter/policy.js";
import { sealedPolicy, sealedRemote, type PolicyRemote } from "./engine/client.js";
import { SURFACES, type Access, type Policy, type Surface } from "../../shared/protocol.js";
import { SyncEngine } from "./engine/engine.js";
import type { Action, Plan } from "./engine/types.js";

const DEFAULTS: Settings = { host: "", device: "", requirePq: false, paused: false, syncConfig: false, scriptFolders: [] };

const RELOAD_NOTICE = "Settings changed on another device. Reload Obsidian to apply.";

const timers: Timers = {
	setTimeout: (fn, ms) => window.setTimeout(fn, ms),
	clearTimeout: (id) => window.clearTimeout(id),
	setInterval: (fn, ms) => window.setInterval(fn, ms),
	clearInterval: (id) => window.clearInterval(id),
};

function describeAction(a: Action): string {
	return a.kind === "skip" ? `skip (${a.reason}) ${a.path}` : `${a.kind} ${a.path}`;
}

class PlanModal extends Modal {
	private decided = false;

	constructor(
		app: App,
		private readonly plan: Plan,
		private readonly onConfirm: (() => void) | null,
		private readonly onCancel: (() => void) | null,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.titleEl.setText(this.onConfirm === null ? "Sync plan" : "Large sync needs confirmation");
		if (this.plan.guard.reason !== undefined) contentEl.createEl("p", { text: this.plan.guard.reason });
		const shown = this.plan.actions.filter((a) => a.kind !== "skip");
		contentEl.createEl("p", { text: `${shown.length} change(s)` });
		const list = contentEl.createEl("ul");
		for (const a of shown.slice(0, 200)) list.createEl("li", { text: describeAction(a) });
		if (shown.length > 200) contentEl.createEl("p", { text: `... and ${shown.length - 200} more` });
		if (this.onConfirm === null) return;
		const row = new Setting(contentEl);
		row.addButton((b) =>
			b.setButtonText("Sync anyway").setWarning().onClick(() => {
				this.decided = true;
				this.close();
				this.onConfirm?.();
			}),
		);
		row.addButton((b) =>
			b.setButtonText("Cancel").onClick(() => {
				this.decided = true;
				this.close();
				this.onCancel?.();
			}),
		);
	}

	onClose(): void {
		this.contentEl.empty();
		// Closing the dialog any other way counts as Cancel.
		if (!this.decided) this.onCancel?.();
	}
}

class ConflictModal extends FuzzySuggestModal<ConflictEntry> {
	constructor(
		app: App,
		private readonly entries: ConflictEntry[],
		private readonly onChoose: (e: ConflictEntry) => void,
	) {
		super(app);
		this.setPlaceholder("Choose a conflict to compare");
	}

	getItems(): ConflictEntry[] {
		return this.entries;
	}

	getItemText(e: ConflictEntry): string {
		return `${e.original} ← ${e.copy}`;
	}

	onChooseItem(e: ConflictEntry): void {
		this.onChoose(e);
	}
}

class SetupModal extends Modal {
	constructor(
		app: App,
		private readonly onSubmit: (text: string) => boolean,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.titleEl.setText("Set up this device");
		let value = "";
		new Setting(contentEl).setName("Setup string").setDesc("Paste the string that starts with vault2:").addTextArea((t) => t.onChange((v) => (value = v)));
		new Setting(contentEl).addButton((b) =>
			b.setButtonText("Save").setCta().onClick(() => {
				if (this.onSubmit(value)) this.close();
				else if (value.trim().startsWith("vault1:")) new Notice("Setup string is from an older version; create a new one with device:add");
				else new Notice("Invalid setup string");
			}),
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Asks which side wins when config sync is turned on. Closing without a choice cancels. */
class SeedModal extends Modal {
	private chosen = false;

	constructor(
		app: App,
		private readonly onChoose: (seed: "upload" | "download" | null) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.titleEl.setText("Sync config folder");
		contentEl.createEl("p", { text: "Choose which settings win on the first sync." });
		new Setting(contentEl)
			.setName("Use this device's settings")
			.setDesc("Upload; replaces the settings stored on the server.")
			.addButton((b) => b.setButtonText("Use this device's settings").setCta().onClick(() => this.choose("upload")));
		new Setting(contentEl)
			.setName("Replace this device's settings")
			.setDesc("Download; replaces this device's settings with the server's.")
			.addButton((b) => b.setButtonText("Replace this device's settings").setWarning().onClick(() => this.choose("download")));
	}

	private choose(seed: "upload" | "download"): void {
		this.chosen = true;
		this.onChoose(seed);
		this.close();
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.chosen) this.onChoose(null);
	}
}

class SyncSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: VaultSyncPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;
		new Setting(containerEl).setName("Device").setDesc(s.device === "" ? "Not set up" : `${s.device} at ${s.host}`);
		new Setting(containerEl)
			.setName("Require post-quantum key exchange")
			.setDesc("Do not sync when the connection uses a classical key exchange.")
			.addToggle((t) =>
				t.setValue(s.requirePq).onChange(async (v) => {
					s.requirePq = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName("Pause sync")
			.addToggle((t) =>
				t.setValue(s.paused).onChange(async (v) => {
					await this.plugin.setPaused(v);
				}),
			);
		const hasKey = s.device !== "" && loadE2eKey(this.app.secretStorage, s.device) !== null;
		const config = new Setting(containerEl)
			.setName("Sync config folder")
			.setDesc(hasKey ? "Plugins, themes, snippets, hotkeys and app settings, encrypted on this device." : "No vault key; set up this device again");
		config.addToggle((t) => {
			t.setValue(s.syncConfig && hasKey).setDisabled(!hasKey).onChange((v) => {
				if (!v) {
					void this.plugin.setSyncConfig(false, undefined).then(() => this.display());
					return;
				}
				new SeedModal(this.app, (seed) => {
					void this.plugin.setSyncConfig(seed !== null, seed ?? undefined).then(() => this.display());
				}).open();
			});
		});
		new Setting(containerEl)
			.setName("Script folders")
			.setDesc("One folder per line. Script files (.js, .mjs, .cjs) outside the config folder sync only inside these.")
			.addTextArea((t) =>
				t.setValue(s.scriptFolders.join("\n")).onChange(async (v) => {
					s.scriptFolders = v.split("\n").map((x) => x.trim().replace(/\/+$/, "")).filter((x) => x !== "");
					await this.plugin.saveSettings();
				}),
			);
		void this.displayPolicy(containerEl);
	}

	private async displayPolicy(containerEl: HTMLElement): Promise<void> {
		new Setting(containerEl).setName("Access policy").setHeading();
		const section = containerEl.createDiv();
		const editor = await this.plugin.policyEditor();
		if (editor === null) {
			section.createEl("p", { text: "Set up this device to manage access." });
			return;
		}
		try {
			await editor.load();
		} catch (e) {
			section.createEl("p", { text: `Could not load the policy: ${e instanceof Error ? e.message : String(e)}` });
			return;
		}
		this.renderPolicy(section, editor);
	}

	private renderPolicy(section: HTMLElement, editor: PolicyEditor): void {
		section.empty();
		const policy = editor.current();
		if (policy === null) return;
		const apply = async (surface: Surface, folder: string, change: () => ReturnType<PolicyEditor["setAccess"]>, access: Access | null): Promise<void> => {
			try {
				const r = await change();
				new Notice(r.ok ? `${surface} access for ${folder === "" ? "whole vault" : folder}: ${access ?? "removed"}` : r.message);
			} catch (e) {
				new Notice(`Policy not saved: ${e instanceof Error ? e.message : String(e)}`);
			}
			this.renderPolicy(section, editor);
		};
		for (const surface of SURFACES) {
			section.createEl("h4", { text: surface });
			for (const rule of policy[surface]) {
				const row = new Setting(section).setName(rule.folder === "" ? "Whole vault" : rule.folder);
				row.addDropdown((d) =>
					d
						.addOptions({ hidden: "Hidden", read: "Read", write: "Write" })
						.setValue(rule.access)
						.onChange((v) => void apply(surface, rule.folder, () => editor.setAccess(surface, rule.folder, v as Access), v as Access)),
				);
				if (rule.folder !== "") {
					row.addButton((b) =>
						b.setButtonText("Remove").onClick(() => void apply(surface, rule.folder, () => editor.removeRule(surface, rule.folder), null)),
					);
				}
			}
			this.addFolderRow(section, editor, policy, surface, apply);
		}
	}

	private addFolderRow(
		section: HTMLElement,
		editor: PolicyEditor,
		policy: Policy,
		surface: Surface,
		apply: (surface: Surface, folder: string, change: () => ReturnType<PolicyEditor["setAccess"]>, access: Access | null) => Promise<void>,
	): void {
		const used = new Set(policy[surface].map((r) => r.folder));
		const folders = this.app.vault
			.getAllFolders()
			.map((f) => f.path)
			.filter((p) => p !== "/" && p !== "" && !p.split("/").some((seg) => seg.startsWith(".")) && !used.has(p))
			.sort();
		if (folders.length === 0) return;
		let folder = folders[0] ?? "";
		new Setting(section)
			.setName("Add folder")
			.addDropdown((d) => d.addOptions(Object.fromEntries(folders.map((f) => [f, f]))).setValue(folder).onChange((v) => (folder = v)))
			.addButton((b) => b.setButtonText("Add").onClick(() => void apply(surface, folder, () => editor.setAccess(surface, folder, "hidden"), "hidden")));
	}
}

export default class VaultSyncPlugin extends Plugin {
	settings: Settings = { ...DEFAULTS };
	private statusBar: HTMLElement | null = null;
	private status: Status = { kind: "setup" };
	private controller: SyncController | null = null;
	private scheduler: Scheduler | null = null;
	private conflicts = new ConflictIndex([]);
	private policyRemote: (() => Promise<PolicyRemote | null>) | null = null;
	private editor: PolicyEditor | null = null;

	async onload(): Promise<void> {
		this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<Settings> | null) };
		this.statusBar = this.addStatusBarItem();
		this.render();

		const dir = `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		const adapter = this.app.vault.adapter;
		const state = new FileStateStore(adapter, `${dir}/state.json`);
		const counter = new FileCounter(adapter, `${dir}/counter.json`, () => Date.now());
		const post = makePost(requestUrl);

		this.policyRemote = async () => {
			const { host, device } = this.settings;
			if (host === "" || device === "") return null;
			const keys = await loadKeys(this.app.secretStorage, device);
			return keys === null ? null : sealedPolicy({ host, device, keys, counter, post, now: () => Date.now() });
		};

		this.controller = new SyncController({
			settings: () => this.settings,
			engine: async () => {
				const { host, device } = this.settings;
				if (host === "" || device === "") return null;
				const keys = await loadKeys(this.app.secretStorage, device);
				if (keys === null) return null;
				const remote = sealedRemote({ host, device, keys, counter, post, now: () => Date.now() });
				const { syncConfig, configSeed, scriptFolders } = this.settings;
				const configKey = syncConfig ? loadE2eKey(this.app.secretStorage, device) : null;
				const dirName = this.app.vault.configDir;
				const fs = new VaultFs(adapter, this.app.vault, dirName, { listConfig: configKey !== null });
				const config = configKey === null ? undefined : { dir: dirName, key: configKey, ...(configSeed === undefined ? {} : { seed: configSeed }) };
				return new SyncEngine({ fs, remote, state, hash: sha256Hex, now: () => Date.now(), scriptFolders, ...(config === undefined ? {} : { config }) });
			},
			trace: (host) => fetchTrace(requestUrl, host),
			onStatus: (s) => {
				this.status = s;
				if (s.kind === "ok") {
					for (const c of s.result.copies) this.noticeConflict(c.original, c.copy);
					for (const p of s.result.restored) new Notice(`Kept the synced version of ${p}. This device had an empty copy that was not uploaded.`);
				}
				this.render();
			},
			onGuard: (plan) => this.openGuard(plan),
			onConfigChanged: () => void new Notice(RELOAD_NOTICE),
			seedApplied: () => {
				delete this.settings.configSeed;
				void this.saveSettings();
			},
			now: () => Date.now(),
		});
		const controller = this.controller;
		this.scheduler = new Scheduler(() => controller.pass(), timers);
		const scheduler = this.scheduler;

		this.registerInterval(window.setInterval(() => this.render(), 60_000));
		this.addSettingTab(new SyncSettingTab(this.app, this));
		this.addCommand({ id: "sync-now", name: "Sync now", callback: () => scheduler.now() });
		this.addCommand({
			id: "show-plan",
			name: "Show sync plan",
			callback: async () => {
				const plan = await controller.plan();
				if (plan !== null) new PlanModal(this.app, plan, null, null).open();
			},
		});
		this.addCommand({
			id: "toggle-pause",
			name: "Pause/Resume sync",
			callback: () => this.setPaused(!this.settings.paused),
		});
		this.addCommand({
			id: "show-conflicts",
			name: "Show conflicts",
			callback: () => {
				const entries = this.conflicts.list();
				if (entries.length === 0) new Notice("No conflicts");
				else new ConflictModal(this.app, entries, (e) => void this.openSideBySide(e)).open();
			},
		});
		this.addCommand({ id: "setup", name: "Set up this device", callback: () => this.openSetup() });

		this.registerDomEvent(document, "visibilitychange", () => {
			if (document.visibilityState === "visible") scheduler.now();
		});
		this.app.workspace.onLayoutReady(() => {
			const vault = this.app.vault;
			this.conflicts = new ConflictIndex(vault.getFiles().map((f) => f.path));
			this.render();
			this.registerEvent(
				vault.on("create", (f) => {
					this.conflicts.add(f.path);
					this.render();
					scheduler.touch();
				}),
			);
			this.registerEvent(vault.on("modify", () => scheduler.touch()));
			this.registerEvent(
				vault.on("delete", (f) => {
					this.conflicts.remove(f.path);
					this.render();
					scheduler.touch();
				}),
			);
			this.registerEvent(
				vault.on("rename", (f, oldPath) => {
					this.conflicts.rename(oldPath, f.path);
					this.render();
					scheduler.touch();
				}),
			);
			scheduler.start();
		});
	}

	onunload(): void {
		this.controller?.stop();
		this.scheduler?.stop();
	}

	/** Turns config sync on with a seed, or off. */
	async setSyncConfig(on: boolean, seed: "upload" | "download" | undefined): Promise<void> {
		this.settings.syncConfig = on;
		if (on && seed !== undefined) this.settings.configSeed = seed;
		else delete this.settings.configSeed;
		await this.saveSettings();
		if (on) this.scheduler?.now();
	}

	async saveSettings(): Promise<void> {
		// Host, device and flags only; the key lives in secret storage.
		await this.saveData({ host: this.settings.host, device: this.settings.device, requirePq: this.settings.requirePq, paused: this.settings.paused, syncConfig: this.settings.syncConfig, scriptFolders: this.settings.scriptFolders, ...(this.settings.configSeed === undefined ? {} : { configSeed: this.settings.configSeed }) });
	}

	/** A fresh editor for the current device, or null before setup. */
	async policyEditor(): Promise<PolicyEditor | null> {
		const remote = this.policyRemote === null ? null : await this.policyRemote();
		this.editor = remote === null ? null : new PolicyEditor(remote);
		return this.editor;
	}

	async setPaused(paused: boolean): Promise<void> {
		this.settings.paused = paused;
		await this.saveSettings();
		if (paused) {
			this.status = { kind: "paused" };
			this.render();
		} else {
			this.scheduler?.now();
		}
	}

	private openSetup(): void {
		new SetupModal(this.app, (text) => {
			const r = storeSetup(this.app.secretStorage, text);
			if (r === null) return false;
			this.settings.host = r.host;
			this.settings.device = r.device;
			void this.saveSettings().then(() => this.scheduler?.now());
			return true;
		}).open();
	}

	private openGuard(plan: Plan): void {
		const controller = this.controller;
		if (controller === null) return;
		new PlanModal(
			this.app,
			plan,
			() => void controller.confirm(),
			() => controller.dismiss(),
		).open();
	}

	private noticeConflict(original: string, copy: string): void {
		const frag = document.createDocumentFragment();
		frag.createEl("span", { text: `Conflict in ${original}. Your version is in ${copy}.` });
		const notice = new Notice(frag, 15_000);
		notice.messageEl.addEventListener("click", () => void this.app.workspace.openLinkText(copy, "", false));
	}

	private async openSideBySide(e: ConflictEntry): Promise<void> {
		const vault = this.app.vault;
		const original = vault.getAbstractFileByPath(e.original);
		const copy = vault.getAbstractFileByPath(e.copy);
		if (!(copy instanceof TFile)) {
			new Notice(`Copy not found: ${e.copy}`);
			return;
		}
		if (original instanceof TFile) await this.app.workspace.getLeaf(false).openFile(original);
		else new Notice(`Original not found: ${e.original}`);
		await this.app.workspace.getLeaf("split", "vertical").openFile(copy);
	}

	private render(): void {
		if (this.statusBar === null) return;
		const { text, tooltip } = statusText(this.status, Date.now(), this.conflicts.count());
		this.statusBar.setText(text);
		this.statusBar.setAttr("aria-label", tooltip);
	}
}
