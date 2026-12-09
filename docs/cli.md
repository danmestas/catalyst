# CLI reference

Reference for `scripts/publish-html.mjs` and direct Fossil access against a Catalyst instance.

## Commands

```bash
node scripts/publish-html.mjs [publish] [options] <file.html | dir>
node scripts/publish-html.mjs update <edit-url> <file.html | dir> [--message <text>] [--title <text>] [--notes <file>] [--icon <name>] [--collection <name>] [--topic <slug>]
node scripts/publish-html.mjs update <url>/v/<id> <file.html | dir>   # uses HTML_PUBLISHER_TOKEN when authorized
node scripts/publish-html.mjs read <url>[@<check-in>] [--out <dir>]
node scripts/publish-html.mjs history <url>
node scripts/publish-html.mjs list [--collection <name>] [--topic <slug>] [--project <owner/name>] [--json]
node scripts/publish-html.mjs organize <url-or-id>... [--collection <name|none>] [--topic <slug>] [--add-topic <slug>] [--remove-topic <slug>] [--project <owner/name|none>] [--json]
node scripts/publish-html.mjs search <query> [--artifact <capability-url>] [--limit 25] [--cursor <cursor>] [--json]
node scripts/publish-html.mjs clean-link <edit-or-plain-url> [--json]
node scripts/publish-html.mjs delete <edit-url> [--forever]
node scripts/publish-html.mjs restore <url-or-id>
node scripts/publish-html.mjs expire <artifact-url> <ttl|never>
node scripts/publish-html.mjs watch <edit-or-comment-url> [--since <hash>] [--interval 30s] [--once] [--cache <dir>]
```

A single HTML file is stored as `index.html`. A directory is stored as-is and requires an `index.html` or another `.html` file. Every served HTML file must be a whole document: after an optional BOM and leading whitespace, it must start with `<!doctype html` or `<html` (attributes allowed). The CLI refuses HTML fragments, names the file, and never wraps them. Updating adds and replaces files; files omitted from the directory remain from the previous check-in.

## Environment variables

- `HTML_PUBLISHER_URL`: exact bare HTTP(S) origin of your Catalyst deployment (no credentials, path, query, or fragment).
- `HTML_PUBLISHER_TOKEN`: personal API credential (preferred) or legacy instance bearer token.
- `HTML_PUBLISHER_CHECKOUT`: optional explicit path to the Catalyst checkout when skills are copied instead of symlinked.
- `HTML_PUBLISHER_CACHE`: optional cache directory for `watch` clones and Pikchr assets (default `~/.cache/html-artifact-publisher`).

`HTML_PUBLISHER_URL` and `HTML_PUBLISHER_TOKEN` are required for `publish`, `list`, `expire`, `restore`, account or instance `search`, and `update` or `clean-link` against a plain `/v/<id>` URL. Edit-link `update`, `delete`, and `search --artifact <capability-url>` take their authority solely from the supplied link.

## Flags

| Flag | Description | Default |
|---|---|---|
| `--title <text>` | Display title | filename |
| `--icon <name>` | Trusted topic icon (see Artifact icons below) | `document` |
| `--ttl <duration>` | Lifespan: `1h`, `6h`, `24h`, `7d`, `30d`, `never` | kept (`never`) when omitted |
| `--project <owner/name>` | Repository key for grouping and dormancy (`none` clears in `organize`) | `zit remote` or git origin of input folder |
| `--collection <name>` | Primary collection (project/initiative, 1–60 chars; `none` clears in `organize`) | none |
| `--topic <slug>` | Lowercase topic tag (repeatable, up to 12; replaces topics in `organize`) | none |
| `--add-topic <slug>` | Add a topic in `organize` (repeatable) | none |
| `--remove-topic <slug>` | Remove a topic in `organize` (repeatable) | none |
| `--slug <slug>` | Vanity slug `[a-z0-9-]{1,64}` in URLs instead of random ID | none |
| `--message <text>` | Check-in comment | `Publish <name>` / `Update <name>` |
| `--notes <file>` | Ship file as `NOTES.md` beside `index.html` | none |
| `--clean-link` | Also generate a chromeless `/c/<id>#<token>` read link on publish | off |
| `--delete-local` | Delete the local HTML file only after confirmed upload | off |
| `--json` | Machine-readable JSON output on stdout | off |
| `--copy` / `--no-clipboard` | Force or suppress copying the read link to clipboard | copy unless `--json` |
| `--help` | Show CLI usage | — |

`NOTES.md` carries context (purpose, decisions, constraints) for whoever answers comments on an artifact. It is stored as an ordinary file in the repository, appears in clones and `read --out`, and is never rendered as the page. `update` without `--notes` preserves the existing `NOTES.md`.

## Updates, exit codes, and plain-link authority

