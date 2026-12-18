<h3><a href="MATHLIB-PUBLISH.md">简体中文</a> | English</h3>

# Mathlib Extension Publishing Runbook (R2 & ModelScope)

This runbook explains how to idempotently publish built `mathlib-full` / `mathlib-core-tactics` GitHub Actions artifacts to **Cloudflare R2** and the **ModelScope (`HQZMSu/lean4-assets`)** China mirror, then sync the manifest snippet into `Qedium/lean-init-ide`. It applies to both human maintainers and AI agents.

> **Workflow**: [`.github/workflows/publish-mathlib-r2.yml`](../../.github/workflows/publish-mathlib-r2.yml) (display name: **`Runtime · Publish Mathlib (R2 & ModelScope)`**)  
> **Idempotent publisher**: [`scripts/ci/publish-mathlib-r2.ts`](../scripts/ci/publish-mathlib-r2.ts)

---

## 1. Prerequisites

1. A successful upstream pack run whose artifact has not expired:
   - Full on-demand Mathlib (10,035 modules, including `ondemand/mathlib-ondemand-index.json.zst`): built by `mathlib-full pack`, artifact name `mathlib-full`;
   - Core tactics pack: built by `mathlib-core-tactics`, artifact name `mathlib-core-tactics`.
2. Required repository secrets configured:
   - **Cloudflare R2**: `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (optional `R2_BUCKET`, defaults to `lean4-ide-releases`);
   - **ModelScope mirror**: `MODELSCOPE_TOKEN` (pushes flat immutable keys under `HQZMSu/lean4-assets` at `wasm-lean4/<version>-<cacheKey>/<asset.name>`, matching `lean-init-ide`'s `assetSources()` layout; `exp/*` routes to the `HQZMSu/lean4-assets-staging` `staging` branch with the `wasm-lean4-staging/<branch-slug>/<version>-<cacheKey>/` prefix).

---

## 2. Scenario A: Local `gh` CLI available (Maintainers & AI Agents)

**Mandatory rule for AI Agents**: Before triggering any real publish, **ask the user for explicit confirmation** of `run_id`, `artifact_name`, and `publish_target` (`both` / `r2` / `modelscope`). Only run `gh workflow run` after explicit approval.

1. **(Optional) Dry run (verify SHA-256 & generate manifest snippet only)**:
   ```bash
   gh workflow run publish-mathlib-r2.yml \
     --repo Qedium/lean4-wasm \
     --ref main \
     -f run_id=<RUN_ID> \
     -f artifact_name=mathlib-full \
     -f mode=on-demand \
     -f publish_target=both \
     -f dry_run=true
   ```
2. **Publish to both R2 and ModelScope**:
   ```bash
   gh workflow run publish-mathlib-r2.yml \
     --repo Qedium/lean4-wasm \
     --ref main \
     -f run_id=<RUN_ID> \
     -f artifact_name=mathlib-full \
     -f mode=on-demand \
     -f publish_target=both \
     -f dry_run=false
   ```
   > To upload only one destination, set `publish_target` to `r2` or `modelscope`. Both paths are idempotent and skip already-present files with matching SHA-256.
3. **Monitor progress and download the generated manifest snippet**:
   ```bash
   gh run list --repo Qedium/lean4-wasm --workflow publish-mathlib-r2.yml --limit 3
   gh run download <PUBLISH_RUN_ID> --repo Qedium/lean4-wasm -n mathlib-full-manifest-snippet
   ```

---

## 3. Scenario B: No local `gh` CLI (GitHub Actions Web UI)

1. Open the **Actions** tab in `Qedium/lean4-wasm` and select **`Runtime · Publish Mathlib (R2 & ModelScope)`** in the left sidebar.
2. Click **Run workflow** on the right and fill in:
   - **Use workflow from**: `Branch: main`
   - **run_id**: source pack Run ID (found at the end of `/actions/runs/<RUN_ID>` on the `mathlib-full pack` / `mathlib-core-tactics` run)
   - **artifact_name**: `mathlib-full` or `mathlib-core-tactics`
   - **mode**: `on-demand` for `mathlib-full`; `eager` for fixed subsets
   - **publish_target**: `both` (R2 + ModelScope), or `r2` / `modelscope` individually
   - **dry_run**: keep unchecked (`false`) for real publishing
3. Click the green **Run workflow** button.
4. **If `production-assets` environment protection is enabled**:
   - Open the newly created run page and locate the yellow **`Waiting for review`** banner for **`production-assets`**.
   - Click **Review deployments** → check **`production-assets`** → verify `run_id` and target → click **Approve and deploy**.
5. Once the run completes, scroll to the **Artifacts** section at the bottom and download **`mathlib-full-manifest-snippet`** (`extension-manifest-snippet.json`).

---

## 4. Post-publish frontend manifest sync

Merge `extension-manifest-snippet.json` into the `extensions` array of `config/lean4-wasm64-runtime.json` in `Qedium/lean-init-ide`, then follow [CONTRACT-SYNC.en.md](CONTRACT-SYNC.en.md) to verify `pnpm run verify:manifest` and `pnpm run e2e:mathlib`.
