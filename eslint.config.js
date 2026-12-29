import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettierConfig from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      '.output/**',
      '.output-e2e/**',
      '.wxt/**',
      'node_modules/**',
      'coverage/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-globals': [
        'error',
        { name: 'fetch', message: 'Network APIs are forbidden in extension code.' },
        { name: 'XMLHttpRequest', message: 'Network APIs are forbidden in extension code.' },
        { name: 'WebSocket', message: 'Network APIs are forbidden in extension code.' },
        { name: 'EventSource', message: 'Network APIs are forbidden in extension code.' },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'navigator',
          property: 'sendBeacon',
          message: 'sendBeacon is forbidden in extension code.',
        },
        {
          property: 'innerHTML',
          message: 'Use textContent or safe DOM APIs instead of innerHTML.',
        },
        {
          property: 'outerHTML',
          message: 'Use textContent or safe DOM APIs instead of outerHTML.',
        },
        {
          property: 'insertAdjacentHTML',
          message: 'Use textContent or safe DOM APIs instead of insertAdjacentHTML.',
        },
      ],
    },
  },
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'window', message: 'src/core must be pure TypeScript (no DOM).' },
        { name: 'document', message: 'src/core must be pure TypeScript (no DOM).' },
        { name: 'chrome', message: 'src/core must not access chrome.* APIs.' },
        { name: 'browser', message: 'src/core must not access browser.* APIs.' },
        { name: 'fetch', message: 'Network APIs are forbidden.' },
        { name: 'XMLHttpRequest', message: 'Network APIs are forbidden.' },
        { name: 'WebSocket', message: 'Network APIs are forbidden.' },
        { name: 'EventSource', message: 'Network APIs are forbidden.' },
      ],
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
      },
    },
  },
  prettierConfig,
);
