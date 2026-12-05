import { it } from "@effect/vitest";
import { Effect } from "effect";
import { assert, expect, test } from "vitest";

import { evaluateGate } from "./gate.ts";
import { selectJobs, selectPython } from "./policy.ts";

const disabled = {
	"manager-rust": "false",
	"courier-rust": "false",
	point: "false",
	rust: "false",
	js: "false",
	python: "false",
	actions: "false",
	"codeql-js": "false",
	"codeql-python": "false",
};

const required = {
	select: { result: "success", outputs: disabled },
	"root-check": { result: "success" },
	typos: { result: "success" },
	"link-check": { result: "success" },
	zizmor: { result: "success" },
};

const scenarios = [
	{
		name: "JS-only with advanced scans",
		selection: { ...disabled, js: "true", "codeql-js": "true" },
		results: {
			build: "success",
			test: "success",
			"manager-rust": "skipped",
			"courier-rust": "skipped",
			point: "skipped",
			"codeql-js": "success",
			"codeql-python": "skipped",
			"codeql-actions": "skipped",
			"codeql-rust": "skipped",
		},
	},
	{
		name: "Flutter-only skips unrelated scans",
		selection: { ...disabled, point: "true" },
		results: {
			build: "skipped",
			test: "skipped",
			"manager-rust": "skipped",
			"courier-rust": "skipped",
			point: "success",
			"codeql-js": "skipped",
			"codeql-python": "skipped",
			"codeql-actions": "skipped",
			"codeql-rust": "skipped",
		},
	},
	{
		name: "full main run",
		selection: {
			"manager-rust": "true",
			"courier-rust": "true",
			point: "true",
			rust: "true",
			js: "true",
			python: "true",
			actions: "true",
			"codeql-js": "true",
			"codeql-python": "true",
		},
		results: {
			build: "success",
			test: "success",
			"manager-rust": "success",
			"courier-rust": "success",
			point: "success",
			"codeql-js": "success",
			"codeql-python": "success",
			"codeql-actions": "success",
			"codeql-rust": "success",
		},
	},
	{
		name: "Actions scan selected independently of JS and Rust",
		selection: { ...disabled, actions: "true" },
		results: {
			build: "skipped",
			test: "skipped",
			"manager-rust": "skipped",
			"courier-rust": "skipped",
			point: "skipped",
			"codeql-js": "skipped",
			"codeql-python": "skipped",
			"codeql-actions": "success",
			"codeql-rust": "skipped",
		},
	},
	{
		name: "Python-only changes run Python tests and scan",
		selection: { ...disabled, python: "true", "codeql-python": "true" },
		results: {
			build: "skipped",
			test: "skipped",
			"manager-rust": "skipped",
			"courier-rust": "skipped",
			point: "skipped",
			"codeql-js": "skipped",
			"codeql-python": "success",
			"codeql-actions": "skipped",
			"codeql-rust": "skipped",
		},
	},
	{
		name: "Standalone JS scan without JS build/test",
		selection: { ...disabled, "codeql-js": "true" },
		results: {
			build: "skipped",
			test: "skipped",
			"manager-rust": "skipped",
			"courier-rust": "skipped",
			point: "skipped",
			"codeql-js": "success",
			"codeql-python": "skipped",
			"codeql-actions": "skipped",
			"codeql-rust": "skipped",
		},
	},
];

const gateCases = scenarios.map((scenario) => {
	const jobs: Record<string, { result: string; outputs?: Record<string, string> }> = {
		...required,
		select: { result: "success", outputs: scenario.selection },
		check: { result: scenario.selection.js === "true" ? "success" : "skipped" },
		python: { result: scenario.selection.python === "true" ? "success" : "skipped" },
		...Object.fromEntries(
			Object.entries(scenario.results).map(([job, result]) => [job, { result }]),
		),
	};

	return { ...scenario, jobs };
});

it.effect.each(gateCases)("$name: exact expected conclusions pass", ({ jobs }) =>
	Effect.gen(function* () {
		const conclusions = yield* evaluateGate(JSON.stringify(jobs));

		assert.equal(conclusions.length, 16);
	}),
);

const jobCases = gateCases.flatMap((scenario) =>
	Object.entries(scenario.jobs).map(([job, expected]) => ({ ...scenario, job, expected })),
);

it.effect.each(
	jobCases.flatMap((entry) =>
		["success", "failure", "cancelled", "skipped"]
			.filter((result) => result !== entry.expected.result)
			.map((result) => ({ ...entry, result })),
	),
)("$name: rejects $job=$result", ({ jobs, job, expected, result }) =>
	Effect.gen(function* () {
		const error = yield* Effect.flip(
			evaluateGate(JSON.stringify({ ...jobs, [job]: { ...expected, result } })),
		);

		expect(error).toMatchObject({ _tag: "GateFailed" });
		expect(error.message).toMatch(/expected .*got/u);
	}),
);

it.effect.each(jobCases)("$name: rejects missing $job", ({ jobs, job }) =>
	Effect.gen(function* () {
		const missing = Object.fromEntries(Object.entries(jobs).filter(([name]) => name !== job));
		const error = yield* Effect.flip(evaluateGate(JSON.stringify(missing)));

		expect(error).toBeInstanceOf(Error);
	}),
);

