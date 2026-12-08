<p align="center">
  <img src="docs/icon-192.png" width="128" height="128" alt="Catalyst">
</p>

# Catalyst

A self-hosted Cloudflare Worker that publishes HTML pages as private, versioned links (formerly `html-artifact-publisher`). Each artifact is a [Fossil](https://fossil-scm.org) repository stored inside its own SQLite-backed Durable Object: every publish or update is a check-in, multi-file pages and large assets travel together, pages can save their own edits and data, and any artifact can be cloned with `fossil clone`.

```
you run  ->  publish-html.mjs page.html  ->  https://<host>/v/<id>#<readToken>      share this
                                             https://<host>/v/<id>#<writeToken>     keep private: updates
                                             https://<host>/c/<id>#<cleanToken>     chromeless read link
                                             https://editor:<writeToken>@<host>/r/<id>   fossil clone
```

Canonical repository: [zeitforge.app/r/craft-design-group/catalyst](https://zeitforge.app/r/craft-design-group/catalyst). Read-only mirrors: [fossil.craftdesign.group/catalyst](https://fossil.craftdesign.group/catalyst) and [github.com/danmestas/catalyst](https://github.com/danmestas/catalyst).

## How it works

```
CLI / browser / fossil clone
        |
        v
  Worker (src/index.ts)  ------>  Registry DO (accounts, library, search, blob refs)
        |                ------>  Repo DO, one per artifact (go-libfossil wasm + SQLite)
        |                ------>  R2 bucket (images, media, files > 256 KB, public copies)
        |                ------>  Optional wake sink (webhook, notify, nats)
        v
  Public Worker (artifact-pages, separate origin for immutable public snapshots)
```

- **One Fossil repo per artifact.** Each Repo Durable Object runs [go-libfossil](https://github.com/danmestas/go-libfossil) compiled to WebAssembly with TinyGo (about 0.75 MB gzipped) over `ctx.storage.sql` inside one SQLite transaction per request.
- **Capability links and invite-only accounts.** Read, clean, comment, and edit tokens live in the URL fragment (`#...`), never sent to servers. Invite-only accounts get a web library, full-text search, named sharing, starred items, collections, and a 30-day recycle bin.
- **Sandboxed viewer.** Pages render inside an opaque-origin iframe with a per-response CSP nonce blocking external resource loads, optional `window.artifact` storage and publishing API, built-in Pikchr diagram rendering, and embedded house fonts.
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
| [docs/http-api.md](docs/http-api.md) | Artifact, bundle, blob, discussion, attachment, publication, and Fossil sync routes plus limits |
| [docs/accounts-api.md](docs/accounts-api.md) | Invite-only sign-in, sessions, library and inventory queries, sharing grants, guest discussion, activity |
| [docs/search-api.md](docs/search-api.md) | Remote CLI and `GET /api/search` scopes, highlight offsets, coverage, and owner backfill |
| [docs/architecture.md](docs/architecture.md) | Durable Object storage, `window.artifact`, Pikchr and house fonts, R2 blob/attachment pointers, safety model |
| [docs/responders.md](docs/responders.md) | Wake sinks (`webhook`, `notify`, `nats`), `watch` stream, `attached.json`, responder status, reference scripts |

Agent skills live under `skills/` (`publish-html-page`, `artifact-design`, `artifact-runtime`, `artifact-diagrams`, `artifact-dataviz`, `pikchr`, `self-host-publisher`). Remote agents can fetch `/llms.txt` or open `/agent-setup.html` on any deployed instance.

## Repo layout

```
.
├── ci/                    Zeitforge CI pipelines (test.yml, deploy.yml)
├── src/                   Cloudflare Worker, Repo & Registry DOs, auth, blobs, search, wake, public-site
├── fossil/                go-libfossil WASM engine, dosql driver, goroot.patch, native fsclient
├── public/                Viewer shell, clean shell, library UI, client, Pikchr wasm, house fonts, llms.txt
├── scripts/               CLI (publish-html.mjs), test runner, deploy.sh, watch, responder, preview builder
├── test/                  unit/ (parallel), e2e/ (Wrangler), browser/ (Chrome QA), helpers/
├── docs/                  Guides, API references, architecture, and brand icons
├── skills/                Agent publishing, design, runtime, diagram, and self-hosting skills
├── agent-harnesses/       Rule and prompt fragments for non-skill harnesses
├── wrangler.jsonc         Main Worker, Durable Objects, R2, cron, and static assets config
├── wrangler.public.jsonc  Isolated static Worker for public snapshots (artifact-pages)
└── wrangler.workerd.jsonc Self-hosted workerd cluster Worker config
```
