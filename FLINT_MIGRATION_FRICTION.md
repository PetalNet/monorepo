# Flint migration: friction log

Date: 2026-12-28/29. Flint version evaluated: `flint@0.20.2` (latest on npm at the time, published
~7 hours before this attempt started) plus `@flint.fyi/svelte@0.3.8`.

## tl;dr

Flint does not replace this repo's ESLint setup today, and I don't think it's ready for that on
any repo of comparable size. It's added **alongside** ESLint, scoped to `packages/**` plus
repo-wide JSON/Markdown/package.json checks, as `pnpm lint:flint` — not wired into `check`/`lint`/
CI. Within that narrow scope it works, is fast, and finds real things. Outside that scope I hit:
two reproducible engine crashes (not lint reports — uncaught exceptions) from ordinary
`regex.exec()` code, an out-of-memory crash linting the full monorepo with typed rules even at
2x ESLint's existing heap budget, and a second, faster OOM from the Svelte plugin alone (which
also only has one rule implemented). The CLI has no way to scope a run from the command line, no
`init` command, and effectively no documentation beyond reading the published packages' own
source and Flint's own dogfood config. See below for specifics and exact repro commands.

## What this PR does

- Adds `flint` and `@flint.fyi/svelte` to the `dev` pnpm catalog, pinned at `0.20.2`/`0.3.8`, and
  to root `devDependencies`.
- Adds `flint.config.ts` at the repo root, scoped to what's proven to work (see "Scope" below).
- Adds `pnpm lint:flint` / `pnpm lint:flint:fix` scripts. **Not** added to `check`, `check:root`,
  `check:packages`, or `lint`, and not run in CI. This is an opt-in experiment, not a gate.
- Leaves `eslint.config.ts`, `oxlint.config.ts`, and every `lint:eslint*`/`lint:oxlint` script
  untouched.

## Scope that's actually in `flint.config.ts`

- `packages/**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}` with `ts.presets.logicalStrict` +
  `stylisticStrict` + `performanceStrict`, minus two files that crash the engine (see "Crashes").
- `**/*.json` with `json.presets.logical`.
- `**/*.md` with `md.presets.logical`.
- `**/package.json` with `packageJson.presets.logical` + `stylistic` (not `sorting`: oxfmt already
  owns property/collection order in this repo, same reason `eslint.config.ts` turns off
  `package-json/order-properties` and `package-json/sort-collections`).

This runs clean in ~17-29s and reports real, fixable issues (1,286 reports across 124 files, 888
auto-fixable, as of this writing). That's the entire proven surface. `apps/**` (the ~39
SvelteKit/other app workspaces) is deliberately excluded — see "Didn't finish" below.

Note: `pnpm lint:flint` currently exits non-zero because of those 1,286 pre-existing findings —
this PR adds the tool and scopes it, it doesn't clean up `packages/**` to pass it. Run with
`--fix` locally if you want to see how much `--fix` actually resolves (888 of 1,286, per the run
above); I didn't apply `--fix` to the tree in this PR since that's a separate, much larger review
surface than "does the tool work."

## Setup friction

- **No `flint init` yet.** Running `flint` with no config prints "The Flint CLI auto-initializer
  is not yet implemented. Check back soon!" and points at Discord. You write `flint.config.ts`
  from scratch.
- **No ESLint migration path or compatibility layer.** No `@flint.fyi/eslint-bridge`,
  `@flint.fyi/compat`, or equivalent exists on npm. There's no tool or guide to convert an
  existing `eslint.config.ts` (flat config or otherwise) into Flint's shape; the flint-fyi/flint
  GitHub repo page doesn't mention ESLint at all despite dogfooding Flint on its own TS codebase
  that also has an `eslint.config.ts`.
- **No real documentation.** Every `@flint.fyi/*` package's README says "This is an internal
  package for Flint. Documentation will eventually be added." The main flint.fyi site documents
  the CLI flags and the idea, not the config schema, rule options, or preset semantics. I
  reconstructed the config API by: installing the packages and introspecting their exports at
  runtime (`node -e "import('flint').then(m => console.log(...))"`), and reading
  `https://raw.githubusercontent.com/flint-fyi/flint/main/flint.config.ts` (Flint's own config,
  dogfooded on itself) as the only real worked example I could find. That file uses the `flint`
  package's `defineConfig`/`globs`/`json`/`md`/`packageJson`/`ts`/`yaml` exports plus several
  `@flint.fyi/*` plugins (`changesets`, `node`, `plugin-flint`, `spelling`, `vitest`) that are
  **not** dependencies of the `flint` meta-package and must be installed separately if wanted —
  this isn't stated anywhere I found; I only discovered it by diffing `flint`'s `package.json`
  dependencies against what its own config imports.
