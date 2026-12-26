import {
  type App,
  Modal,
  moment,
  Notice,
  normalizePath,
  Plugin,
  PluginSettingTab,
  requestUrl,
  requireApiVersion,
  Setting,
  type SettingDefinitionItem,
  TFile,
} from "obsidian";
import { type ApplyResult, applyChanges, type Change } from "./convert";
import { ConvertModal, lock, UndoModal } from "./convert-modal";
import {
  buildDays,
  dayRange,
  SessionError,
  TimeTreeClient,
  type TTCalendar,
  type TTEvent,
  updateSection,
} from "./core";

interface TimeTreeSettings {
  daysBack: number;
  daysAhead: number;
  createMissing: boolean;
  heading: string;
  syncMinutes: number;
  skippedCalendars: number[];
  lastSync: number;
}

const DEFAULTS: TimeTreeSettings = {
  daysBack: 1,
  daysAhead: 14,
  createMissing: false,
  heading: "## TimeTree",
  syncMinutes: 0,
  skippedCalendars: [],
  lastSync: 0,
};

// Kept in this device's local app storage, never in the (possibly synced) vault.
const SESSION_KEY = "timetree-session";

interface Backup {
  undone: boolean;
  changes: Change[];
  originals: TTEvent[];
}

interface DailyOptions {
  format: string;
  folder: string;
  template: string;
}

/** Where Obsidian and Periodic Notes keep daily note settings; not in the public API. */
interface AppInternals {
  plugins?: {
    getPlugin?(id: string): {
      settings?: { daily?: Partial<DailyOptions> & { enabled?: boolean } };
    } | null;
  };
  internalPlugins?: {
    getPluginById?(id: string): { instance?: { options?: Partial<DailyOptions> } } | null;
  };
}

/** Space out edits so TimeTree is not hit with a burst. */
const pause = () => sleep(300);

export default class TimeTreePlugin extends Plugin {
  settings: TimeTreeSettings;
  client: TimeTreeClient;
  calendars: TTCalendar[] = [];
  private days = new Map<string, string[]>();
  private running = false;
  /** True while TimeTree is being edited, even if the window was closed. */
  private editing = false;
  private timer: number | null = null;
  private settingTab: TimeTreeSettingTab;

