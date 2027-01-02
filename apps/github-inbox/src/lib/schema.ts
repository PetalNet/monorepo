import { Schema } from "effect";

export const ActivityKind = Schema.Literals([
	"opened",
	"commits",
	"force_push",
	/** A force-push that left the pull request's own changes as they were. */
	"rebase",
	"comment",
	"approved",
	"changes_requested",
	"reviewed",
	"review_requested",
	"assigned",
	/** Someone else took an issue on. */
	"progress",
	"ready",
	"merged",
	"closed",
	"reopened",
]);
export type ActivityKind = typeof ActivityKind.Type;

export const Person = Schema.Struct({
	login: Schema.String,
	avatarUrl: Schema.NullOr(Schema.String),
	/** Whether to ask AgentScan about them: someone else, who GitHub does not already call a bot. */
	scan: Schema.Boolean,
});
export type Person = typeof Person.Type;

export const Activity = Schema.Struct({
	kind: ActivityKind,
	/** Who did it; null when GitHub no longer knows. */
	actor: Schema.NullOr(Person),
	/** Reads after the actor's name: "pushed 2 commits". */
	text: Schema.String,
	/** Where to see it. Force-pushes point at this app's interdiff page. */
	url: Schema.String,
	at: Schema.String,
	/** The start of what they wrote, as sanitized HTML. */
	excerpt: Schema.NullOr(Schema.String),
	/** What a push added, oldest first. */
	commits: Schema.Array(
		Schema.Struct({ oid: Schema.String, headline: Schema.String, url: Schema.String }),
	),
});
export type Activity = typeof Activity.Type;

/** The page a notification shows on. */
export const Place = Schema.Literals(["inbox", "agents", "tabs", "security"]);
export type Place = typeof Place.Type;

export const SubjectState = Schema.Literals([
	"open",
	"draft",
	"merged",
	"closed",
	"issue-open",
	"issue-closed",
	/** A workflow run that failed on the main branch. */
	"run-failed",
	"other",
]);
export type SubjectState = typeof SubjectState.Type;

export const Item = Schema.Struct({
	id: Schema.String,
	repo: Schema.String,
	number: Schema.NullOr(Schema.Finite),
	title: Schema.String,
	url: Schema.String,
	state: SubjectState,
	unread: Schema.Boolean,
	author: Schema.NullOr(Person),
	ampThreads: Schema.Array(Schema.String),
	/** The interdiff from the commit I last reviewed, when the changes differ from what I saw. */
	sinceReview: Schema.NullOr(Schema.String),
	updatedAt: Schema.String,
	place: Place,
	/** Newest first. */
	activity: Schema.Array(Activity),
	/** Whether `activity` is news since the last read, or only the latest thing known. */
	fresh: Schema.Boolean,
	/** More happened since the last read than was fetched. */
	truncated: Schema.Boolean,
});
export type Item = typeof Item.Type;

/** A notification the rules keep off every page, and what syncing does to it on GitHub. */
export const Hidden = Schema.Struct({
	id: Schema.String,
	repo: Schema.String,
	number: Schema.NullOr(Schema.Finite),
	title: Schema.String,
	url: Schema.String,
	updatedAt: Schema.String,
	as: Schema.Literals(["done", "read"]),
	/** The rule that hides it, as a heading. */
	why: Schema.String,
});
export type Hidden = typeof Hidden.Type;

export const Inbox = Schema.Struct({
	fetchedAt: Schema.String,
	/** Everything unread, and what was read in the last week but not marked as done. */
	items: Schema.Array(Item),
	/** Listing them changes nothing on GitHub. */
	hidden: Schema.Array(Hidden),
	/** GitHub had more notifications than were fetched. */
	truncated: Schema.Boolean,
});
export type Inbox = typeof Inbox.Type;

/** An open pull request of mine, drafts included, whether or not it has a notification. */
export const Pull = Schema.Struct({
	repo: Schema.String,
	number: Schema.Finite,
	title: Schema.String,
	url: Schema.String,
	draft: Schema.Boolean,
	/** Null while nobody's review decides whether it can merge. */
	review: Schema.NullOr(Schema.Literals(["approved", "changes_requested"])),
	/** Of its latest commit; null when it has none. */
	checks: Schema.NullOr(Schema.Literals(["passed", "failed", "running"])),
	updatedAt: Schema.String,
});
export type Pull = typeof Pull.Type;

export const Pulls = Schema.Struct({
	fetchedAt: Schema.String,
	/** Most recently updated first. */
	pulls: Schema.Array(Pull),
	/** There are more than were fetched. */
	truncated: Schema.Boolean,
});
export type Pulls = typeof Pulls.Type;

export const ThreadRef = Schema.Struct({ id: Schema.String.check(Schema.isPattern(/^\d+$/)) });
export type ThreadRef = typeof ThreadRef.Type;

export const ClearRequest = Schema.Struct({
	threads: Schema.Array(
		Schema.Struct({
			...ThreadRef.fields,
			as: Hidden.fields.as,
			/** Leaves the notification alone when more has happened since this time. */
			updatedAt: Schema.String,
		}),
	).check(Schema.isMaxLength(25)),
});
export type ClearRequest = typeof ClearRequest.Type;

export const Cleared = Schema.Struct({
	ids: Schema.Array(Schema.String),
	/** GitHub refused or did not answer for this many. */
	failed: Schema.Finite,
});
export type Cleared = typeof Cleared.Type;

const Oid = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));

export const InterdiffQuery = Schema.Struct({
	owner: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+$/)),
	repo: Schema.String.check(Schema.isPattern(/^[\w.-]+$/)),
	number: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
	before: Oid,
	after: Oid,
});
export type InterdiffQuery = typeof InterdiffQuery.Type;

export const Interdiff = Schema.Struct({
	title: Schema.String,
	rebased: Schema.Boolean,
	/** A git patch; empty when the pull request's own changes are the same. */
	patch: Schema.String,
	/** Files where replaying the old version onto the new base conflicted. */
	conflicts: Schema.Array(Schema.String),
});
export type Interdiff = typeof Interdiff.Type;

const Login = Schema.String.check(Schema.isPattern(/^[A-Za-z\d-]{1,39}$/));

export const ScanQuery = Schema.Struct({ login: Login });

/** What AgentScan makes of someone's public activity. Its results are hints, not verdicts. */
export const Scan = Schema.Struct({
	verdict: Schema.NullOr(Schema.Literals(["reported", "automation", "mixed"])),
	bountyHunter: Schema.Boolean,
});
export type Scan = typeof Scan.Type;

/** In lower case, as GitHub ignores it. Enough for the list to fit in a cookie. */
export const AgentsRequest = Schema.Struct({
	agents: Schema.Array(
		Schema.String.check(Schema.isPattern(/^[a-z\d][a-z\d_-]{0,38}(?:\[bot\])?$/)),
	).check(Schema.isMaxLength(50)),
});

/** Whoever is signed in, as pages see them. */
export interface User {
	readonly login: string;
	readonly avatarUrl: string | null;
}
