import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const foundryRoot = resolve(import.meta.dirname, '../..');
const repoRoot = resolve(foundryRoot, '..');

const read = (relativePath: string): string =>
  readFileSync(resolve(repoRoot, relativePath), 'utf8');

const PRODUCTION_WORKFLOWS = [
  '.github/workflows/spike-wasm64.yml',
  '.github/workflows/runtime-wasm32.yml',
  '.github/workflows/publish-mathlib-r2.yml',
  '.github/workflows/modelscope.yml',
] as const;

describe('生产发布 workflow 分支与环境硬门禁契约', () => {
  it.each(PRODUCTION_WORKFLOWS)('%s 同时要求 refs/heads/main 生产与 exp/* staging 路由', (file) => {
    const content = read(file);
    expect(content).toContain("github.ref == 'refs/heads/main'");
    expect(content).toContain("startsWith(github.ref, 'refs/heads/exp/')");
    expect(content).toContain('production-assets');
    expect(content).toContain('staging-assets');
    expect(content).toContain('refs/heads/exp/*');
    expect(content).toContain('RELEASE_CHANNEL=production');
    expect(content).toContain('RELEASE_CHANNEL=staging');
  });

  it.each(PRODUCTION_WORKFLOWS)('%s 为 ModelScope 显式路由 staging 仓库/前缀', (file) => {
    const content = read(file);
    expect(content).toMatch(/MODELSCOPE_REPO:.*HQZMSu\/lean4-assets-staging/s);
    expect(content).toContain('MODELSCOPE_STAGING_REPO');
  });

  it('R2 生产发布 workflow 显式提供独立 staging 桶/前缀', () => {
    for (const file of [
      '.github/workflows/spike-wasm64.yml',
      '.github/workflows/runtime-wasm32.yml',
      '.github/workflows/publish-mathlib-r2.yml',
    ]) {
      const content = read(file);
      expect(content, file).toContain('R2_BUCKET_STAGING');
      expect(content, file).toContain('lean4-ide-releases-staging');
    }
  });

  it('modelscope.yml 通过 env 传递 workflow inputs，避免在 run 中直接插值', () => {
    const content = read('.github/workflows/modelscope.yml');
    const uploadStep = content.slice(content.indexOf("name: '上传到 ModelScope'"));
    expect(uploadStep).toContain('INPUT_PRUNE: ${{ inputs.prune }}');
    expect(uploadStep).toContain('INPUT_VERIFY_ONLY: ${{ inputs.verify_only }}');
    expect(uploadStep).toContain('"$INPUT_PRUNE"');
    expect(uploadStep).toContain('"$INPUT_VERIFY_ONLY"');
    const runBlock = uploadStep.slice(uploadStep.indexOf('run: |'));
    expect(runBlock).not.toContain('${{ inputs.');
  });

  it('cleanup-stale-slots.yml 强制 refs/heads/main、production-assets 与 dry_run 默认 true', () => {
    const content = read('.github/workflows/cleanup-stale-slots.yml');
    expect(content).toContain("if: github.ref == 'refs/heads/main'");
    expect(content).toContain('environment: production-assets');
    expect(content).toContain('contents: read');
    expect(content).toContain('timeout-minutes: 30');
    expect(content).toMatch(/dry_run:[\s\S]*?default:\s*true/);
    expect(content).toContain('scripts/ci/cleanup-stale-slots.ts');
  });

  it('ci.yml 仅在 PR 修改运行时清单时触发 live HEAD 校验门禁', () => {
    const content = read('.github/workflows/ci.yml');
    expect(content).toContain('wasm-foundry/config/lean4-runtime.json');
    expect(content).toContain('wasm-foundry/config/lean4-wasm64-runtime.json');
    expect(content).toContain('scripts/ci/verify-live-manifest.ts');
  });

  it('PR 标签/正文治理门禁独立于 ci.yml，避免并发打标取消 required check', () => {
    const ci = read('.github/workflows/ci.yml');
    const ciPrTypes = /pull_request:\s*\r?\n\s*types:\s*\[([^\]]+)\]/.exec(ci)?.[1] ?? '';
    expect(ciPrTypes).not.toContain('labeled');
    expect(ciPrTypes).not.toContain('unlabeled');
    expect(ciPrTypes).not.toContain('edited');

    const gov = read('.github/workflows/pr-governance.yml');
    expect(gov).toContain('Qedium/.github/.github/actions/pr-governance@');
    expect(gov).toContain("check-anti-tamper: 'true'");
    expect(gov).toContain("check-pr-body: 'true'");
    expect(gov).toContain('anti-tamper-protected-paths:');
    expect(gov).toContain('labeled');
    expect(gov).toContain('edited');
    expect(gov).toContain('fetch-depth: 1');
    expect(gov).toContain('contents: read');
  });
});

