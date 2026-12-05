/**
 * The `claude` stream-json adapter: what Grove reads from the unmodified `claude` binary's stdout
 * and what it writes to its stdin. Pure functions; the sandbox owns processes.
 *
 * Frame shapes follow Claude Code 2.1.337 as recorded on 2026-12-05 (`system/init`, `result`,
 * `command_lifecycle`) and the Agent SDK's parser for `rate_limit_event` (claude-agent-sdk-python
 * `message_parser.py`, MIT).
 */

export type Billing = "plan" | "api_key";

export type Frame = { readonly type?: unknown } & Record<string, unknown>;

/** What a frame means for the thread. Only the brake and the turn boundary change state. */
export type BrakeDecision =
	| { readonly action: "none" }
	| { readonly action: "turn_end"; readonly ok: boolean; readonly consumed: readonly string[] }
	| { readonly action: "hold"; readonly until: number; readonly reason: string }
	| { readonly action: "stop_billing"; readonly reason: string }
	| { readonly action: "fail"; readonly reason: string };

/** Hold this long when a rejection names no reset time, then look again. */
const UNKNOWN_RESET_HOLD_MS = 30 * 60 * 1000;

const record = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

const strings = (value: unknown) =>
	Array.isArray(value)
		? (value as unknown[]).filter((item): item is string => typeof item === "string")
		: [];

export const parseFrame = (line: string): Frame | undefined => {
	if (line.trim() === "") {
		return undefined;
	}

	try {
		return record(JSON.parse(line));
	} catch {
		return undefined;
	}
};

export const decide = (frame: Frame, billing: Billing, now: number): BrakeDecision => {
	if (frame.type === "system" && frame.subtype === "init") {
		// A plan thread proves it is on the plan: any API key source means a metered credential
		// won over the subscription login (Claude Code prefers ANTHROPIC_API_KEY when present).
		if (billing === "plan" && frame.apiKeySource !== "none") {
			return {
				action: "fail",
				reason: `Plan thread authenticated with ${String(frame.apiKeySource)}, not the plan login`,
			};
		}

		return { action: "none" };
	}

	if (frame.type === "system" && frame.subtype === "api_retry" && frame.error === "billing_error") {
		return { action: "stop_billing", reason: "The engine reported billing_error" };
	}

	if (frame.type === "rate_limit_event") {
		const info = record(frame.rate_limit_info) ?? {};

		// Paid usage is a hard stop that needs the account owner, never a hold.
		if (info.rateLimitType === "overage") {
			return { action: "stop_billing", reason: "The account moved onto overage usage" };
		}

		if (info.errorCode === "credits_required") {
			return { action: "stop_billing", reason: "The engine reported credits_required" };
		}

		if (info.overageStatus === "allowed" || info.overageStatus === "allowed_warning") {
			return { action: "stop_billing", reason: "Overage usage is enabled on this account" };
		}

		if (info.status === "rejected") {
			const resetsAt = typeof info.resetsAt === "number" ? info.resetsAt * 1000 : undefined;
			const window = typeof info.rateLimitType === "string" ? info.rateLimitType : "unknown";

			return {
				action: "hold",
				until: resetsAt !== undefined && resetsAt > now ? resetsAt : now + UNKNOWN_RESET_HOLD_MS,
				reason: `Rate limit ${window} rejected`,
			};
		}

		return { action: "none" };
	}

	if (frame.type === "assistant" && frame.error === "authentication_failed") {
		return { action: "fail", reason: "The engine is not signed in" };
	}

	if (frame.type === "result") {
		if (frame.api_error === "no_credential") {
			return { action: "fail", reason: "The engine is not signed in" };
		}

		const consumed = strings(frame.user_message_uuids);
		const single = typeof frame.user_message_uuid === "string" ? [frame.user_message_uuid] : [];

		return {
			action: "turn_end",
			ok: frame.is_error !== true,
			consumed: consumed.length > 0 ? consumed : single,
		};
	}

	return { action: "none" };
};

/** One user message on the engine's stdin. Grove's message ID is the engine's message UUID. */
export const userMessageLine = (input: {
	readonly messageId: string;
	readonly sessionId: string;
	readonly text: string;
}) =>
	`${JSON.stringify({
		type: "user",
		message: { role: "user", content: input.text },
		parent_tool_use_id: null,
		session_id: input.sessionId,
		uuid: input.messageId,
	})}\n`;

/** The `claude` command line. Never `--bare`: bare mode ignores the plan login. */
export const claudeArgs = (input: {
	readonly sessionId: string;
	readonly resume: boolean;
	readonly model: string | null;
}) => [
	"claude",
	"-p",
	"--input-format",
	"stream-json",
	"--output-format",
	"stream-json",
	"--verbose",
	"--permission-mode",
	"bypassPermissions",
	...(input.resume ? ["--resume", input.sessionId] : ["--session-id", input.sessionId]),
	...(input.model ? ["--model", input.model] : []),
];

/**
 * Sign an account in with the unmodified `claude`: it prints the claude.ai sign-in URL and reads
 * the code the person pastes back. Grove only relays both; the OAuth flow and its client are
 * claude's.
 */
export const claudeLoginArgs = (email: string | null) => [
	"claude",
	"auth",
	"login",
	"--claudeai",
	...(email ? ["--email", email] : []),
];

/** The sign-in URL in `claude auth login` output. */
export const loginUrl = (line: string) =>
	/https:\/\/claude\.ai\/oauth\/authorize\S+/.exec(line)?.[0];

export interface AuthStatus {
	readonly loggedIn: boolean;
	readonly method: string | null;
	readonly expiresAt: string | null;
}

/** `claude auth status --json`; anything unreadable counts as not signed in. */
export const parseAuthStatus = (output: string): AuthStatus => {
	let parsed: unknown;

	try {
		parsed = JSON.parse(output);
	} catch {
		return { loggedIn: false, method: null, expiresAt: null };
	}

	const data = record(parsed) ?? {};
	const expires = data.loginExpiresAt;
	let expiresAt: string | null = null;

	if (typeof expires === "number") {
		expiresAt = new Date(expires < 1e12 ? expires * 1000 : expires).toISOString();
	} else if (typeof expires === "string" && !Number.isNaN(Date.parse(expires))) {
		expiresAt = new Date(expires).toISOString();
	}

	return {
		loggedIn: data.loggedIn === true,
		method:
			typeof data.authMethod === "string" && data.authMethod !== "none" ? data.authMethod : null,
		expiresAt,
	};
};