- **No CLI path scoping.** `flint packages/types` fails with `Unexpected argument: packages/types`.
  Unlike `eslint <path>` or `oxlint <path>`, there is no way to lint "just this directory" from
  the command line — scope is controlled entirely by editing `flint.config.ts`'s `files.include`/
  `exclude`. For iterative adoption (lint one package at a time while you work out the rest) this
  means editing the shared config file each time, not passing an argument.
- **pnpm's own freshness guard fired on nearly the whole dependency tree.** Installing `flint`
  pulled in 16 `@flint.fyi/*` sub-packages that pnpm's `minimumReleaseAge` policy considered too
  new and auto-added to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` rather than failing
  the install. That's a signal of how fast this project ships (everything was within its release-
  age window at once) more than a bug, but it's worth naming: adopting "latest Flint" means
  opting out of this repo's normal "wait a week" posture for an entire dependency graph, not just
  one package.
- **Flint runs its own formatter after linting by default.** `--skip-formatting` is required to
  avoid it rewriting files in ways that may fight with this repo's own formatter (`oxfmt`). I
  added `--skip-formatting` to both `lint:flint` scripts. Without it, a plain `flint` run against
  the root reported "Found 1 file with formatting differences" for the root `package.json` — a
  file oxfmt already considers correctly formatted.

## Crashes

Two distinct, reliably reproducible crashes — uncaught exceptions that kill the process, not lint
reports — both inside `@flint.fyi/ts`'s regex named-capturing-group analysis
(`getNamedGroupsFromExpression` and friends in `@flint.fyi/ts`'s and
`@flint.fyi/typescript-language`'s bundled `dist/index.mjs`). Both were found on the _first_ real
package tried (`packages/harness-hooks`, 49 source files of fairly ordinary hook/parsing code) —
not contrived edge cases.

**Repro 1** — inline optional-chained element access on an `exec()` result:

```
cd <repo root>
cat > flint.config.ts <<'EOF'
import { defineConfig, ts } from "flint";
export default defineConfig({
  use: [{ files: { include: ["packages/harness-hooks/src/wake-filter-classify.ts"] },
           rules: [ts.presets.logicalStrict, ts.presets.stylisticStrict, ts.presets.performanceStrict] }],
});
EOF
node_modules/.bin/flint
```

Crashes with `TypeError: Cannot read properties of undefined (reading 'isSourceFileDefaultLibrary')`
at `declarationIncludesGlobal`, reached via `getNamedGroupsFromExpression` → `ElementAccessExpression`.
The offending source (`packages/harness-hooks/src/wake-filter-classify.ts:42`):

```ts
new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "u").exec(xml)?.[1]?.trim();
```

**Repro 2** — the same analysis, different call path, triggered by assigning an `exec()` result to
a pre-declared variable (`packages/harness-hooks/src/promise-due.ts`, e.g. line 116's
`let m: RegExpExecArray | null;` followed by `m = new RegExp(...).exec(text)` later accessed by
index). Same crash family, different stack frame (`isGlobalDeclarationOfName`).

Both files are excluded from `flint.config.ts` with a comment pointing back here. I did not look
for more instances of this pattern elsewhere in the repo; given `.exec()` on a dynamically built
regex is an extremely common idiom, I'd expect more exist in `apps/**`, which this migration
doesn't lint at all (see next section) — so the real hit rate across the whole monorepo is
unknown and likely higher than two files.

## Didn't finish: performance and memory at this repo's scale

- **Full-repo typed TS run: OOM, then still unfinished after 5 minutes at 2x the heap.** Running
  the `ts` typed presets across the whole monorepo (`apps/**` + `packages/**` together, the two
  crash files excluded) with Node's default heap crashes with `FATAL ERROR: ... JavaScript heap
  out of memory` in under a minute. Repeating with `NODE_OPTIONS=--max-old-space-size=6144` (2x
  the 3072 MiB this repo's own `lint:eslint:root` script already budgets for ESLint's typed
  linting of a much smaller slice) didn't crash, but also didn't finish within 5 minutes — I
  stopped it there rather than let it run indefinitely. For comparison, `packages/**` alone (157
  files after excluding the crash files) finishes in ~20s. Flint's marketing emphasizes caching
  and speed; on a cold run across a real ~1,000-file, 53-workspace monorepo, that didn't hold up.
- **`@flint.fyi/svelte` OOMs the whole repo in ~18-20s, with its _one_ rule.** `svelte.files.all`
  (from `@flint.fyi/svelte@0.3.8`) is `[["**/*.{cjs,js,jsx,mjs}", "**/*.{cts,mts,ts,tsx}"],
  "**/*.svelte"]` — i.e. it matches every JS/TS file in the repo, not just `.svelte` files.
  Running just that one rule (`rawSpecialElements`) across the repo with that file matcher
  reliably OOMs in well under a minute. Scoped to a single small app (`apps/whoami`, 17 files) it
  runs fine in ~2.3s. I did not track down whether the OOM is in Flint's core file-walking, in the
  Svelte language plugin's Svelte-compiler integration, or in how the two interact — only that it
  reproduces every time at repo scale and not at single-app scale.
