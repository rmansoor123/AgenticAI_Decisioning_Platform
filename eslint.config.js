import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

// ESLint core does not look inside JSX: without this, <Icon /> neither counts as a
// use of Icon nor fails when Icon does not exist (which only shows as a crashed page).
const jsxNames = {
  create(context) {
    return {
      JSXOpeningElement(node) {
        let name = node.name
        while (name.type === 'JSXMemberExpression') name = name.object
        if (name.type !== 'JSXIdentifier' || (node.name === name && /^[a-z]/.test(name.name))) return
        if (context.sourceCode.markVariableAsUsed(name.name, node)) return
        context.report({ node, message: `'${name.name}' is not defined.` })
      },
    }
  },
}

export default defineConfig([
  globalIgnores(['dist', '**/coverage/**', '**/node_modules/**']),
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 'latest',
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    plugins: { local: { rules: { 'jsx-names': jsxNames } } },
    rules: {
      'local/jsx-names': 'error',
      // a leading underscore marks a parameter that the signature needs but the body does not
      'no-unused-vars': ['error', { varsIgnorePattern: '^[A-Z_]', argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_', ignoreRestSiblings: true }],
    },
  },
  {
    // Node code: the backend, scripts and the config files
    files: ['backend/**/*.js', 'scripts/**/*.js', '*.config.js'],
    languageOptions: { globals: globals.node },
    // the sanitisers match control characters on purpose
    rules: { 'no-control-regex': 'off' },
  },
  {
    files: ['backend/__tests__/load/**/*.js'],
    languageOptions: { globals: { __ENV: 'readonly' } },   // k6 runtime
  },
])
