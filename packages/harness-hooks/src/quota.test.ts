import { execFile } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

import type { ServiceReport } from "@petalnet/usage";
import { sourceConfigFromEnv } from "@petalnet/usage";

import type { WatchConfig, WatchDeps, WatchState } from "./quota-watch.ts";
import {
	DEFAULT_THRESHOLDS,
	highestCrossedThreshold,
	isSameWindow,
	loadState,
	runCheck,
	saveState,
} from "./quota-watch.ts";

const NOW = Date.parse("2026-11-19T20:15:00Z");
const QUOTA_CLI = path.join(import.meta.dirname, "quota.ts");
const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "quota-test-"));

	tempDirs.push(dir);

	return dir;
}

afterAll(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("threshold watcher and state deduplication", () => {
	function makeWatchEnv(
		reports: () => ServiceReport[],
		injectOk = true,
	): {
		config: WatchConfig;
		deps: WatchDeps;
		injections: { prompt: string; source: string; key: string }[];
		getState: () => WatchState;
	} {
		let state: WatchState = { version: 1, limits: {} };
		let exists = false;
		const injections: { prompt: string; source: string; key: string }[] = [];
		const config: WatchConfig = {
			stateFile: "/tmp/virtual-state.json",
			injectCommand: "/bin/false",
			thresholds: [...DEFAULT_THRESHOLDS],
			source: sourceConfigFromEnv({ HOME: "/nonexistent" }),
		};
		const deps: WatchDeps = {
			now: () => NOW,
			readServices: () => Promise.resolve(reports()),
			inject: (prompt, source, key) => {
				injections.push({ prompt, source, key });

				return { ok: injectOk, output: injectOk ? "queued 1" : "hub down" };
			},
			stateExists: () => exists,
			loadState: () => state,
			saveState: (_path, next) => {
				state = next;
				exists = true;
			},
		};

		return { config, deps, injections, getState: () => state };
	}

	it("selects highest crossed threshold and tolerates reset timestamp jitter", () => {
		expect(highestCrossedThreshold(87.9, [88, 98])).toBeUndefined();
		expect(highestCrossedThreshold(88, [88, 98])).toBe(88);
		expect(highestCrossedThreshold(97.9, [88, 98])).toBe(88);
		expect(highestCrossedThreshold(98, [88, 98])).toBe(98);
		expect(highestCrossedThreshold(380.7, [88, 98])).toBe(98);

		const recorded = {
			windowId: "2026-11-24T10:00Z",
			resetAtMs: Date.parse("2026-11-24T10:00:00Z"),
			alertedThreshold: 88,
			alertedAt: "2026-11-19T20:00:00Z",
			alertedPct: 89,
		};

		// Two minutes of API clock jitter across a bucket boundary is still the same window.
		expect(
			isSameWindow(recorded, {
				id: "claude:7d",
				label: "Claude 7d",
				usedPct: 90,
				windowId: "2026-11-24T10:30Z",
				resetAtMs: Date.parse("2026-11-24T10:02:00Z"),
			}),
		).toBe(true);

		// A 7-day reset is a new window.
		expect(
			isSameWindow(recorded, {
				id: "claude:7d",
				label: "Claude 7d",
				usedPct: 90,
				windowId: "2026-12-01T10:00Z",
				resetAtMs: Date.parse("2026-12-01T10:00:00Z"),
			}),
		).toBe(false);
	});

	it("injects exactly once at 88%, once more at 98%, and again after a reset window rollover", async () => {
		let pct = 60;
		let resetAt = Date.parse("2026-11-24T10:00:00Z");
		let windowId = "2026-11-24T10:00Z";
		const env = makeWatchEnv(() => [
			{
				service: "claude",
				status: "ok",
				summary: `7d ${String(pct)}%`,
				limits: [
					{
						id: "claude:7d",
						label: "Claude 7d",
						usedPct: pct,
						windowId,
						resetAtMs: resetAt,
						resetLabel: "Nov 24 04:00",
					},
				],
			},
		]);

		// Below 88%: no injection.
		const r1 = await runCheck(env.config, env.deps);

		expect(r1.injected).toHaveLength(0);
		expect(env.injections).toHaveLength(0);

		// Crosses 88%: injects once.
		pct = 90;
		const r2 = await runCheck(env.config, env.deps);

		expect(r2.injected).toHaveLength(1);
		expect(r2.injected[0]?.threshold).toBe(88);
		expect(env.injections).toHaveLength(1);
		expect(env.injections[0]?.source).toBe("quota-watch");
		expect(env.injections[0]?.key).toBe("quota:claude:7d:88:2026-11-24T10:00Z");

		// Stays at 93% with 2-minute reset jitter: no duplicate injection.
		pct = 93;
		resetAt += 2 * 60_000;
		const r3 = await runCheck(env.config, env.deps);

		expect(r3.injected).toHaveLength(0);
		expect(env.injections).toHaveLength(1);

		// Crosses 98% in the same window: injects once at 98% tier.
		pct = 98.5;
		const r4 = await runCheck(env.config, env.deps);

		expect(r4.injected).toHaveLength(1);
		expect(r4.injected[0]?.threshold).toBe(98);
		expect(env.injections).toHaveLength(2);

		// Stays at 100%: no further injection in this window.
		pct = 100;
		const r5 = await runCheck(env.config, env.deps);

		expect(r5.injected).toHaveLength(0);
		expect(env.injections).toHaveLength(2);

		// Next reset window (+7 days): resets and fires once again when >= 88%.
		resetAt = Date.parse("2026-12-01T10:00:00Z");
		windowId = "2026-12-01T10:00Z";
		pct = 89;
		const r6 = await runCheck(env.config, env.deps);

		expect(r6.injected).toHaveLength(1);
		expect(r6.injected[0]?.threshold).toBe(88);
		expect(env.injections).toHaveLength(3);
	});

	it("injects only once at 98% when jumping straight from 0% to 99%", async () => {
		const env = makeWatchEnv(() => [
			{
				service: "cloudflare-ai",
				status: "ok",
				summary: "9,900/10,000 neurons (99%)",
				limits: [
					{
						id: "cloudflare-ai:daily",
						label: "Cloudflare Workers AI daily neurons",
						usedPct: 99,
						windowId: "2026-11-19",
					},
				],
			},
		]);

		const r1 = await runCheck(env.config, env.deps);
		const r2 = await runCheck(env.config, env.deps);

		expect(r1.injected).toHaveLength(1);
		expect(r1.injected[0]?.threshold).toBe(98);
		expect(r2.injected).toHaveLength(0);
		expect(env.injections).toHaveLength(1);
	});

	it("does not record state when cc-link-inject fails, so the next tick retries", async () => {
		let shouldSucceed = false;
		const env = makeWatchEnv(() => [
			{
				service: "tmobile",
				status: "ok",
				summary: "1,100/1,200 GB (91.7%)",
				limits: [
					{
						id: "tmobile:cycle",
						label: "T-Mobile cycle data",
						usedPct: 91.7,
						windowId: "cycle:2026-11-13",
					},
				],
			},
		]);

		env.deps.inject = (prompt, source, key) => {
			env.injections.push({ prompt, source, key });

			return { ok: shouldSucceed, output: shouldSucceed ? "queued" : "unreachable" };
		};

		const failed = await runCheck(env.config, env.deps);

		expect(failed.injected).toHaveLength(0);
		expect(failed.injectErrors).toHaveLength(1);
		expect(env.getState().limits["tmobile:cycle"]).toBeUndefined();

		shouldSucceed = true;
		const retried = await runCheck(env.config, env.deps);

		expect(retried.injected).toHaveLength(1);
		expect(retried.injectErrors).toHaveLength(0);
		expect(env.getState().limits["tmobile:cycle"]?.alertedThreshold).toBe(88);
	});

	it("persists state atomically on disk", () => {
		const dir = makeTempDir();
		const stateFile = path.join(dir, "nested", "state.json");

		expect(loadState(stateFile)).toEqual({ version: 1, limits: {} });

		saveState(stateFile, {
			version: 1,
			limits: {
				"claude:7d": {
					windowId: "2026-11-24T10:00Z",
					resetAtMs: Date.parse("2026-11-24T10:00:00Z"),
					alertedThreshold: 88,
					alertedAt: "2026-11-19T20:15:00.000Z",
					alertedPct: 89,
				},
			},
		});

		expect(existsSync(stateFile)).toBe(true);
		expect(loadState(stateFile).limits["claude:7d"]?.alertedThreshold).toBe(88);
	});
});

describe("quota CLI end-to-end simulation", () => {
	it("prints six lines and fires a simulated threshold crossing exactly once", async () => {
		const dir = makeTempDir();
		const binDir = path.join(dir, "bin");
		const stateFile = path.join(dir, "state.json");
		const injectLog = path.join(dir, "injections.log");
		const tokenFile = path.join(dir, "github-pat");
		const tmobileFile = path.join(dir, "data-budget.json");

		mkdirSync(binDir, { recursive: true });
		writeFileSync(tokenFile, "ghp_test_token\n", "utf8");

		writeFileSync(
			tmobileFile,
			JSON.stringify({
				cycle: "2026-11-13",
				last: {
					t: new Date().toISOString(),
					total_gb: 496.05,
					pct: 41.34,
					budget_gb: 1200,
					cycle_end: "2026-12-13T00:00:00-06:00",
				},
			}),
			"utf8",
		);

		const writeScript = (name: string, body: string) => {
			const scriptPath = path.join(binDir, name);

			writeFileSync(scriptPath, `#!/bin/sh\n${body}\n`, "utf8");
			chmodSync(scriptPath, 0o755);

			return scriptPath;
		};

		const claudePctFile = path.join(dir, "claude-pct");
		const claudeResetFile = path.join(dir, "claude-reset");

		writeFileSync(claudePctFile, "90", "utf8");
		writeFileSync(claudeResetFile, "2026-11-24T10:00:00Z", "utf8");

		const claudeCmd = writeScript(
			"usage",
			`pct=$(cat "${claudePctFile}")
reset=$(cat "${claudeResetFile}")
printf '{"five_hour_pct":0,"five_hour_resets_at":0,"seven_day_pct":%s,"seven_day_resets_at_iso":"%s","scraped_at":%s,"raw":{"limits":[]}}\n' "$pct" "$reset" "$(date +%s)"`,
		);
		const agyCmd = writeScript(
			"agy",
			`printf 'Gemini Models\\tWeekly Limit Remaining\\t90%%\\t2026-11-25T21:20:00Z\\n'`,
		);
		const codexScript = path.join(dir, "codex-usage.mjs");

		writeFileSync(
			codexScript,
			`console.log(JSON.stringify({ awaiting: false, plan: "plus", seven_day_pct: 12, five_hour_pct: null, scraped_at: Math.floor(Date.now() / 1000), snapshot_age_sec: 0 }))`,
		);

		const ampCmd = writeScript(
			"amp",
			`[ "$*" = "usage --details" ] || exit 1
echo '**Individual credits:** $6.72 remaining'`,
		);
		const vaultCmd = writeScript("vault", `echo "cf_test_token"`);
		const injectCmd = writeScript(
			"cc-link-inject",
			`body=$(cat)
printf '%s | %s\\n' "$*" "$body" >> "${injectLog}"`,
		);

		const server = http.createServer((req, res) => {
			res.setHeader("Content-Type", "application/json");

			if (req.url === "/llm/health") {
				res.end(JSON.stringify({ status: "ok" }));

				return;
			}

			if (req.url === "/graphql") {
				res.end(
					JSON.stringify({
						data: {
							viewer: {
								accounts: [
									{
										aiInferenceAdaptiveGroups: [
											{
												count: 10,
												dimensions: { errorCode: 0, modelId: "@cf/test" },
												sum: { totalNeurons: 2_500 },
											},
										],
									},
								],
							},
						},
						errors: null,
					}),
				);

				return;
			}

			if (req.url?.includes("/repos?")) {
				res.end(JSON.stringify([{ name: "monorepo" }]));

				return;
			}

			if (req.url?.includes("/billing/usage")) {
				res.end(
					JSON.stringify({
						usageItems: [
							{
								product: "actions",
								sku: "Actions Linux",
								quantity: 200,
								pricePerUnit: 0.006,
								unitType: "Minutes",
								repositoryName: "hermes-cc-link",
							},
						],
					}),
				);

				return;
			}

			res.end(JSON.stringify({ plan: { name: "free" } }));
		});

		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", () => {
				resolve();
			});
		});

		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		const env: NodeJS.ProcessEnv = {
			...process.env,
			QUOTA_STATE_FILE: stateFile,
			QUOTA_INJECT: injectCmd,
			QUOTA_CLAUDE_USAGE_CMD: claudeCmd,
			QUOTA_AGY_CMD: agyCmd,
			QUOTA_CODEX_USAGE_SCRIPT: codexScript,
			QUOTA_AMP_CMD: ampCmd,
			QUOTA_LOCAL_LLM_URL: `http://127.0.0.1:${String(port)}/llm`,
			QUOTA_VAULT_CMD: vaultCmd,
			QUOTA_CF_GRAPHQL_URL: `http://127.0.0.1:${String(port)}/graphql`,
			QUOTA_GITHUB_TOKEN_FILE: tokenFile,
			QUOTA_GITHUB_API_URL: `http://127.0.0.1:${String(port)}`,
			QUOTA_TMOBILE_FILE: tmobileFile,
		};

		try {
			// 1. `quota` prints one line per source, and with --log appends the same reading as one line.
			const log = path.join(dir, "logs", "usage.jsonl");
			const { stdout: statusOut } = await execFileAsync(
				process.execPath,
				["--no-warnings", QUOTA_CLI, "--log", log],
				{ env, encoding: "utf8" },
			).catch((error: unknown) => error as { stdout: string });

			expect(statusOut.trim().split("\n")).toHaveLength(9);
			expect(statusOut).toContain("claude          5h idle · 7d 90%");
			expect(statusOut).toContain("codex           [plus] 7d 12%");
			expect(statusOut).toContain("amp             [credits] individual credits $6.72");
			expect(statusOut).toContain("local-llm       [local] up · load unknown");

			const logged = JSON.parse(readFileSync(log, "utf8")) as {
				at: unknown;
				services: { service: string; health?: string; plan?: string }[];
			};
			const logLine = (service: string) => logged.services.find((r) => r.service === service);

			expect(typeof logged.at).toBe("string");
			expect(logLine("codex")).toMatchObject({ health: "ok", plan: "plus" });
			expect(logLine("meta")?.health).toBe("error");

			// 2. First `quota check` at 90% injects exactly once, silent on stdout.
			const { stdout: check1 } = await execFileAsync(
				process.execPath,
				["--no-warnings", QUOTA_CLI, "check"],
				{ env, encoding: "utf8" },
			);

			expect(check1).toBe("");
			const linesAfter1 = readFileSync(injectLog, "utf8").trim().split("\n");

			expect(linesAfter1).toHaveLength(1);
			expect(linesAfter1[0]).toContain("--source quota-watch");
			expect(linesAfter1[0]).toContain("Claude 7d (claude) crossed 88% used");

			// 3. Second `quota check` in the same reset window does NOT inject again.
			await execFileAsync(process.execPath, ["--no-warnings", QUOTA_CLI, "check"], {
				env,
				encoding: "utf8",
			});

			const linesAfter2 = readFileSync(injectLog, "utf8").trim().split("\n");

			expect(linesAfter2).toHaveLength(1);

			// 4. Advance to next reset window: injects once for the new window.
			writeFileSync(claudeResetFile, "2026-12-01T10:00:00Z", "utf8");

			await execFileAsync(process.execPath, ["--no-warnings", QUOTA_CLI, "check"], {
				env,
				encoding: "utf8",
			});

			const linesAfter3 = readFileSync(injectLog, "utf8").trim().split("\n");

			expect(linesAfter3).toHaveLength(2);
		} finally {
			await new Promise<void>((resolve) => {
				server.close(() => {
					resolve();
				});
			});
		}
	});
});