describe('发布脚本不可变路径与防覆盖契约', () => {
  it('upload-assets.ts 使用不可变前缀、条件写入与存在性冲突拒绝', () => {
    const content = read('wasm-foundry/scripts/upload-assets.ts');
    expect(content).toContain('resolveReleaseRoute');
    expect(content).toContain('immutableReleasePrefix');
    expect(content).toContain('resolveImmutableAssetKey');
    expect(content).toContain('orderAssetsPointerLast');
    expect(content).toContain('classifyExistingObject');
    expect(content).toContain("'--if-none-match'");
    expect(content).toContain("'*'");
    expect(content).toContain('拒绝原地覆盖不可变对象');
    expect(content).toContain("...(local ? ['--force'] : [])");
  });

  it('upload-modelscope.ts 校验不可变文件、指针最后写入并限制 prune 回滚窗口', () => {
    const content = read('wasm-foundry/scripts/upload-modelscope.ts');
    expect(content).toContain('resolveReleaseRoute');
    expect(content).toContain('immutableReleasePrefix');
    expect(content).toContain('orderAssetsPointerLast');
    expect(content).toContain('classifyExistingReleaseFile');
    expect(content).toContain('selectPrunableReleaseDirs');
    expect(content).toContain('拒绝原地覆盖不可变对象');
    expect(content).toContain('始终保留当前版本与至少 1 个历史版本');
  });

  it('publish-mathlib-r2.ts 生成不可变路径并使用 If-None-Match', () => {
    const content = read('wasm-foundry/scripts/ci/publish-mathlib-r2.ts');
    expect(content).toContain('resolveReleaseRoute');
    expect(content).toContain('immutableReleasePrefix');
    expect(content).toContain('resolveImmutableAssetKey');
    expect(content).toContain('classifyExistingObject');
    expect(content).toContain("'--if-none-match'");
    expect(content).toContain('拒绝原地覆盖不可变对象');
  });

  it('wasm64 shell 发布脚本带分支门禁、不可变前缀与 If-None-Match', () => {
    const r2 = read('wasm-foundry/scripts/ci/wasm64-publish-r2.sh');
    expect(r2).toContain('resolveReleaseRoute');
    expect(r2).toContain('resolveImmutableAssetKey');
    expect(r2).toContain('classifyExistingObject');
    expect(r2).toContain('isPreconditionFailed');
    expect(r2).toContain('"--if-none-match"');
    expect(r2).toContain('orderAssetsPointerLast');

    const ms = read('wasm-foundry/scripts/ci/wasm64-publish-modelscope.sh');
    expect(ms).toContain('resolveReleaseRoute');
    expect(ms).toContain('resolveImmutableAssetKey');
    expect(ms).toContain('classifyExistingReleaseFile');
    expect(ms).toContain('orderAssetsPointerLast');
    expect(ms).toContain('DEFAULT_STAGING_MODELSCOPE_REPO');
    expect(ms).toContain('refs/heads/${branch}');
  });

  it('wasm64-publish-manifest.sh 按路由改写为不可变前缀', () => {
    const content = read('wasm-foundry/scripts/ci/wasm64-publish-manifest.sh');
    expect(content).toContain('applyImmutableManifestKeys');
    expect(content).toContain('immutableReleasePrefix');
    expect(content).toContain('resolveReleaseRoute');
  });

  it('wasm64-publish-r2.sh 使用有界 S3 404 判断且两个发布脚本均传递 extension.id', () => {
    const r2 = read('wasm-foundry/scripts/ci/wasm64-publish-r2.sh');
    const ms = read('wasm-foundry/scripts/ci/wasm64-publish-modelscope.sh');
    expect(r2).not.toMatch(/\/404\|NoSuchKey\|Not Found\/i/);
    expect(r2).toContain('isS3NotFoundError');
    expect(r2).toMatch(/resolveImmutableAssetKey\(\{[\s\S]*?id:\s*extension\.id[\s\S]*?\}\)/);
    expect(ms).toMatch(/resolveImmutableAssetKey\(\{[\s\S]*?id:\s*extension\.id[\s\S]*?\}\)/);
  });
});
