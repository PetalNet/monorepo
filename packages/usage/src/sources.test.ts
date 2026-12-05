import { describe, expect, it } from "vitest";

import {
	formatReport,
	parseAgyQuota,
	parseAmpUsage,
	parseClaudeUsageJson,
	parseClaudeUsageText,
	parseCloudflareNeurons,
	parseCodexRateLimits,
	parseGitHubActionsUsage,
	parseResetTimestamp,
	parseTMobileBudget,
	readAmp,
	readCloudflareAi,
	readCodex,
	readGitHubActions,
	readAllServices,
	readLocalLlm,
	sourceConfigFromEnv,
	withHealth,
} from "./index.ts";
import type { ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

const NOW = Date.parse("2026-11-19T20:15:00Z");
const TZ = "America/Chicago";

describe("quota source parsers", () => {
	it("parses Claude usage JSON with 7d and Fable limits", () => {
		const payload = JSON.stringify({
			five_hour_pct: 0,
			five_hour_resets_at: 0,
			five_hour_resets_at_iso: null,
			seven_day_pct: 63,
			seven_day_resets_at_iso: "2026-11-24T10:00:00.675071+00:00",
			scraped_at: Math.floor(NOW / 1_000) - 60,
			raw: {
				limits: [
					{
						kind: "weekly_all",
						percent: 63,
						resets_at: "2026-11-24T10:00:00.675071+00:00",
					},
					{
						kind: "weekly_scoped",
						percent: 6,
						resets_at: "2026-11-24T09:59:59.675194+00:00",
						scope: { model: { display_name: "Fable" } },
					},
				],
			},
		});
		const report = parseClaudeUsageJson(payload, NOW, TZ);

		expect(report.status).toBe("ok");
		expect(report.summary).toContain("5h idle · 7d 63% · Fable 6%");
		expect(report.limits).toHaveLength(2);
		expect(report.limits[0]?.id).toBe("claude:7d");
		expect(report.limits[0]?.usedPct).toBe(63);
		expect(report.limits[0]?.windowId).toBe("2026-11-24T10:00Z");
		expect(report.limits[1]?.id).toBe("claude:fable");
		expect(report.limits[1]?.usedPct).toBe(6);
		expect(report.limits[1]?.windowId).toBe("2026-11-24T10:00Z");
	});

	it("parses Claude plain-text fallback output", () => {
		const report = parseClaudeUsageText("🟢 5h idle · 7d 89% · Fable 98%", NOW);

		expect(report.status).toBe("ok");

		expect(report.limits.map((l) => [l.id, l.usedPct])).toEqual([
			["claude:7d", 89],
			["claude:fable", 98],
		]);
	});

	it("parses agy -p /quota in both non-TTY TSV and TTY aligned formats", () => {
		const tsv = [
			"Gemini Models\tWeekly Limit Remaining\t87%\t2026-11-25T21:20:29Z",
			"Gemini Models\tFive Hour Limit Remaining\t64%\t2026-11-19T23:34:51Z",
			"Claude and GPT models\tWeekly Limit Remaining\t5%\t2026-11-26T07:01:27Z",
			"Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-11-19T23:35:28Z",
			"Gemini 4 Argon\tGemini 4 Argon Weekly Limit\t77%\t2026-11-25T18:58:44Z",
		].join("\n");
		const fromTsv = parseAgyQuota(tsv, NOW, TZ);

		expect(fromTsv.status).toBe("ok");

		expect(fromTsv.limits.map((l) => [l.id, l.usedPct])).toEqual([
			["google-ai:gemini-models:7d", 13],
			["google-ai:gemini-models:5h", 36],
			["google-ai:claude-and-gpt-models:7d", 95],
			["google-ai:claude-and-gpt-models:5h", 100],
			["google-ai:gemini-4-argon:7d", 23],
		]);

		expect(fromTsv.limits[0]?.resetAtMs).toBe(Date.parse("2026-11-25T21:20:29Z"));

		const tty = [
			"Quota:",
			"Gemini Models          Weekly Limit Remaining       94%  2026-11-25 15:20 CST",
			"Claude and GPT models  Five Hour Limit Remaining    0%   2026-11-19 17:35 CST",
		].join("\n");
		const fromTty = parseAgyQuota(tty, NOW, TZ);

		expect(fromTty.status).toBe("ok");

		expect(fromTty.limits.map((l) => [l.id, l.usedPct])).toEqual([
			["google-ai:gemini-models:7d", 6],
			["google-ai:claude-and-gpt-models:5h", 100],
		]);

		expect(fromTty.limits[0]?.resetAtMs).toBe(Date.parse("2026-11-25T21:20:00Z"));
	});

	it("reports no reset for an agy pool whose window has not started", () => {
		const report = parseAgyQuota(
			"Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
			NOW,
			TZ,
		);
		const limit = report.limits[0];

		expect(limit?.usedPct).toBe(0);
		expect(limit?.resetAtMs).toBeUndefined();
		expect(limit?.resetLabel).toBeUndefined();
		expect(limit?.windowId).toBeUndefined();
	});

	it("parses reset timestamps in both CST and UTC ISO formats", () => {
		expect(parseResetTimestamp("2026-11-25 15:20 CST")).toBe(Date.parse("2026-11-25T21:20:00Z"));
		expect(parseResetTimestamp("2026-11-25T21:20:29Z")).toBe(Date.parse("2026-11-25T21:20:29Z"));
		expect(parseResetTimestamp("N/A")).toBeUndefined();
	});

	it("interprets Codex rate limits", () => {
		const report = parseCodexRateLimits(
			{
				primary: { used_percent: 42, resets_at: Math.floor(NOW / 1_000) + 3_600 },
				secondary: { used_percent: 91, resets_at: Math.floor(NOW / 1_000) + 86_400 },
			},
			NOW,
			TZ,
		);

		expect(report.status).toBe("ok");

		expect(report.limits.map((l) => [l.id, l.usedPct])).toEqual([
			["codex:5h", 42],
			["codex:7d", 91],
		]);
	});

	it("uses the duration of a single Codex weekly window even in the primary slot", () => {
		const report = parseCodexRateLimits(
			{ primary: { used_percent: 83, window_minutes: 10_080, resets_at: NOW / 1_000 + 86_400 } },
			NOW,
			TZ,
		);

		expect(report.limits.map(({ id, usedPct }) => [id, usedPct])).toEqual([["codex:7d", 83]]);
	});

	it("distinguishes a disabled agy window from an unreported limit", () => {
		const report = parseAgyQuota(
			"Claude and GPT models\tWeekly Limit Remaining\t1%\t2026-11-26T07:01:27Z\n" +
				"Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t",
			NOW,
		);

		expect(report.inactiveLimits).toEqual(["google-ai:claude-and-gpt-models:5h"]);
		expect(report.limits).toHaveLength(1);
	});

	it("parses Cloudflare Workers AI neurons and 4006 cap hits", () => {
		const raw = {
			data: {
				viewer: {
					accounts: [
						{
							aiInferenceAdaptiveGroups: [
								{
									count: 347,
									dimensions: { errorCode: 0, modelId: "@cf/cloudflare/clef" },
									sum: { totalNeurons: 32_115.85 },
								},
								{
									count: 30,
									dimensions: { errorCode: 4006, modelId: "@cf/cloudflare/clef" },
									sum: { totalNeurons: 0 },
								},
								{
									count: 378,
									dimensions: { errorCode: 0, modelId: "@cf/cloudflare/clef-flash" },
									sum: { totalNeurons: 5_953.49 },
								},
							],
						},
					],
				},
			},
			errors: null,
		};
		const report = parseCloudflareNeurons(raw, "2026-11-19", 10_000);

		expect(report.status).toBe("ok");
		expect(report.summary).toContain("38,069/10,000 neurons (380.7%)");
		expect(report.summary).toContain("30 cap hits (4006)");
		expect(report.limits[0]?.id).toBe("cloudflare-ai:daily");
		expect(report.limits[0]?.usedPct).toBe(380.7);
		expect(report.limits[0]?.windowId).toBe("2026-11-19");
	});

	it("parses GitHub Actions private-repo compute costs and excludes public repos", () => {
		const raw = {
			usageItems: [
				{
					product: "actions",
					sku: "Actions Linux",
					quantity: 74_634,
					unitType: "Minutes",
					repositoryName: "monorepo",
				},
				{
					product: "actions",
					sku: "Actions Linux",
					quantity: 177,
					pricePerUnit: 0.006,
					unitType: "Minutes",
					repositoryName: "hermes-cc-link",
				},
				{
					product: "actions",
					sku: "Actions Windows",
					quantity: 50,
					pricePerUnit: 0.01,
					unitType: "Minutes",
					repositoryName: "private-win",
				},
				{
					product: "actions",
					sku: "Actions storage",
					quantity: 35,
					unitType: "GigabyteHours",
					repositoryName: "hermes-cc-link",
				},
			],
		};
		const report = parseGitHubActionsUsage(raw, new Set(["monorepo"]), 2026, 11, 12, "PetalNet");

		expect(report.status).toBe("ok");
		// $1.062 Linux + $0.50 Windows = 13% of the $12 allowance.
		expect(report.limits[0]?.usedPct).toBe(13);
		expect(report.limits[0]?.windowId).toBe("2026-11");
		expect(report.summary).toContain("$1.56/$12.00 private compute");
		expect(report.summary).toContain("public 74,634 min");
	});

	it("parses T-Mobile data budget cycle and priority week", () => {
		const raw = {
			cycle: "2026-11-13",
			last: {
				t: "2026-11-19T14:15:01-06:00",
				total_gb: 496.05,
				pct: 41.34,
				budget_gb: 1200,
				cycle_start: "2026-11-13T00:00:00-06:00",
				cycle_end: "2026-12-13T00:00:00-06:00",
				week_start: "2026-11-16T00:00:00-06:00",
				priority_week_gb: 271.14,
				priority_week_budget_gb: 200,
				priority_week_pct: 135.57,
			},
		};
		const report = parseTMobileBudget(raw, NOW, TZ);

		expect(report.status).toBe("ok");

		expect(report.limits.map((l) => [l.id, l.usedPct, l.windowId])).toEqual([
			["tmobile:cycle", 41.3, "cycle:2026-11-13"],
			["tmobile:priority-week", 135.6, "week:2026-11-16"],
		]);

		expect(report.summary).toContain("496.1/1,200 GB (41.3%");
		expect(report.summary).toContain("priority wk 271.1/200 GB (135.6%)");
	});
});

describe("token safety and reader behavior", () => {
	const baseConfig: SourceConfig = sourceConfigFromEnv({ HOME: "/nonexistent" });

	it("reads Cloudflare token once from vault and never exposes it on error", async () => {
		const secret = "cf-super-secret-token-value-12345";
		let vaultCalls = 0;
		const deps: SourceDeps = {
			now: () => NOW,
			exec: (cmd, args) => {
				expect(cmd).toBe("vault");
				expect(args).toEqual(["get", "cf-janet-full-token"]);
				vaultCalls += 1;

				return Promise.resolve({ code: 0, stdout: `${secret}\n`, stderr: "" });
			},
			http: (_url, init) => {
				expect(init.headers?.["Authorization"]).toBe(`Bearer ${secret}`);

				return Promise.resolve({ status: 500, ok: false, text: "internal error" });
			},
			readFile: () => "",
		};

		const report = await readCloudflareAi(baseConfig, deps);

		expect(vaultCalls).toBe(1);
		expect(report.status).toBe("error");
		expect(JSON.stringify(report)).not.toContain(secret);
	});

	it("reads GitHub PAT once and never exposes it in output", async () => {
		const secret = "ghp_superSecretPat987654321";
		let readCalls = 0;
		const deps: SourceDeps = {
			now: () => NOW,
			exec: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
			http: (url, init) => {
				expect(init.headers?.["Authorization"]).toBe(`Bearer ${secret}`);

				if (url.includes("/repos?")) {
					return Promise.resolve({
						status: 200,
						ok: true,
						text: JSON.stringify([{ name: "monorepo" }]),
					});
				}

				if (url.includes("/billing/usage")) {
					return Promise.resolve({ status: 403, ok: false, text: "forbidden" });
				}

				return Promise.resolve({
					status: 200,
					ok: true,
					text: JSON.stringify({ plan: { name: "free" } }),
				});
			},
			readFile: () => {
				readCalls += 1;

				return `${secret}\n`;
			},
		};

		const report = await readGitHubActions(baseConfig, deps);

		expect(readCalls).toBe(1);
		expect(report.status).toBe("error");
		expect(JSON.stringify(report)).not.toContain(secret);
	});

	it("reads Codex from its usage reader, keeping every window OpenAI reports", async () => {
		const nowSec = Math.floor(NOW / 1_000);
		const calls: string[][] = [];
		const answer = (stdout: string, code = 0): SourceDeps => ({
			now: () => NOW,
			exec: (command, args) => {
				calls.push([command, ...args]);

				return Promise.resolve({ code, stdout, stderr: "" });
			},
			http: () => Promise.resolve({ status: 200, ok: true, text: "" }),
			readFile: () => "",
		});
		const snapshot = {
			// Filled from the shared allowance below, which must not also alert under its own id.
			five_hour_pct: 30,
			five_hour_resets_at: nowSec + 3_600,
			seven_day_pct: 100,
			seven_day_resets_at: nowSec + 86_400,
			plan: "prolite",
			scraped_at: nowSec,
			snapshot_age_sec: 0,
			awaiting: false,
			rate_limit_reached_type: "rate_limit_reached",
			source: "live",
			windows: [
				{
					id: "rate_limit.primary_window",
					used_pct: 100,
					window_minutes: 10_080,
					resets_at: nowSec + 86_400,
				},
				{
					id: "shared_allowance.five_hour",
					used_pct: 30,
					window_minutes: 300,
					resets_at: nowSec + 3_600,
				},
			],
		};
		const report = await readCodex(baseConfig, answer(JSON.stringify(snapshot)));

		expect(calls[0]?.slice(1)).toEqual([baseConfig.codexUsageScript, "--json"]);

		// The collector republishes the reader's own snapshot instead of asking OpenAI again.
		expect(report.raw).toEqual(snapshot);

		expect(report).toMatchObject({
			status: "ok",
			plan: "prolite",
			observedAtMs: nowSec * 1_000,
			inactiveLimits: [],
		});

		// Each window appears once, under the id its length gives it.
		expect(report.limits.map(({ id, usedPct }) => [id, usedPct])).toEqual([
			["codex:5h", 30],
			["codex:7d", 100],
		]);

		expect(report.summary).toContain("limit reached");

		const failed = await readCodex(baseConfig, answer("", 1));

		expect(failed.status).toBe("error");
		expect(failed.limits).toEqual([]);
		expect(failed.raw).toBeUndefined();
	});

	it("counts only the Amp row of `amp usage --details`, never linked subscriptions", async () => {
		const details = `# Usage

**Individual credits:** $6.72 remaining (set up auto-reload to avoid running out)
**Claude Subscription:** weekly limit 70% remaining, resets in 5 days (2026-12-08T10:00Z); last seen 20 seconds ago while Amp used it - https://ampcode.com/settings/model-routing
**ChatGPT Subscription (Legacy) "someone's subscription":** usage unavailable right now; paused by Amp after reaching a usage limit, resumes in 5 days (2026-12-08T04:34Z) - https://ampcode.com/settings/model-routing
**ChatGPT Subscription "ChatGPT":** weekly limit 97% remaining, resets in 6 days (2026-12-09T05:11Z) - https://ampcode.com/settings/model-routing

Range: 2026-11-23T20:04:11.138Z to 2026-11-30T20:04:11.138Z (end exclusive; trailing 7 days)
Total tokens: 1,802,125,835
Total recorded cost: $3.28

## From

Sorted by recorded cost. Amp is usage billed to Amp; other sources are linked model provider connections.

| Source | Tokens | Recorded cost |
| --- | ---: | ---: |
| Amp | 7,838,918 | $3.28 |
| Claude Subscription | 1,794,286,917 | $0.00 |

## Models

| Model | Uncached input | Cache read | Cache write | Output | Tokens | Recorded cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Opus 5.5 | 20,639 | 1,633,236,359 | 47,611,875 | 5,482,475 | 1,686,351,348 | $0.00 |
`;
		const calls: string[][] = [];
		const deps: SourceDeps = {
			now: () => NOW,
			exec: (command, args) => {
				calls.push([command, ...args]);

				return Promise.resolve({ code: 0, stdout: details, stderr: "" });
			},
			http: () => Promise.resolve({ status: 200, ok: true, text: "" }),
			readFile: () => "",
		};
		const report = await readAmp(sourceConfigFromEnv({ HOME: "/nonexistent" }), deps);

		expect(calls).toEqual([["amp", "usage", "--details"]]);

		// The Amp row alone; a sum of the table would be 1,802,125,835 tokens.
		expect(report).toMatchObject({
			status: "ok",
			limits: [],
			billed: { rangeDays: 7, usd: 3.28, tokens: 7_838_918 },
		});

		expect(report.summary).toBe(
			"individual credits $6.72 · Amp-billed 7d $3.28 (7,838,918 tokens) · linked subscriptions not counted here",
		);

		// Each linked subscription is its own account. The paused legacy one is fully used until it
		// resumes; an unnamed line is named after its kind.
		expect(report.subscriptions).toEqual([
			{
				service: "claude",
				account: "Claude Subscription",
				observedAtMs: NOW - 20_000,
				limits: [
					expect.objectContaining({
						id: "claude:7d",
						usedPct: 30,
						resetAtMs: Date.parse("2026-12-08T10:00:00Z"),
					}),
				],
			},
			{
				service: "codex",
				account: "someone's subscription",
				limits: [
					expect.objectContaining({
						id: "codex:7d",
						usedPct: 100,
						resetAtMs: Date.parse("2026-12-08T04:34:00Z"),
						detail: "paused by Amp at its limit",
					}),
				],
			},
			{
				service: "codex",
				account: "ChatGPT",
				limits: [
					expect.objectContaining({
						id: "codex:7d",
						usedPct: 3,
						resetAtMs: Date.parse("2026-12-09T05:11:00Z"),
					}),
				],
			},
		]);

		// Two Claude plans side by side, with a 5-hour window and a model's own weekly limit. A
		// window whose reset has passed is no longer the current one.
		const twoPlans = `**Individual credits:** $4.34 remaining
**Claude Subscription "Claude 100 Builder":** 5-hour limit 90% remaining, resets in 1 hour (2026-11-19T21:00Z); weekly limit 80% remaining, resets in 6 days (2026-11-25T18:00Z); last seen 10 seconds ago while Amp used it - https://ampcode.com/settings/model-routing
**Claude Subscription "Claude Main":** 5-hour limit 40% remaining, resets in 0 minutes (2026-11-19T20:00Z); weekly limit 12% remaining, resets in 2 days (2026-11-22T10:00Z); Fable weekly limit 83% remaining, resets in 2 days (2026-11-22T10:00Z); last seen 15 hours ago while Amp used it - https://ampcode.com/settings/model-routing
**ChatGPT Subscription (Legacy) "OAI 20 4mo free":** usage unavailable right now - https://ampcode.com/settings/model-routing
`;

		expect(
			parseAmpUsage(twoPlans, NOW).subscriptions?.map(({ account, observedAtMs, limits }) => ({
				account,
				observedAtMs,
				limits: limits.map(({ id, usedPct, resetAtMs }) => ({ id, usedPct, resetAtMs })),
			})),
		).toEqual([
			{
				account: "Claude 100 Builder",
				observedAtMs: NOW - 10_000,
				limits: [
					{ id: "claude:5h", usedPct: 10, resetAtMs: Date.parse("2026-11-19T21:00:00Z") },
					{ id: "claude:7d", usedPct: 20, resetAtMs: Date.parse("2026-11-25T18:00:00Z") },
				],
			},
			{
				account: "Claude Main",
				observedAtMs: NOW - 15 * 3_600_000,
				limits: [
					{ id: "claude:7d", usedPct: 88, resetAtMs: Date.parse("2026-11-22T10:00:00Z") },
					{ id: "claude:fable", usedPct: 17, resetAtMs: Date.parse("2026-11-22T10:00:00Z") },
				],
			},
			{ account: "OAI 20 4mo free", observedAtMs: undefined, limits: [] },
		]);

		// Once it resumes, the legacy subscription reports its own remaining share.
		const resumed = details.replace(
			/usage unavailable right now; paused by Amp after reaching a usage limit, resumes in 5 days/u,
			"weekly limit 87.9% remaining, resets in 5 days",
		);

		expect(parseAmpUsage(resumed, NOW).subscriptions?.[1]?.limits).toEqual([
			expect.objectContaining({ usedPct: 12.1, resetAtMs: Date.parse("2026-12-08T04:34:00Z") }),
		]);

		expect(report.summary).not.toContain("1,794,286,917");
		expect(report.summary).not.toContain("1,802,125,835");

		// Only linked usage in the range: Amp billed nothing, which is not the same as unreadable.
		expect(parseAmpUsage(details.replace(/^\| Amp \|.*\n/mu, ""), NOW).billed).toEqual({
			rangeDays: 7,
			usd: 0,
			tokens: 0,
		});
	});

	it("reads the Amp credit balance and the local LLM's state without a model call", async () => {
		expect(
			parseAmpUsage("**Individual credits:** $6.72 remaining (set up auto-reload)", NOW),
		).toMatchObject({
			status: "ok",
			summary: "individual credits $6.72",
		});

		expect(parseAmpUsage("Signed in as someone", NOW).status).toBe("error");

		const routes: Record<string, unknown> = {
			"/health": { status: "ok" },
			"/slots": [
				{ id: 0, is_processing: true },
				{ id: 1, is_processing: false },
			],
			"/props": { model_path: "C:\\llm\\models\\Qwen-A3B.gguf" },
		};
		const asked: string[] = [];
		const deps: SourceDeps = {
			now: () => NOW,
			exec: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
			http: (url, init) => {
				asked.push(url);

				const path = new URL(url).pathname;
				const authorization = init.headers?.["Authorization"];

				if (authorization !== (path === "/health" ? undefined : "Bearer fixture-key")) {
					return Promise.resolve({ status: 401, ok: false, text: "" });
				}

				const body = routes[path];

				return Promise.resolve(
					body === undefined
						? { status: 404, ok: false, text: "" }
						: { status: 200, ok: true, text: JSON.stringify(body) },
				);
			},
			readFile: (path) => (path === "/quota/key" ? "fixture-key\n" : ""),
		};
		const config = sourceConfigFromEnv({
			QUOTA_LOCAL_LLM_URL: "http://llm.test:8080",
			QUOTA_LOCAL_LLM_KEY_FILE: "/quota/key",
		});
		const up = await readLocalLlm(config, deps);

		expect(up).toMatchObject({
			status: "ok",
			summary: "up · Qwen-A3B · 1/2 slots busy",
			limits: [],
		});

		expect(asked.every((url) => !url.includes("/v1/"))).toBe(true);
		asked.length = 0;
		routes["/props"] = { model_path: "C:\\llm\\models\\Qwen-A3B.gguf", is_sleeping: true };

		expect((await readLocalLlm(config, deps)).summary).toBe(
			"up · Qwen-A3B · idle (model unloaded)",
		);

		expect(asked.map((url) => new URL(url).pathname)).toEqual(["/health", "/props"]);

		expect(await readLocalLlm({ ...config, localLlmKeyFile: "/empty" }, deps)).toMatchObject({
			status: "error",
			summary: "up · API key file unreadable or empty",
		});

		routes["/health"] = { status: "loading model" };

		expect(await readLocalLlm(baseConfig, deps)).toMatchObject({ status: "error" });
	});

	it("marks a source stale when its reading is old, and unread sources as errors", () => {
		const report: ServiceReport = { service: "codex", status: "ok", summary: "7d 1%", limits: [] };

		expect(withHealth({ ...report, observedAtMs: NOW - 60_000 }, NOW).health).toBe("ok");
		expect(withHealth({ ...report, observedAtMs: NOW - 3_600_000 }, NOW).health).toBe("stale");
		expect(withHealth({ ...report, status: "signed-out" }, NOW).health).toBe("error");
	});
});

describe("report formatting", () => {
	it("formats one line per service", () => {
		const text = formatReport([
			{ service: "claude", status: "ok", summary: "5h idle · 7d 63%", limits: [] },
			{ service: "codex", status: "signed-out", summary: "signed out", limits: [] },
			{ service: "tmobile", status: "error", summary: "down", limits: [], error: "ssh failed" },
		]);

		expect(text.split("\n")).toHaveLength(3);
		expect(text).toContain("claude          5h idle · 7d 63%");
		expect(text).toContain("codex           signed out");
		expect(text).toContain("tmobile         error: ssh failed");
	});

	it("turns a source that throws into that source's error, keeping every other report", async () => {
		// A command that cannot be started, such as a script without a shebang, throws from spawn.
		const deps: SourceDeps = {
			now: () => NOW,
			exec: (command) =>
				command.endsWith("claude-usage")
					? Promise.reject(
							Object.assign(new Error("spawn ENOEXEC /secret/arg"), { code: "ENOEXEC" }),
						)
					: Promise.resolve({ code: 1, stdout: "", stderr: "" }),
			http: () => Promise.resolve({ status: 500, ok: false, text: "" }),
			readFile: () => {
				throw new Error("missing");
			},
		};
		const reports = await readAllServices(
			sourceConfigFromEnv({ HOME: "/nonexistent", XDG_CACHE_HOME: "/dev/null" }),
			deps,
		);

		expect(reports.map((r) => r.service)).toEqual([
			"claude",
			"google-ai",
			"codex",
			"cloudflare-ai",
			"github-actions",
			"tmobile",
			"amp",
			"local-llm",
			"meta",
		]);

		// Only the source that threw is replaced; the rest are their readers' own reports.
		expect(
			reports.filter((r) => r.error?.startsWith("source failed")).map((r) => r.service),
		).toEqual(["claude"]);

		expect(reports[0]).toMatchObject({
			status: "error",
			health: "error",
			error: "source failed (ENOEXEC)",
		});

		expect(JSON.stringify(reports)).not.toContain("/secret/arg");
		expect(reports[8]).toMatchObject({ service: "meta", status: "error", limits: [] });
	});
});
