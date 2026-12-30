import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import ts from 'typescript-eslint'

const names = list => Object.fromEntries(list.split(' ').map(name => [name, 'readonly']))

export default defineConfig(
  { ignores: ['build/', 'dist/'] },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  js.configs.recommended,
  {
    // Type-aware rules read the same settings as `npm run typecheck`.
    languageOptions: { parser: ts.parser, parserOptions: { project: ['tsconfig.json', 'tsconfig.lint.json'] } },
    plugins: { '@typescript-eslint': ts.plugin },
    rules: {
      'no-empty': ['error', { allowEmptyCatch: true }],
      '@typescript-eslint/no-floating-promises': ['error', {
        allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: ['test', 'default'] }]
      }],
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
      'no-restricted-syntax': ['error', {
        selector: "CallExpression:matches([callee.name=/^(rm|unlink)(Sync)?$/], [callee.property.name=/^(rm|unlink)(Sync)?$/])" +
          ":not(:has(Property[key.name='recursive']):has(Property[key.name='maxRetries']))",
        message: 'Windows can still hold this file. Delete it with rm or rmSync and { recursive: true, maxRetries: 8 }. Node ignores maxRetries without recursive.'
      }]
    }
  },
  {
    files: ['**/*.mjs'],
    languageOptions: { globals: names('process console Buffer fetch performance setTimeout clearTimeout setInterval clearInterval setImmediate') }
  },
  {
    files: ['**/*.mjs'],
    ignores: ['scripts/temp.mjs'],
    rules: {
      'no-restricted-imports': ['error', { paths: ['os', 'node:os'].map(name => ({
        name, importNames: ['tmpdir'], message: 'Use makeTemp from scripts/temp.mjs, so scripts/clean.mjs can delete the folder.'
      })) }]
    }
  },
  {
    // This test also passes functions to the page and to the app, so their names are allowed here.
    files: ['test/window.test.mjs'],
    languageOptions: {
      globals: names('require document window location frames innerWidth innerHeight devicePixelRatio getComputedStyle requestAnimationFrame')
    }
  },
  {
    files: ['src/**/*.ts'],
    extends: [ts.configs.recommendedTypeChecked],
    rules: {
      // TypeScript checks these names.
      'no-undef': 'off',
      // Functions made by closures do not use `this`, and async functions here often only fit an interface.
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-empty-object-type': ['error', { allowInterfaces: 'with-single-extends' }]
    }
  },
  {
    // Claude Code publishes no types for its messages. `read` in this file returns them as `any`.
    files: ['src/claude.ts'],
    rules: Object.fromEntries(['argument', 'assignment', 'call', 'member-access', 'return'].map(name =>
      [`@typescript-eslint/no-unsafe-${name}`, 'off']))
  }
)
