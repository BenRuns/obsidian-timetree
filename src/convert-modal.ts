import { type App, Modal, moment, Notice, Setting } from "obsidian";
import {
  type ApplyResult,
  type Change,
  isTimeZone,
  planConversion,
  reverse,
  type Skipped,
  wallTime,
  zonesIn,
} from "./convert";
import type { TTCalendar, TTEvent } from "./core";
import type TimeTreePlugin from "./main";

type Sources = { calendar: TTCalendar; events: TTEvent[] }[];

const show = (instant: number, zone: string) =>
  moment(wallTime(instant, zone), "YYYY-MM-DD HH:mm").format("ddd D MMM YYYY HH:mm");

/** Turn every control in a window on or off. */
export function lock(el: HTMLElement, on: boolean) {
  el.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
    "input, select, button",
  ).forEach((c) => {
    c.disabled = on;
  });
}

export class ConvertModal extends Modal {
  private sources: Sources = [];
  private from = "America/Los_Angeles";
  private to = Intl.DateTimeFormat().resolvedOptions().timeZone;
  private firstDay = moment().format("YYYY-MM-DD");
  private lastDay = moment().add(1, "year").format("YYYY-MM-DD");
  private createdBefore = "";
  private calendarId = 0; // 0 = all
  private text = "";
  private changes: Change[] = [];
  private picked = new Set<Change>();
  /** Event ids the user unticked; kept when filters change or the list reloads. */
  private unticked = new Set<string>();
  private busy = false;
  private list: HTMLElement;

  constructor(
    app: App,
    private plugin: TimeTreePlugin,
  ) {
    super(app);
  }

  onOpen() {
    this.titleEl.setText("Change timezone, keep date and time");
    this.render("Set the filters, then press Load entries.");
  }

  onClose() {
    this.contentEl.empty();
  }

  /** Draw the filters. Entries are only fetched and listed by loadEntries(). */
  private render(message: string) {
    const el = this.contentEl;
    el.empty();
    el.createEl("p", {
      text: "This edits your real TimeTree calendar. On a shared calendar, it changes the entries for everyone.",
      cls: "mod-warning",
    });
    const all: string[] = Intl.supportedValuesOf?.("timeZone") ?? [];
    const found = zonesIn(this.sources.flatMap((s) => s.events)).filter((z) => isTimeZone(z.zone));
    const counts = new Map(found.map((z) => [z.zone, z.count]));

    new Setting(el)
      .setName("Entered in")
      .setDesc(
        found.length
          ? "Timezones used by your entries are listed first."
          : "The timezone the entries were made in.",
      )
      .addDropdown((d) => {
        for (const z of new Set([...counts.keys(), this.from, ...all])) {
          d.addOption(z, counts.has(z) ? `${z} (${counts.get(z)})` : z);
        }
        d.setValue(this.from).onChange((v) => {
          this.from = v;
          this.stale();
        });
      });
    new Setting(el).setName("Change to").addDropdown((d) => {
      for (const z of new Set([this.to, ...all])) d.addOption(z, z);
      d.setValue(this.to).onChange((v) => {
        this.to = v;
        this.stale();
      });
    });
    new Setting(el)
      .setName("Dates")
      .setDesc("First and last day to include, as originally entered.")
      .addText((t) => {
        t.inputEl.type = "date";
        t.setValue(this.firstDay).onChange((v) => {
          this.firstDay = v;
          this.stale();
        });
      })
      .addText((t) => {
        t.inputEl.type = "date";
        t.setValue(this.lastDay).onChange((v) => {
          this.lastDay = v;
          this.stale();
        });
      });
    new Setting(el)
      .setName("Created before")
      .setDesc("Optional. For example, the day you moved. Leave empty to include everything.")
      .addText((t) => {
        t.inputEl.type = "date";
        t.setValue(this.createdBefore).onChange((v) => {
          this.createdBefore = v;
          this.stale();
        });
      });
    new Setting(el)
      .setName("Only")
      .setDesc("Calendar, and words in the title.")
      .addDropdown((d) => {
        d.addOption("0", "All calendars");
        for (const c of this.plugin.calendars) d.addOption(String(c.id), c.name);
        d.setValue(String(this.calendarId)).onChange((v) => {
          this.calendarId = Number(v);
          this.stale();
        });
      })
      .addText((t) =>
        t
          .setPlaceholder("Title contains")
          .setValue(this.text)
          .onChange((v) => {
            this.text = v;
            this.stale();
          }),
      );
    new Setting(el).addButton((b) =>
      b
        .setButtonText("Load entries")
        .setCta()
        .onClick(() => void this.loadEntries()),
    );
    this.list = el.createDiv();
    this.clearList(message);
  }

