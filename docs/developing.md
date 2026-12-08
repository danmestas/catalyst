# Developing Catalyst

Local workflow, Fossil WebAssembly engine build rules, test suites, and Zeitforge CI.

## Local setup

```bash
cp .dev.vars.example .dev.vars     # set BEARER_TOKEN and OWNER_EMAIL
npm ci                             # installs pinned Binaryen 132 (wasm-opt)
npm run types                      # generate worker-configuration.d.ts
npm run build:wasm                 # fossil/ -> src/fossil.wasm (~0.75 MB gzipped)
npm run dev                        # http://localhost:8787
```

## Building the Fossil engine

`npm run build:wasm` runs `fossil/build.sh` to compile `fossil/` with TinyGo into `src/fossil.wasm` and copy TinyGo's `wasm_exec.js`. A valid build prints about **1,800,000 bytes raw, 754,000 bytes gzipped** and is identical on macOS and Linux:

1. **Run `npm ci` first.** `package.json` pins Binaryen 132 (`wasm-opt`). `fossil/build.sh` points TinyGo at `node_modules/.bin/wasm-opt` (`WASMOPT`) and runs a final `-Oz` pass. Do not install or use another `wasm-opt` from Homebrew or apt.
2. **Use TinyGo 0.43.0 exactly.** `fossil/build.sh` checks the version and stops on any other release.
3. **Use the Go version in `fossil/go.mod` (1.27.3).** TinyGo uses that Go tree's standard library, and `fossil/goroot.patch` targets it. Match both `GOROOT` and `PATH` if multiple Go toolchains are installed.
4. **Scheduler-free reactor build.** `fossil/build.sh` copies `GOROOT` once per Go version into `$TMPDIR` and applies `fossil/goroot.patch` so the engine compiles with `-scheduler=none -buildmode=c-shared -panic-unwind=explicit` and `-tags libfossil_nohttp`. Removing TinyGo's asyncify scheduler makes the engine ~40% smaller and ~3x faster while preserving `recover` for error replies.

The build and `scripts/deploy.sh` both fail above `FOSSIL_WASM_MAX_GZIP` (default `800000` bytes gzipped). Investigate size regressions before raising the budget; only raise it in the same commit as a change that requires it.

`GO_COMPILER=go sh fossil/build.sh` produces a larger standard-Go build (~2.4 MB gzipped) for debugging only. Never deploy it.

## Test suites

Tests are organized by feedback speed:

| Command | Runs | Notes |
|---|---|---|
| `npm run typecheck` | `tsc --noEmit` | Type-checks `src/` against `worker-configuration.d.ts` |
| `npm run test:go` | `cd fossil && go vet ./... && go test ./...` | Go driver, limits, and attachment unit tests |
| `npm run test:unit` | `test/unit/*.test.mjs` (concurrency 4) | Fast pure unit tests + WASM memory/ticket checks (~2 seconds) |
| `npm run test:e2e` | `test/e2e/*.test.mjs` (concurrency 2) | Local `wrangler dev` integration tests + native `fossil/cmd/fsclient` sync tests |
| `npm test` | `scripts/run-tests.mjs` | Runs `test:unit`, then `test:e2e` (`TEST_E2E_CONCURRENCY` overrides concurrency) |
| `npm run test:browser` | 5 core Chrome/PDF regression suites in `test/browser/` | Requires `agent-browser`, Chrome, and `poppler-utils` (`pdftoppm`) |

Additional targeted browser QA scripts live in `test/browser/` (such as `signin-browser.mjs`, `sharing-browser.mjs`, `share-previews-browser.mjs`, `viewer-browser.mjs`, and `library-browser.mjs`). All local tests run against isolated temporary Wrangler state and `TEST_MAIL_TRANSPORT=loopback`, never touching production data or sending real email.

`test/unit/memory.test.mjs` runs `src/fossil.wasm` in a subprocess capped at 128 MiB linear memory and asserts a 48 MiB high-water budget across multi-file writes, incompressible assets, partial-write recovery, and alternating repositories.

## Zeitforge CI and deploy

- **`ci/test.yml`** runs on every non-`trunk` check-in and landing: `npm ci`, `types`, `typecheck`, `test:go`, `build:wasm`, `npm test`, and `npm run test:browser`.
- **`ci/deploy.yml`** runs on pushes to `trunk`: executes the full check suite, then runs the `deploy` job in the `production` environment (`branches: [trunk]`) with `DOPPLER_TOKEN`, invoking `doppler run -- sh scripts/deploy.sh` and checking `/healthz` on both `APP_ORIGIN` and `PUBLIC_ORIGIN`.
- The runner on `hetzner-big-eu` (`quarry-runner-catalyst.service`, job user `qcat1`) caches npm, Go, and TinyGo artifacts under `/home/qcat1/.cache`.

### Deploying by hand

Prefer landing to `trunk` so CI builds and deploys the tested artifact. To deploy manually with Doppler secrets (`html-artifact-publisher/prd`):

```bash
npm run build:wasm && npm run deploy:prod
```

`scripts/deploy.sh` verifies required origins and emails, refuses `TEST_MAIL_TRANSPORT`, checks the WASM size budget, ensures the `html-artifact-publisher-blobs` R2 bucket and `expire-tmp` lifecycle rule exist, deploys `wrangler.public.jsonc` (`artifact-pages`) first, and deploys the main Worker with `--secrets-file`.
