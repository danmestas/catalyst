# Architecture

How Catalyst stores artifacts, renders them safely in the browser, handles binary assets and discussions, and enforces isolation boundaries.

## Components

- **Worker (`src/index.ts`).** Routes HTTP and Fossil sync requests, authenticates capability tokens, cookies, and API credentials, serves the viewer and clean shells, and enforces CSP and Origin checks. It never parses Fossil directly.
- **Repo Durable Object (`src/repo.ts`).** One SQLite-backed Durable Object per artifact holds a full Fossil repository (`blob`, `event`, `mlink`, `leaf`, `ticket`, `attachment`, and unversioned files) plus metadata rows for token hashes and lifecycle state. [go-libfossil](https://github.com/danmestas/go-libfossil) compiled to WebAssembly (`src/fossil.wasm`, about 0.75 MB gzipped) executes inside the object through `dosql`, a `database/sql` driver backed by synchronous `ctx.storage.sql`. Every request runs inside one SQLite transaction, so any failure rolls back completely.
- **Registry Durable Object (`src/registry.ts`).** Maps IDs and slugs to artifacts, owns accounts, sessions, personal credentials, named sharing grants, full-text search index (FTS5), R2 blob reference counts, recycle-bin state, and publication records. It holds no page content.
- **Public Worker (`src/public-site.ts`, `wrangler.public.jsonc`).** Deployed as `artifact-pages` on a separate origin (`PUBLIC_ORIGIN`). It binds only the shared R2 `BLOBS` bucket and holds no app secrets or Durable Object bindings.

## Viewer, clean shell, and `window.artifact`

The viewer (`public/viewer.html`, `public/viewer.js`) fetches the chosen check-in bundle from `/api/artifacts/:id/bundle`, inlines relative styles and scripts, resolves relative images, media, and fonts to signed `/b/` URLs, renders Pikchr blocks, embeds requested house fonts, stamps a per-response CSP nonce, and renders the result inside a sandboxed `blob:` iframe. Access tokens stay in the outer shell and never enter the iframe.

Clean links (`public/clean.html`, `public/clean.js`) serve the latest check-in full-viewport with no toolbar, version history, discussions, or `window.artifact` runtime.

Inside the full viewer, pages can call `window.artifact` (every method returns a Promise):

| Call | Behavior |
|---|---|
| `canWrite()` | `true` when opened with an edit link |
| `files()`, `read(path)` | List or read text files of the displayed check-in |
| `bytes(path)` | Raw `Uint8Array` of any file, including R2 blobs (supports WebAssembly modules and SQLite files) |
| `history()` | Check-in list, newest first |
| `publish({ path: text }, message)` | Create a new check-in; rejects on concurrent update conflict |
| `data.get(name)`, `data.set(name, value)`, `data.list()` | Small JSON values stored alongside the artifact outside check-in history (last writer wins) |
| `pikchr(source)` | Render Pikchr source in the viewer's Web Worker to `{light, dark, width, height}` SVGs |

**Print and Save HTML** (Share -> Export, Cmd/Ctrl+P, Cmd/Ctrl+S) capture a read-only snapshot of the rendered DOM (including supported canvas snapshots) into a script-free document capped at 24 MiB, with no `window.artifact` bridge or access grants. Download ZIP exports original source files and blob bytes.

## Diagrams and house fonts

- **Pikchr diagrams.** Blocks written in `<pre class="pikchr" aria-label="...">` render to paired light and dark SVGs in a Web Worker using Pikchr WASM (~56 KB compressed). Pages without Pikchr blocks never load the WASM. `publish` and `update` fail if any block has a syntax error (`node skills/pikchr/render.mjs page.html --check`).
- **House fonts.** Naming `Instrument Sans`, `IBM Plex Sans`, `IBM Plex Mono`, or `IBM Plex Serif` in CSS causes the viewer to embed Latin `.woff2` subsets from `public/fonts/` automatically, with no Google Fonts request. Italic and bold faces embed only when the page uses them. Any page declaring its own `@font-face` keeps it.

## Discussions

Comment threads are stored as stock Fossil tickets (`type=Comment`, anchor in `subsystem`, displayed check-in in `foundin`, replies as `icomment` changes).

- **Anchoring.** Placement mode stores a `hap-point:` coordinate relative to the clicked element; text selections anchor by element ID or quoted text. Anchors absent in another check-in mark the thread "Not found in this version".
- **Identities and editing.** Read-link holders can post text-only guest comments; comment links and editors can resolve, reopen, and attach files. **Edit my message** appends a correction while preserving original text and edit history, permitted only when the server proves original authorship. Unread markers and following are private in-app review state.
- **Draft recovery.** Unsent comments, replies, and corrections recover in the same tab for up to 24 hours, scoped by artifact, version, thread, and identity, never storing tokens or private guest emails.
- **Bounded expansion.** Listing bounds work per request (32 candidate threads, 512 KiB history) and returns explicit `413 discussion_too_large` with a `resumeCursor` rather than silently truncating threads.

## Blobs and attachments in R2

Binary files, media, fonts, PDFs, and any file over 256 KB are stored in R2 (`BLOBS`) by SHA-256 rather than in Fossil SQLite rows.

- **Artifact blobs (`b/<sha256>`).** Fossil stores a small text pointer at the file's path:

  ```
  artifact-blob 1
  sha256 9f2c41...d7e1
  size 4718231
  type image/jpeg
  ```

  Uploads stream through `tmp/`, verify SHA-256, and copy to `b/<sha256>`. `deploy.sh` adds an `expire-tmp` lifecycle rule (1 day) for interrupted uploads. Viewing issues signed `/b/<id>/<sha256>` links valid up to 48 hours with `Range` support. Registry reference counting deletes R2 bytes when the last referencing artifact is purged; deletion tombstones prevent races during R2 deletes.

- **Thread attachments (`attachments/<sha256>`).** Text attachments up to 256 KB live directly in Fossil as standard ticket attachments. Larger or binary attachments upload to `attachments/<sha256>` and store a Quarry RFC 0016 stub in Fossil:

  ```
  quarry-attachment 1
  sha256 4f9a...e01c
  size 18349022
  type video/mp4
  name screen-recording.mp4
  ```

  `artifact-blob 1` and `quarry-attachment 1` use disjoint R2 prefixes so a check-in cannot reference attachment bytes or vice versa. Comment-link holders may replace or delete only attachments created by `comment-link`; editors may manage any attachment.

## Public snapshots

Share -> Publish copies all files of one exact check-in to R2 under the public snapshot prefix served by `artifact-pages` on `PUBLIC_ORIGIN`. The exporter prepares Pikchr diagrams and house fonts, strips private runtime dependencies, and rejects non-local resource loads, bare module imports, root-relative JS fetches, and embedded frames/objects. Public snapshots remain live until explicitly unpublished in **Published links**, independent of source artifact deletion or expiration.

## Safety model

| Property | Mechanism |
|---|---|
| Access control | SHA-256 token hashes compared with timing-safe equality; HttpOnly `SameSite=Lax` Secure cookies; Fossil logins `viewer` and `editor`; `nobody` and `anonymous` have zero capabilities |
| Atomic writes | One SQLite transaction per Repo DO request; any error rolls back |
| Concurrency | API `PUT` requires matching `parent` tip (`409` on conflict); Fossil push forks cleanly |
| Iframe sandbox | `<iframe sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox">` with no `allow-same-origin` and no `allow-top-navigation`; tokens never enter the frame |
| Content Security Policy | Per-response nonce on local scripts and styles; `default-src 'none'`; blocks external scripts, stylesheets, fonts, images, and API requests |
| No indexing / referrer leak | `X-Robots-Tag: noindex, nofollow` and `Referrer-Policy: no-referrer` on responses; tokens stay in URL fragments |

**Not protected:** artifacts are stored unencrypted on Cloudflare (anyone with Cloudflare account access can inspect them). Private capability links remain valid until the artifact is deleted or expires; public snapshots remain valid until unpublished; downloaded copies cannot be recalled.
