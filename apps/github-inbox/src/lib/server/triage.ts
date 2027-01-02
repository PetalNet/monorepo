import type { Activity, Hidden, Person, Place, SubjectState } from "../schema.ts";
import { excerpt } from "./excerpt.ts";
import {
	agents,
	noiseReasons,
	noiseTypes,
	securityReasons,
	securityTypes,
	userBot,
	waitingForAuthor,
	welcomeBots,
} from "./rules.ts";

export interface Actor {
	readonly login: string;
	readonly avatarUrl: string | null;
	readonly bot: boolean;
	/** A GitHub user account, unlike a bot or a name that a commit gives. */
	readonly user: boolean;
}

interface EventBase {
	readonly at: string;
	readonly actor: Actor | null;
	readonly url: string;
}

export type Event = EventBase &
	(
		| { readonly kind: "commits"; readonly oid: string; readonly headline: string }
		/** Someone else took an issue on. `text` says how. */
		| { readonly kind: "progress"; readonly text: string }
		| { readonly kind: "force_push"; readonly before: string; readonly after: string }
		| {
				readonly kind: "comment" | "approved" | "changes_requested" | "reviewed";
				/** The Markdown they wrote, inline review comments included. */
				readonly body: string;
				/** GitHub's rendering of `body`. */
				readonly html: string;
		  }
		| {
				readonly kind:
					| "opened"
					| "review_requested"
					| "assigned"
					| "ready"
					| "merged"
					| "closed"
					| "reopened";
		  }
	);

/** From one version of a pull request to another. */
export interface Span {
	readonly before: string;
	readonly after: string;
}

export const spanKey = ({ before, after }: Span) => `${before}..${after}`;

export interface Subject {
	readonly pull: boolean;
	/** I watch all activity in its repository. */
	readonly watched: boolean;
	readonly number: number;
	readonly state: SubjectState;
	readonly url: string;
	readonly author: Actor | null;
	readonly labels: readonly string[];
	readonly assignees: readonly string[];
	/** Issues that merging this pull request closes: "owner/name#1". */
	readonly closes: readonly string[];
	/** Oldest first. */
	readonly events: readonly Event[];
	/** When the latest ignored comment was left. It is not among `events`. */
	readonly ignoredAt: string | null;
	/** Links to the Amp threads its commits name, newest first. */
	readonly ampThreads: readonly string[];
	/** The pull request's commits differ from the ones I last reviewed. */
	readonly changedSinceReview: boolean;
	/** From the commit I last reviewed to the current one, when they differ and GitHub has both. */
	readonly sinceReview: Span | null;
	/** Keys of the spans known to leave the pull request's own changes as they were. */
	readonly unchanged: ReadonlySet<string>;
	/** `events` starts partway through the subject's history. */
	readonly partial: boolean;
}

export interface Notification {
	readonly repo: string;
	readonly type: string;
	readonly title: string;
	readonly reason: string;
	readonly lastReadAt: string | null;
}

export interface Viewer {
	readonly login: string;
	/** Open pull requests awaiting my review, or my team's: "owner/name#1". */
	readonly reviewRequests: ReadonlySet<string>;
	/** Accounts I call agents, besides the ones in the rules. Named the same way. */
	readonly agents: ReadonlySet<string>;
}

const isAgent = (actor: Actor | null, viewer: Viewer) => {
	if (actor === null) {
		return false;
	}

	const login = actor.login.toLowerCase();

	return [login, ...(actor.bot ? [`${login}[bot]`] : [])].some(
		(name) => agents.has(name) || viewer.agents.has(name),
	);
};

const isBot = (actor: Actor | null, viewer: Viewer) =>
	actor !== null && (actor.bot || userBot.test(actor.login)) && !isAgent(actor, viewer);

/** Whether a bot warns that it will close this, which an answer prevents. */
const isStaleWarning = (event: Event, subject: Subject, viewer: Viewer) =>
	event.kind === "comment" &&
	(subject.state === "open" || subject.state === "draft" || subject.state === "issue-open") &&
	isBot(event.actor, viewer) &&
	/\bstale\b|\b(?:no|recent) activity\b|\binactivity\b/i.test(written(event.body));

