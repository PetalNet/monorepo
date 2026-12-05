// The shapes every usage source reads into and the configuration and dependencies it reads with.
export type ServiceName =
	| "claude"
	| "google-ai"
	| "codex"
	| "cloudflare-ai"
	| "github-actions"
	| "tmobile"
	| "amp"
	| "local-llm"
	| "meta";

export interface QuotaLimit {
	/** Stable identifier, e.g. "claude:7d" or "cloudflare-ai:daily". */
	id: string;
	/** Human-readable label shown in alerts. */
	label: string;
	/** Percentage used (0-100+; may exceed 100 when over a soft/free allocation). */
	usedPct: number;
	windowMinutes?: number | undefined;
	/** Identifier of the current reset window; absent when reset metadata is unavailable. */
	windowId?: string | undefined;
	/** An inactive clock that starts on the next work request. */
	idle?: true | undefined;
	/** Parsed reset time in epoch milliseconds when available. */
	resetAtMs?: number | undefined;
	/** Short human-readable reset time. */
	resetLabel?: string | undefined;
	/** Optional concrete usage quantities for alert messages. */
	detail?: string | undefined;
}

/** One account's windows, as Amp reports a linked subscription. */
export interface SubscriptionReading {
	/** `codex` for a ChatGPT subscription, matching the codex source. */
	service: "claude" | "codex";
	/** The connection's name in Amp, such as "Claude Main". */
	account: string;
	limits: QuotaLimit[];
	/** When Amp last read the windows; absent when Amp does not say. */
	observedAtMs?: number | undefined;
}

export interface ServiceReport {
	service: ServiceName;
	status: "ok" | "signed-out" | "error";
	summary: string;
	limits: QuotaLimit[];
	observedAtMs?: number | undefined;
	/** Last successful Muse reading after a failed refresh, never presented as current limits. */
	lastGood?: Pick<ServiceReport, "observedAtMs" | "limits" | "plan"> | undefined;
	inactiveLimits?: string[] | undefined;
	idleLimits?: string[] | undefined;
	error?: string | undefined;
	/** The plan or account kind the source reports, such as "prolite" or "max". */
	plan?: string | undefined;
	/**
	 * What the service itself billed over the trailing `rangeDays`, excluding usage served by a
	 * linked subscription, which that subscription's own source reports. Only `amp` sets it.
	 */
	billed?: { rangeDays: number; usd: number; tokens: number } | undefined;
	/**
	 * Whether the figures can be trusted now: `error` when the source could not be read, `stale` when
	 * its reading is older than `STALE_MS`. `readAllServices` sets it.
	 */
	health?: "ok" | "stale" | "error" | undefined;
	/** Each linked subscription's windows, one per account. Only `amp` sets it. */
	subscriptions?: SubscriptionReading[] | undefined;
	/** The source's own snapshot, for a consumer that reads its native shape. Only `codex` sets it. */
	raw?: unknown;
}

export interface SourceConfig {
	timeZone: string;
	metaCacheDir: string;
	claudeUsageCmd: string;
	agyCmd: string;
	/** The Codex CLI and its session rollouts, which the router's Codex builder uses. */
	codexCmd: string;
	codexSessionsDir: string;
	/** The Codex usage reader, run with Node. */
	codexUsageScript: string;
	ampCmd: string;
	/** The llama.cpp server's base URL, without `/v1`. */
	localLlmUrl: string;
	localLlmKeyFile?: string | undefined;
	vaultCmd: string;
	cfVaultKey: string;
	cfAccountId: string;
	cfDailyNeurons: number;
	cfGraphqlUrl: string;
	githubOrg: string;
	githubTokenFile: string;
	githubApiUrl: string;
	/** Monthly included compute allowance in USD (QUOTA_GITHUB_ACTIONS_LIMIT). */
	githubActionsLimit?: number | undefined;
	tmobileFile?: string | undefined;
	tmobileSshHost: string;
	tmobileRemotePath: string;
}

export interface CommandOutput {
	code: number | null;
	stdout: string;
	stderr: string;
	error?: string | undefined;
}

export interface HttpResponse {
	status: number;
	ok: boolean;
	text: string;
}

export interface SourceDeps {
	now: () => number;
	exec: (command: string, args: string[], timeoutMs: number) => Promise<CommandOutput>;
	http: (
		url: string,
		init: {
			method?: string | undefined;
			headers?: Record<string, string> | undefined;
			body?: string | undefined;
			timeoutMs?: number | undefined;
		},
	) => Promise<HttpResponse>;
	readFile: (filePath: string) => string;
}