  async onload() {
    const saved = ((await this.loadData()) ?? {}) as Record<string, unknown>;
    const known = Object.entries(saved).filter(([key]) => key in DEFAULTS);
    this.settings = { ...DEFAULTS, ...(Object.fromEntries(known) as Partial<TimeTreeSettings>) };

    this.client = new TimeTreeClient(
      async (req) => {
        const res = await requestUrl({ ...req, throw: false });
        return { status: res.status, headers: res.headers, text: res.text };
      },
      this.app.loadLocalStorage(SESSION_KEY) as string | null,
      (s) => this.app.saveLocalStorage(SESSION_KEY, s),
    );

    this.addRibbonIcon("calendar-days", "Sync TimeTree", () => void this.sync(true));
    this.addCommand({
      id: "sync",
      name: "Sync events to daily notes",
      callback: () => void this.sync(true),
    });
    this.addCommand({ id: "sign-in", name: "Sign in", callback: () => this.openLogin() });
    this.addCommand({
      id: "convert-timezone",
      name: "Change timezone, keep date and time",
      callback: () => this.openConvert(),
    });
    this.addCommand({
      id: "undo-timezone",
      name: "Undo last timezone change",
      callback: () => void this.openUndo(),
    });
    this.settingTab = new TimeTreeSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.app.workspace.onLayoutReady(() => {
      // Fill in a daily note created after a sync; wait so its template is applied first.
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          if (!(file instanceof TFile) || this.running) return;
          const day = [...this.days.keys()].find((d) => this.dailyPath(d) === file.path);
          if (day)
            window.setTimeout(() => void this.writeDay(file, this.days.get(day) ?? []), 2000);
        }),
      );
      this.schedule();
    });
  }

  onunload() {
    if (this.timer !== null) window.clearInterval(this.timer);
  }

  async save() {
    await this.saveData(this.settings);
  }

  schedule() {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    if (this.settings.syncMinutes > 0) {
      this.timer = window.setInterval(
        () => void this.sync(false),
        Math.max(15, this.settings.syncMinutes) * 60000,
      );
    }
  }

  openLogin(then?: () => void) {
    new LoginModal(this.app, this, then).open();
  }

  // ── Daily notes ──

  private dailyOptions(): DailyOptions {
    const app = this.app as unknown as AppInternals;
    const periodic = app.plugins?.getPlugin?.("periodic-notes")?.settings?.daily;
    const core = app.internalPlugins?.getPluginById?.("daily-notes")?.instance?.options;
    const o = (periodic?.enabled ? periodic : core) ?? {};
    return { format: o.format || "YYYY-MM-DD", folder: o.folder || "", template: o.template || "" };
  }

  private dailyPath(day: string): string {
    const { format, folder } = this.dailyOptions();
    return normalizePath(`${folder}/${moment(day, "YYYY-MM-DD").format(format)}.md`);
  }

  private async createDaily(day: string): Promise<TFile> {
    const path = this.dailyPath(day);
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!this.app.vault.getAbstractFileByPath(dir)) await this.app.vault.createFolder(dir);
    }
    const { format, template } = this.dailyOptions();
    let text = "";
    const file = template
      ? this.app.metadataCache.getFirstLinkpathDest(normalizePath(template), "")
      : null;
    if (file) {
      const date = moment(day, "YYYY-MM-DD");
      const title = (path.split("/").pop() ?? "").replace(/\.md$/, "");
      text = (await this.app.vault.cachedRead(file))
        .replace(/{{\s*date\s*(?::([^}]+))?}}/gi, (_, f?: string) =>
          date.format(f?.trim() || format),
        )
        .replace(/{{\s*time\s*(?::([^}]+))?}}/gi, (_, f?: string) =>
          moment().format(f?.trim() || "HH:mm"),
        )
        .replace(/{{\s*title\s*}}/gi, () => title);
    }
    return this.app.vault.create(path, text);
  }

  private async writeDay(file: TFile, lines: string[]): Promise<"changed" | "same" | "damaged"> {
    const before = await this.app.vault.read(file);
    const after = updateSection(before, lines, this.settings.heading);
    if (after === null) return "damaged";
    if (after === before) return "same";
    // process() re-reads, so an edit made in the meantime is kept.
    await this.app.vault.process(
      file,
      (now) => updateSection(now, lines, this.settings.heading) ?? now,
    );
    return "changed";
  }

  // ── Timezone change (the only thing that edits TimeTree) ──

  async fetchAll(): Promise<{ calendar: TTCalendar; events: TTEvent[] }[]> {
    const names = () => this.calendars.map((c) => `${c.id} ${c.name}`).join("\n");
    const before = names();
    this.calendars = await this.client.calendars();
    // Only when the list changed, so a background sync does not interrupt typing in settings.
    if (names() !== before) this.settingTab.refresh();
    const sources: { calendar: TTCalendar; events: TTEvent[] }[] = [];
    for (const calendar of this.calendars) {
      if (this.settings.skippedCalendars.includes(calendar.id)) continue;
      sources.push({ calendar, events: await this.client.events(calendar.id) });
    }
    return sources;
  }

  openConvert() {
    if (this.client.session) new ConvertModal(this.app, this).open();
    else this.openLogin(() => this.openConvert());
  }

  private backupDir() {
    return `${this.manifest.dir}/backups`;
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.editing) throw new Error("a timezone change is still running. Wait for it to finish.");
    this.editing = true;
    try {
      return await work();
    } finally {
      this.editing = false;
    }
  }

  /** Back up the full events, then change them. The backup must be written first. */
  convert(changes: Change[], onProgress: (n: number) => void) {
    return this.exclusive(() => this.backUpAndApply(changes, onProgress));
  }

  private async backUpAndApply(changes: Change[], onProgress: (n: number) => void) {
    const originals: TTEvent[] = [];
    for (const c of changes) originals.push(await this.client.event(c.calendar.id, c.uuid));
    const dir = this.backupDir();
    const { adapter } = this.app.vault;
    if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
    const path = `${dir}/${moment().format("YYYY-MM-DD-HHmmss-SSS")}.json`;
    await adapter.write(path, JSON.stringify({ undone: false, changes, originals }, null, 2));
    const result = await applyChanges(this.client, changes, onProgress, pause);
    void this.sync(false);
    return result;
  }

  private async openUndo() {
    if (!this.client.session) return this.openLogin(() => void this.openUndo());
    const { adapter } = this.app.vault;
    const dir = this.backupDir();
    const files = (await adapter.exists(dir))
      ? (await adapter.list(dir)).files
          .filter((f) => f.endsWith(".json"))
          .sort()
          .reverse()
      : [];
    for (const path of files) {
      const backup = JSON.parse(await adapter.read(path)) as Backup;
      if (!backup.undone) return new UndoModal(this.app, this, path, backup.changes).open();
    }
    new Notice("TimeTree: nothing to undo.");
  }

  undo(path: string, changes: Change[]) {
    return this.exclusive(() => this.applyUndo(path, changes));
  }

  private async applyUndo(path: string, changes: Change[]): Promise<ApplyResult> {
    const result = await applyChanges(this.client, changes, undefined, pause);
    if (!result.error) {
      const { adapter } = this.app.vault;
      await adapter.write(
        path,
        JSON.stringify(
          { ...(JSON.parse(await adapter.read(path)) as Backup), undone: true },
          null,
          2,
        ),
      );
    }
    void this.sync(false);
    return result;
  }

  // ── Sync ──

  async sync(manual: boolean) {
    if (this.running) return;
    if (!this.client.session) {
      if (manual) this.openLogin(() => void this.sync(true));
      return;
    }
    this.running = true;
    try {
      // Fetch everything before writing anything, so a failure cannot wipe events from notes.
      const sources = await this.fetchAll();
      const range = dayRange(Date.now(), this.settings.daysBack, this.settings.daysAhead);
      const { days, unexpanded } = buildDays(sources, range);
      this.days = days;

      let changed = 0;
      let missing = 0;
      const damaged: string[] = [];
      for (const [day, lines] of days) {
        let file = this.app.vault.getAbstractFileByPath(this.dailyPath(day));
        if (!file && lines.length) {
          if (this.settings.createMissing) file = await this.createDaily(day);
          else missing++;
        }
        if (!(file instanceof TFile)) continue;
        const result = await this.writeDay(file, lines);
        if (result === "changed") changed++;
        if (result === "damaged") damaged.push(file.path);
      }

      this.settings.lastSync = Date.now();
      await this.save();
      if (manual) {
        let msg = `TimeTree: ${changed} daily note${changed === 1 ? "" : "s"} updated.`;
        if (missing)
          msg += ` ${missing} day${missing === 1 ? " has" : "s have"} events but no note yet.`;
        new Notice(msg);
      }
      if (damaged.length)
        new Notice(`TimeTree: skipped notes with broken markers: ${damaged.join(", ")}`, 10000);
      if (manual && unexpanded.length) {
        new Notice(
          `TimeTree: repeat rule not supported, first date only: ${unexpanded.join(", ")}`,
          10000,
        );
      }
    } catch (e) {
      if (e instanceof SessionError) {
        new Notice("TimeTree: session expired. Please sign in again.");
        if (manual) this.openLogin(() => void this.sync(true));
      } else {
        console.error("TimeTree sync failed", e);
        new Notice(`TimeTree: sync failed, ${(e as Error).message}`, 10000);
      }
    } finally {
      this.running = false;
    }
  }
}

