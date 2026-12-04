import { App, Modal, Notice, Plugin, PluginSettingTab, Setting, requestUrl } from "obsidian";
import { SyncController, type Settings, type Status } from "./adapter/controller.js";
import { fetchTrace, makePost } from "./adapter/http.js";
import { loadKeys, storeSetup } from "./adapter/keys.js";
import { Scheduler, type Timers } from "./adapter/scheduler.js";
import { statusText } from "./adapter/status.js";
import { FileCounter, FileStateStore } from "./adapter/store.js";
import { VaultFs, sha256Hex } from "./adapter/vault-fs.js";
import { sealedRemote } from "./engine/client.js";
import { SyncEngine } from "./engine/engine.js";
import type { Action, Plan } from "./engine/types.js";

const DEFAULTS: Settings = { host: "", device: "", requirePq: false, paused: false };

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
		new Setting(contentEl).setName("Setup string").setDesc("Paste the string that starts with vault1:").addTextArea((t) => t.onChange((v) => (value = v)));
		new Setting(contentEl).addButton((b) =>
			b.setButtonText("Save").setCta().onClick(() => {
				if (this.onSubmit(value)) this.close();
				else new Notice("Invalid setup string");
			}),
		);
	}

	onClose(): void {
		this.contentEl.empty();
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
	}
}

export default class VaultSyncPlugin extends Plugin {
	settings: Settings = { ...DEFAULTS };
	private statusBar: HTMLElement | null = null;
	private status: Status = { kind: "setup" };
	private controller: SyncController | null = null;
	private scheduler: Scheduler | null = null;

	async onload(): Promise<void> {
		this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<Settings> | null) };
		this.statusBar = this.addStatusBarItem();
		this.render();

		const dir = `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		const adapter = this.app.vault.adapter;
		const state = new FileStateStore(adapter, `${dir}/state.json`);
		const counter = new FileCounter(adapter, `${dir}/counter.json`, () => Date.now());
		const fs = new VaultFs(adapter, this.app.vault.configDir);
		const post = makePost(requestUrl);

		this.controller = new SyncController({
			settings: () => this.settings,
			engine: async () => {
				const { host, device } = this.settings;
				if (host === "" || device === "") return null;
				const keys = await loadKeys(this.app.secretStorage, device);
				if (keys === null) return null;
				const remote = sealedRemote({ host, device, keys, counter, post, now: () => Date.now() });
				return new SyncEngine({ fs, remote, state, hash: sha256Hex, now: () => Date.now() });
			},
			trace: (host) => fetchTrace(requestUrl, host),
			onStatus: (s) => {
				this.status = s;
				this.render();
			},
			onGuard: (plan) => this.openGuard(plan),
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
		this.addCommand({ id: "setup", name: "Set up this device", callback: () => this.openSetup() });

		this.registerDomEvent(document, "visibilitychange", () => {
			if (document.visibilityState === "visible") scheduler.now();
		});
		this.app.workspace.onLayoutReady(() => {
			const vault = this.app.vault;
			this.registerEvent(vault.on("create", () => scheduler.touch()));
			this.registerEvent(vault.on("modify", () => scheduler.touch()));
			this.registerEvent(vault.on("delete", () => scheduler.touch()));
			this.registerEvent(vault.on("rename", () => scheduler.touch()));
			scheduler.start();
		});
	}

	onunload(): void {
		this.controller?.stop();
		this.scheduler?.stop();
	}

	async saveSettings(): Promise<void> {
		// Host, device and flags only; the key lives in secret storage.
		await this.saveData({ host: this.settings.host, device: this.settings.device, requirePq: this.settings.requirePq, paused: this.settings.paused });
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

	private render(): void {
		if (this.statusBar === null) return;
		const { text, tooltip } = statusText(this.status, Date.now());
		this.statusBar.setText(text);
		this.statusBar.setAttr("aria-label", tooltip);
	}
}
