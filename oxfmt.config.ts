export default {
	useTabs: true,
	singleQuote: false,
	semi: true,
	sortImports: true,
	sortPackageJson: true,
	sortTailwindcss: true,
	jsdoc: true,
	svelte: true,
	ignorePatterns: [
		// Vendored designs stay byte-faithful.
		"apps/point/docs/design/**",
		// Tasks' vendored assets stay byte-faithful.
		"apps/tasks/static/vendor/**",
		// The design site's prebuilt ProseMark bundle and icon table stay byte-faithful.
		"apps/design-system/site/vendor/**",
		"apps/clarity/static/numbat/pkg/**",
		// Preserve upstream decoder bytes and license notices.
		"apps/relics/static/creatures/draco/**",
		// Vendored upstream crates (patched ruma-client-api) stay byte-faithful.
		"apps/courier/vendor/**",
	],
	overrides: [
		{
			// Match drizzle-kit's JSON.stringify output for generated migration metadata.
			files: ["**/drizzle/meta/*.json"],
			options: { parser: "json-stringify", useTabs: false, tabWidth: 2 },
		},
	],
};