class LoginModal extends Modal {
  constructor(
    app: App,
    private plugin: TimeTreePlugin,
    private then?: () => void,
  ) {
    super(app);
  }

  onOpen() {
    let email = "";
    let password = "";
    let busy = false;
    this.titleEl.setText("Sign in to TimeTree");
    const error = createEl("p", { cls: "mod-warning" });
    const submit = async () => {
      if (busy || !email || !password) return;
      busy = true;
      lock(this.contentEl, true);
      error.setText("Signing in…");
      try {
        await this.plugin.client.login(email.trim(), password);
        this.close();
        new Notice("TimeTree: signed in.");
        this.then?.();
      } catch (e) {
        error.setText(`TimeTree: ${(e as Error).message}`);
      } finally {
        busy = false;
        lock(this.contentEl, false);
      }
    };
    new Setting(this.contentEl).setName("Email").addText((t) => {
      t.inputEl.type = "email";
      t.onChange((v) => (email = v));
    });
    new Setting(this.contentEl)
      .setName("Password")
      .setDesc("Sent only to TimeTree and never saved.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.onChange((v) => (password = v));
        t.inputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter") void submit();
        });
      });
    this.contentEl.append(error);
    new Setting(this.contentEl).addButton((b) =>
      b.setButtonText("Sign in").setCta().onClick(submit),
    );
  }

  onClose() {
    this.contentEl.empty();
  }
}

interface SettingRow {
  name: string;
  desc?: string;
  render: (setting: Setting) => void;
}

const NOTICE =
  "Not made or supported by TimeTree. It uses the same private API as their website, so it could stop working if they change it.";

