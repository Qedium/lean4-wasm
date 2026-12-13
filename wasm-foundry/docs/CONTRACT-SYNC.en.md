<h3><a href="CONTRACT-SYNC.md">简体中文</a> | English</h3>

**Read this when**: syncing a wasm32 / wasm64 artifact version into the main application repository, or reviewing the permissions and security boundary of an automated cross-repository PR.
**Single source of truth**: the runtime contracts are `../config/lean4-runtime.json` and `../config/lean4-wasm64-runtime.json`; the release flow is documented in [WASM64-SPIKE.en.md](WASM64-SPIKE.en.md).
**Maintenance boundary**: this document describes the idempotent manifest sync helper and optional automated sync mechanism without weakening the build or publish gates in `runtime-wasm32.yml` / `spike-wasm64.yml`.

# Cross-repository contract sync (tooling & design)

## Idempotent sync helper (`pnpm run sync:manifest`)

`wasm-foundry/scripts/sync-runtime-manifest.ts` idempotently merges a candidate runtime manifest into `wasm-foundry/config/*.json` or `Qedium/lean-init-ide/config/*.json`:

- **Preserves target-only `extensions` by default** (such as `mathlib-full` maintained by `publish-mathlib-r2.yml` in `lean-init-ide`), updates matching extension IDs in place, and appends new IDs in source order.
- **Cross-architecture guard**: verifies `arch` matches before merging so a `wasm32` manifest can never overwrite a `wasm64` manifest.
- **Idempotency & drift check**: supports `--dry-run` preview and `--check` drift detection (exits non-zero when target differs); unchanged targets are not rewritten.

Common commands (run inside `wasm-foundry/`):

```bash
# 1. Merge a published wasm64 manifest into this repo (preserving existing extensions)
pnpm run sync:manifest -- \
  --source /path/to/wasm64-runtime-manifest.json \
  --target config/lean4-wasm64-runtime.json

# 2. Sync to lean-init-ide while preserving its mathlib-full entry
pnpm run sync:manifest -- \
  --source config/lean4-wasm64-runtime.json \
  --target ../../lean-init-ide/config/lean4-wasm64-runtime.json

# 3. Sync the wasm32 manifest to lean-init-ide (omitting repo-local runner-worker.js)
pnpm run sync:manifest -- \
  --source config/lean4-runtime.json \
  --target ../../lean-init-ide/config/lean4-runtime.json \
  --exclude-local-assets
```

## Goal

After the five-layer consistency gate passes and artifacts are published to R2 / ModelScope / Releases, sync the two
runtime manifests under `config/` into `Qedium/lean-init-ide` through a pull request for review.
**Never auto-merge and never bypass the main repository's gates.**

## Non-goals

- Do not inline cross-repository logic into the existing publish jobs; a target-repository permission or API hiccup
  must not turn the release pipeline red.
- Do not change the main repository's `cacheKey` policy, R2 gateway or asset chunking.
- Never let runs from fork pull requests reach the cross-repository token.

## Triggers

1. **Manual**: a separate `contract-sync.yml` with `workflow_dispatch` inputs `manifest` (wasm32 / wasm64 / both) and
   `dry_run` (default `true`).
2. **Optional after publish**: triggered manually once artifacts are confirmed. If automation is needed later, a
   `workflow_run` listener for successful `Runtime · Lean wasm32` / `Runtime · Lean wasm64 gate` runs is acceptable,
   but it must remain a separate workflow.

## Permissions and credentials (least privilege)

| Item | Recommended |
| --- | --- |
| Credential | GitHub App (preferred) or a fine-grained PAT |
| Scope | `Qedium/lean-init-ide` only |
| Permissions | `Contents: Read and write`, `Pull requests: Read and write` |
| Secret | Actions secret `CONTRACT_SYNC_TOKEN` in this repository |
| Forbidden | Organization admin, `workflows` write, exposing the secret to fork PRs, running untrusted code via `pull_request_target` |

The workflow itself keeps `permissions: contents: read` and injects `CONTRACT_SYNC_TOKEN` only in the step that calls
the target repository API.

## Flow

1. Read `wasm-foundry/config/*.json` and verify `cacheKey`, `baseUrl` and the asset manifest agree.
2. Read the same files in the target repository through the GitHub Contents API and merge idempotently via `sync:manifest`; exit without an empty commit when
   the content is identical.
3. Create a `bot/contract-<manifest>-<cacheKey>` branch in the target repository and update only the manifest files.
4. Open a PR against `main` with a fixed title template, linking this repository's publish run, five-layer gate result
   and the `cacheKey` change.
5. Main-repository maintainers review, run CI and merge normally; the sync side never auto-merges or force-pushes.

## Guardrails

- `dry_run` defaults to on and prints the planned diff first.
- No branch is created when the target file content is unchanged.
- Only the two `config/*.json` files are allowlisted.
- Failures exit non-zero; `continue-on-error` is forbidden.
