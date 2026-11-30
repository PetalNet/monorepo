// Cloudflare Workers AI daily neurons via GraphQL (token from `vault get cf-janet-full-token`).
import { isRecord, asNumber, fmtInt, fmtPct, utcDateKey } from "./shared.ts";
import type { ServiceReport, SourceConfig, SourceDeps, HttpResponse } from "./types.ts";

const CF_NEURONS_QUERY = `query($tag: string!, $today: Date!) {
  viewer {
    accounts(filter: {accountTag: $tag}) {
      aiInferenceAdaptiveGroups(limit: 100, filter: {date: $today}) {
        sum { totalNeurons }
        dimensions { modelId errorCode }
        count
      }
    }
  }
}`;

/** Parses Cloudflare GraphQL `aiInferenceAdaptiveGroups` response into a daily neurons limit. */
export function parseCloudflareNeurons(
	raw: unknown,
	todayUtc: string,
	dailyLimit: number,
): ServiceReport {
	if (!isRecord(raw)) {
		return {
			service: "cloudflare-ai",
			status: "error",
			summary: "invalid graphql response",
			limits: [],
			error: "invalid graphql response",
		};
	}

	const gqlErrors = Array.isArray(raw["errors"]) ? raw["errors"] : [];

	if (gqlErrors.length > 0) {
		const msg = "cloudflare graphql error";

		return {
			service: "cloudflare-ai",
			status: "error",
			summary: msg,
			limits: [],
			error: msg,
		};
	}

	const data = isRecord(raw["data"]) ? raw["data"] : undefined;
	const viewer = data && isRecord(data["viewer"]) ? data["viewer"] : undefined;
	const accounts = viewer && Array.isArray(viewer["accounts"]) ? viewer["accounts"] : [];
	const account = isRecord(accounts[0]) ? accounts[0] : undefined;
	const groups =
		account && Array.isArray(account["aiInferenceAdaptiveGroups"])
			? account["aiInferenceAdaptiveGroups"]
			: undefined;

	if (!groups) {
		return {
			service: "cloudflare-ai",
			status: "error",
			summary: "missing account analytics data",
			limits: [],
			error: "missing account analytics data",
		};
	}

	let totalNeurons = 0;
	let capHits = 0;

	for (const row of groups) {
		if (!isRecord(row)) {
			continue;
		}

		const sum = isRecord(row["sum"]) ? row["sum"] : undefined;
		const dims = isRecord(row["dimensions"]) ? row["dimensions"] : undefined;
		const neurons = asNumber(sum?.["totalNeurons"]) ?? 0;

		totalNeurons += neurons;

		if (asNumber(dims?.["errorCode"]) === 4006) {
			capHits += asNumber(row["count"]) ?? 1;
		}
	}

	const rawPct = (totalNeurons / dailyLimit) * 100;
	const usedPct = Math.round((capHits > 0 ? Math.max(rawPct, 100) : rawPct) * 10) / 10;
	const dayParts = todayUtc.split("-").map(Number);
	const resetAtMs = Date.UTC(dayParts[0] ?? 2026, (dayParts[1] ?? 1) - 1, (dayParts[2] ?? 1) + 1);
	const detail = `${fmtInt(totalNeurons)}/${fmtInt(dailyLimit)} neurons`;
	const capNote = capHits > 0 ? ` · ${String(capHits)} cap hits (4006)` : "";

	return {
		service: "cloudflare-ai",
		status: "ok",
		summary: `${detail} (${fmtPct(rawPct)}%)${capNote} · resets 00:00 UTC`,
		limits: [
			{
				id: "cloudflare-ai:daily",
				label: "Cloudflare Workers AI daily neurons",
				usedPct,
				windowId: todayUtc,
				resetAtMs,
				resetLabel: "00:00 UTC",
				detail,
			},
		],
	};
}

/** Reads Cloudflare Workers AI daily neurons on the lab account. Token is never printed or logged. */
export async function readCloudflareAi(
	config: SourceConfig,
	deps: SourceDeps,
): Promise<ServiceReport> {
	const tokenResult = await deps.exec(config.vaultCmd, ["get", config.cfVaultKey], 15_000);

	if (tokenResult.code !== 0) {
		const msg = `vault get failed (exit ${String(tokenResult.code)})`;

		return {
			service: "cloudflare-ai",
			status: "error",
			summary: msg,
			limits: [],
			error: msg,
		};
	}

	const token = tokenResult.stdout.trim();

	if (!token) {
		return {
			service: "cloudflare-ai",
			status: "error",
			summary: "empty cloudflare token from vault",
			limits: [],
			error: "empty cloudflare token from vault",
		};
	}

	const todayUtc = utcDateKey(deps.now());
	let response: HttpResponse;

	try {
		response = await deps.http(config.cfGraphqlUrl, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				query: CF_NEURONS_QUERY,
				variables: { tag: config.cfAccountId, today: todayUtc },
			}),
			timeoutMs: 15_000,
		});
	} catch {
		const msg = "request failed";

		return {
			service: "cloudflare-ai",
			status: "error",
			summary: `cloudflare api failed: ${msg}`,
			limits: [],
			error: `cloudflare api failed: ${msg}`,
		};
	}

	if (!response.ok) {
		const msg = `cloudflare api HTTP ${String(response.status)}`;

		return {
			service: "cloudflare-ai",
			status: "error",
			summary: msg,
			limits: [],
			error: msg,
		};
	}

	try {
		return parseCloudflareNeurons(JSON.parse(response.text), todayUtc, config.cfDailyNeurons);
	} catch {
		return {
			service: "cloudflare-ai",
			status: "error",
			summary: "invalid json from cloudflare api",
			limits: [],
			error: "invalid json from cloudflare api",
		};
	}
}
