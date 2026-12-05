import { Schema } from "effect";

const boundedTrimmed = (maximum: number) =>
	Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));
const optionalTrimmed = (maximum: number) =>
	Schema.optional(Schema.Trim.check(Schema.isMaxLength(maximum)));

export const ThreadState = Schema.Literals([
	"queued",
	"starting",
	"running",
	"idle",
	"held_quota",
	"stopped",
	"stopped_billing",
	"failed",
]);
export type ThreadState = typeof ThreadState.Type;

/** What a thread asks of its person: act, wait for a limit, look at an error, or nothing. */
export const ThreadAttention = Schema.Literals(["working", "needs_you", "held", "error", "none"]);
export type ThreadAttention = typeof ThreadAttention.Type;

export const ThreadCreate = Schema.Struct({
	/** Chosen by the caller, so a retried start is idempotent. */
	threadId: Schema.String.check(Schema.isUUID()),
	title: boundedTrimmed(256),
	prompt: boundedTrimmed(16_000),
	/** Fixed for the thread's life: Grove never moves a thread to another account. */
	accountId: boundedTrimmed(64),
	/** The engine's model flag; for the fake engine, the scenario to replay. */
	model: optionalTrimmed(128),
	/** A git URL the sandbox clones into the thread's workspace. */
	repository: optionalTrimmed(512),
});
export type ThreadCreate = typeof ThreadCreate.Type;

export const ThreadSummary = Schema.Struct({
	threadId: Schema.String,
	title: Schema.String,
	accountId: Schema.String,
	model: Schema.NullOr(Schema.String),
	repository: Schema.NullOr(Schema.String),
	state: ThreadState,
	heldUntil: Schema.NullOr(Schema.String),
	attention: ThreadAttention,
	/** The latest thing the thread did, in one line. */
	statusLine: Schema.NullOr(Schema.String),
	onBehalfOf: Schema.String,
	lastSeq: Schema.Finite,
	createdAt: Schema.String,
	updatedAt: Schema.String,
});
export type ThreadSummary = typeof ThreadSummary.Type;

export const ThreadListQuery = Schema.Struct({});
export const ThreadList = Schema.Struct({ threads: Schema.Array(ThreadSummary) });
export type ThreadList = typeof ThreadList.Type;

const EngineAccount = Schema.Struct({
	accountId: Schema.String,
	label: Schema.String,
	engine: Schema.Literals(["claude", "fake"]),
	billing: Schema.Literals(["plan", "api_key"]),
	maxRunning: Schema.Finite,
	heldUntil: Schema.NullOr(Schema.String),
});

export const EngineAccounts = Schema.Struct({ accounts: Schema.Array(EngineAccount) });
export type EngineAccounts = typeof EngineAccounts.Type;

/** The latest reading the engine reported for one of the plan's limits. */
const RateLimitReading = Schema.Struct({
	/** Such as five_hour or seven_day, as Claude Code names it. */
	type: Schema.String,
	/** Allowed, allowed_warning or rejected. */
	status: Schema.String,
	/** 0 to 1, when the engine reported it. */
	utilization: Schema.NullOr(Schema.Finite),
	resetsAt: Schema.NullOr(Schema.String),
	seenAt: Schema.String,
});

const AccountUsage = Schema.Struct({
	accountId: Schema.String,
	label: Schema.String,
	billing: Schema.Literals(["plan", "api_key"]),
	maxRunning: Schema.Finite,
	running: Schema.Finite,
	queued: Schema.Finite,
	heldUntil: Schema.NullOr(Schema.String),
	billingStoppedAt: Schema.NullOr(Schema.String),
	billingStopReason: Schema.NullOr(Schema.String),
	limits: Schema.Array(RateLimitReading),
	/** Turns finished in the last 24 hours, and the cost the engine reported for them. */
	turns24h: Schema.Finite,
	/** For a plan account this is what the turns would have cost at API prices, not a charge. */
	reportedCostUsd24h: Schema.Finite,
});

export const EngineUsage = Schema.Struct({ accounts: Schema.Array(AccountUsage) });
export type EngineUsage = typeof EngineUsage.Type;

/** `GROVE_ENGINE_ACCOUNTS`: the accounts this Grove may run threads on. */
export const EngineAccountsConfig = Schema.Array(
	Schema.Struct({
		id: boundedTrimmed(64),
		label: boundedTrimmed(128),
		engine: Schema.Literals(["claude", "fake"]),
		billing: Schema.Literals(["plan", "api_key"]),
		/** Docker volume holding the account's `CLAUDE_CONFIG_DIR`; Grove never reads it. */
		configVolume: boundedTrimmed(128),
		/** The subscription's email, filled in on the claude.ai sign-in page. */
		email: optionalTrimmed(256),
		maxRunning: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
	}),
);
export type EngineAccountsConfig = typeof EngineAccountsConfig.Type;

export const ThreadRef = Schema.Struct({ threadId: Schema.String.check(Schema.isUUID()) });
export type ThreadRef = typeof ThreadRef.Type;

export const ThreadMessage = Schema.Struct({
	threadId: Schema.String.check(Schema.isUUID()),
	text: boundedTrimmed(16_000),
});
export type ThreadMessage = typeof ThreadMessage.Type;

export const ThreadEventsQuery = Schema.Struct({
	threadId: Schema.String.check(Schema.isUUID()),
	/** Return only events after this sequence number. */
	after: Schema.optional(
		Schema.String.check(
			Schema.makeFilter((value) => /^\d{1,15}$/.test(value) || "expected a sequence number"),
		),
	),
});
export type ThreadEventsQuery = typeof ThreadEventsQuery.Type;

const ThreadEvent = Schema.Struct({
	seq: Schema.Finite,
	type: Schema.String,
	payload: Schema.Unknown,
	createdAt: Schema.String,
});

export const ThreadEvents = Schema.Struct({
	thread: ThreadSummary,
	events: Schema.Array(ThreadEvent),
});
export type ThreadEvents = typeof ThreadEvents.Type;

export const MessageReceipt = Schema.Struct({ threadId: Schema.String, messageId: Schema.String });
export type MessageReceipt = typeof MessageReceipt.Type;

export const AccountRef = Schema.Struct({ accountId: boundedTrimmed(64) });
export type AccountRef = typeof AccountRef.Type;

export const AccountLoginCode = Schema.Struct({
	accountId: boundedTrimmed(64),
	/** The code claude.ai shows after sign-in, pasted back by the person signing in. */
	code: boundedTrimmed(4096),
});
export type AccountLoginCode = typeof AccountLoginCode.Type;

export const AccountConnection = Schema.Struct({
	accountId: Schema.String,
	label: Schema.String,
	email: Schema.NullOr(Schema.String),
	/** `claude auth status` reports a login on the account's config volume. */
	connected: Schema.Boolean,
	method: Schema.NullOr(Schema.String),
	expiresAt: Schema.NullOr(Schema.String),
	/** A sign-in is waiting for its code at this claude.ai URL. */
	loginUrl: Schema.NullOr(Schema.String),
});
export type AccountConnection = typeof AccountConnection.Type;

export const AccountConnections = Schema.Struct({ accounts: Schema.Array(AccountConnection) });
export type AccountConnections = typeof AccountConnections.Type;
