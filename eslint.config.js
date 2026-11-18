// ESLint flat config: typescript-eslint (recommended, no type-aware rules: fast) + eslint-plugin-svelte.
// Pragmatic: correctness rules on, stylistic noise off. The vendored bay (web/cut/**) and model
// (shared/model/**) keep upstream's style; only rules that catch real bugs apply there.
import js from "@eslint/js";
import svelte from "eslint-plugin-svelte";
import globals from "globals";
import ts from "typescript-eslint";
import svelteConfig from "./svelte.config.js";

export default ts.config(
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**", "site/**", "renderer/**", "docs/**", "desktop/target/**", "desktop/gen/**", "**/*.d.ts"],
  },
  js.configs.recommended,
  ...ts.configs.recommended,
  ...svelte.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
  },
  {
    files: ["**/*.svelte", "**/*.svelte.ts", "**/*.svelte.js"],
    languageOptions: {
      parserOptions: {
        projectService: false,
        extraFileExtensions: [".svelte"],
        parser: ts.parser,
        svelteConfig,
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_", ignoreRestSiblings: true }],
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-empty-object-type": "off",
      "@typescript-eslint/no-unused-expressions": ["error", { allowShortCircuit: true, allowTernary: true }],
      "@typescript-eslint/no-this-alias": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-control-regex": "off",
      "no-useless-escape": "off",
      "prefer-const": ["warn", { destructuring: "all" }],
      "svelte/no-at-html-tags": "off",
      "svelte/require-each-key": "off",
      "svelte/prefer-svelte-reactivity": "off",
      "svelte/prefer-writable-derived": "off",
      "svelte/no-navigation-without-resolve": "off",
      "svelte/no-unused-svelte-ignore": "off",
    },
  },
  {
    // `let { a, b } = $props()` is the Svelte 5 idiom; core prefer-const misreads it
    files: ["**/*.svelte"],
    rules: { "prefer-const": "off" },
  },
  {
    // vendored upstream code (orb @ e9a7357): keep its style (comma sequences, explicit mustaches);
    // correctness rules still apply
    files: ["shared/model/**", "web/cut/**"],
    rules: {
      "@typescript-eslint/no-unused-expressions": "off",
      "no-useless-assignment": "off",
      "svelte/no-useless-mustaches": "off",
    },
  },
);
