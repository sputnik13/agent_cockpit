import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import reactPlugin from 'eslint-plugin-react';
import reactHooksPlugin from 'eslint-plugin-react-hooks';
import globals from 'globals';

export default [
  {
    ignores: ['node_modules', 'out', 'dist', '.vite', 'coverage', 'cockpit-mux/.build'],
  },
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2023,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
      globals: { ...globals.browser, ...globals.node, ...globals.es2023 },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      react: reactPlugin,
      'react-hooks': reactHooksPlugin,
    },
    settings: {
      react: { version: '18.3' },
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      ...reactPlugin.configs.recommended.rules,
      ...reactHooksPlugin.configs.recommended.rules,
      'react/react-in-jsx-scope': 'off',
      // TypeScript performs its own undefined-symbol checking; core no-undef
      // does not understand TS globals like `JSX` and is redundant here.
      'no-undef': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    // Encapsulation invariant (remote-transport-abstraction): `ssh2` and
    // `@types/ssh2` are imported by exactly ONE file — the Ssh2Transport
    // implementation. All other remote code depends on the RemoteTransport
    // interface. Ban the import everywhere, then re-allow it only in
    // transport.ts (and the wire tests' server fixture) below. Note: this rule does not catch inline `import('ssh2')`
    // type expressions, which are allowed only inside the impl file.
    files: ['**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ssh2',
              message:
                'Import the RemoteTransport interface instead; ssh2 may only be used by Ssh2Transport (transport.ts).',
            },
            {
              name: '@types/ssh2',
              message:
                'Import the RemoteTransport interface instead; @types/ssh2 may only be used by Ssh2Transport (transport.ts).',
            },
          ],
        },
      ],
    },
  },
  {
    // The single permitted ssh2 import site in the app, and the one test fixture
    // that runs ssh2's SERVER half in process for wire tests of that transport
    // (test support only: no app code imports it).
    files: [
      'electron/main/providers/remote/transport.ts',
      'electron/main/providers/remote/ssh2TestServer.ts',
    ],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
  {
    // Explicit addressing: every call names its project, scope or location, and
    // main never resolves one through the active project. There is no ambient
    // resolver: the name the old one had is banned in every file, so none can
    // be defined, imported or called again.
    // Checked by electron/main/ipc/addressing.static.test.ts.
    files: ['**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Identifier[name='activeProvider']",
          message:
            'No call resolves through the active project: name the project, scope or location. There is no ambient resolver.',
        },
      ],
    },
  },
  {
    // Plain JS/MJS/CJS (build scripts, screenshot tooling). `.mjs` must be
    // listed explicitly — it is matched by neither the `{ts,tsx}` block nor a
    // bare `**/*.js` glob, so without this it falls through to js.recommended
    // with no env globals and every `process`/`console`/`window` is no-undef.
    // Browser globals are included for page-context callbacks (e.g. Playwright
    // `page.evaluate`) in the screenshot scripts.
    files: ['**/*.cjs', '**/*.js', '**/*.mjs'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
];
