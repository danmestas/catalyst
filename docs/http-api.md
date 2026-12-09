# HTTP API

Reference for artifact CRUD, bundles, blobs, discussions, attachments, public snapshots, Fossil sync, and limits. Account sign-in, library queries, sharing grants, guest discussion identities, and admin activity live in [accounts-api.md](accounts-api.md). Remote search lives in [search-api.md](search-api.md).

## Access credentials

| Credential | Header / mechanism | Capabilities |
|---|---|---|
| Legacy instance bearer | `Authorization: Bearer <BEARER_TOKEN>` | Create, list, update, delete, search inventory, expiration-only manage, search-index backfill |
| Personal API credential | `Authorization: Bearer <token>` | Account-scoped library, search, and authorized artifact read/write (read-only credentials refuse writes with `403 read_only_credential`) |
| Account session cookie | `Cookie: artifact_session=...` | Full account library, sharing, management, link generation (browser writes require matching `Origin`) |
| Read link | Fragment token as `Authorization: Token <readToken>` | Read all versions and page data; post text-only guest discussion; `fossil clone` as `viewer` |
| Clean link | Fragment token on `/c/:id` as `Authorization: Token <cleanToken>` | Read latest bundle only; no history, discussions, or `window.artifact` |
| Comment link | Fragment token as `Authorization: Token <commentToken>` | Read, open/reply/resolve/reopen threads, and manage comment-link attachments; no content edits or Fossil sync |
| Edit link | Fragment token as `Authorization: Token <writeToken>` | Full content read/write, comments, attachments, delete, and `fossil push` as `editor` |

Unknown and forbidden private artifact requests return `404`. Public snapshots on `PUBLIC_ORIGIN` require no authentication.

## Artifact, bundle, and viewer routes

| Route | Access | Behavior |
|---|---|---|
| `GET /healthz` | Public | `{status:"ok", ts}` health probe |
| `GET /v/:id` | Public shell | Viewer HTML with per-response CSP nonce and title/icon Open Graph metadata |
| `GET /c/:id` | Public shell | Chromeless clean-link shell (no app chrome, history, or discussion) |
| `GET /s/:code` | Public redirect | `302 Found` redirect to `/v/:id#<readToken>` or `/c/:id#<cleanToken>` with `Cache-Control: no-store` and `Referrer-Policy: no-referrer` (`404` when revoked, expired, or binned) |
| `GET /p/:id` | Account / owner | Private static HTML preview for library cards |
| `GET /studio/*` | Optional | Same-origin proxy to `STUDIO_ORIGIN` (Pikchr Studio) when configured |
| `POST /api/artifacts` | Owner / account | Create `{title, files: {path: base64}, slug?, ttlSeconds?, message?, icon?, project?, collection?, topics?, cleanLink?}` -> `201 {id, tip, viewerUrl, editUrl, commentUrl, cleanUrl?, cloneUrl, expiresAt}` |
| `GET /api/artifacts` | Owner / account | List artifacts, most recently updated first (`?collection=`, repeatable `?topic=` AND-filtered, `?project=` manager-only) |
| `GET /api/artifacts/:id` | Read | `{title, role, tip, timeline, expiresAt, attached, icon, collection, topics, ...}`; `?tip` returns only the tip (clean links keep minimal fields; `project` is manager-only) |
| `PUT /api/artifacts/:id` | Write | `{parent, files, message?, title?, icon?, collection?, topics?}` -> `{tip, parent}`; `409` if `parent` is stale (metadata-only `collection`/`topics` edits require manage permission) |
| `DELETE /api/artifacts/:id` | Write / owner | Move to recycle bin (`?forever=1` deletes permanently) |
| `GET /api/artifacts/:id/bundle?at=` | Read / clean | `{checkin, files: {path: base64}, missing, blobs: {path: {sha256, size, type, url}}}` |
| `GET /api/artifacts/:id/files/<path>?at=` | Read | Raw bytes of one file at the selected check-in |
| `GET /api/artifacts/:id/data[/<name>]` | Read | List page data keys or return one JSON value (`null` when unset) |
| `PUT /api/artifacts/:id/data/<name>` | Write | Store a JSON value outside Fossil check-in history |
| `GET /api/artifacts/:id/timeline?since=<hash>&type=t` | Read | `{timeline: [{uuid, type, comment, user, time, parents}]}` arriving after `<hash>`; `type` accepts `ci`, `e`, `f`, `g`, `t`, `w` |
| `POST /r/:id` | Fossil login (`viewer` / `editor`) | Standard Fossil sync protocol |

## Capability link rotation and management

| Route | Access | Behavior |
|---|---|---|
| `POST /api/artifacts/:id/clean-link` | Owner / instance owner / write | Create or rotate the `/c/:id#<token>` clean read link |
| `DELETE /api/artifacts/:id/clean-link` | Owner / instance owner / write | Revoke the clean read link |
| `GET /api/artifacts/:id/short-links` | Owner / instance owner | Active revocable short link URLs for Read and Clean links |
| `POST /api/artifacts/:id/short-link` | Owner / instance owner | `{mode: "read" \| "clean"}` -> `201 {code, mode, shortUrl}` (12-char base62; edit and sync links refused) |
| `DELETE /api/artifacts/:id/short-link` | Owner / instance owner | Revoke active short link(s) (`?mode=read\|clean` or all) |
| `POST /api/artifacts/:id/comment-link` | Owner / instance owner / write | Create or rotate the comment capability link |
| `POST /api/artifacts/:id/edit-link` | Owner / instance owner | Atomically rotate write token hash and Fossil `editor` sync password; returns fresh `editUrl` and `cloneUrl` |
| `PATCH /api/artifacts/:id/manage` | Creator / instance owner (or legacy bearer for expiration-only) | `{archived?, title?, ownerId?, expiresAt?, collection?, topics?, project?}` -> `200 {ok:true}` or `202 {ok:true, expirationPending:true}` |
| `POST /api/artifacts/organize` | Account (manageable IDs) | Atomic bulk update `{ids: string[], collection?: string\|null, topics?: string[], addTopics?: string[], removeTopics?: string[]}` (1–100 IDs, max 12 topics per artifact) -> `200 {ok:true, updated}` |
| `GET /api/bin` | Owner / account | List artifacts currently in the 30-day recycle bin |
| `POST /api/bin/:id/restore` | Owner / instance owner | Restore a binned artifact (clears expired deadline) |
| `DELETE /api/bin/:id` | Owner / instance owner | Permanently purge a binned artifact |

