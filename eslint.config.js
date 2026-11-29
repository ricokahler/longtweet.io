import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'legacy/**',
      // The design reference and its tools, which run outside this package.
      'design/**',
      'dist/**',
      'cdk.out/**',
      'data/**',
      'screenshots/**',
      'eval-results/**',
      'playwright-report/**',
      'test-results/**',
      'node_modules/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
      parserOptions: {
        projectService: { allowDefaultProject: ['*.js', '*.mjs', 'scripts/*.mjs'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-confusing-void-expression': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
      '@typescript-eslint/no-non-null-assertion': 'error',
      // get<T>() style storage APIs are deliberate.
      '@typescript-eslint/no-unnecessary-type-parameters': 'off',
      'no-var': 'off',
      'prefer-const': 'error',
      eqeqeq: ['error', 'always'],
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // The routing module is compiled into a CloudFront Function, which only
    // supports a subset of JavaScript; see the comment at the top of the file.
    files: ['src/shared/routing.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: 'ClassDeclaration', message: 'No classes in the CloudFront routing module.' },
        {
          selector: 'ChainExpression',
          message: 'No optional chaining in the CloudFront routing module.',
        },
        { selector: 'SpreadElement', message: 'No spread in the CloudFront routing module.' },
        {
          selector: 'ObjectPattern',
          message: 'No destructuring in the CloudFront routing module.',
        },
        { selector: 'ArrayPattern', message: 'No destructuring in the CloudFront routing module.' },
        {
          selector: 'ArrowFunctionExpression',
          message: 'Use function declarations in the routing module.',
        },
        { selector: 'ImportDeclaration', message: 'The routing module must stay dependency-free.' },
        {
          selector: 'ExportNamedDeclaration > VariableDeclaration[kind!="var"]',
          message: 'Exported values in the routing module must be `var` declarations.',
        },
      ],
    },
  },
  prettier,
);
