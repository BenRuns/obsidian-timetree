// Obsidian's plugin guidelines, the same rules its automated review uses.
// Biome (npm run lint) stays the main linter and formatter; this checks
// only what Obsidian's review cares about: npm run lint:obsidian.
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import { DEFAULT_BRANDS } from "eslint-plugin-obsidianmd/dist/lib/rules/ui/brands.js";

export default defineConfig([
  { ignores: ["main.js", "node_modules/", ".test/", "tests/", "eslint.config.mjs", "esbuild.config.mjs"] },
  ...obsidianmd.configs.recommended,
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "obsidianmd/no-unsupported-api": "error",
      "obsidianmd/no-plugin-as-component": "error",
      "obsidianmd/no-view-references-in-plugin": "error",
      // Also from the review: values typed `any`.
      "@typescript-eslint/no-unsafe-argument": "warn",
      "@typescript-eslint/no-unsafe-assignment": "warn",
      "@typescript-eslint/no-unsafe-call": "warn",
      "@typescript-eslint/no-unsafe-member-access": "warn",
      "@typescript-eslint/no-unsafe-return": "warn",
      // Settings search needs Obsidian 1.13; this plugin supports 1.8.7.
      "obsidianmd/settings-tab/prefer-setting-definitions": "off",
      // Proper names the default lists don't know.
      "obsidianmd/ui/sentence-case": ["warn", { brands: [...DEFAULT_BRANDS, "TimeTree", "Periodic Notes"] }],
    },
  },
]);
