import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectLakeLibs } from './collect-lake-libs.ts';

describe('collectLakeLibs', () => {
  it('合并 base olean 与 mathlib/packages 下的 .lake/build/lib/lean', () => {
    const root = mkdtempSync(join(tmpdir(), 'collect-lake-'));
    const base = join(root, 'olean32');
    const lake = join(root, 'mathlib4');
    const out = join(root, 'out');
    mkdirSync(join(base, 'Init'), { recursive: true });
    writeFileSync(join(base, 'Init', 'Prelude.olean'), 'init');

    mkdirSync(join(lake, '.lake', 'build', 'lib', 'lean', 'Mathlib', 'Tactic'), {
      recursive: true,
    });
    writeFileSync(
      join(lake, '.lake', 'build', 'lib', 'lean', 'Mathlib', 'Tactic', 'Spread.olean'),
      'spread',
    );
    writeFileSync(
      join(lake, '.lake', 'build', 'lib', 'lean', 'Mathlib', 'Tactic', 'Spread.ir'),
      'spread-ir',
    );
    writeFileSync(
      join(lake, '.lake', 'build', 'lib', 'lean', 'Mathlib', 'Tactic', 'ignore.txt'),
      'nope',
    );

    mkdirSync(
      join(lake, '.lake', 'packages', 'batteries', '.lake', 'build', 'lib', 'lean', 'Batteries'),
      { recursive: true },
    );
    writeFileSync(
      join(
        lake,
        '.lake',
        'packages',
        'batteries',
        '.lake',
        'build',
        'lib',
        'lean',
        'Batteries',
        'Data.olean.server',
      ),
      'bat',
    );

    const logs: string[] = [];
    const result = collectLakeLibs(base, lake, out, (m) => logs.push(m));
    expect(result).toEqual({ packageLibDirs: 2, copiedFiles: 3 });
    expect(readFileSync(join(out, 'Init', 'Prelude.olean'), 'utf8')).toBe('init');
    expect(readFileSync(join(out, 'Mathlib', 'Tactic', 'Spread.olean'), 'utf8')).toBe('spread');
    expect(readFileSync(join(out, 'Mathlib', 'Tactic', 'Spread.ir'), 'utf8')).toBe('spread-ir');
    expect(readFileSync(join(out, 'Batteries', 'Data.olean.server'), 'utf8')).toBe('bat');
    expect(existsSync(join(out, 'Mathlib', 'Tactic', 'ignore.txt'))).toBe(false);
    expect(logs).toHaveLength(2);
  });

  it('outDir 通过相对路径、尾斜杠、点段或符号链接指向 baseDir 时跳过自拷贝', () => {
    const root = mkdtempSync(join(tmpdir(), 'collect-lake-self-'));
    const base = join(root, 'olean32');
    const lake = join(root, 'mathlib4');
    const aliasLink = join(root, 'olean32-link');
    mkdirSync(join(base, 'Init'), { recursive: true });
    writeFileSync(join(base, 'Init', 'Prelude.olean'), 'init');
    mkdirSync(join(lake, '.lake', 'build', 'lib', 'lean', 'Mathlib'), { recursive: true });
    writeFileSync(join(lake, '.lake', 'build', 'lib', 'lean', 'Mathlib', 'Core.olean'), 'core');
    symlinkSync(base, aliasLink);

    const aliases = [`${base}/`, join(base, '.'), relative(process.cwd(), base), aliasLink];
    for (const outAlias of aliases) {
      const result = collectLakeLibs(base, lake, outAlias, () => {});
      expect(result).toEqual({ packageLibDirs: 1, copiedFiles: 1 });
      expect(readFileSync(join(base, 'Init', 'Prelude.olean'), 'utf8')).toBe('init');
      expect(readFileSync(join(base, 'Mathlib', 'Core.olean'), 'utf8')).toBe('core');
    }
  });
});
