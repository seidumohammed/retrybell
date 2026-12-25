import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const network = ['undici', 'http', 'https', 'http2', 'net', 'tls', 'dgram'];
const message = 'Only src/sending may call a customer address.';

export default tseslint.config(
  { ignores: ['dist', 'node_modules', 'coverage'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    ignores: ['src/sending/**'],
    rules: {
      'no-restricted-globals': ['error', { name: 'fetch', message }],
      'no-restricted-imports': [
        'error',
        {
          paths: network
            .flatMap((n) => [n, `node:${n}`])
            .map((name) => ({ name, message })),
        },
      ],
    },
  },
  {
    files: ['**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        URL: 'readonly',
        Buffer: 'readonly',
      },
    },
  },
);
