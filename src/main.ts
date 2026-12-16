import {
  App,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
} from "obsidian";
import { SyncEngine, type LocalStore } from "./engine";
import { DriveRemoteStore } from "./drive";
import { OneDriveRemoteStore } from "./onedrive";
import type { StorageProvider } from "./provider";
import { Debouncer } from "./debounce";

// One sync target = one Google account + one Drive folder.
// Settings hold a list so multiple targets can be added later;
// the prototype UI edits the first target only.
interface SyncTarget {
  id: string;
  provider: "google-drive" | "onedrive";
  enabled: boolean;
  tenant: string; // OneDrive only
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  folderId: string;
  folderName: string;
}

interface Settings {
  targets: SyncTarget[];
  deviceName: string;
  pollMinutes: number; // 1..30, slider in settings
  includeObsidianDir: boolean;
  pullOnOpen: boolean;
  pushOnClose: boolean;
  autoPushOnEdit: boolean;
  autoPushDelaySec: number;
}

const DEFAULT_SETTINGS: Settings = {
  targets: [
    {
      id: "google-drive",
      provider: "google-drive",
      enabled: true,
      tenant: "common",
      clientId: "",
      clientSecret: "",
      refreshToken: "",
      folderId: "",
      folderName: "Obsidian Vault Sync",
    },
    {
      id: "onedrive",
      provider: "onedrive",
      enabled: false,
      tenant: "common",
      clientId: "",
      clientSecret: "",
      refreshToken: "",
      folderId: "",
      folderName: "",
    },
  ],
  deviceName: "device",
  pollMinutes: 5,
  includeObsidianDir: false,
  pullOnOpen: true,
  pushOnClose: true,
  autoPushOnEdit: true,
  autoPushDelaySec: 10,
};

class VaultLocalStore implements LocalStore {
  constructor(private app: App) {}

  private get adapter() {
    return this.app.vault.adapter;
  }

  async list(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      const listing = await this.adapter.list(dir);
      out.push(...listing.files);
      for (const sub of listing.folders) await walk(sub);
    };
    await walk("");
    return out;
  }

  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.adapter.readBinary(path));
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const dir = path.slice(0, path.lastIndexOf("/"));
    if (dir && !(await this.adapter.exists(dir))) await this.adapter.mkdir(dir);
    await this.adapter.writeBinary(
      path,
      data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
    );
  }

  async remove(path: string): Promise<void> {
    if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }

  private statePath(name: string): string {
    return `.obsidian/plugins/gdrive-sync-prototype/${name}`;
  }

  async readState(name: string): Promise<string | null> {
    const p = this.statePath(name);
    return (await this.adapter.exists(p)) ? this.adapter.read(p) : null;
  }

  async writeState(name: string, content: string): Promise<void> {
    // Atomic-ish: write temp, then rename over the target.
    const p = this.statePath(name);
    const tmp = `${p}.tmp`;
    await this.adapter.write(tmp, content);
    if (await this.adapter.exists(p)) await this.adapter.remove(p);
    await this.adapter.rename(tmp, p);
  }

  async clearState(name: string): Promise<void> {
    const p = this.statePath(name);
    if (await this.adapter.exists(p)) await this.adapter.remove(p);
  }
}

export default class GDriveSyncPlugin extends Plugin {
  settings: Settings = DEFAULT_SETTINGS;
  private pollTimer: number | null = null;
  private syncing = false;
  private autoPush = new Debouncer(10_000, () => void this.runSync("push"));

  async onload(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData()) };
    this.addSettingTab(new SettingTab(this.app, this));

    this.addCommand({
      id: "pull-now",
      name: "Pull now (from Google Drive)",
      callback: () => void this.runSync("pull"),
    });
    this.addCommand({
      id: "push-now",
      name: "Push now (to Google Drive)",
      callback: () => void this.runSync("push"),
    });
    this.addCommand({
      id: "sync-now",
      name: "Sync now (full)",
      callback: () => void this.runSync("full"),
    });
    this.addRibbonIcon("refresh-cw", "Google Drive Sync", () =>
      void this.runSync("full"),
    );

    this.autoPush.setDelay(this.settings.autoPushDelaySec * 1000);
    const scheduleAutoPush = () => {
      if (this.settings.autoPushOnEdit && !this.syncing) this.autoPush.schedule();
    };
    this.registerEvent(this.app.vault.on("modify", scheduleAutoPush));
    this.registerEvent(this.app.vault.on("create", scheduleAutoPush));
    this.registerEvent(this.app.vault.on("delete", scheduleAutoPush));
    this.registerEvent(this.app.vault.on("rename", scheduleAutoPush));

    this.restartPolling();
    if (this.settings.pullOnOpen) {
      // Let the vault finish loading before the first pull.
      this.app.workspace.onLayoutReady(() => void this.runSync("pull"));
    }
  }

  onunload(): void {
    this.autoPush.cancel();
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    // Best effort: Obsidian does not wait for async work on close.
    // Anything unfinished is resumed from the journal on next open.
    if (this.settings.pushOnClose) void this.runSync("push");
  }

  restartPolling(): void {
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    const minutes = Math.min(30, Math.max(1, this.settings.pollMinutes));
    this.pollTimer = window.setInterval(
      () => void this.runSync("pull"),
      minutes * 60 * 1000,
    );
    this.registerInterval(this.pollTimer);
  }

  async runSync(mode: "full" | "pull" | "push"): Promise<void> {
    if (this.syncing) return;
    const targets = this.settings.targets.filter(
      (t) => t.enabled && t.refreshToken && t.clientId,
    );
    if (targets.length === 0) {
      new Notice("Drive Sync: enable a target and fill in credentials first.");
      return;
    }
    this.syncing = true;
    try {
      for (const target of targets) {
        const remote: StorageProvider =
          target.provider === "onedrive"
            ? new OneDriveRemoteStore({ ...target })
            : new DriveRemoteStore({ ...target }, async (folderId) => {
                target.folderId = folderId;
                await this.saveData(this.settings);
              });
        const engine = new SyncEngine(new VaultLocalStore(this.app), remote, {
          targetId: target.id,
          deviceName: this.settings.deviceName,
          includeObsidianDir: this.settings.includeObsidianDir,
          mode,
          onWarning: (msg) => new Notice(`Drive Sync: ${msg}`),
        });
        const { actions, resumed } = await engine.sync();
        new Notice(
          `${target.provider} (${mode}): ${actions.length} action(s)${resumed ? ", resumed journal" : ""}.`,
        );
      }
    } catch (e) {
      new Notice(`Drive Sync failed: ${String(e)}`);
      console.error(e);
    } finally {
      this.syncing = false;
    }
  }
}

class SettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: GDriveSyncPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;

    new Setting(containerEl)
      .setName("Poll interval (minutes)")
      .setDesc("How often to pull from Google Drive while Obsidian is open.")
      .addSlider((slider) =>
        slider
          .setLimits(1, 30, 1)
          .setValue(s.pollMinutes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            s.pollMinutes = v;
            await this.plugin.saveData(s);
            this.plugin.restartPolling();
          }),
      );

    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Used in conflict copy file names.")
      .addText((t) =>
        t.setValue(s.deviceName).onChange(async (v) => {
          s.deviceName = v || "device";
          await this.plugin.saveData(s);
        }),
      );

    new Setting(containerEl)
      .setName("Pull on open")
      .addToggle((t) =>
        t.setValue(s.pullOnOpen).onChange(async (v) => {
          s.pullOnOpen = v;
          await this.plugin.saveData(s);
        }),
      );
    new Setting(containerEl)
      .setName("Push on close (best effort)")
      .addToggle((t) =>
        t.setValue(s.pushOnClose).onChange(async (v) => {
          s.pushOnClose = v;
          await this.plugin.saveData(s);
        }),
      );
    new Setting(containerEl)
      .setName("Auto-push after editing")
      .setDesc("Push a few seconds after you stop typing.")
      .addToggle((t) =>
        t.setValue(s.autoPushOnEdit).onChange(async (v) => {
          s.autoPushOnEdit = v;
          await this.plugin.saveData(s);
        }),
      );
    new Setting(containerEl)
      .setName("Auto-push delay (seconds)")
      .addSlider((slider) =>
        slider
          .setLimits(10, 300, 5)
          .setValue(s.autoPushDelaySec)
          .setDynamicTooltip()
          .onChange(async (v) => {
            s.autoPushDelaySec = v;
            await this.plugin.saveData(s);
          }),
      );
    new Setting(containerEl)
      .setName("Sync .obsidian folder")
      .setDesc("Off by default to avoid plugin/settings fights between devices.")
      .addToggle((t) =>
        t.setValue(s.includeObsidianDir).onChange(async (v) => {
          s.includeObsidianDir = v;
          await this.plugin.saveData(s);
        }),
      );

    // Single or dual target: each target picks its provider and can be
    // enabled independently (e.g. Google Drive + OneDrive double backup).
    s.targets.forEach((target, idx) => {
      containerEl.createEl("h3", { text: `Sync target ${idx + 1}` });
      new Setting(containerEl)
        .setName("Enabled")
        .addToggle((t) =>
          t.setValue(target.enabled).onChange(async (v) => {
            target.enabled = v;
            await this.plugin.saveData(s);
          }),
        );
      new Setting(containerEl)
        .setName("Provider")
        .addDropdown((d) =>
          d
            .addOption("google-drive", "Google Drive")
            .addOption("onedrive", "OneDrive")
            .setValue(target.provider)
            .onChange(async (v) => {
              target.provider = v as SyncTarget["provider"];
              target.id = v;
              await this.plugin.saveData(s);
              this.display();
            }),
        );
      const textField = (
        name: string,
        desc: string,
        key: "clientId" | "clientSecret" | "refreshToken" | "folderName" | "folderId" | "tenant",
        password = false,
      ) => {
        new Setting(containerEl)
          .setName(name)
          .setDesc(desc)
          .addText((t) => {
            t.setValue(target[key]).onChange(async (v) => {
              target[key] = v.trim();
              await this.plugin.saveData(s);
            });
            if (password) t.inputEl.type = "password";
          });
      };
      textField("Client ID", "From your own Google Cloud / Azure app.", "clientId");
      textField("Client secret", "Stored only in this vault's data.json.", "clientSecret", true);
      textField("Refresh token", "Obtained once via OAuth consent (see README).", "refreshToken", true);
      if (target.provider === "google-drive") {
        textField("Drive folder name", "Created on first sync if folder ID is empty.", "folderName");
        textField("Drive folder ID", "Leave empty to auto-create; filled in after first sync.", "folderId");
      } else {
        textField("Tenant", "common (personal+work) or consumers (personal). Files go to the app folder.", "tenant");
      }
    });
  }
}