## Blobs and attachments

| Route | Access | Behavior |
|---|---|---|
| `PUT /api/blobs/:sha256` | Owner / account | Stage and store raw blob bytes for a new artifact (`Content-Length` required); `HEAD` checks presence |
| `PUT /api/artifacts/:id/blobs/:sha256` | Write | Stage and store raw blob bytes for an existing artifact; `HEAD` checks presence |
| `GET /b/:id/:sha256?exp=&sig=` | Signed link | Serve blob bytes with HTTP `Range` support (valid up to 48 hours) |
| `GET /api/artifacts/:id/attachments?target=<ticketUuid>` | Read | List a thread's current attachments, newest first |
| `PUT /api/artifacts/:id/attachments/:sha256` | Comment / write | Upload external attachment bytes to R2 (`attachments/<sha256>`); `413 quota`, `429` rate limit |
| `POST /api/artifacts/:id/attachments` | Comment / write | Attach text (<= 256 KB in Fossil) or uploaded blob metadata (`400 missing_blob` if absent) |
| `DELETE /api/artifacts/:id/attachments` | Comment (own) / write | Remove an attachment by `{target, name}` |
| `GET /a/:id?target=&name=&exp=&sig=` | Signed link | Serve attachment bytes (PNG, JPEG, GIF, WebP inline; all others as download) |

## Discussions and responder status

| Route | Access | Behavior |
|---|---|---|
| `GET /api/artifacts/:id/tickets` | Read | Paginated discussions (`limit` 1-200, `cursor`, `q`, `filter`, `sort`, `identity`, `thread=<uuid>`), private `viewer` identity, and `responder` status |
| `POST /api/artifacts/:id/tickets` | Comment, write, or identified guest | Open thread `{text, anchor?, version?, context?}` or reply/resolve/reopen `{ticketUuid, text?, status?: "Open"\|"Closed", asResponder?}` |
| `PATCH /api/artifacts/:id/tickets/:ticketUuid/messages/:change` | Trusted original author | `{text, identity?}` appends a correction preserving original text and edit history |
| `PUT /api/artifacts/:id/tickets/:ticketUuid/view` | Read + viewer identity | `{readThrough?, following?, identity?}` updates personal read/follow state without mutating tickets |
| `PUT /api/artifacts/:id/responder-status` | Write | `{change, state: "delivered"\|"seen"\|"working"\|"done"\|"failed", step?}` writes `responder-status.json` unversioned file |

Browser discussion writes send an optional `X-Comment-Identity` precondition header. The server compares it against the authenticated principal and rejects mismatches with `409 identity_changed` so a queued draft is never attributed to a different account after a session change.

## Public snapshots

| Route | Access | Behavior |
|---|---|---|
| `POST /api/artifacts/:id/publications` | Owner / instance owner | Publish an immutable public copy of `{at: fullHash, documents: {htmlPath: preparedHtml}}` (max 250 files / 250 MiB) |
| `GET /api/publications?cursor=&artifactId=` | Account / legacy bearer | List own publications (or all accounts for instance owner) |
| `DELETE /api/publications/:id` | Publication owner / instance owner | Revoke public URL and delete copied files |
| `POST /api/publications/cleanup` | Instance owner | `{}` -> `{cleaned, remaining}` bounded 25-record orphan cleanup pass |
| `GET /:publicationId/[<path>]` on `PUBLIC_ORIGIN` | Public | Serve static snapshot entry document or copied file on separate origin |

## Limits

| Limit | Value | Setting / reason |
|---|---|---|
| Single blob upload | 100 MB | `MAX_BLOB_BYTES`; Workers request body limit. Stored in R2 |
| Single text file in Fossil (compressed) | ~1.99 MB | Durable Object SQLite 2 MB per-value cap; CLI routes files > 256 KB to R2 |
| JSON request body | 10 MB | `MAX_PAYLOAD_BYTES` |
| Attachment bytes per artifact | 200 MB | `MAX_ATTACHMENT_BYTES` |
| Attachments per artifact | 100 | `MAX_ATTACHMENTS` (60 uploads / 15 min per artifact; 240 per client IP) |
| Default / max TTL | Kept (0) / 30 days | `DEFAULT_TTL_SECONDS`, `MAX_TTL_SECONDS` |
| Recycle bin retention | 30 days | `BIN_SECONDS` |
| Dormancy threshold | 60 days quiet | `DORMANCY_MODE` (`off`, `report`, `on`), `DORMANCY_QUIET_SECONDS` |
| Discussion page work | 32 candidate threads / 512 KiB history / 2 MiB cohort | Explicit cursor continuation; never silently truncated |
| Single discussion history | 512 KiB / 4,096 changes | Returns `413 discussion_too_large` with `resumeCursor` |
| Public snapshot | 250 files / 250 MiB | Enforced during export |
| Repository storage | 10 GB | Cloudflare SQLite Durable Object limit |
