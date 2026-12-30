import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'work/**',
      'public/**',
      'coverage/**',
      'scripts/assets/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CallExpression > LogicalExpression.callee > MemberExpression',
          message:
            '禁止 (a ?? obj.method)() / (a || obj.method)() 直接调用：会剥离 this 接收者，请改用三元表达式分别调用。',
        },
        {
          selector: 'CallExpression > ConditionalExpression.callee > MemberExpression',
          message:
            '禁止 (cond ? a : obj.method)() 直接调用：会剥离 this 接收者，请改用 cond ? a() : obj.method()。',
        },
      ],
    },
  },
  {
    files: ['scripts/**/*.ts'],
    ignores: ['**/*.test.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/unbound-method': ['error', { ignoreStatic: true }],
    },
  },
  {
    files: [
      'scripts/**/*.ts',
      'scripts/**/*.mjs',
      'npm/**/*.mjs',
      'vitest.config.ts',
      'eslint.config.mjs',
    ],
    languageOptions: { globals: globals.node },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    files: ['scripts/depth-probe/**/*.js'],
    languageOptions: { globals: { ...globals.browser, ...globals.worker } },
  },
);
