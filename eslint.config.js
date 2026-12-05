import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    // web/ and harness/ are not part of the API build; load/ holds k6 scripts (not Node).
    ignores: ['dist/', 'node_modules/', 'coverage/', 'web/', 'harness/', 'load/', 'scripts/', 'chat-logs/', '.claude/'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'always'],
      'no-console': 'error',
    },
  },
  prettier,
);