- Because of both of the above, `apps/**` is not linted by the `flint.config.ts` in this PR at
  all, for either TypeScript or Svelte files.

## Rule coverage / parity vs. the existing ESLint setup

Rule counts by plugin at the versions installed here (`m.<plugin>.rulesById.size` after importing
`flint`/`@flint.fyi/svelte`):

| Plugin                    | Rules |
| ------------------------- | ----- |
| `@flint.fyi/ts`           | 302   |
| `@flint.fyi/package-json` | 95    |
| `@flint.fyi/md`           | 16    |
| `@flint.fyi/yaml`         | 10    |
| `@flint.fyi/json`         | 3     |
| `@flint.fyi/svelte`       | **1** |

The TypeScript and package.json rule sets are substantial and, within `packages/**`, found a
genuinely large number of real issues (1,286 reports, 888 auto-fixable) — this isn't just a
shallow toy. But:

- **Svelte support is not real yet.** One rule (`rawSpecialElements`, Svelte-5-raw-element-syntax
  only) vs. `eslint-plugin-svelte`'s `recommended` config (dozens of rules covering reactivity,
  accessibility, unused state, etc.) that this repo currently runs across a dozen app workspaces
  (`astrolabe`, `chaos`, `clarity`, `collegemap`, `github-inbox`, `grove`, `label-studio`,
  `petalboard`, `relics`, `slide`, `storybook`, `tasks`, `whoami`). Adopting Flint for Svelte today
  would mean giving up essentially all of that coverage.
- **No equivalent to this repo's bespoke ESLint rules.** `eslint.config.ts` has a custom
  `@stylistic/padding-line-between-statements` config built from several hand-written ESLint AST
  selectors (e.g. the `VariableDeclaration:has(...)` selectors for blank lines around multiline
  function assignments), plus per-app rule relaxations for legacy debt (`apps/{design-system,
  gh-matrix-notify,petalboard,slide,tasks}` turning off ~20 typed rules) and a `no-restricted-
  syntax` rule in `apps/petalboard` matching specific Svelte AST shapes. Flint's config model (as
  far as I could tell from the undocumented API) is preset-plus-named-rule-overrides per file
  glob; I found no way to express an arbitrary AST selector rule the way ESLint's `no-restricted-
  syntax` / `@stylistic`'s selector-based rules allow. Reproducing this repo's actual rule set in
  Flint, beyond the generic presets, isn't just a port — some of it may not be expressible at all.
- **No oxlint-bridge equivalent.** This repo already runs `oxlint` and `eslint` together and
  explicitly de-duplicates rules between them via `eslint-plugin-oxlint`'s
  `buildFromOxlintConfig(...)` so the same rule doesn't fire twice. There's no equivalent bridge
  package for Flint vs. oxlint (or Flint vs. ESLint) that I could find, so running all three long
  -term would mean re-litigating that overlap by hand, file by file.
- I did not get far enough to evaluate YAML coverage (10 rules) against anything real, or to
  stress-test the JSON plugin beyond a quick sanity check that it doesn't choke on `tsconfig.json`
  (it didn't, though none of this repo's `tsconfig*.json` files happen to contain `//` comments,
  so that's a weak test of JSONC tolerance, not a real one).

## Overall assessment: not ready for real adoption

- It crashed (not "reported a false positive" — crashed, uncaught) on ordinary code in the first
  real package I pointed it at, twice, from one language plugin.
- It OOMs at this repo's actual scale, both for typed TS linting and, far faster, for the Svelte
  plugin, which also doesn't have enough rules yet to be worth the OOM.
- There's no supported way to adopt it incrementally from the CLI (no path args, no init), and no
  migration tooling from ESLint, so every bit of scoping in this PR's `flint.config.ts` came from
  trial, error, and reading Flint's own source.
- Where it _did_ run (packages/**, JSON/Markdown/package.json repo-wide), it was fast and found
  real, often auto-fixable issues, and the API — once reverse-engineered — is genuinely pleasant
  TypeScript, not a DSL.

My honest read: Flint is a promising early-stage project worth re-checking later, not a current
ESLint replacement for a monorepo this size and this customized. The `flint.config.ts` and
`pnpm lint:flint` added here are real and useful for the narrow slice they cover, but I would not
recommend turning them into a `check`/CI gate, enabling the Svelte plugin repo-wide, or attempting
the full `apps/**` TypeScript surface again without either a much bigger memory budget and a lot
more patience, or an upstream fix to the OOM and the two regex-analysis crashes.