  /** Drop the list so nothing can be converted from it. */
  private clearList(message: string) {
    this.changes = [];
    this.picked.clear();
    this.list.empty();
    this.list.createEl("p", { text: message });
  }

  private stale() {
    if (!this.busy) this.clearList("Filters changed. Press Load entries to update the list.");
  }

  private async loadEntries() {
    if (this.busy) return;
    this.busy = true;
    this.clearList("Loading entries…");
    lock(this.contentEl, true);
    try {
      this.sources = await this.plugin.fetchAll();
    } catch (e) {
      lock(this.contentEl, false);
      this.clearList(`Could not load entries: ${(e as Error).message}`);
      if (!this.plugin.client.session) this.plugin.openLogin(() => void this.loadEntries());
      return;
    } finally {
      this.busy = false;
    }
    // Redraw so the timezone counts and calendar names are current, using the latest filters.
    this.render("");
    this.preview();
  }

  private preview() {
    if (this.busy) return;
    const el = this.list;
    el.empty();
    let skipped: Skipped[];
    try {
      const sources = this.sources.filter(
        (s) => !this.calendarId || s.calendar.id === this.calendarId,
      );
      const plan = planConversion(sources, {
        from: this.from,
        to: this.to,
        firstDay: this.firstDay,
        lastDay: this.lastDay,
        createdBefore: this.createdBefore,
      });
      const wanted = (title: string) =>
        title.toLowerCase().includes(this.text.trim().toLowerCase());
      this.changes = plan.changes.filter((c) => wanted(c.title));
      skipped = plan.skipped.filter((s) => wanted(s.title));
    } catch (e) {
      this.changes = [];
      el.createEl("p", { text: `Nothing to preview: ${(e as Error).message}.` });
      return;
    }
    this.picked = new Set(this.changes.filter((c) => !this.unticked.has(c.uuid)));
    el.createEl("p", {
      text: `${this.changes.length} matching entr${this.changes.length === 1 ? "y" : "ies"}.`,
    });

    if (this.changes.length) {
      el.createEl("p", {
        text: "Untick anything that should stay as it is, like flights or calls with people back there. Nothing changes until you press a button below.",
      });
    }

    const boxes: HTMLInputElement[] = [];
    let selectAll: HTMLInputElement | null = null;
    if (this.changes.length) {
      const row = el.createEl("label", { cls: "timetree-row timetree-select-all" });
      const input = row.createEl("input", { type: "checkbox" });
      row.createSpan({ text: "Select all" });
      input.addEventListener("change", () => {
        const on = input.checked;
        for (const b of boxes) b.checked = on;
        for (const c of this.changes) this.tick(c, on);
        label();
      });
      selectAll = input;
    }
    const box = el.createDiv({ cls: "timetree-list" });
    for (const c of this.changes) {
      const row = box.createEl("label", { cls: "timetree-row" });
      const input = row.createEl("input", { type: "checkbox" });
      input.checked = this.picked.has(c);
      boxes.push(input);
      const info = row.createDiv();
      info.createDiv({ text: `${c.title} · ${c.calendar.name}` });
      info.createDiv({
        cls: "setting-item-description",
        text:
          `${show(c.before.start_at, this.to)} → ${show(c.after.start_at, this.to)}` +
          (c.repeats ? " · repeats: changes the whole series, including past dates" : ""),
      });
      info.createDiv({
        cls: "setting-item-description",
        text: c.createdAt
          ? `Created ${moment(wallTime(c.createdAt, this.to), "YYYY-MM-DD HH:mm").format("D MMM YYYY")}`
          : "Created date unknown",
      });
      input.addEventListener("change", () => {
        this.tick(c, input.checked);
        label();
      });
    }
    for (const s of skipped)
      el.createDiv({ cls: "setting-item-description", text: `Skipped "${s.title}": ${s.reason}` });
    if (!this.changes.length) return;

    let label = () => {};
    let armed = false;
    new Setting(el)
      .addButton((b) => b.setButtonText("Convert one as a test").onClick(() => void this.run(1)))
      .addButton((b) => {
        label = () => {
          armed = false;
          if (selectAll) {
            selectAll.checked = this.picked.size === this.changes.length;
            // A dash when only some are ticked.
            selectAll.indeterminate = this.picked.size > 0 && !selectAll.checked;
          }
          b.setButtonText(`Convert ${this.picked.size} selected`).setDisabled(!this.picked.size);
        };
        label();
        b.buttonEl.addClass("mod-warning");
        b.onClick(() => {
          if (armed) return void this.run(this.picked.size);
          armed = true;
          b.setButtonText(`Really change ${this.picked.size} in TimeTree?`).setDisabled(true);
          // So a double-click cannot confirm by accident.
          window.setTimeout(() => {
            if (!this.busy) b.setDisabled(!this.picked.size);
          }, 1000);
        });
      });
  }

