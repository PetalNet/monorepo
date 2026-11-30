// GitHub Actions: PetalNet org monthly Actions compute dollars (token from shared/github-pat).
import { isRecord, asNumber, asString, fmtInt, fmtPct, formatDateShort } from "./shared.ts";
import type { ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

// GitHub deducts eligible compute costs, not OS-weighted minutes, from these USD allowances.
// https://docs.github.com/en/billing/concepts/product-billing/github-actions
// https://docs.github.com/en/billing/reference/product-usage-included
const PLAN_INCLUDED_COMPUTE: Record<string, number> = {
	free: 12,
	team: 18,
	pro: 18,
	enterprise: 300,
};

/** Parses GitHub billing amounts against the monthly included compute allowance in USD. */
export function parseGitHubActionsUsage(
	raw: unknown,
	publicRepos: ReadonlySet<string>,
	year: number,
	month: number,
	includedCompute: number,
	org: string,
): ServiceReport {
	if (!isRecord(raw) || !Array.isArray(raw["usageItems"])) {
		return {
			service: "github-actions",
			status: "error",
			summary: "unexpected github billing payload",
			limits: [],
			error: "unexpected github billing payload",
		};
	}

	let privateCompute = 0;
	let publicMinutes = 0;

	for (const item of raw["usageItems"]) {
		if (!isRecord(item)) {
			continue;
		}

		const product = asString(item["product"])?.toLowerCase();
		const unit = asString(item["unitType"])?.toLowerCase();

		if (product !== "actions" || unit !== "minutes") {
			continue;
		}

		const quantity = asNumber(item["quantity"]) ?? 0;
		const repo = asString(item["repositoryName"]) ?? "";

		if (repo !== "" && publicRepos.has(repo)) {
			publicMinutes += quantity;
		} else {
			const grossAmount = asNumber(item["grossAmount"]);
			const pricePerUnit = asNumber(item["pricePerUnit"]);
			const amount =
				grossAmount ?? (pricePerUnit === undefined ? undefined : quantity * pricePerUnit);

			if (amount === undefined || amount < 0) {
				return {
					service: "github-actions",
					status: "error",
					summary: "missing github compute billing amount",
					limits: [],
					error: "missing github compute billing amount",
				};
			}

			privateCompute += amount;
		}
	}

	const usedPct = Math.round((privateCompute / includedCompute) * 1000) / 10;
	const windowId = `${String(year)}-${String(month).padStart(2, "0")}`;
	const resetAtMs = Date.UTC(year, month, 1);
	const resetLabel = formatDateShort(resetAtMs, "UTC");
	const detail = `$${privateCompute.toFixed(2)}/$${includedCompute.toFixed(2)} private compute`;

	return {
		service: "github-actions",
		status: "ok",
		summary: `${detail} (${fmtPct(usedPct)}%) · public ${fmtInt(publicMinutes)} min · resets ${resetLabel}`,
		limits: [
			{
				id: "github-actions:compute",
				label: `GitHub Actions (${org} private)`,
				usedPct,
				windowId,
				resetAtMs,
				resetLabel: `${resetLabel} UTC`,
				detail,
			},
		],
	};
}

/** Reads GitHub Actions compute costs for the configured org from the GitHub billing API. */
export async function readGitHubActions(
	config: SourceConfig,
	deps: SourceDeps,
): Promise<ServiceReport> {
	let token: string;

	try {
		token = deps.readFile(config.githubTokenFile).trim();
	} catch {
		return {
			service: "github-actions",
			status: "error",
			summary: "cannot read github token file",
			limits: [],
			error: "cannot read github token file",
		};
	}

	if (!token) {
		return {
			service: "github-actions",
			status: "error",
			summary: "empty github token",
			limits: [],
			error: "empty github token",
		};
	}

	const now = new Date(deps.now());
	const year = now.getUTCFullYear();
	const month = now.getUTCMonth() + 1;
	const headers = {
		Authorization: `Bearer ${token}`,
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
	};
	let base = config.githubApiUrl;

	while (base.endsWith("/")) {
		base = base.slice(0, -1);
	}

	const org = encodeURIComponent(config.githubOrg);

	async function fetchPublicRepos(page = 1, names = new Set<string>()): Promise<Set<string>> {
		const res = await deps.http(
			`${base}/orgs/${org}/repos?type=public&per_page=100&page=${String(page)}`,
			{ headers, timeoutMs: 15_000 },
		);

		if (!res.ok) {
			throw new Error(`github repos HTTP ${String(res.status)}`);
		}

		const list: unknown = JSON.parse(res.text);

		if (!Array.isArray(list)) {
			return names;
		}

		for (const repo of list) {
			const name = isRecord(repo) ? asString(repo["name"]) : undefined;

			if (name) {
				names.add(name);
			}
		}

		if (list.length < 100 || page >= 10) {
			return names;
		}

		return fetchPublicRepos(page + 1, names);
	}

	async function resolveIncludedCompute(): Promise<number> {
		if (config.githubActionsLimit !== undefined) {
			return config.githubActionsLimit;
		}

		const res = await deps.http(`${base}/orgs/${org}`, { headers, timeoutMs: 15_000 });

		if (!res.ok) {
			return 12;
		}

		const parsed: unknown = JSON.parse(res.text);
		const plan =
			isRecord(parsed) && isRecord(parsed["plan"]) ? asString(parsed["plan"]["name"]) : undefined;

		return (plan ? PLAN_INCLUDED_COMPUTE[plan.toLowerCase()] : undefined) ?? 12;
	}

	try {
		const [usageRes, publicRepos, includedCompute] = await Promise.all([
			deps.http(
				`${base}/orgs/${org}/settings/billing/usage?year=${String(year)}&month=${String(month)}`,
				{ headers, timeoutMs: 15_000 },
			),
			fetchPublicRepos(),
			resolveIncludedCompute(),
		]);

		if (!usageRes.ok) {
			const msg = `github billing HTTP ${String(usageRes.status)}`;

			return {
				service: "github-actions",
				status: "error",
				summary: msg,
				limits: [],
				error: msg,
			};
		}

		return parseGitHubActionsUsage(
			JSON.parse(usageRes.text),
			publicRepos,
			year,
			month,
			includedCompute,
			config.githubOrg,
		);
	} catch {
		const msg = "github api failed";

		return {
			service: "github-actions",
			status: "error",
			summary: msg,
			limits: [],
			error: msg,
		};
	}
}