/**
 * Whether nobody needs to answer this. An agent speaks for itself only on what it opened; elsewhere
 * it reviews like any other bot.
 */
const isAutomated = (event: Event, subject: Subject, viewer: Viewer) =>
	(isBot(event.actor, viewer) && !isStaleWarning(event, subject, viewer)) ||
	(isAgent(event.actor, viewer) && event.actor?.login !== subject.author?.login);

export const toPerson = (actor: Actor, viewer: Viewer): Person => ({
	login: actor.login,
	avatarUrl: actor.avatarUrl,
	scan:
		actor.user && !isBot(actor, viewer) && !isAgent(actor, viewer) && actor.login !== viewer.login,
});

/** The Amp threads a commit message names in its trailers. */
export const ampThreadsIn = (message: string) =>
	Array.from(
		// A squash can wrap the link onto its own line.
		message.matchAll(/Amp-Thread-ID:\s*(?:https:\/\/ampcode\.com\/threads\/)?(T-[\da-f-]{36})/gi),
		(match) => `https://ampcode.com/threads/${match[1]}`,
	);

const isWritten = (event: Event) => "body" in event;

const isPush = (event: Event) => event.kind === "commits" || event.kind === "force_push";

const isSecurity = ({ type, reason }: Pick<Notification, "type" | "reason">) =>
	securityTypes.has(type) || securityReasons.has(reason);

