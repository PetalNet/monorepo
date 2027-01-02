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

/** Bot accounts that do an agent's work. Threads opened by any other bot never show. */
export const agents: ReadonlySet<string> = new Set([
	"amp-code",
	"chatgpt-codex-connector",
	"claude",
	"copilot-swe-agent",
	"cursor",
	"devin-ai-integration",
	"google-labs-jules",
]);

/** Bots whose open pull requests show, also in strict repositories. */
export const welcomeBots: ReadonlySet<string> = new Set(["allcontributors"]);

/** Bots that run on ordinary user accounts, which GitHub does not mark as bots. */
export const userBots: ReadonlySet<string> = new Set(["flint-tokens-bot"]);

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

/**
 * Repositories where a pull request shows only when it is open, ready and not waiting for its
 * author to answer me, or when someone else merged or closed it since I last read it.
 */
export const strictRepos: ReadonlySet<string> = new Set(["flint-fyi/flint"]);

/** In a strict repository, hides a pull request from everyone but its author. */
export const waitingForAuthor = "status: waiting for author";
