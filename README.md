<p align="center">
  <img src="docs/icon-192.png" width="128" height="128" alt="Catalyst">
</p>

# Catalyst

A self-hosted Cloudflare Worker that publishes HTML pages as private, versioned links (formerly `html-artifact-publisher`). Each artifact is a [Fossil](https://fossil-scm.org) repository stored inside its own SQLite-backed Durable Object: every publish or update is a check-in, multi-file pages and large assets travel together, pages can save their own edits and data, and any artifact can be cloned with `fossil clone`.

Canonical repository: [zeitforge.app/r/craft-design-group/catalyst](https://zeitforge.app/r/craft-design-group/catalyst). Read-only mirrors: [fossil.craftdesign.group/catalyst](https://fossil.craftdesign.group/catalyst) and [github.com/danmestas/catalyst](https://github.com/danmestas/catalyst).

## Links every publish creates

| Link | Purpose |
|---|---|
| `https://<host>/v/<id>#<readToken>` | Shareable read link with version history, diffs, multi-page links, and guest discussion |
| `https://<host>/c/<id>#<cleanToken>` | Optional chromeless read link (latest version only, no toolbar, history, or comments) |
| `https://<host>/s/<code>` | Optional revocable short link redirecting (`302`, `no-store`) to a Read or Clean link |
| `https://<host>/v/<id>#<commentToken>` | Commenter link with thread moderation and file attachments |
| `https://<host>/v/<id>#<writeToken>` | Private edit link for updates and uploads |
| `https://editor:<writeToken>@<host>/r/<id>` | Direct `fossil clone` and `fossil push` endpoint |

## How it works

```pikchr
fontscale = 1.15
boxwid = 1.45; boxht = 0.62; boxrad = 0.08
linewid = 0.7; thickness = 0.015
arrowht = 0.09; arrowwid = 0.06
$ink = 0x29333a; $muted = 0x53616c; $rule = 0x6b737b
$base = 0xe7eef2; $focus = 0xf6e7dc; $accent = 0x9a3f08

Clients: box "CLI · Browser" "Fossil sync" fill $base color $ink
arrow from Clients.e right 1.05 "HTTPS" above "token / cookie" below small color $ink

Worker: box "Catalyst Worker" bold "auth · CSP · routes" wid 1.65 fill $focus color $accent thick

Reg:  box "Registry DO" "accounts · library" "search · short links" wid 1.75 ht 0.74 with .w at Worker.e + (0.85, 0) fill $base color $ink
Repo: box "Repo DO" "one per artifact" "go-libfossil wasm" wid 1.75 ht 0.74 with .s at Reg.n + (0, 0.22) fill $base color $ink
R2:   cylinder "R2 Bucket" "blobs · attachments" "public snapshots" wid 1.75 ht 0.80 with .n at Reg.s + (0, -0.22) fill $base color $ink

Bound: box dashed fill none color $rule rad 0.12 behind Worker \
  wid (Repo.e.x - Worker.w.x + 0.36) \
  ht (Repo.n.y - R2.s.y + 0.50) \
  with .nw at (Worker.w.x - 0.18, Repo.n.y + 0.34)
text "Cloudflare Workers account" small italic ljust color $muted at Bound.nw + (0.12, -0.15)

Wake: box "Wake sink (optional)" "webhook · notify · nats" wid 1.85 ht 0.62 dashed with .n at R2.s + (0, -0.45) fill none color $muted
Public: box "Public Worker" "artifact-pages" "separate origin" wid 1.65 ht 0.74 with .w at R2.e + (0.85, 0) fill $base color $ink

arrow from Worker.e right 0.40 then up until even with Repo.w then to Repo.w rad 0.12 color $ink
arrow from Worker.e to Reg.w color $ink
arrow from Worker.e right 0.40 then down until even with R2.w then to R2.w rad 0.12 color $ink
arrow dashed from Worker.s down until even with Wake.w then to Wake.w rad 0.12 color $muted
text "events" small rjust color $muted at (Worker.s.x - 0.08, Wake.w.y + 0.45)

arrow from R2.e to Public.w "read only" above small color $ink
```

- **One Fossil repo per artifact.** Each Repo Durable Object runs [go-libfossil](https://github.com/danmestas/go-libfossil) compiled to WebAssembly with TinyGo (about 0.75 MB gzipped) over `ctx.storage.sql` inside one SQLite transaction per request.
- **Capability links and invite-only accounts.** Read, clean, comment, and edit tokens live in the URL fragment (`#...`), never sent to servers. Invite-only accounts get a web library, full-text search, named sharing, collection sibling navigation, version diffs, optional revocable short links, and a 30-day recycle bin.
- **Sandboxed viewer.** Pages render inside an opaque-origin iframe with a per-response CSP nonce blocking external resource loads, multi-page `?page=` navigation, optional `window.artifact` storage and publishing API, built-in Pikchr rendering, and embedded house fonts.
- **Public snapshots.** Owners can publish an immutable snapshot of any exact check-in to a separate static origin (`artifact-pages`) with no private history or secrets.

Full design and safety model: [docs/architecture.md](docs/architecture.md).

## Prerequisites

- [Node.js 24+](https://nodejs.org/) for tests and builds (CLI publishing alone works on Node 22+).
- [Go 1.27.3](https://go.dev/dl/) and exactly [TinyGo 0.43.0](https://github.com/tinygo-org/tinygo/releases/tag/v0.43.0) to compile `src/fossil.wasm`.
- A Cloudflare account on the Workers Paid plan ($5/month covers most personal and team deployments; see [docs/self-hosting.md](docs/self-hosting.md#what-it-costs)).

## Quick start

```bash
npm ci
npm run build:wasm                  # fossil/ -> src/fossil.wasm (~0.75 MB gzipped)
npm test                            # unit (parallel) + Wrangler e2e suites
npm run deploy:prod                 # secrets from Doppler; or export env and run sh scripts/deploy.sh

export HTML_PUBLISHER_URL=https://artifacts.example.com
export HTML_PUBLISHER_TOKEN=<your-personal-credential>
node scripts/publish-html.mjs --title "Project Overview" --ttl never page.html
```

Step-by-step setup on your own Cloudflare account: [docs/self-hosting.md](docs/self-hosting.md). Self-hosting on `workerd`: [docs/self-hosted-workerd.md](docs/self-hosted-workerd.md).

## Everyday CLI

| Command | Does |
|---|---|
| `node scripts/publish-html.mjs <file\|dir> --title "..." --ttl <24h\|never>` | Publish a page or folder and print read, edit, comment, and clone links |
| `node scripts/publish-html.mjs update <edit-or-plain-url> <file\|dir> --message "..."` | Commit a new version to an existing artifact |
| `node scripts/publish-html.mjs read <url>[@<checkin>] [--out <dir>]` | Print HTML or write all files and blobs of a version to disk |
| `node scripts/publish-html.mjs history <url>` | List check-in history |
| `node scripts/publish-html.mjs list` | List artifacts accessible to `HTML_PUBLISHER_TOKEN` |
| `node scripts/publish-html.mjs search <query> [--artifact <url>] --json` | Search current titles, headings, and readable HTML body text |
| `node scripts/publish-html.mjs clean-link <edit-or-plain-url>` | Create or rotate a chromeless `/c/<id>#<token>` read link |
| `node scripts/publish-html.mjs expire <url> <ttl\|never>` | Set, change, or clear an artifact's expiration without republishing |
| `node scripts/publish-html.mjs delete <edit-url> [--forever]` | Move to the 30-day recycle bin (or delete immediately with `--forever`) |
| `node scripts/publish-html.mjs restore <url-or-id>` | Restore an artifact from the recycle bin |
| `node scripts/publish-html.mjs watch <edit-or-comment-url>` | Stream new comment thread changes as JSON lines |

All flags, `--json` output, topic icons, shared-link previews, and direct Fossil usage: [docs/cli.md](docs/cli.md).

## Build, test, and deploy

```bash
npm run types                       # regenerate worker-configuration.d.ts
npm run typecheck                   # TypeScript no-emit check
npm run test:go                     # Go driver and size-limit tests
npm run build:wasm                  # TinyGo 0.43.0 + pinned Binaryen 132 wasm-opt
npm run test:unit                   # fast unit tests (parallel)
npm run test:e2e                    # Wrangler integration suites
npm test                            # unit + e2e
```

Landing a branch onto `trunk` runs `ci/deploy.yml` (full checks, Chrome/PDF browser regressions, Cloudflare deploy for both Workers via `scripts/deploy.sh`, and `/healthz` verification). Build details, `goroot.patch`, and browser test commands live in [docs/developing.md](docs/developing.md) and [AGENTS.md](AGENTS.md).

## Documentation

| Document | Audience and scope |
|---|---|
| [docs/self-hosting.md](docs/self-hosting.md) | Deploy Catalyst on Cloudflare Workers Paid, costs, email sending, custom domains, public snapshots |
| [docs/self-hosted-workerd.md](docs/self-hosted-workerd.md) | Run Catalyst on a self-hosted `workerd` cluster with Resend/webhook email and `dagnats` |
| [docs/agent-harnesses.md](docs/agent-harnesses.md) | Install publishing skills and rules for Claude Code, OMP, Codex, Cursor, Windsurf, and generic agents |
| [docs/developing.md](docs/developing.md) | Local development, TinyGo WASM engine build rules, test suites, and Zeitforge CI |
| [docs/cli.md](docs/cli.md) | Full CLI commands, flags, icons, shared-link previews, lifecycle rules, and direct Fossil workflow |
| [docs/http-api.md](docs/http-api.md) | Artifact, bundle, blob, short-link, discussion, attachment, publication, and Fossil sync routes |
| [docs/accounts-api.md](docs/accounts-api.md) | Invite-only sign-in, sessions, library and inventory queries, sharing grants, guest discussion, activity |
| [docs/search-api.md](docs/search-api.md) | Remote CLI and `GET /api/search` scopes, highlight offsets, coverage, and owner backfill |
| [docs/architecture.md](docs/architecture.md) | Durable Object storage, `window.artifact`, Pikchr and house fonts, R2 blob/attachment pointers, safety model |
| [docs/responders.md](docs/responders.md) | Wake sinks (`webhook`, `notify`, `nats`), `watch` stream, `attached.json`, responder status, reference scripts |

Agent skills live under `skills/` (`publish-html-page`, `artifact-design`, `artifact-runtime`, `artifact-diagrams`, `artifact-dataviz`, `pikchr`, `self-host-publisher`). Remote agents can fetch `/llms.txt` or open `/agent-setup.html` on any deployed instance.

[Changes](CHANGELOG.md) | [Security](SECURITY.md)