/**
 * One list of rows, shown two ways: Obsidian 1.13+ asks for getSettingDefinitions(), which
 * also puts them in its settings search; older versions call display().
 */
class TimeTreeSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: TimeTreePlugin,
  ) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      ...this.rows(),
      {
        type: "group",
        heading: "Calendars",
        visible: () => this.plugin.calendars.length > 0,
        items: this.calendarRows(),
      },
    ];
  }

  display() {
    this.renderRows();
  }

  private renderRows() {
    const { containerEl: el } = this;
    el.empty();
    const add = (row: SettingRow) => {
      const setting = new Setting(el).setName(row.name);
      if (row.desc) setting.setDesc(row.desc);
      row.render(setting);
    };
    this.rows().forEach(add);
    const calendars = this.calendarRows();
    if (calendars.length) new Setting(el).setName("Calendars").setHeading();
    calendars.forEach(add);
  }

  /** Redraw after signing in or out, or syncing. */
  refresh() {
    if (requireApiVersion("1.13.0")) this.update();
    else if (this.containerEl.isShown()) this.renderRows();
  }

  private rows(): SettingRow[] {
    const { plugin } = this;
    const s = plugin.settings;
    // Worked out when drawn: Obsidian may ask for the rows long before they are shown.
    const account = () => {
      const synced = s.lastSync ? ` Last synced ${new Date(s.lastSync).toLocaleString()}.` : "";
      return (plugin.client.session ? "Signed in on this device." : "Not signed in.") + synced;
    };
    const number = (
      name: string,
      desc: string,
      key: "daysBack" | "daysAhead" | "syncMinutes",
      max: number,
    ): SettingRow => ({
      name,
      desc,
      render: (setting) => {
        setting.addText((t) => {
          t.inputEl.type = "number";
          t.setValue(String(s[key])).onChange(async (v) => {
            const n = Number(v);
            if (v === "" || !Number.isInteger(n) || n < 0 || n > max) return;
            s[key] = n;
            await plugin.save();
            if (key === "syncMinutes") plugin.schedule();
          });
        });
      },
    });
    return [
      { name: "Unofficial", desc: NOTICE, render: () => {} },
      {
        name: "Account",
        desc: account(),
        render: (setting) => {
          const signedIn = !!plugin.client.session;
          setting
            .setDesc(account())
            .addButton((b) =>
              b.setButtonText(signedIn ? "Sign out" : "Sign in").onClick(() => {
                if (!signedIn) return plugin.openLogin(() => this.refresh());
                plugin.client.signOut();
                this.refresh();
              }),
            )
            .addButton((b) =>
              b.setButtonText("Sync now").onClick(async () => {
                await plugin.sync(true);
                this.refresh();
              }),
            );
        },
      },
      {
        name: "Change timezone",
        desc: "For entries made in another timezone: keep the date and time, change the timezone. Shows a preview first.",
        render: (setting) => {
          setting.addButton((b) => b.setButtonText("Open").onClick(() => plugin.openConvert()));
        },
      },
      number("Days back", "How many past days to keep updated.", "daysBack", 365),
      number("Days ahead", "How many upcoming days to sync.", "daysAhead", 365),
      number(
        "Sync every (minutes)",
        "0 turns automatic sync off. The minimum is 15.",
        "syncMinutes",
        1440,
      ),
      {
        name: "Create missing daily notes",
        desc: "Off: only daily notes that already exist are updated.",
        render: (setting) => {
          setting.addToggle((t) =>
            t.setValue(s.createMissing).onChange(async (v) => {
              s.createMissing = v;
              await plugin.save();
            }),
          );
        },
      },
      {
        name: "Section heading",
        render: (setting) => {
          setting.addText((t) =>
            t.setValue(s.heading).onChange(async (v) => {
              s.heading = v.replace(/%%/g, "").trim();
              await plugin.save();
            }),
          );
        },
      },
    ];
  }

  private calendarRows(): SettingRow[] {
    const { plugin } = this;
    const s = plugin.settings;
    return plugin.calendars.map((cal) => ({
      name: cal.name,
      render: (setting) => {
        setting.addToggle((t) =>
          t.setValue(!s.skippedCalendars.includes(cal.id)).onChange(async (on) => {
            s.skippedCalendars = s.skippedCalendars.filter((id) => id !== cal.id);
            if (!on) s.skippedCalendars.push(cal.id);
            await plugin.save();
          }),
        );
      },
    }));
  }
}
