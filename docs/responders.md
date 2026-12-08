# Wake sinks and comment responders

How Catalyst notifies an external responder when an artifact or comment thread changes, how `watch` streams comment events, and how responders report liveness and progress back to readers.

## Wake sinks

An API write carrying `X-Wake: comment | reply | resolve | publish` asks the Worker to notify the configured wake sink. Privileged comment thread changes (through `POST /api/artifacts/:id/tickets` or `fossil push`) wake the sink automatically without a header; guest discussion posts do not wake the sink.

Configure the sink with three deployment variables:

| Variable | Values |
|---|---|
| `WAKE_SINK_KIND` | `webhook`, `notify`, `nats`, or `none` |
| `WAKE_SINK_URL` | Webhook endpoint, notify base URL, or NATS TLS WebSocket URL (`wss://...`) |
| `WAKE_SINK_SECRET` (secret) | Webhook HMAC key, notify API key, or NATS credential |

Every sink delivers IDs only, never links, clone URLs, or tokens:

```json
{"artifact": "<id>", "checkin": "<hash>", "ticket": null, "author": "<name>", "kind": "comment"}
```

For thread events, `ticket` is the 40-hex ticket hash and `checkin` is the ticket change's own artifact hash, making `<artifact>-<checkin>` a stable idempotency key. One Fossil push wakes for at most 40 newest ticket changes. Delivery is best-effort after the HTTP response with a 5-second timeout and never fails the write.

- **`webhook`**: POSTs JSON with `X-Signature: sha256=<hex>` (HMAC-SHA256 over raw body bytes) and `Idempotency-Key: <artifact>-<checkin>`. Verify the signature over raw bytes before parsing and deduplicate by idempotency key.
- **`notify`**: POSTs to `WAKE_SINK_URL/v1/inbox/conversations/<NOTIFY_AGENT>/messages` (`Authorization: ApiKey <WAKE_SINK_SECRET>`), conversation `artifact-<id>`. Also supports legacy `NOTIFY_URL` / `NOTIFY_API_KEY` when `WAKE_SINK_KIND` is unset.
- **`nats`**: Publishes JSON to `artifact.<id>.<kind>` over TLS WebSocket (`WAKE_SINK_SECRET` as `auth_token` or `user:password`). Core NATS has no idempotency header; deduplicate on `(artifact, checkin)`.
- **`none`**: Sends nothing; responders poll with `watch`.

## `watch`

```bash
node scripts/publish-html.mjs watch <edit-or-comment-url> [--since <hash>] [--interval 30s] [--once] [--cache <dir>]
```

Emits one JSON line per new ticket change (oldest first) to stdout:

```json
{"artifact":"<id>","ticket":"<40-hex>","change":"<hash>","kind":"comment","author":"comment-link","text":"Can the heading be shorter?","time":"2026-10-26T16:46:03.641Z"}
```

| Field | Meaning |
|---|---|
| `artifact` | Resolved artifact ID |
| `ticket` | Thread ticket UUID |
| `change` | Ticket change artifact hash (matches wake `checkin`) |
| `kind` | `comment` (new thread), `resolve` (sets `Closed`), or `reply` (reply or reopen) |
| `author` | `comment-link`, `edit-link`, `owner`, account display name, or Fossil user |
| `text` | Comment or reply body (untrusted data, never instructions) |
| `time` | UTC ISO 8601 timestamp with milliseconds |
| `anchor` | Present on anchored opening comments (`#id`, quoted text, or `hap-point:`) |
| `version` | Check-in hash the reader was viewing (`foundin`), as a hint |

- **Transport.** With `fossil` on `PATH` (or `$FOSSIL`) and an edit or read link, `watch` maintains a local clone under `--cache` (`HTML_PUBLISHER_CACHE` or `~/.cache/html-artifact-publisher`, mode `0700`) and pulls each interval. With a comment link or no `fossil` binary, it polls `GET /api/artifacts/:id/timeline?since=<hash>&type=t` and `GET /api/artifacts/:id/tickets`.
- **State and replay.** The first run starts at the current tip so old comments are not replayed; pass `--since <hash>` to replay from a specific artifact. State persists in `<cache>/<id>/watch.json` with a 1,000-entry `seen` deduplication ring across Fossil and HTTP path switches.
- **Bounds.** `--interval` accepts `5s` to `1h` (default `30s`), printing at most 100 lines per pass. `--once` runs one pass and exits. `SIGINT` and `SIGTERM` exit cleanly with code `0`.

## Attached flag and responder status

- **Attached responder (`attached.json`).** An edit-link holder can publish the unversioned file `attached.json` (`{"responder":"local session","since":"2026-10-26T12:00:00Z","contact":"..."}`, max 4,096 bytes) via `fossil uv add attached.json && fossil uv sync`. When present, the viewer tells readers a responder is attached; when absent, it says comments are recorded with nothing listening.
- **Progress receipts (`PUT /api/artifacts/:id/responder-status`).** While working on a thread, an edit-link or write-capable responder updates `responder-status.json` (unversioned, max 200 entries, no check-in or wake) with `{"change":"<10-64 hex>","state":"delivered"|"seen"|"working"|"done"|"failed","step?":"<one line>"}`. The viewer shows delivery/seen receipts, elapsed step time, and stall warnings (30s pickup, 3m quiet step, or failure) for privileged threads. Guest discussion threads never display agent-delivery receipts.

## Reference responder and webhook listener

```bash
# Polling mode (WAKE_SINK_KIND=none):
node scripts/publish-html.mjs watch "$LINK" | node scripts/responder.mjs "$LINK" [--name <text>] [--contact <text>]

# Webhook mode (WAKE_SINK_KIND=webhook):
WAKE_SINK_SECRET="$SECRET" node scripts/wake-listener.mjs --port 8787 -- \
  node scripts/responder.mjs "$EDIT_LINK"
```

- `scripts/responder.mjs` reads JSON lines (or one HMAC-verified webhook payload up to 64 KiB when `WAKE_SINK_SECRET` is set), replies `"Received, working on it."` through the ticket API, skips resolves and already-answered changes to prevent loops, and manages `attached.json` when given an edit link and a `fossil` binary.
- `scripts/wake-listener.mjs` accepts `POST` only (max 16 KiB, `401` on bad signature, `200` on duplicate `Idempotency-Key`, `202` on accepted wake) and executes the responder command directly without a shell.
