import { defineConfig, json, md, packageJson, ts } from "flint";

// Experimental evaluation of Flint (https://flint.fyi, @0.20.2) as a possible companion to
// — not yet a replacement for — the ESLint setup in eslint.config.ts. Full details, including
// why the scope below stops where it does, are in FLINT_MIGRATION_FRICTION.md. Short version:
//
// - packages/** and the repo-wide JSON/Markdown/package.json rules below are proven: they run
//   clean and fast (well under a minute) and surface real findings.
// - apps/** (Svelte/SvelteKit, ~39 workspaces) is deliberately NOT linted here. A typed TS run
//   across the full monorepo (apps + packages together) did not finish in 5 minutes even with a
//   6 GiB heap (vs. ESLint's existing 3 GiB budget for the same job), and @flint.fyi/svelte
//   (0.3.8, one rule total) OOMs the process in ~20s when its default file matcher — which
//   covers all JS/TS files, not just .svelte — is applied repo-wide. Both reproduce reliably;
//   see the friction doc for exact commands.
// - Two files under packages/harness-hooks crash Flint's typed TS engine outright (uncaught
//   TypeError, not a lint report) via its named-capturing-group regex analysis. Excluded below
//   with a pointer to the friction doc's minimal repro.
//
// Not wired into `check`/`lint`/CI: this is exploratory only (`pnpm lint:flint`).
export default defineConfig({
	ignore: [
		".agents/skills/impeccable/**",
		"apps/tasks/static/vendor/**",
		"apps/design-system/site/vendor/**",
		"apps/clarity/static/numbat/pkg/**",
		"apps/relics/static/creatures/draco/**",
		"**/node_modules/**",
		"**/dist/**",
		"**/build/**",
		"**/.svelte-kit/**",
	],
	use: [
		{
			files: {
				include: ["packages/**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}"],
				// Flint's named-capturing-group regex analysis crashes the process (an uncaught
				// TypeError, not a lint report) on these two files. See FLINT_MIGRATION_FRICTION.md
				// "Crashes" for minimal repros (both are ordinary `new RegExp(...).exec(text)` usage).
				exclude: [
					"packages/harness-hooks/src/wake-filter-classify.ts",
					"packages/harness-hooks/src/promise-due.ts",
				],
			},
			rules: [ts.presets.logicalStrict, ts.presets.stylisticStrict, ts.presets.performanceStrict],
		},
		{
			files: json.files.all,
			rules: json.presets.logical,
		},
		{
			files: md.files.all,
			rules: md.presets.logical,
		},
		{
			files: packageJson.files.all,
			// Not packageJson.presets.sorting: oxfmt already owns property/collection ordering in
			// this repo (see eslint.config.ts's package-json/order-properties and
			// package-json/sort-collections overrides). Mirrors that choice here.
			rules: [
				packageJson.presets.logical,
				packageJson.presets.stylistic,
				// Matches eslint.config.ts's package-json/require-description: "off".
				packageJson.rules({ descriptionPresence: false }),
			],
		},
	],
});
