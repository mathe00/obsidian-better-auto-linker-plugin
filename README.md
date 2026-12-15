<!-- README.md -->

# 📄 Obsidian Better Auto Linker Plugin

**Automatically turn plain-text note-title mentions into Obsidian links — alias-aware, accent-insensitive, preview-first and undoable.**

[![Latest release](https://img.shields.io/github/v/release/mathe00/obsidian-better-auto-linker-plugin?style=flat-square&cacheSeconds=300)](https://github.com/mathe00/obsidian-better-auto-linker-plugin/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)
[![Obsidian ≥ 1.4.0](https://img.shields.io/badge/Obsidian-%E2%89%A5%201.4.0-7c3aed?style=flat-square)](https://obsidian.md)

> Better Auto Linker is a wikilink auto-linker for Obsidian: it scans a note (or the whole vault) for plain-text mentions of other notes' titles — and their frontmatter aliases — and converts each mention into a link, without ever touching code, existing links, math or comments.

[![Vault preview](docs/screenshots/vault-preview.png)](docs/screenshots/vault-preview.png)

---

<a id="tldr"></a>

## TL;DR

- Add the plugin to your vault, open the command palette, run **Auto-link active note** or **Auto-link entire vault…**, review the preview, apply — done.
- Alias-aware (`coffeehouse` → `[[Café|coffeehouse]]`), accent- and case-insensitive, with an **Undo last auto-link run** command to roll the last run back (size-capped snapshot).
- Desktop and mobile, single folder install, no Python, no bridge plugin.

## Table of Contents

- [What is Better Auto Linker?](#what-is-better-auto-linker)
- [Features](#features)
- [Timeline of this project](#timeline-of-this-project)
- [Compared to previous versions](#compared-to-previous-versions)
- [Compared to other Obsidian plugins](#compared-to-other-obsidian-plugins)
- [Screenshots](#screenshots)
- [Installation](#installation)
- [Usage](#usage)
- [Development](#development)
- [Known limitations](#known-limitations)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)

---

## What is Better Auto Linker?

Better Auto Linker converts mentions you already typed into links you meant to create. Write `machine learning` in a note and it becomes `[[Machine Learning|machine learning]]`; write an alias such as `coffeehouse` and it becomes `[[Café|coffeehouse]]`. You stay in control: runs show a preview you can trim before anything is written (disable it in settings to apply immediately), and the last run can be undone in one command.

## ✨ Features

| Feature | What it does |
| --- | --- |
| 🔗 Three link styles | `[[Title\|matched text]]` (alias wikilink), `[[Title]]` (simple), or `[matched text](path.md)` (markdown) |
| 🏷️ Aliases & frontmatter titles | Frontmatter `aliases:` and the `title` property match too; exact titles always beat another note's alias |
| 🎓 Learned aliases | Display texts already used in links elsewhere (`[[Café\|coffeehouse]]`) teach plain mentions, harvested fresh per run (never persisted) — and a **Propose learned aliases…** command can author them into frontmatter, per item confirmed |
| #️⃣ Section links | A unique heading name mentioned in plain text links to `[[Note#Heading\|name]]` (off by default; headings shared by several notes are never guessed) |
| 🔡 Case & accent insensitive | `cafe` links to *Café*, `Strasse` to *Straße*, `l'amour` to *L'amour* — including curly apostrophes and non-breaking spaces from copy-pasted text |
| 🛡️ Protected zones | YAML frontmatter, fenced & inline code, existing links/embeds, `$$math$$`/`$math$`, HTML tags and comments, `%%comments%%`, hashtags, bare URLs and file paths are never touched |
| 👀 Preview before applying | Per-title checkboxes for one note, per-note checkboxes for the vault — untick anything, then apply |
| ↩️ Undo last run | Restores changed notes to their exact pre-run content (session snapshot, size-capped — oversized runs warn before applying an incomplete undo) |
| 📏 Longest titles win | *Machine Learning* beats *Learning*; duplicate basenames resolve to the copy in the source note's folder |
| 🎛️ Fine-grained control | Excluded folders, ignored titles, minimum title length, skip headings, first-occurrence-only, self-reference skipping, and a per-note `better-auto-linker: off` frontmatter opt-out |
| 📱 Desktop AND mobile | Pure vault API (`Vault.process()` atomic writes), no Node-only dependencies |

## 🕰️ Timeline of this project

| Date | Event |
| --- | --- |
| **Sept 2024** | 🐣 v1.0 born — a single-file JavaScript plugin (written with AI help, as I'm primarily a Python developer). It worked, but the codebase was hard to maintain and extend. |
| **2025** | 😴 Development stopped and the repository was archived. My auto-linking work moved to my [Obsidian Python Bridge](https://github.com/mathe00/obsidian-plugin-python-bridge) ecosystem, as [`script-auto-linker.py`](https://github.com/mathe00/my-obsidian-python-scripts/blob/main/script-auto-linker.py) (V2.3) — far more robust matching logic, but requiring Python + the Bridge plugin + a separate script folder. |
| **Aug 2026** | 🚀 **Un-archived and fully rewritten in TypeScript (v2.0.0)!** For such a keep-it-simple feature, asking users to install Python + a bridge plugin + a script folder is too much friction compared to dropping one folder in `.obsidian/plugins`. Best of both worlds: the Python V2 matching engine, native plugin ergonomics. |
| **Dec 2026** | ✨ **v2.1.0**: frontmatter aliases & titles, preview-before-apply with per-title/per-note selection, undo-last-run, ignored titles, minimum title length, heading skipping, per-note frontmatter opt-out, wider protected zones (URLs, paths, `%%comments%%`, hashtags) — plus a full toolchain modernization (TypeScript 7, oxlint type-aware, Vitest 5). |

The Python Bridge remains fantastic for heavy automation — check it out! But for auto-linking specifically, this plugin is now the recommended way.

## 🆚 Compared to previous versions

| | v1 (JS, 2024) | Python script (V2.3) | **v2.1 (TS, 2026)** |
| --- | --- | --- | --- |
| Install | ✅ one folder | ❌ Python + Bridge + script | ✅ one folder |
| Accent-insensitive matching | ❌ | ✅ (index-shift bug on NFD text) | ✅ fixed via index map |
| Typographic variants (ß→ss, œ→oe, curly ', NBSP) | ❌ | ❌ | ✅ search-layer folding |
| Multi-word titles mid-sentence | ⚠️ partial | ✅ | ✅ |
| Avoids code/existing links | ❌ (regex guess) | ⚠️ midpoint heuristic | ✅ structural ranges (+ URLs, paths, tags, hashtags…) |
| Longest-title-wins overlap handling | ❌ | ✅ | ✅ |
| Frontmatter aliases & `title` as terms | ❌ | ❌ | ✅ |
| Preview / dry-run before writing | ⚠️ (v1 selection modal) | ❌ | ✅ per-title & per-note |
| Undo a vault run | ❌ | ❌ | ✅ `Undo last auto-link run` |
| Ignored titles / minimum length / per-note opt-out | ❌ | ❌ | ✅ |
| Redundant alias pipes (`[[X\|X]]`) | ❌ produced them | ❌ produced them | ✅ collapsed |
| Vault-wide processing | ❌ | ❌ active note only | ✅ with preview |
| Mobile support | ⚠️ | ❌ desktop bridge | ✅ |

## 🆚 Compared to other Obsidian plugins

The Obsidian ecosystem has several excellent auto-linkers — they mostly optimize for a different moment than this plugin does. Snapshot from December 2026, based on public READMEs and source code (check each repo for the latest state):

| Plugin | Model | Aliases | Review before writing | Undo / revert | Accent-insensitive |
| --- | --- | --- | --- | --- | --- |
| **Better Auto Linker (this plugin)** | Batch by command (note / vault) | ✅ frontmatter + `title` | ✅ preview per title & per note | ✅ undo last run (snapshot) | ✅ index-map folding (ß/œ/curly/NBSP) |
| [Automatic Linker](https://github.com/kdnk/obsidian-automatic-linker) | On-save, selection & vault formatting | ✅ | — (formats on save) | — | not documented (CJK-focused instead) |
| [Auto Linker (MrDanRave)](https://github.com/MrDanRave/auto-linker) | Suggest-only, scored (IDF + PageRank + optional embeddings) | ✅ learned from your links | ✅ accept/reject with memory | n/a — never writes alone | — (semantic instead) |
| [Autolink (NellowTCS)](https://github.com/NellowTCS/Obsidian-AutoLink) | Live typing (4 modes) | ✅ | ✅ popup suggestions | ✅ custom undo stack | ✅ (in case-insensitive mode) |
| [Inline Link Suggestions](https://github.com/laughedelic/obsidian-inline-link-suggestions) | Editor underlines, click to link | ✅ + frontmatter `title` | ✅ hover accept/ignore | editor undo | — |
| [Link Plus](https://github.com/jabaho9523/obsidian-link-plus) | Vault dashboard scan | ✅ + alias-manager UI | ✅ dashboard per mention | — | — |
| [Vault Linker](https://github.com/arshad115/vault-linker) (+ CLI) | CLI-grade batch (desktop plugin) | ✅ YAML | ✅ `--dry-run` / `--audit` | ✅ `--unlink` / `--backup` | — |
| [Live Anchoring](https://github.com/ArthurSrz/live-anchoring) | Pause-typing auto-write | — | — (automatic) | single editor transaction | — |

**Where this plugin deliberately differs:** deterministic batch conversion you trigger yourself — preview first, atomic writes, one-command undo — with accent/typographic folding that stays byte-exact on decomposed (NFD) and astral text, plus full mobile support. **Where competitors are stronger:** automation while typing or on save ([Automatic Linker](https://github.com/kdnk/obsidian-automatic-linker), [Autolink](https://github.com/NellowTCS/Obsidian-AutoLink), the writing [hyrness fork](https://github.com/hyrness/obsidian-auto-linker)), semantic scoring instead of literal titles ([MrDanRave](https://github.com/MrDanRave/auto-linker)), a visual alias manager ([Link Plus](https://github.com/jabaho9523/obsidian-link-plus)), and CLI audit/unlink tooling ([Vault Linker](https://github.com/arshad115/vault-linker)). Pick by workflow: type-and-forget vs. batch-and-review.

## 🖼️ Screenshots

| Settings | Active-note preview |
| --- | --- |
| [![Settings](docs/screenshots/settings.png)](docs/screenshots/settings.png) | [![Active-note preview](docs/screenshots/active-preview.png)](docs/screenshots/active-preview.png) |

_Captured headlessly from a disposable test vault (English UI, Obsidian 1.15.1)._

## 📥 Installation

Requires **Obsidian ≥ 1.4.0** (desktop or mobile). Plugin ID: `obsidian-better-auto-linker-plugin`.

1. Download `main.js` and `manifest.json` from this repository (or the [latest release](https://github.com/mathe00/obsidian-better-auto-linker-plugin/releases)).
2. Create the plugin folder in your vault: `<your-vault>/.obsidian/plugins/obsidian-better-auto-linker-plugin/`
3. Place both files inside:
   - `<your-vault>/.obsidian/plugins/obsidian-better-auto-linker-plugin/main.js`
   - `<your-vault>/.obsidian/plugins/obsidian-better-auto-linker-plugin/manifest.json`
4. Restart Obsidian, then enable **Better Auto Linker** under **Settings → Community plugins**.

Upgrading from v1? Your *Excluded Folders* setting carries over automatically.

## 🚀 Usage

Open the command palette (`Ctrl/Cmd+P`):

- **Auto-link active note** — previews the mentions found in the current note (one checkbox per title and surface — title, alias and learned surfaces can be accepted independently), then links the selected ones and reports how many links were created.
- **Auto-link entire vault…** — dry-scans every eligible note, previews the notes that would change (one checkbox per note), then rewrites the selected ones with a cancellable progress notice.
- **Undo last auto-link run** — restores the notes changed by the last applying run to their exact pre-run content (session-scoped snapshot, size-capped: oversized runs warn that the undo snapshot is incomplete; the vault preview tells you the run is undoable before you apply).
- **Propose learned aliases…** — lists display texts already used in links that are not authored aliases yet; untick anything you do not want saved, then apply to append the selected ones to each note's frontmatter `aliases`.

A single note can opt out entirely by carrying this frontmatter:

```yaml
---
better-auto-linker: off
---
```

### Settings

| Setting | Default | Description |
| --- | --- | --- |
| Link Type | Wikilink (with alias) | Output syntax: alias wikilink / simple wikilink / markdown link |
| Preserve Original Case | On | Keeps casing as typed (`[[Title\|oRiginal]]`); ignored by simple wikilinks |
| Include Aliases and Frontmatter Titles | On | Frontmatter `aliases:` and `title` property also match, linking to the canonical note |
| Learned Aliases from Existing Links | On | Display texts already used in links elsewhere also match (learned per run, never stored); preview facts count learned matches |
| Section Links from Heading Names | Off | Unique heading names also link to `[[Note#Heading\|name]]`; headings existing in several notes are never linked |
| Minimum Title Length | 2 | Shortest title/alias (characters) that may be linked — stops one-letter titles from linking everywhere |
| Ignore Accents When Matching | On | `cafe` can link to a note titled *Café* |
| Skip Self-references | On | Never link a note's title (or aliases) inside itself |
| Skip Heading Lines | Off | Never create links inside `# heading` lines |
| Link First Occurrence Only | Off | Only the first mention of each target note per note becomes a link; a mention already linked (even via alias or section) counts as that first occurrence |
| Preview Before Applying | On | Reviewable preview before any rewrite; off = apply immediately (vault keeps its confirmation dialog) |
| Excluded Folders | *(empty)* | One folder path per line; matching notes are never scanned nor targeted |
| Ignored Titles | *(empty)* | One term per line; never turned into links even when a note has that title |

## 🧑‍💻 Development

TypeScript 7 (native compiler) with oxlint in type-aware mode (tsgolint), Prettier and Vitest, bundled with esbuild. Prerequisites: [Bun](https://bun.sh).

```bash
bun install        # install dependencies
bun run dev        # watch mode (rebuilds main.js)
bun run test       # unit tests (pure string logic)
bun run check      # typecheck + lint + format + tests + demo vault + production build
```

> The compiled `main.js` **is committed** on purpose: installing by downloading files straight from the repository stays possible without a release pipeline.

```text
src/
├── main.ts            # commands, preview/undo flows, metadata-cache index
├── settings.ts        # settings tab (descriptor toggles, serialized saves)
├── types.ts           # pure settings domain + normalization/migration
├── ui/modals.ts       # confirm/preview/proposer dialogs (shared labeled rows)
└── lib/               # pure matching engine (unit-tested, no Obsidian imports)
    ├── text.ts            # accent/typographic folding with index map
    ├── protected-ranges.ts# structural scanner for no-touch zones
    ├── matcher.ts         # prepared term index (Aho-Corasick) + longest-first matching
    ├── link-builder.ts    # the three link syntaxes (+ section targets)
    ├── auto-linker.ts     # per-note pipeline (aliases, opt-out, preview details)
    ├── learned-aliases.ts # learned-alias harvest filter + proposer rules
    ├── note-metadata.ts   # frontmatter alias/title extraction (pure)
    ├── opt-out.ts         # per-note opt-out frontmatter parser
    └── snapshot.ts        # undo snapshot collector
```

A runnable demo vault lives in [`examples/demo-vault/`](examples/demo-vault/) and is exercised by the gate (`bun run demo:check` asserts exact rewrites for accents, learned aliases, duplicates, opt-out and section links). `bun run perf:check` ratchets the matching engine against a seeded baseline; `bun run validate` is the CI entry point.

## ⚠️ Known limitations

- **Mobile runtime** is not exercised on a real device: the plugin uses only the vault API (no Node dependencies), previews were verified at a 390px viewport, and desktop Obsidian headlessly — screen readers and phones remain untested.
- **Learned aliases** come from Obsidian's metadata cache: notes created or renamed seconds ago may not be indexed yet (the vault preview counts them).
- **Undo** is session-scoped and size-capped (32 MiB snapshot): oversized runs warn before applying now, but older runs cannot be restored after a restart.
- **Link-syntax characters** (`[ ] | # ^`) in a note title or heading make it unlinkable in wikilink modes (they cannot be represented safely); markdown links still work via percent-encoding.
- **Section links** only use headings that exist in exactly one note; common headings like "Introduction" are reported as ambiguous, never guessed.
- **Deeply nested link labels** (more than 32 levels of brackets inside `[...](...)`) are not recognized as existing links — a deliberate bound keeping the protection scan linear on crafted bracket floods.

## 🗺️ Roadmap

- [x] Alias & frontmatter-title matching
- [x] Preview before applying (note + vault)
- [x] Undo last run
- [x] Ignored titles, minimum length, heading skipping, per-note opt-out
- [x] Learned aliases from existing `[[Title|alias]]` links
- [x] Section-target links (`[[Note#Heading]]` from plain section names)
- [ ] Optional live linking while typing (pause-to-link)
- [ ] Semantic (meaning-based) suggestions

## 🤝 Contributing

I'm a **Python developer** originally — this rewrite exists precisely because AI assistants made clean TypeScript realistic for me. Issues and PRs are welcome! English isn't my first language, so thanks for your patience with my replies 😅. If this plugin saves you time, a star helps gauge interest — feedback is always welcome. Happy linking! 🔗

## 📄 License

MIT — see [LICENSE](LICENSE).

---

❤️ ☕ Happy linking!
