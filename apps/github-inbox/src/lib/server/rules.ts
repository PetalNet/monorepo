/** Notification types about security. They have their own page and are never cleared for me. */
export const securityTypes: ReadonlySet<string> = new Set([
	"RepositoryAdvisory",
	"RepositoryDependabotAlertsThread",
	"RepositoryVulnerabilityAlert",
]);

/** Notification reasons about security, whatever their type. */
export const securityReasons: ReadonlySet<string> = new Set([
	"security_advisory_credit",
	"security_alert",
]);

/**
 * Notification types that never show, and are marked as done on GitHub: releases, and Actions
 * except for failures on the main branch.
 */
export const noiseTypes: ReadonlySet<string> = new Set(["CheckSuite", "WorkflowRun", "Release"]);

/** Notification reasons that never show, with the same exception. */
export const noiseReasons: ReadonlySet<string> = new Set(["approval_requested", "ci_activity"]);

/**
 * Accounts that do an agent's work, in lower case. A name with `[bot]` is only the GitHub App,
 * since someone else can have the same name as a user. Each person can add their own on the Agents
 * page.
 */
export const agents: ReadonlySet<string> = new Set([
	"amp-code",
	"ampagent",
	// From https://github.com/octoguide/bot/blob/main/src/execution/isEntityFromAI.ts, where
	// copilot-swe-agent has the name "Copilot" that GitHub's REST API gives it.
	"amazon-q-developer[bot]",
	"augmentcode[bot]",
	"baz-reviewer[bot]",
	"bito-code-review[bot]",
	"charliecreates[bot]",
	"chatgpt-codex-connector[bot]",
	"claude[bot]",
	"codeant-ai[bot]",
	"codegen-sh[bot]",
	"coderabbitai[bot]",
	"codiumai-pr-agent-free[bot]",
	"continue[bot]",
	"copilot-pull-request-reviewer[bot]",
	"copilot-swe-agent[bot]",
	"corgea[bot]",
	"cto-new[bot]",
	"cubic-dev-ai[bot]",
	"cursor[bot]",
	"devin-ai-integration[bot]",
	"ellipsis-dev[bot]",
	"entelligence-ai-pr-reviews[bot]",
	"factory-droid[bot]",
	"gemini-cli[bot]",
	"gemini-code-assist[bot]",
	"gitauto-ai[bot]",
	"google-labs-jules[bot]",
	"greptile-apps[bot]",
	"kilo-code-bot[bot]",
	"kiro-agent[bot]",
	"korbit-ai[bot]",
	"llamapreview[bot]",
	"macroscopeapp[bot]",
	"mentatbot[bot]",
	"opencode-agent[bot]",
	"openhands-ai[bot]",
	"qodo-code-review[bot]",
	"recurseml[bot]",
	"roomote[bot]",
	"seer-by-sentry[bot]",
	"sourcery-ai[bot]",
	"tembo[bot]",
	"what-the-diff[bot]",
]);

/** Bots whose open pull requests show. */
export const welcomeBots: ReadonlySet<string> = new Set(["allcontributors"]);

/** Bots that run on ordinary user accounts, which GitHub does not mark as bots, by their login. */
export const userBot = /-bot$/i;

/** Accounts whose comments are ignored. A thread with no other news does not show. */
export const ignoredCommenters: ReadonlySet<string> = new Set(["allcontributors"]);

/**
 * Hidden markers of other comments to ignore. These comments post from whatever account runs the
 * workflow, so their author does not identify them.
 */
export const ignoredComments: readonly string[] = [
	// https://github.com/marcalexiei/changesets-release-commenter
	"<!-- changesets-release-commenter:",
];

/** In a repository I watch, hides a pull request from everyone but its author. */
export const waitingForAuthor = "status: waiting for author";