/** Whether a workflow run failed on the main branch. Only the title says so. */
export const failedOnMain = ({ type, title }: Pick<Notification, "type" | "title">) =>
	type === "CheckSuite" &&
	/ workflow run(?:, Attempt #\d+)? failed(?: at startup)? for (?:main|master) branch$/.test(title);

/** Whether a notification never shows, whatever its subject turns out to be. */
export const isNoise = (notification: Pick<Notification, "type" | "title" | "reason">) =>
	!isSecurity(notification) &&
	!failedOnMain(notification) &&
	(noiseTypes.has(notification.type) || noiseReasons.has(notification.reason));

const since = (events: readonly Event[], at: string | null) =>
	at === null ? events : events.filter((event) => Date.parse(event.at) > Date.parse(at));

/** Whether an ignored comment is all that happened since the last read, besides progress. */
const onlyIgnored = (subject: Subject, lastReadAt: string | null, login: string) =>
	subject.ignoredAt !== null &&
	(lastReadAt === null || Date.parse(subject.ignoredAt) > Date.parse(lastReadAt)) &&
	since(subject.events, lastReadAt).every(
		(event) => event.actor?.login === login || event.kind === "progress",
	);

/** Whether being closed is all that happened to an issue since the last read, besides progress. */
const onlyClosed = (subject: Subject, lastReadAt: string | null, viewer: Viewer) => {
	const news = since(subject.events, lastReadAt).filter(
		(event) =>
			event.kind === "closed" ||
			(event.kind !== "progress" &&
				event.actor?.login !== viewer.login &&
				!("body" in event && isAutomated(event, subject, viewer))),
	);

	return (
		subject.state === "issue-closed" &&
		news.length > 0 &&
		news.every((event) => event.kind === "closed")
	);
};

/** Whether I had the last word, and the author has neither answered nor pushed since. */
const awaitsAuthor = (subject: Subject, login: string) => {
	const mine = subject.events.findLast((event) => event.actor?.login === login && isWritten(event));

	if (mine === undefined) {
		return false;
	}

	const answers = since(subject.events, mine.at).filter(
		(event) => event.actor?.login === subject.author?.login,
	);

	// Dates cannot tell what was pushed after a review: a rebase renews them, and commits can be old.
	return (
		!answers.some(isWritten) &&
		(mine.kind === "comment" ? !answers.some(isPush) : !subject.changedSinceReview)
	);
};

/** Whether someone said something that calls for me and I have not read it. */
const calledOn = (notification: Notification, subject: Subject, viewer: Viewer) => {
	const { login } = viewer;
	const mention = new RegExp(`@${RegExp.escape(login)}(?![\\w-])`, "i");
	const news = since(subject.events, notification.lastReadAt).filter(
		(event) => event.actor?.login !== login && !isAutomated(event, subject, viewer),
	);

	if (
		news.some(
			(event) =>
				"body" in event && (subject.author?.login === login || mention.test(written(event.body))),
		)
	) {
		return true;
	}

	const mine = subject.events.findLast((event) => event.actor?.login === login && isWritten(event));

	if (mine === undefined) {
		return false;
	}

	// The author answered me, or pushed after I asked for changes.
	return news.some(
		(event) =>
			Date.parse(event.at) > Date.parse(mine.at) &&
			event.actor?.login === subject.author?.login &&
			(isWritten(event) ||
				(mine.kind === "changes_requested" && subject.changedSinceReview && isPush(event))),
	);
};

/** Events that finish a pull request instead of asking its reviewer for more. */
const settles = (event: Event) =>
	event.kind === "merged" ||
	event.kind === "closed" ||
	event.kind === "ready" ||
	(event.kind === "approved" && written(event.body) === "");

/** What people did after I approved, or null when my latest verdict is not an approval. */
const afterApproval = (subject: Subject, viewer: Viewer) => {
	const { login } = viewer;
	const verdict = subject.events.findLast(
		(event) =>
			event.actor?.login === login &&
			(event.kind === "approved" || event.kind === "changes_requested"),
	);

	return verdict?.kind === "approved"
		? since(subject.events, verdict.at).filter(
				(event) =>
					event.actor?.login !== login &&
					!isAutomated(event, subject, viewer) &&
					!settles(event) &&
					// A rebase gives the commits I approved new dates.
					(subject.changedSinceReview || !isPush(event)),
			)
		: null;
};

/**
 * Where a notification belongs. Watching a repository means helping to maintain it, so its pull
 * requests show only when they are open, ready and not waiting for their author to answer me, or
 * when someone else merged or closed them since I last read them. Threads I subscribed to by hand
 * are on "tabs", without those rules. The rest are on a page, or off every page and
 *
 * - Marked as done on GitHub, because it is noise or finished.
 * - Marked as read on GitHub, because it is a draft nobody has discussed, or its author has yet to
 *   answer me.
 * - "waiting": left unread on GitHub, because it will need me once its author is finished.
 *
 * A subject that could not be loaded is shown, never cleared. `closedIssues` are those that merged
 * pull requests closed, where I have a notification for the pull request too.
 */
export const place = (
	notification: Notification,
	subject: Subject | null,
	viewer: Viewer,
	closedIssues: ReadonlySet<string> = new Set(),
): Place | "waiting" | Pick<Hidden, "as" | "why"> => {
	if (isSecurity(notification)) {
		return "security";
	}

	if (isNoise(notification)) {
		return { as: "done", why: notification.type === "Release" ? "Releases" : "Actions" };
	}

	const manual = notification.reason === "manual";
	const general = manual ? "tabs" : "inbox";

	if (subject === null) {
		return general;
	}

	const welcome = subject.author !== null && welcomeBots.has(subject.author.login);

	if (isBot(subject.author, viewer) && !welcome) {
		return { as: "done", why: "Opened by a bot" };
	}

	const name = `${notification.repo}#${subject.number.toString()}`;

	if (closedIssues.has(name) && onlyClosed(subject, notification.lastReadAt, viewer)) {
		return { as: "done", why: "Closed by a pull request you were notified about" };
	}

	const asked = viewer.reviewRequests.has(name) || subject.assignees.includes(viewer.login);
	const chatter = afterApproval(subject, viewer);

	if (chatter?.length === 0 && !subject.changedSinceReview && !asked) {
		return { as: "done", why: "You approved, and nobody has said more" };
	}

	if (onlyIgnored(subject, notification.lastReadAt, viewer.login)) {
		return { as: "read", why: "Only automated comments" };
	}

	const mine = subject.author?.login === viewer.login;
	// Nobody has asked me to look at this draft, or written on it, apart from me on my own.
	const quiet =
		subject.state === "draft" &&
		(mine || !asked) &&
		!subject.events.some((event) =>
			isWritten(event)
				? !isAutomated(event, subject, viewer) && !(mine && event.actor?.login === viewer.login)
				: !mine && (event.kind === "review_requested" || event.kind === "assigned"),
		);

	if (quiet) {
		return { as: "read", why: "Drafts nobody has discussed" };
	}

	const wanted = isAgent(subject.author, viewer) ? "agents" : general;
	// GitHub gives this reason for watching, which can be limited to some kinds of activity.
	const watched = subject.watched || notification.reason === "subscribed";

	if (!subject.pull || !watched || manual) {
		return wanted;
	}

	const news = since(chatter ?? [], notification.lastReadAt).length > 0;

	if (subject.state === "merged" || subject.state === "closed") {
		const finished = since(subject.events, notification.lastReadAt).some(
			(event) =>
				(event.kind === "merged" || event.kind === "closed") && event.actor?.login !== viewer.login,
		);

		if (news || finished) {
			return wanted;
		}

		return calledOn(notification, subject, viewer)
			? "waiting"
			: { as: "done", why: "Merged or closed by you, or before you last read it" };
	}

	if (!mine && subject.labels.includes(waitingForAuthor)) {
		return "waiting";
	}

	const replied = since(subject.events, notification.lastReadAt).some(
		(event) =>
			isWritten(event) &&
			!settles(event) &&
			!isAutomated(event, subject, viewer) &&
			event.actor?.login !== viewer.login,
	);

	return mine || asked || news || replied || !awaitsAuthor(subject, viewer.login)
		? wanted
		: { as: "read", why: "Waiting for an answer to you" };
};

const plural = (count: number, noun: string) =>
	count === 1 ? `a ${noun}` : `${count.toString()} ${noun}s`;

/** The words someone wrote, without the Markdown around them or the text they quoted. */
const written = (markdown: string) =>
	markdown
		// A space, so what is left on either side cannot join into another marker.
		.replace(/<!--.*?(?:-->|$)/gs, " ")
		.replace(/^\s*[>|].*$/gm, "")
		.replace(/^\s*(?:```|~~~).*$/gm, "")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.trim();

const phrases: Record<
	Exclude<Event["kind"], "commits" | "force_push" | "comment" | "progress">,
	string
> = {
	opened: "opened this",
	approved: "approved",
	changes_requested: "requested changes",
	reviewed: "reviewed",
	review_requested: "requested your review",
	assigned: "assigned you",
	ready: "marked this ready for review",
	merged: "merged this",
	closed: "closed this",
	reopened: "reopened this",
};

const interdiffUrl = (repo: string, subject: Subject, { before, after }: Span) =>
	`/${repo}/pull/${subject.number.toString()}/interdiff?before=${before}&after=${after}`;

/** The interdiff from what I last reviewed, or null when that would show nothing. */
export const sinceReviewUrl = (repo: string, subject: Subject) =>
	subject.sinceReview && interdiffUrl(repo, subject, subject.sinceReview);

/** From before the first of these force-pushes to after the last. */
const pushSpan = (events: readonly Event[]): Span | null => {
	const pushes = events.filter((event) => event.kind === "force_push");
	const last = pushes.at(-1);

	return last ? { before: pushes[0]?.before ?? last.before, after: last.after } : null;
};

/** One line per person and kind of event, newest first. */
const describe = (
	repo: string,
	subject: Subject,
	events: readonly Event[],
	viewer: Viewer,
): Activity[] => {
	const lastPush = events.findLast((event) => event.kind === "force_push");
	const pushed = pushSpan(events);
	const merged = events.some((event) => event.kind === "merged");
	const groups = Map.groupBy(
		events.filter(
			(event) =>
				// A force-push rewrites the commits before it; its interdiff covers them.
				!(
					event.kind === "commits" &&
					lastPush &&
					Date.parse(event.at) <= Date.parse(lastPush.at)
				) && !(event.kind === "closed" && merged),
		),
		(event) => {
			if (event.kind === "force_push") {
				return event.kind;
			}

			const key = `${event.kind} ${event.actor?.login ?? ""}`;

			return event.kind === "progress" ? `${key} ${event.text}` : key;
		},
	);

	const line = (group: readonly Event[]): Activity[] => {
		const last = group.at(-1);

		if (!last) {
			return [];
		}

		const base = {
			kind: last.kind,
			actor: last.actor && toPerson(last.actor, viewer),
			url: last.url,
			at: last.at,
			excerpt: "body" in last ? excerpt(last.html, last.url) : null,
			commits: [],
		};

		switch (last.kind) {
			case "force_push": {
				const span = pushed ?? last;
				const text =
					group.length === 1 ? "force-pushed" : `force-pushed ${group.length.toString()} times`;

				return [
					subject.unchanged.has(spanKey(span))
						? {
								...base,
								kind: "rebase",
								text: `${text}, same changes`,
								url: interdiffUrl(repo, subject, span),
							}
						: {
								...base,
								text,
								url: sinceReviewUrl(repo, subject) ?? interdiffUrl(repo, subject, span),
							},
				];
			}

			case "commits": {
				const first = subject.events.indexOf(group[0]);
				const previous = subject.events
					.slice(0, first)
					.findLast((event) => event.kind === "commits");
				let { url } = last;

				if (group.length > 1) {
					url = previous
						? `${subject.url}/files/${previous.oid}..${last.oid}`
						: `${subject.url}/commits`;
				}

				return [
					{
						...base,
						text: `pushed ${plural(group.length, "commit")}`,
						url,
						commits: group
							.filter((event) => event.kind === "commits")
							.map(({ oid, headline, url: page }) => ({ oid, headline, url: page })),
					},
				];
			}

			case "comment":
				return [
					{
						...base,
						text: group.length === 1 ? "commented" : `left ${plural(group.length, "comment")}`,
					},
				];
			case "progress":
				return [{ ...base, text: last.text }];
			case "opened":
			case "approved":
			case "changes_requested":
			case "reviewed":
			case "review_requested":
			case "assigned":
			case "ready":
			case "merged":
			case "closed":
			case "reopened":
				return [
					{
						...base,
						text:
							"body" in last && group.length > 1
								? `${phrases[last.kind]} ${group.length.toString()} times`
								: phrases[last.kind],
					},
				];
		}
	};

	return [...groups.values()].flatMap(line).toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));
};

/**
 * What others did since the last read, or the latest thing they did when that is nothing. Bots and
 * agents that review talk about checks on pull requests, but on issues they warn that it is stale
 * or link the work on it.
 */
const latest = (subject: Subject, lastReadAt: string | null, viewer: Viewer) => {
	const others = subject.events.filter(
		(event) =>
			event.actor?.login !== viewer.login &&
			!(subject.pull && "body" in event && isAutomated(event, subject, viewer)),
	);
	const news = since(others, lastReadAt);

	return news.length === 0
		? { events: others.slice(-1), fresh: false }
		: { events: news, fresh: true };
};

/** The spans whose effect on the pull request decides where it goes and what its row says. */
export const spansToCheck = (subject: Subject, lastReadAt: string | null, viewer: Viewer) =>
	[subject.sinceReview, pushSpan(latest(subject, lastReadAt, viewer).events)].filter(
		(span) => span !== null,
	);

/** The subject, given which of its spans turned out to change nothing. */
export const withUnchanged = (subject: Subject, unchanged: ReadonlySet<string>): Subject =>
	subject.sinceReview && unchanged.has(spanKey(subject.sinceReview))
		? { ...subject, unchanged, changedSinceReview: false, sinceReview: null }
		: { ...subject, unchanged };

export const activitySince = (
	repo: string,
	subject: Subject,
	lastReadAt: string | null,
	viewer: Viewer,
) => {
	const { events, fresh } = latest(subject, lastReadAt, viewer);
	const oldest = subject.events.at(0);

	return {
		activity: describe(repo, subject, events, viewer),
		fresh,
		truncated:
			fresh && subject.partial && oldest !== undefined && since([oldest], lastReadAt).length > 0,
	};
};
