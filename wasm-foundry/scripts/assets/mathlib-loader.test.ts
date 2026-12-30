import { describe, expect, it } from 'vitest';
import { planModules } from './mathlib-loader.mjs';

describe('planModules', () => {
  const sampleIndex = {
    schema: 1 as const,
    modules: {
      'Mathlib.Init': { chunk: 'chunk-0', imports: [], bytes: 100, depth: 0 },
      'Mathlib.Tactic.Ring': {
        chunk: 'chunk-2',
        imports: ['Mathlib.Init'],
        bytes: 200,
        depth: 1,
      },
    },
    chunks: [
      { id: 'chunk-0', modules: ['Mathlib.Init'], bytes: 100, dependsOn: [] },
      { id: 'chunk-2', modules: ['Mathlib.Tactic.Ring'], bytes: 200, dependsOn: ['chunk-0'] },
    ],
  };

  it('resolves transitive module dependencies and sorts chunks in load order', () => {
    const plan = planModules(sampleIndex, ['Mathlib.Tactic.Ring']);
    expect(plan).toEqual({
      modules: ['Mathlib.Init', 'Mathlib.Tactic.Ring'],
      chunkIds: ['chunk-0', 'chunk-2'],
      missing: [],
    });
  });

  it('treats Object.prototype property names as missing instead of throwing', () => {
    const plan = planModules(sampleIndex, [
      'toString',
      'constructor',
      'valueOf',
      'hasOwnProperty',
      '__proto__',
    ]);
    expect(plan).toEqual({
      modules: [],
      chunkIds: [],
      missing: ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf'],
    });
  });

  it('handles null-prototype module maps safely', () => {
    const modules = Object.assign(Object.create(null), sampleIndex.modules);
    const plan = planModules({ ...sampleIndex, modules }, ['Mathlib.Init', 'toString']);
    expect(plan).toEqual({
      modules: ['Mathlib.Init'],
      chunkIds: ['chunk-0'],
      missing: ['toString'],
    });
  });
});
