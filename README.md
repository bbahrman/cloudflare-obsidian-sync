# Vault Sync for Obsidian

Obsidian plugin that syncs a vault with a private server on Cloudflare. The server orders every write and merges concurrent text edits, so the plugin never has to resolve conflicts itself.

The server is not in this repository. The wire format and sealing it expects are in `shared/`.

## What it does

- Syncs on start, on return to the app, 20 seconds after the last edit, and every 5 minutes.
- Compares files by SHA-256, so a device that already has the files transfers nothing.
- Never overwrites a local edit made during a sync; the file is picked up on the next pass.
- Asks before a sync that would delete more than 10 files or change more than 25% of the vault.
- Moves local deletes to the vault's `.trash` folder.
- Seals every request and response with AES-256-GCM using a per-device key kept in Obsidian's secret storage.
- Can refuse to sync over a connection without a post-quantum key exchange (setting "Require post-quantum").
- Does not sync the config folder, `.git/` or `.trash/`.

Requires Obsidian 1.11.4 or later. Works on desktop and mobile.

## Install

1. Install the BRAT plugin.
2. In BRAT, add the beta plugin `bbahrman/cloudflare-obsidian-sync`.
3. Enable "Vault Sync".
4. Run the command "Set up this device" and paste the `vault1:` setup string from the server's enrolment tool.

## Develop

```bash
npm install
```

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run build
```

`npm run build` writes `plugin/dist/main.js` and `plugin/dist/manifest.json`.

Layout:

| Path | What it is |
|---|---|
| `plugin/src/engine/` | Sync engine. No Obsidian imports; tested in Node |
| `plugin/src/adapter/` | Obsidian file system, storage, HTTP, scheduling and status |
| `plugin/src/main.ts` | Plugin entry point |
| `shared/` | Protocol types, sealing and setup-string format shared with the server |

## Authorship

Written with Claude Code (Anthropic). Commits carry a `Co-Authored-By` trailer naming the model.

## Licence

MIT. See `LICENSE`.
