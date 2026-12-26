# TimeTree Sync for Obsidian (unofficial)

Shows your TimeTree events in your Obsidian daily notes, and fixes entries that were made in another timezone.

**Unofficial:** not made or supported by TimeTree. It uses the same private API as their website, so it could stop working if they change it.

## What it does

- **Sync:** adds each day's events to that day's daily note, between `%% timetree:start %%` and `%% timetree:end %%`. The rest of the note is never changed.
- **Change timezone, keep date and time:** for entries made in another timezone. Filter by timezone, dates, created date, calendar or title, preview the changes, then convert one or many. This edits your real TimeTree calendar, for everyone who shares it.
- **Undo last timezone change:** puts entries back from the backup saved before each run, unless they were edited since.

## Network use and your data

- **Account:** you need a TimeTree account. The plugin itself is free.
- **What it connects to:** only `timetreeapp.com`, over HTTPS. No other service, no analytics or telemetry, and no ads.
- **When:** when you sign in, sync, or load, change or undo timezones. It syncs by itself only if you set **Sync every (minutes)**, which is off by default.
- **What it sends:** your email and password when you sign in, then the login session TimeTree gives back. Changing or undoing a timezone also sends the new start, end, timezone and repeat dates of the entries you picked. Your notes are never sent.
- **What it downloads:** your calendars and their events, including events other people added to calendars you share.
- **What it stores:** your password is never saved. The login session is kept in Obsidian's local storage on your device, not in the vault. Event titles, times, places and links are written to your daily notes. Before a timezone change, full copies of the entries are saved in the plugin's `backups` folder in your vault. If you sync your vault, those notes and backups sync with it.

## Install

Needs Obsidian 1.8.7 or later, on a computer, phone or tablet. Sign in once on each device.

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/BenRuns/obsidian-timetree/releases/latest).
2. Put them in `<vault>/.obsidian/plugins/timetree-sync/`.
3. In **Settings → Community plugins**, reload the list and turn on **TimeTree Sync**.
4. Run **Sync events to daily notes** from the command palette and sign in with your TimeTree email and password.

## Development

```bash
npm install
npm run dev            # watch build → main.js
npm run build          # type-check + production build
npm test               # sync and timezone logic, against a fake TimeTree server
npm run lint           # Biome
npm run lint:obsidian  # Obsidian's plugin guidelines, as its automated review checks them
```

Link `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/timetree-sync/`, then turn the plugin off and on after each build.

### Releasing

1. Update the version in `manifest.json`, `package.json` and `versions.json`, and add it to `CHANGELOG.md`.
2. Merge that to `main`, then push a tag with the same number and no `v`: `git tag 1.4.4 && git push origin 1.4.4`.

GitHub then builds and tests it and publishes a release with the three files.

## License

MIT, see [LICENSE](LICENSE).

## Credits

`src/recurrence.ts` comes from [TimeTree-MCP](https://github.com/ehs208/TimeTree-MCP) (MIT, see `src/recurrence.LICENSE`), which was also the reference for the API.
