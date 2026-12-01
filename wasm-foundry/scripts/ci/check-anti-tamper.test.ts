import { describe, expect, it } from 'vitest';
import { evaluateAntiTamper, isProtectedGatePath } from './check-anti-tamper.ts';

describe('lean4-wasm 防篡改门禁（Anti-Tamper）', () => {
  it('识别所有受保护 CI/Sanitizer/ABI/脚本与 Trae 监工路径', () => {
    expect(isProtectedGatePath('.github/workflows/native-consistency-gate.yml')).toBe(true);
    expect(isProtectedGatePath('.trae/hooks.json')).toBe(true);
    expect(isProtectedGatePath('AGENTS.md')).toBe(true);
    expect(isProtectedGatePath('wasm-foundry/scripts/ci/run-cpp-sanitizer-gate.ts')).toBe(true);
    expect(isProtectedGatePath('./wasm-foundry/scripts/lib/divergences.ts')).toBe(true);

    expect(isProtectedGatePath('src/library/ir_interpreter.cpp')).toBe(false);
    expect(isProtectedGatePath('wasm-foundry/scripts/lib/cpp-memory-corpus.ts')).toBe(false);
  });

  it('未授权修改受保护文件时红灯阻断，带 allow-gate-edit 时放行', () => {
    const blocked = evaluateAntiTamper({
      changedPaths: [
        'src/library/ir_interpreter.cpp',
        'wasm-foundry/scripts/ci/run-cpp-sanitizer-gate.ts',
      ],
      labels: [],
      eventName: 'pull_request',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toContain('allow-gate-edit');

    const bypassed = evaluateAntiTamper({
      changedPaths: ['.github/workflows/native-consistency-gate.yml'],
      labels: ['allow-gate-edit'],
      eventName: 'pull_request',
    });
    expect(bypassed.ok).toBe(true);
    expect(bypassed.bypassed).toBe(true);
  });
});
