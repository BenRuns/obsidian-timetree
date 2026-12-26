# TimeTree for Obsidian

Shows your TimeTree events in your Obsidian daily notes, and fixes entries that were made in another timezone.

**Unofficial:** not made or supported by TimeTree. TimeTree has no public API, so this uses the same private one as its website. It can stop working at any time.

## What it does

- **Sync:** adds each day's events to that day's daily note, between `%% timetree:start %%` and `%% timetree:end %%`. The rest of the note is never changed.
- **Change timezone, keep date and time:** for entries made in another timezone. Filter by timezone, dates, created date, calendar or title, preview the changes, then convert one or many. This edits your real TimeTree calendar, for everyone who shares it.
- **Undo last timezone change:** puts entries back from the backup saved before each run, unless they were edited since.

Your password is sent only to TimeTree and never saved. The login session is kept in Obsidian's local storage on your device, not in the vault. Backups of converted entries are saved in the plugin's folder in the vault.

## Development

```bash
npm install
npm run dev            # watch build → main.js
npm run build          # type-check + production build
npm test               # sync and timezone logic, against a fake TimeTree server
npm run lint           # Biome
npm run lint:obsidian  # Obsidian's plugin guidelines, as its automated review checks them
```

Link `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/obsidian-timetree/`, then turn the plugin off and on after each build.

### Releasing

1. Update the version in `manifest.json`, `package.json` and `versions.json`, and add it to `CHANGELOG.md`.
2. Merge that to `main`, then push a tag with the same number and no `v`: `git tag 1.4.4 && git push origin 1.4.4`.

GitHub then builds and tests it and publishes a release with the three files.

## Credits

`src/recurrence.ts` comes from [TimeTree-MCP](https://github.com/ehs208/TimeTree-MCP) (MIT, see `src/recurrence.LICENSE`), which was also the reference for the API.