  private tick(c: Change, on: boolean) {
    if (on) {
      this.picked.add(c);
      this.unticked.delete(c.uuid);
    } else {
      this.picked.delete(c);
      this.unticked.add(c.uuid);
    }
  }

  private async run(limit: number) {
    const chosen = this.changes.filter((c) => this.picked.has(c)).slice(0, limit);
    if (this.busy || !chosen.length) return;
    this.busy = true;
    lock(this.contentEl, true);
    const status = new Notice("TimeTree: saving a backup…", 0);
    try {
      const result = await this.plugin.convert(chosen, (n) =>
        status.setMessage(`TimeTree: changed ${n} of ${chosen.length}…`),
      );
      let msg = `TimeTree: changed ${result.done.length} of ${chosen.length}.`;
      if (limit === 1 && result.done.length)
        msg = `TimeTree: changed "${chosen[0].title}". Check it in the TimeTree app before doing the rest.`;
      if (result.stale.length)
        msg += ` Left ${result.stale.length} alone because they changed in the meantime.`;
      if (result.error) msg += ` Problem: ${result.error}`;
      new Notice(msg, 15000);
    } catch (e) {
      new Notice(`TimeTree: ${(e as Error).message}`, 15000);
    } finally {
      status.hide();
      this.busy = false;
    }
    this.render("Press Load entries to see what is left.");
  }
}

export class UndoModal extends Modal {
  constructor(
    app: App,
    private plugin: TimeTreePlugin,
    private path: string,
    private changes: Change[],
  ) {
    super(app);
  }

  onOpen() {
    this.titleEl.setText("Undo last timezone change");
    this.contentEl.createEl("p", {
      text: `Put ${this.changes.length} entr${this.changes.length === 1 ? "y" : "ies"} back to the original time and timezone in TimeTree? Entries edited since then are left alone.`,
    });
    const box = this.contentEl.createEl("ul", { cls: "timetree-list" });
    for (const c of this.changes) box.createEl("li", { text: c.title });
    new Setting(this.contentEl).addButton((b) => {
      b.buttonEl.addClass("mod-warning");
      b.setButtonText("Undo").onClick(async () => {
        lock(this.contentEl, true);
        b.setButtonText("Undoing…");
        let result: ApplyResult;
        try {
          result = await this.plugin.undo(this.path, reverse(this.changes));
        } catch (e) {
          new Notice(`TimeTree: ${(e as Error).message}`, 15000);
          this.close();
          return;
        }
        new Notice(
          `TimeTree: restored ${result.done.length} of ${this.changes.length}.` +
            (result.stale.length
              ? ` Left ${result.stale.length} alone because they no longer match.`
              : "") +
            (result.error ? ` Problem: ${result.error}` : ""),
          15000,
        );
        this.close();
      });
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}
