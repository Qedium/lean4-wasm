<h3>简体中文 | <a href="MATHLIB-PUBLISH.en.md">English</a></h3>

# Mathlib 扩展包发布操作指南（R2 & 魔搭镜像）

本指南说明如何把已构建完成的 `mathlib-full` / `mathlib-core-tactics` GitHub Actions Artifact 幂等发布到 **Cloudflare R2** 与 **魔搭（ModelScope，`HQZMSu/lean4-assets`）**，并同步清单元数据至 `Qedium/lean-init-ide`。适用于仓库维护者与 AI Agent。

> **对应工作流**：[`.github/workflows/publish-mathlib-r2.yml`](../../.github/workflows/publish-mathlib-r2.yml)（显示名：**`Runtime · Publish Mathlib (R2 & ModelScope)`**）  
> **幂等发布脚本**：[`scripts/ci/publish-mathlib-r2.ts`](../scripts/ci/publish-mathlib-r2.ts)

---

## 1. 前置条件

1. 已有一个成功的源构建 Run（Artifact 仍在保留期内）：
   - 全量按需 Mathlib（10,035 模块，含 `ondemand/mathlib-ondemand-index.json.zst`）：由 `mathlib-full pack` 产出，Artifact 名 `mathlib-full`；
   - 核心战术子集：由 `mathlib-core-tactics` 产出，Artifact 名 `mathlib-core-tactics`。
2. 仓库已配置相应 Secrets：
   - **R2**：`R2_ENDPOINT`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`（可选 `R2_BUCKET`，默认 `lean4-ide-releases`）；
   - **魔搭镜像**：`MODELSCOPE_TOKEN`（推送到 `HQZMSu/lean4-assets` 的不可变扁平目录 `wasm-lean4/<version>-<cacheKey>/<asset.name>`，与 `lean-init-ide` 前端 `assetSources()` 对齐；`exp/*` 路由至 `HQZMSu/lean4-assets-staging` 的 `staging` 分支与 `wasm-lean4-staging/<branch-slug>/<version>-<cacheKey>/` 前缀）。

---

## 2. 场景 A：本地具备 `gh` CLI（维护者 / AI Agent）

**AI Agent 强制规范**：在触发任何真实发布前，**必须先向用户明确确认**目标 `run_id`、`artifact_name` 与发布目标（`both` / `r2` / `modelscope`）；获得用户明确同意后再执行命令（切勿擅自静默发版）。

1. **（可选）先跑一次只校验不上传的演练**：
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
2. **正式同步发布到 R2 + 魔搭镜像**：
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
   > 仅补传单端时，把 `publish_target` 改为 `r2` 或 `modelscope` 即可（两端均幂等，重复触发会自动跳过已上传且 SHA-256 一致的文件）。
3. **追踪状态并下载清单片段**：
   ```bash
   gh run list --repo Qedium/lean4-wasm --workflow publish-mathlib-r2.yml --limit 3
   gh run download <PUBLISH_RUN_ID> --repo Qedium/lean4-wasm -n mathlib-full-manifest-snippet
   ```

---

## 3. 场景 B：本地没有 `gh` CLI（GitHub 网页端手动操作）

1. 打开 `Qedium/lean4-wasm` 仓库的 **Actions** 标签页，在左侧工作流列表中选择 **`Runtime · Publish Mathlib (R2 & ModelScope)`**。
2. 点击右侧的 **Run workflow** 下拉按钮，填写表单：
   - **Use workflow from**：`Branch: main`
   - **run_id**：源构建 Run ID（可在 `mathlib-full pack` / `mathlib-core-tactics` 历史 Run 的 URL 末尾 `/actions/runs/<RUN_ID>` 找到）
   - **artifact_name**：选择 `mathlib-full` 或 `mathlib-core-tactics`
   - **mode**：`mathlib-full` 选 `on-demand`；固定子集选 `eager`
   - **publish_target**：选择 `both`（同时发 R2 和魔搭），或按需单选 `r2` / `modelscope`
   - **dry_run**：正式发布保持取消勾选（`false`）
3. 点击绿色 **Run workflow** 按钮提交。
4. **若仓库启用了 `production-assets` 环境保护审批**：
   - 进入新启动的 Run 详情页，页面顶部会出现黄色提示条 **`Waiting for review` / `production-assets`**：
   - 点击 **Review deployments** → 勾选 **`production-assets`** → 确认本次 `run_id` 与目标无误后点击 **Approve and deploy** 放行上传。
5. 等待运行完成（变绿）后，拉到 Run 页面底部的 **Artifacts** 区域，下载 **`mathlib-full-manifest-snippet`**（内含 `extension-manifest-snippet.json`）。

---

## 4. 发布后同步至前端清单

将下载到的 `extension-manifest-snippet.json` 合入 `Qedium/lean-init-ide` 的 `config/lean4-wasm64-runtime.json` 的 `extensions` 数组，并按 [CONTRACT-SYNC.md](CONTRACT-SYNC.md) 执行清单与 E2E 门禁验收（`pnpm run verify:manifest`、`pnpm run e2e:mathlib`）。