- `update` exits with code `3` on a version conflict (someone published after the tip was read); nothing is saved.
- `update` exits with code `1` with `"nothing changed"` when every submitted file already matches the tip.
- If an edit link is lost, `update https://<host>/v/<id> <file|dir>` authenticates with `HTML_PUBLISHER_TOKEN` when the artifact's origin matches `HTML_PUBLISHER_URL` exactly and the server grants the account write access (creator, named editor, or instance owner). Explicit read or comment links never fall back to environment credentials. API and blob-upload requests refuse redirects. Owners receive a verified read link (`linkVerified: true`); a named editor without a read token receives a plain sign-in-required URL with `linkVerified: false`.

## Clean read links

`clean-link <edit-or-plain-url>` creates or rotates an optional chromeless read link (`/c/<id>#<cleanToken>`). Clean links show only the latest version with no top bar, version history, comments, or `window.artifact` runtime. Pass `--clean-link` during `publish` to create one immediately, or manage it via `POST`/`DELETE /api/artifacts/:id/clean-link`.

## Lifespan, recycle bin, and dormancy

Choose a lifespan before creating an artifact and pass `--ttl` on every publish:

- Use `--ttl 24h` (or an explicit short window) for transient drafts, temporary proposals, or one-off single-person sign-offs.
- Use `--ttl never` for reference docs, shared reports, team handoffs, or anything meant to circulate.

`expire <artifact-url> <ttl|never>` changes an artifact's deadline in place without changing its ID, links, files, or history. It requires the creator's or instance owner's automation credential (or legacy instance bearer); an edit link alone cannot change expiration. Clearing a deadline with `expire <url> never` promotes a temporary artifact without creating a duplicate.

Reaching a deadline or running `delete` moves the artifact to the recycle bin: all links close immediately, and the owner can run `restore <url-or-id>` within 30 days (`BIN_SECONDS`). After 30 days, content and history are deleted permanently. `delete --forever` skips the bin.

An artifact with no deadline that receives no use for 60 days (`DORMANCY_QUIET_SECONDS`), whose project has also gone quiet, can go dormant: its repository is archived to R2 and its links serve the latest version read-only until an `update`, a comment-link post, or Wake in the library restores it. Reading never wakes a dormant artifact.

## Search

`search <query> --json` searches current titles, headings, and readable HTML body text without opening a browser. Personal credentials search the account's authorized library; legacy instance credentials search the inventory; `--artifact <capability-url>` sends only that capability to its origin and searches only that artifact. See [search-api.md](search-api.md) for pagination, partial matches, coverage counts, and backfill.

## Artifact icons

Pass `--icon <name>` to set the library icon, outer viewer tab favicon, and shared-link preview image. Accepted names:

`document`, `chart`, `calendar`, `code`, `slides`, `checklist`, `notes`, `image`, `map`, `book`, `calculator`, `recipe`, `design`, `research`, `planning`, `architecture`, `security`, `finance`, `science`, `people`, `education`, `health`, `travel`, `music`, `game`, `tool`.

An explicit non-`document` icon takes precedence. Artifacts with `document` receive deterministic title-only topic matching without mutating stored metadata; unknown topics display `document`. Updates without `--icon` preserve the stored selection, `--icon document` resets to automatic matching, and an icon-only change saves without creating a new file check-in. Custom page favicons inside the HTML remain untouched.

## Shared-link previews

Viewer URLs (`/v/<id-or-slug>`) render the current artifact title and Open Graph metadata in initial HTML so chat apps display the title and a 1200x630 PNG of the topic icon without running JavaScript.

**Title and topic icon are public preview metadata, even for private artifacts.** Page content, screenshots, discussions, participant identities, emails, and capability tokens are never exposed. Expired, deleted, and nonexistent artifacts return generic metadata. Preview PNGs are pre-rendered static assets; after changing trusted artwork, run `npm run build:previews` and verify with `npm run check:previews`.

## JSON output

```json
{
  "id": "abc123XYZ_def",
  "viewerUrl": "https://<host>/v/abc123XYZ_def#<readToken>",
  "editUrl": "https://<host>/v/abc123XYZ_def#<writeToken>",
  "commentUrl": "https://<host>/v/abc123XYZ_def#<commentToken>",
  "cleanUrl": "https://<host>/c/abc123XYZ_def#<cleanToken>",
  "cloneUrl": "https://editor:<writeToken>@<host>/r/abc123XYZ_def",
  "checkin": "7d20a3563c541938...",
  "expiresAt": "2026-07-31T00:00:00.000Z",
  "linkVerified": true,
  "warnings": 0,
  "warningMessages": []
}
```

Share `viewerUrl` (or `cleanUrl` for chromeless sharing). Keep `editUrl` and `cloneUrl` private.

## Working with Fossil directly

```bash
fossil clone "https://editor:<writeToken>@<host>/r/<id>" page.fossil
fossil open page.fossil && $EDITOR index.html && fossil commit -m "Edit" && fossil push
```

The viewer reflects pushed check-ins immediately. Concurrent pushes create two Fossil leaves and the viewer shows the latest. Large binary assets stored in R2 appear as `artifact-blob 1` pointer files in clones; use `publish-html.mjs read <url> --out <dir>` to materialize real bytes locally.

For `watch` and automated comment responders, see [responders.md](responders.md).
