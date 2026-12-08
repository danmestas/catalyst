# Changelog

## Unreleased

- Renamed the project from `html-artifact-publisher` to **Catalyst** and moved canonical hosting to [zeitforge.app/r/craft-design-group/catalyst](https://zeitforge.app/r/craft-design-group/catalyst) with outbound Fossil and GitHub mirrors.
- Added optional revocable 12-character base62 short links (`/s/<code>`) for Read and Clean links, with immediate invalidation on revoke, clean-link rotation, delete, or expiration.
- Added a client-side unified version diff view to the History inspector (`public/diff.js`, `public/viewer/history.js`) supporting per-version comparisons, arbitrary version pairs, and binary R2 blob size deltas.
- Added authorized collection sibling navigation in the viewer sidebar (`#collectionBlock`) backed by `GET /api/library?collection=...`, without leaking private titles to capability-link-only readers.
- Fixed relative multi-page HTML links inside bundles with `?page=<path>` navigation across both `/v/` and `/c/`, preserving capability tokens, check-in versions, `#hash` anchors, and browser history.
- Clarified personal API credential update refusals in `scripts/publish-html.mjs` (`read_only_credential`, invalid/revoked credentials, read-only grants, named-editor renames, missing artifacts) and surfaced explicit edit authority (`Owner`, `Instance owner`, `Named editor`, `Edit link`) in the viewer Title and Share UI.
- Extracted shared `public/sandbox-doc.js` and decomposed `src/index.ts`, `public/library.js`, and `public/viewer.js` into focused ES/TypeScript modules under `src/routes/`, `public/library/`, and `public/viewer/`.
- Split `test/` into `unit/`, `e2e/`, and `browser/` with a parallel test runner (`scripts/run-tests.mjs`) and reorganized documentation into 10 topic guides under `docs/`.