it.effect.each(
	gateCases.flatMap((scenario) =>
		Object.keys(scenario.selection).map((key) => ({ ...scenario, key })),
	),
)("$name: rejects malformed $key selection", ({ jobs, selection, key }) =>
	Effect.gen(function* () {
		const error = yield* Effect.flip(
			evaluateGate(
				JSON.stringify({
					...jobs,
					select: { result: "success", outputs: { ...selection, [key]: "yes" } },
				}),
			),
		);

		expect(error).toBeInstanceOf(Error);
	}),
);

it.effect.each(
	gateCases.flatMap((scenario) => ["new-job", "constructor"].map((job) => ({ ...scenario, job }))),
)("$name: rejects unclassified $job", ({ jobs, job }) =>
	Effect.gen(function* () {
		const error = yield* Effect.flip(
			evaluateGate(JSON.stringify({ ...jobs, [job]: { result: "success" } })),
		);

		expect(error).toMatchObject({ _tag: "GateFailed" });
		expect(error.message).toMatch(/Unclassified job/u);
	}),
);

it.effect.each(["{", "null", JSON.stringify({ select: { result: "unknown" } })])(
	"malformed gate input %s fails decoding",
	(json) =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(evaluateGate(json));

			expect(error).toBeInstanceOf(Error);
		}),
);

const appJobs = ["manager-rust", "courier-rust", "point"];
const selectionKeys = [...appJobs, "codeql-js", "codeql-python", "actions", "rust"];

test.for([
	["documentation and synthetic workspace", ["README.md"], [""], []],
	["workspace inputs", ["apps/grove/src/routes/+page.svelte", "pnpm-lock.yaml"], [], ["codeql-js"]],
	["Point Flutter inputs", ["apps/point/app/lib/main.dart"], [], ["point"]],
	["Point web inputs", ["apps/point/app/web/index.html"], [], ["point", "codeql-js"]],
	["Point bridge inputs", ["apps/point/app/rust/src/lib.rs"], [], ["point", "rust"]],
	[
		"affected package consumers",
		["apps/courier/crates/courier-core/src/lib.rs"],
		["", "apps/courier/crates/courier-core", "apps/courier/crates/courier"],
		["courier-rust", "rust"],
	],
	["root Cargo", ["Cargo.lock"], [], [...appJobs, "rust"]],
	["Cargo configuration", [".cargo/config.toml"], [], [...appJobs, "rust"]],
	["Turbo configuration", ["turbo.json"], [], [...appJobs, "codeql-js"]],
	["Actions workflow", [".github/workflows/point-release.yml"], [], [...appJobs, "actions"]],
	["shared selector", ["tools/ci-manager/policy.ts"], [], selectionKeys],
	["shared setup", [".github/actions/setup/action.yml"], [], selectionKeys],
	["unrelated Github documentation", [".github/README.md"], [], []],
	[
		"Python source",
		["apps/manager/docs/contracts/validate.py"],
		[],
		["manager-rust", "codeql-python"],
	],
	[
		"Python schemas",
		["apps/manager/docs/contracts/schemas/task-card.schema.json"],
		[],
		["manager-rust", "codeql-python"],
	],
	...[
		"tools/view.html.erb",
		"tools/view.html.dot",
		"tools/query.xsjslib",
		"tools/code.es6",
		"tools/view.xhtm",
	].map((path) => [path, [path], [], ["codeql-js"]] as const),
	["non-extracted template extension", ["tools/view.erb"], [], []],
	...[
		"tools/source.pyw",
		"types.pyi",
		"pyproject.toml",
		"requirements-dev.txt",
		"constraints.txt",
		"Pipfile.lock",
		"poetry.lock",
		"uv.lock",
		"setup.cfg",
		"tox.ini",
		".python-version",
	].map((path) => [path, [path], [], ["codeql-python"]] as const),
	...["packages/tsconfig/base.json", "tsconfig.eslint.json", ".npmrc", "pnpm-workspace.yaml"].map(
		(path) => [path, [path], [], ["codeql-js"]] as const,
	),
] as const)("workflow rules: %s", ([, paths, packages, enabled]) => {
	assert.deepEqual(
		selectJobs(paths, packages),
		Object.fromEntries(selectionKeys.map((key) => [key, enabled.some((job) => job === key)])),
	);
});

// Root files are global Turbo dependencies: each marks every package, the uv workspace included.
const global = { name: "petalnet-python", reason: "GlobalDepsChanged" };
const member = { name: "petalnet-python", reason: "DependencyChanged" };

test.for([
	["pnpm lockfile", ["pnpm-lock.yaml", "pnpm-workspace.yaml"], [global], false],
	["shared tool script", ["tools/grove-smoke-session.sh"], [global], false],
	["JS app", ["apps/grove/src/lib/server/threads/api.ts"], [], false],
	["uv lockfile", ["uv.lock"], [global], true],
	["root pyproject", ["pyproject.toml"], [global], true],
	["CI workflow", [".github/workflows/ci.yml"], [global], true],
	["non-Python file in a uv member", ["apps/courier/ops/googlechat/test.sh"], [member], true],
	["TypeScript the voice head runs", ["packages/usage/src/codex.ts"], [], true],
] as const)("Python selection: %s", ([, paths, affected, enabled]) => {
	assert.equal(selectPython(paths, affected), enabled);
});
