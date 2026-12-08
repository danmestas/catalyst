# Security

Catalyst isolates published HTML pages inside opaque-origin sandboxed iframes with per-response CSP nonces, keeps capability tokens in URL fragments, hashes all stored tokens and credentials with SHA-256, and serves public snapshots from a separate static origin (`artifact-pages`) with no app secrets or Durable Object bindings. Full security boundaries and known non-goals are documented in [docs/architecture.md](docs/architecture.md#safety-model).

## Report a vulnerability privately

Contact the repository owner, `dmestas`, privately through [zeitforge.app](https://zeitforge.app). Do not open a public ticket or post exploit details on a landing. Include the affected check-in, reproduction steps with synthetic data, expected behavior, and observed behavior. Omit real capability links, session cookies, API credentials, and private artifact content.

## Scope

- **In scope:** the Cloudflare Worker (`src/`), Repo and Registry Durable Objects, `go-libfossil` WASM engine (`fossil/`), viewer and clean sandbox boundaries (`public/`), public snapshot exporter and `artifact-pages` Worker, short-link redirection (`/s/`), invite-only accounts and personal API credentials, and the CLI (`scripts/publish-html.mjs`).
- **Out of scope:** attacks against live third-party instances or other people's data, and documented trust boundaries in [docs/architecture.md](docs/architecture.md#safety-model) (for example, artifacts stored unencrypted inside the operator's Cloudflare account, or already-downloaded copies).
