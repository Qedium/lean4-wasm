import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isMainModule } from './entry.ts';

describe('isMainModule', () => {
  it('returns false when argv1 is undefined', () => {
    expect(isMainModule(import.meta.url, undefined)).toBe(false);
  });

  it('returns true when argv1 resolves to the same file URL as importMetaUrl', () => {
    const selfPath = fileURLToPath(import.meta.url);
    expect(isMainModule(import.meta.url, selfPath)).toBe(true);
  });

  it('returns false when argv1 points to a different module path', () => {
    const otherPath = resolve('wasm-foundry/scripts/lib/cli.ts');
    expect(isMainModule(import.meta.url, otherPath)).toBe(false);
  });

  it('handles paths containing spaces and special characters consistently', () => {
    const specialPath = join(resolve('.'), 'dir with spaces', 'probe #1.ts');
    const expectedUrl = pathToFileURL(specialPath).href;

    expect(isMainModule(expectedUrl, specialPath)).toBe(true);
    expect(isMainModule(expectedUrl, join(resolve('.'), 'dir with spaces', 'other.ts'))).toBe(
      false,
    );
  });

  it('matches relative argv1 paths against the current working directory', () => {
    const relPath = join('scripts', 'lib', 'entry.ts');
    const expectedUrl = pathToFileURL(resolve(relPath)).href;

    expect(isMainModule(expectedUrl, relPath)).toBe(true);
  });
});
