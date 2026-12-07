import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'out/**',
      '.venv*/**',
      '.side-cache/**',
      'data/**',
      'forensics/**',
      'assets/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['electron/**/*.js', 'shared/**/*.js', 'scripts/*.js', 'tests/electron/**/*.js', 'webpack.electron.js', 'tailwind.config.js', 'postcss.config.js', 'ads/**/*.js', 'tests/ads/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['eslint.config.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['src/**/*.{js,jsx}'],
    plugins: {
      'react-hooks': reactHooks,
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    // Isomorphic helpers imported via ESM in Webpack and CommonJS require() in Node tests.
    files: ['src/app/utils/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
  },
  ...tseslint.configs.recommended.map((cfg) => ({
    ...cfg,
    files: ['src/**/*.{ts,tsx}', 'remotion.config.ts'],
  })),
  {
    files: ['src/**/*.{ts,tsx}', 'remotion.config.ts'],
    plugins: {
      'react-hooks': reactHooks,
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  // Narrow transitional overrides for pre-existing untouched legacy findings (deferred to Stage 4D/4E).
  {
    files: ['src/app/**/*.jsx'],
    rules: {
      // @babel/preset-react automatic runtime leaves pre-existing `import React` and unused state vars.
      'no-unused-vars': 'warn',
    },
  },
  {
    files: ['electron/main.js'],
    rules: {
      // Pre-existing filename sanitization regex only; error handling and catches are enforced.
      'no-useless-escape': 'warn',
    },
  },
  {
    files: ['scripts/setup_renderer.js'],
    rules: {
      'no-unused-vars': 'warn',
    },
  },
  {
    files: ['tests/electron/run_tests.js'],
    rules: {
      'no-empty': 'warn',
      'no-unused-vars': 'warn',
    },
  },
  {
    files: ['src/Root.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': 'warn',
    },
  },
  {
    files: ['src/specimens/SpecimenGrid.tsx'],
    rules: {
      '@typescript-eslint/no-unused-vars': 'warn',
    },
  },
];
