import type { GitHubInput } from "@unveil/identity/providers/github";
import { Cache, Clock, Context, Data, Effect, Exit, Fiber, Layer, Match, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import type {
	Cleared,
	ClearRequest,
	Hidden,
	Inbox,
	Interdiff,
	InterdiffQuery,
	Item,
	Pull,
	Pulls,
	SubjectState,
} from "../schema.ts";
import { CurrentUser } from "./current-user.ts";
import { type GitError, Interdiffs } from "./interdiff.ts";
import { ignoredCommenters, ignoredComments } from "./rules.ts";
import {
	activitySince,
	ampThreadsIn,
	failedOnMain,
	isNoise,
	toPerson,
	place,
	sinceReviewUrl,
	spanKey,
	spansToCheck,
	withUnchanged,
	type Actor,
	type Event,
	type Subject,
} from "./triage.ts";

const API = "https://api.github.com";
const PAGE_SIZE = 50;
const MAX_PAGES = 10;
/** Subjects per GraphQL request; larger batches risk GitHub's ten-second limit. */
const BATCH = 10;
/** How far back to look for notifications that were read but not marked as done. */
const READ_DAYS = 7;
/**
 * How long loads reuse what they know about threads that have not changed. GitHub allows 5,000
 * points an hour, and loading a batch costs about 7. Label changes do not touch the notification,
 * and picture addresses expire after five minutes, so this ends a poll before they do.
 */
const REUSE = "210 seconds";
/**
 * How long tabs share a load. Tabs ask once a minute, so this is a little less: a lone tab gets a
 * new load each time.
 */
const SHARED = "55 seconds";
/** How long a load waits for git to tell rebases from changes. Later loads know the rest. */
const REBASE_WAIT = "10 seconds";

export class GitHubError extends Data.TaggedError("GitHubError")<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

const isLimited = ({ headers }: HttpClientResponse.HttpClientResponse) =>
	"retry-after" in headers || headers["x-ratelimit-remaining"] === "0";
const limited = () =>
	new GitHubError({ message: "You reached GitHub's request limit. It resets within the hour" });

const Thread = Schema.Struct({
	id: Schema.String,
	reason: Schema.String,
	unread: Schema.Boolean,
	updated_at: Schema.String,
	last_read_at: Schema.NullOr(Schema.String),
	repository: Schema.Struct({ full_name: Schema.String, html_url: Schema.String }),
	subject: Schema.Struct({
		title: Schema.String,
		url: Schema.NullOr(Schema.String),
		type: Schema.String,
	}),
});

type Thread = typeof Thread.Type;

const ActorNode = Schema.NullOr(
	Schema.Struct({ type: Schema.String, login: Schema.String, avatarUrl: Schema.String }),
);

const TimelineNode = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("PullRequestCommit"),
		url: Schema.String,
		commit: Schema.Struct({
			oid: Schema.String,
			committedDate: Schema.String,
			message: Schema.String,
			author: Schema.NullOr(
				Schema.Struct({
					name: Schema.NullOr(Schema.String),
					avatarUrl: Schema.String,
					user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
				}),
			),
		}),
	}),
	Schema.Struct({
		type: Schema.Literal("HeadRefForcePushedEvent"),
		createdAt: Schema.String,
		actor: ActorNode,
		beforeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
		afterCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
	}),
	Schema.Struct({
		type: Schema.Literal("IssueComment"),
		createdAt: Schema.String,
		author: ActorNode,
		body: Schema.String,
		bodyHTML: Schema.String,
		url: Schema.String,
	}),
	Schema.Struct({
		type: Schema.Literal("PullRequestReview"),
		/** Null while the review is a draft only its author sees. */
		submittedAt: Schema.NullOr(Schema.String),
		state: Schema.String,
		commit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
		author: ActorNode,
		body: Schema.String,
		bodyHTML: Schema.String,
		url: Schema.String,
		comments: Schema.Struct({
			nodes: Schema.Array(Schema.Struct({ body: Schema.String, bodyHTML: Schema.String })),
		}),
	}),
	Schema.Struct({
		type: Schema.Literal("ReviewRequestedEvent"),
		createdAt: Schema.String,
		actor: ActorNode,
		requestedReviewer: Schema.NullOr(
			Schema.Struct({ type: Schema.String, login: Schema.optional(Schema.String) }),
		),
	}),
	Schema.Struct({
		type: Schema.Literal("AssignedEvent"),
		createdAt: Schema.String,
		actor: ActorNode,
		assignee: Schema.NullOr(Schema.Struct({ login: Schema.optional(Schema.String) })),
	}),
	Schema.Struct({
		type: Schema.Literals(["ReadyForReviewEvent", "MergedEvent", "ClosedEvent", "ReopenedEvent"]),
		createdAt: Schema.String,
		actor: ActorNode,
	}),
]);

type TimelineNode = typeof TimelineNode.Type;

const SubjectNode = Schema.Struct({
	type: Schema.Literals(["PullRequest", "Issue"]),
	number: Schema.Finite,
	url: Schema.String,
	createdAt: Schema.String,
	state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
	isDraft: Schema.optional(Schema.Boolean),
	headRefOid: Schema.optional(Schema.String),
	author: ActorNode,
	labels: Schema.NullOr(
		Schema.Struct({ nodes: Schema.Array(Schema.Struct({ name: Schema.String })) }),
	),
	assignees: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ login: Schema.String })) }),
	/** Only on issues: the pull requests that will close it. */
	closedByPullRequestsReferences: Schema.optional(
		Schema.NullOr(
			Schema.Struct({
				nodes: Schema.Array(
					Schema.Struct({
						number: Schema.Finite,
						url: Schema.String,
						createdAt: Schema.String,
						author: ActorNode,
					}),
				),
			}),
		),
	),
	/** Only on pull requests. */
	closingIssuesReferences: Schema.optional(
		Schema.NullOr(
			Schema.Struct({
				nodes: Schema.Array(
					Schema.Struct({
						number: Schema.Finite,
						repository: Schema.Struct({ nameWithOwner: Schema.String }),
					}),
				),
			}),
		),
	),
	timelineItems: Schema.Struct({
		pageInfo: Schema.Struct({ hasPreviousPage: Schema.Boolean }),
		nodes: Schema.Array(TimelineNode),
	}),
});

type SubjectNode = typeof SubjectNode.Type;

const ViewerData = Schema.Struct({
	viewer: Schema.Struct({ login: Schema.String }),
	search: Schema.Struct({
		nodes: Schema.Array(
			Schema.Struct({
				number: Schema.Finite,
				repository: Schema.Struct({ nameWithOwner: Schema.String }),
			}),
		),
	}),
});

/** A subject this token cannot read comes back null beside the ones it can. */
const SubjectsData = Schema.Record(
	Schema.String,
	Schema.NullOr(
		Schema.Struct({
			viewerSubscription: Schema.NullOr(Schema.String),
			issueOrPullRequest: Schema.NullOr(SubjectNode),
		}),
	),
);

const PullNode = Schema.Struct({
	number: Schema.Finite,
	title: Schema.String,
	url: Schema.String,
	isDraft: Schema.Boolean,
	updatedAt: Schema.String,
	reviewDecision: Schema.NullOr(Schema.String),
	repository: Schema.Struct({
		nameWithOwner: Schema.String,
		isArchived: Schema.Boolean,
	}),
	statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
});

type PullNode = typeof PullNode.Type;

const PullsData = Schema.Struct({
	viewer: Schema.Struct({
		pullRequests: Schema.Struct({
			pageInfo: Schema.Struct({
				hasNextPage: Schema.Boolean,
				endCursor: Schema.NullOr(Schema.String),
			}),
			nodes: Schema.Array(PullNode),
		}),
	}),
});

const PullData = Schema.Struct({
	repository: Schema.NullOr(
		Schema.Struct({
			pullRequest: Schema.NullOr(
				Schema.Struct({
					title: Schema.String,
					repository: Schema.Struct({ databaseId: Schema.Finite }),
					baseRefOid: Schema.String,
					timelineItems: Schema.Struct({
						nodes: Schema.Array(
							Schema.Struct({ beforeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })) }),
						),
					}),
				}),
			),
		}),
	),
});

const VIEWER = `query($search: String!) {
	viewer { login }
	search(type: ISSUE, first: 100, query: $search) {
		nodes { ... on PullRequest { number repository { nameWithOwner } } }
	}
}`;

const PULLS = `query($after: String) {
	viewer {
		pullRequests(
			first: ${PAGE_SIZE.toString()}, after: $after, states: OPEN
			orderBy: { field: UPDATED_AT, direction: DESC }
		) {
			pageInfo { hasNextPage endCursor }
			nodes {
				number title url isDraft updatedAt reviewDecision
				repository { nameWithOwner isArchived }
				statusCheckRollup { state }
			}
		}
	}
}`;

const PULL = `query($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) {
			title
			repository { databaseId }
			baseRefOid
			timelineItems(last: 100, itemTypes: [BASE_REF_FORCE_PUSHED_EVENT]) {
				nodes { ... on BaseRefForcePushedEvent { beforeCommit { oid } } }
			}
		}
	}
}`;

const FRAGMENTS = `
fragment Who on Actor { type: __typename login avatarUrl(size: 40) }
fragment Comment on IssueComment { createdAt author { ...Who } body bodyHTML url }
fragment Assigned on AssignedEvent { createdAt actor { ...Who } assignee { ... on User { login } } }
fragment Closed on ClosedEvent { createdAt actor { ...Who } }
fragment Reopened on ReopenedEvent { createdAt actor { ...Who } }
fragment Pull on PullRequest {
	number url createdAt state isDraft headRefOid author { ...Who }
	labels(first: 50) { nodes { name } }
	assignees(first: 20) { nodes { login } }
	closingIssuesReferences(first: 20) { nodes { number repository { nameWithOwner } } }
	timelineItems(last: 60, itemTypes: [
		PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, ISSUE_COMMENT, PULL_REQUEST_REVIEW,
		REVIEW_REQUESTED_EVENT, ASSIGNED_EVENT, READY_FOR_REVIEW_EVENT, MERGED_EVENT, CLOSED_EVENT,
		REOPENED_EVENT
	]) {
		pageInfo { hasPreviousPage }
		nodes {
			type: __typename
			...Comment ...Assigned ...Closed ...Reopened
			... on PullRequestCommit {
				url commit { oid committedDate message author { name avatarUrl(size: 40) user { login } } }
			}
			... on HeadRefForcePushedEvent {
				createdAt actor { ...Who } beforeCommit { oid } afterCommit { oid }
			}
			... on PullRequestReview {
				submittedAt state commit { oid } author { ...Who } body bodyHTML url
				comments(first: 20) { nodes { body bodyHTML } }
			}
			... on ReviewRequestedEvent {
				createdAt actor { ...Who } requestedReviewer { type: __typename ... on User { login } }
			}
			... on ReadyForReviewEvent { createdAt actor { ...Who } }
			... on MergedEvent { createdAt actor { ...Who } }
		}
	}
}
fragment Issue on Issue {
	number url createdAt state author { ...Who }
	labels(first: 50) { nodes { name } }
	assignees(first: 20) { nodes { login } }
	closedByPullRequestsReferences(first: 10) {
		nodes { number url createdAt author { ...Who } }
	}
	timelineItems(last: 60, itemTypes: [ISSUE_COMMENT, ASSIGNED_EVENT, CLOSED_EVENT, REOPENED_EVENT]) {
		pageInfo { hasPreviousPage }
		nodes { type: __typename ...Comment ...Assigned ...Closed ...Reopened }
	}
}`;

const toActor = (node: typeof ActorNode.Type): Actor | null =>
	node && {
		login: node.login,
		avatarUrl: node.avatarUrl,
		bot: node.type === "Bot",
		user: node.type === "User",
	};

const isIgnored = (node: TimelineNode) =>
	node.type === "IssueComment" &&
	(ignoredCommenters.has(node.author?.login ?? "") ||
		ignoredComments.some((marker) => node.body.includes(marker)));

/** An assignment, which on an issue says who works on it. */
const toAssignment = (
	node: Extract<TimelineNode, { type: "AssignedEvent" }>,
	issue: boolean,
	url: string,
	login: string,
): Event[] => {
	const base = { at: node.createdAt, actor: toActor(node.actor), url };
	const assignee = node.assignee?.login;

	if (assignee === login) {
		return [{ ...base, kind: "assigned" }];
	}

	return issue && assignee !== undefined
		? [
				{
					...base,
					kind: "progress",
					text: assignee === node.actor?.login ? "self-assigned this" : `assigned ${assignee}`,
				},
			]
		: [];
};

const toEvents = (
	node: TimelineNode,
	issue: boolean,
	subjectUrl: string,
	login: string,
): Event[] => {
	switch (node.type) {
		case "PullRequestCommit": {
			const { author, committedDate, message, oid } = node.commit;
			const name = author?.user?.login ?? author?.name;

			return [
				{
					kind: "commits",
					at: committedDate,
					actor:
						author && name
							? { login: name, avatarUrl: author.avatarUrl, bot: false, user: author.user !== null }
							: null,
					url: node.url,
					oid,
					headline: message.split("\n", 1)[0] ?? "",
				},
			];
		}

		case "HeadRefForcePushedEvent":
			return node.beforeCommit && node.afterCommit
				? [
						{
							kind: "force_push",
							at: node.createdAt,
							actor: toActor(node.actor),
							url: subjectUrl,
							before: node.beforeCommit.oid,
							after: node.afterCommit.oid,
						},
					]
				: [];
		case "IssueComment":
			return [
				{
					kind: "comment",
					at: node.createdAt,
					actor: toActor(node.author),
					url: node.url,
					body: node.body,
					html: node.bodyHTML,
				},
			];
		case "PullRequestReview":
			return node.submittedAt === null
				? []
				: [
						{
							kind: Match.value(node.state).pipe(
								Match.when("APPROVED", () => "approved" as const),
								Match.when("CHANGES_REQUESTED", () => "changes_requested" as const),
								Match.orElse(() => "reviewed" as const),
							),
							at: node.submittedAt,
							actor: toActor(node.author),
							url: node.url,
							body: [node.body, ...node.comments.nodes.map((comment) => comment.body)]
								.filter(Boolean)
								.join("\n\n"),
							html: [node, ...node.comments.nodes].map(({ bodyHTML }) => bodyHTML).join(""),
						},
					];
		case "ReviewRequestedEvent":
			// GitHub shows only teams the viewer can see; a request to one may be a request to me.
			return node.requestedReviewer?.type === "Team" || node.requestedReviewer?.login === login
				? [
						{
							kind: "review_requested",
							at: node.createdAt,
							actor: toActor(node.actor),
							url: subjectUrl,
						},
					]
				: [];
		case "AssignedEvent":
			return toAssignment(node, issue, subjectUrl, login);
		case "ReadyForReviewEvent":
		case "MergedEvent":
		case "ClosedEvent":
		case "ReopenedEvent":
			return [
				{
					kind: (
						{
							ReadyForReviewEvent: "ready",
							MergedEvent: "merged",
							ClosedEvent: "closed",
							ReopenedEvent: "reopened",
						} as const
					)[node.type],
					at: node.createdAt,
					actor: toActor(node.actor),
					url: subjectUrl,
				},
			];
	}
};

const toState = (node: SubjectNode): SubjectState => {
	if (node.type === "Issue") {
		return node.state === "OPEN" ? "issue-open" : "issue-closed";
	}

	if (node.state === "OPEN") {
		return node.isDraft ? "draft" : "open";
	}

	return node.state === "MERGED" ? "merged" : "closed";
};

const toPull = (node: PullNode): Pull => ({
	repo: node.repository.nameWithOwner,
	number: node.number,
	title: node.title,
	url: node.url,
	draft: node.isDraft,
	review: Match.value(node.reviewDecision).pipe(
		Match.when("APPROVED", () => "approved" as const),
		Match.when("CHANGES_REQUESTED", () => "changes_requested" as const),
		Match.orElse(() => null),
	),
	checks: Match.value(node.statusCheckRollup?.state).pipe(
		Match.when(undefined, () => null),
		Match.when("SUCCESS", () => "passed" as const),
		Match.whenOr("FAILURE", "ERROR", () => "failed" as const),
		Match.orElse(() => "running" as const),
	),
	updatedAt: node.updatedAt,
});

const toSubject = (node: SubjectNode, login: string, watched: boolean): Subject => {
	const author = toActor(node.author);
	const partial = node.timelineItems.pageInfo.hasPreviousPage;
	const ignored = node.timelineItems.nodes.findLast(isIgnored);
	const review = node.timelineItems.nodes.findLast(
		(item) =>
			item.type === "PullRequestReview" &&
			item.submittedAt !== null &&
			item.author?.login === login &&
			// Replying on my own pull request counts as a review to GitHub.
			author?.login !== login,
	);
	const reviewed = review?.type === "PullRequestReview" ? review.commit?.oid : undefined;
	const changedSinceReview = review !== undefined && reviewed !== node.headRefOid;
	const fixes = node.closedByPullRequestsReferences?.nodes ?? [];
	const events = [
		...node.timelineItems.nodes
			.filter((item) => !isIgnored(item))
			.flatMap((item) => toEvents(item, node.type === "Issue", node.url, login)),
		...fixes.map((pull): Event => ({
			kind: "progress",
			at: pull.createdAt,
			actor: toActor(pull.author),
			url: pull.url,
			text: `opened pull request #${pull.number.toString()} to close this`,
		})),
	].toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));

	return {
		pull: node.type === "PullRequest",
		watched,
		number: node.number,
		state: toState(node),
		url: node.url,
		author,
		labels: node.labels?.nodes.map((label) => label.name) ?? [],
		assignees: node.assignees.nodes.map((assignee) => assignee.login),
		closes:
			node.closingIssuesReferences?.nodes.map(
				(issue) => `${issue.repository.nameWithOwner}#${issue.number.toString()}`,
			) ?? [],
		events: [{ kind: "opened", at: node.createdAt, actor: author, url: node.url }, ...events],
		ignoredAt: ignored && "createdAt" in ignored ? ignored.createdAt : null,
		ampThreads: [
			...new Set(
				node.timelineItems.nodes
					.flatMap((item) =>
						item.type === "PullRequestCommit" ? ampThreadsIn(item.commit.message) : [],
					)
					.toReversed(),
			),
		],
		// A commit can be older than the review it was pushed after, so dates cannot tell.
		changedSinceReview,
		sinceReview:
			changedSinceReview && reviewed !== undefined && node.headRefOid !== undefined
				? { before: reviewed, after: node.headRefOid }
				: null,
		unchanged: new Set(),
		partial,
	};
};

const subjectNumber = (thread: Thread) => {
	const match = /\/(?:issues|pulls)\/(\d+)$/.exec(thread.subject.url ?? "");

	return match ? Number(match[1]) : null;
};

/** Where to go for a notification with no loadable subject, such as a discussion. */
const fallbackUrl = (thread: Thread, number: number | null) => {
	if (number !== null) {
		return `${thread.repository.html_url}/issues/${number.toString()}`;
	}

	switch (thread.subject.type) {
		case "CheckSuite":
			return `${thread.repository.html_url}/actions`;
		case "Discussion":
			return `${thread.repository.html_url}/discussions?discussions_q=${encodeURIComponent(thread.subject.title)}`;
		case "RepositoryAdvisory":
			return `${thread.repository.html_url}/security/advisories`;
		case "RepositoryDependabotAlertsThread":
		case "RepositoryVulnerabilityAlert":
			return `${thread.repository.html_url}/security/dependabot`;
		default:
			return thread.repository.html_url;
	}
};

/** GitHub, as whoever is signed in. */
export class GitHub extends Context.Service<
	GitHub,
	{
		/** Changes nothing on GitHub. */
		readonly inbox: Effect.Effect<Inbox, GitHubError, CurrentUser>;
		/** The signed-in user's open pull requests, except in archived repositories. */
		readonly pulls: Effect.Effect<Pulls, GitHubError, CurrentUser>;
		/** Sort the inbox anew on its next load, because the signed-in user's agents changed. */
		readonly forget: Effect.Effect<void, never, CurrentUser>;
		/** Clear a notification's unread dot, as opening it on GitHub does. */
		readonly read: (id: string) => Effect.Effect<void, GitHubError, CurrentUser>;
		/** Take a notification out of the inbox, as Done does on GitHub. */
		readonly done: (id: string) => Effect.Effect<void, GitHubError, CurrentUser>;
		/** Mark notifications as done or read, except any that changed since they were listed. */
		readonly clear: (request: ClearRequest) => Effect.Effect<Cleared, never, CurrentUser>;
		/** Someone's profile, and the last few months of what they did in public. */
		readonly publicActivity: (
			login: string,
		) => Effect.Effect<GitHubInput, GitHubError, CurrentUser>;
		/** Fails when the signed-in user cannot see the pull request. */
		readonly interdiff: (
			query: InterdiffQuery,
		) => Effect.Effect<Interdiff, GitHubError | GitError, CurrentUser>;
	}
>()("github-inbox/GitHub") {
	static readonly layer = Layer.effect(
		GitHub,
		Effect.gen(function* () {
			const interdiffs = yield* Interdiffs;
			const client = (yield* HttpClient.HttpClient).pipe(
				HttpClient.mapRequestEffect((request) =>
					Effect.map(CurrentUser, ({ token }) =>
						request.pipe(
							HttpClientRequest.bearerToken(token),
							HttpClientRequest.setHeaders({
								accept: "application/vnd.github+json",
								"user-agent": "petalnet-github-inbox",
								"x-github-api-version": "2022-11-28",
							}),
						),
					),
				),
			);

			const execute = Effect.fnUntraced(
				function* (request: HttpClientRequest.HttpClientRequest) {
					const response = yield* client.execute(request);

					if (response.status === 401) {
						return yield* new GitHubError({
							message: "GitHub no longer accepts this sign-in. Sign out, then sign in again.",
						});
					}

					if ((response.status === 403 || response.status === 429) && isLimited(response)) {
						return yield* limited();
					}

					if (response.status === 403 && request.url.includes("/notifications")) {
						return yield* new GitHubError({
							message:
								"GitHub did not let this sign-in use notifications. Sign out, then sign in again and allow access to them.",
						});
					}

					// Only requests that send an etag get this.
					return response.status === 304
						? response
						: yield* HttpClientResponse.filterStatusOk(response);
				},
				Effect.timeout("20 seconds"),
				Effect.catchTags({
					HttpClientError: (cause) =>
						Effect.fail(new GitHubError({ message: "GitHub did not answer", cause })),
					TimeoutError: (cause) =>
						Effect.fail(new GitHubError({ message: "GitHub took too long to answer", cause })),
				}),
			);
			const unexpected = (cause: unknown) =>
				new GitHubError({ message: "GitHub sent an answer this app does not understand", cause });

			const graphql = <A>(
				data: Schema.ConstraintDecoder<A>,
				query: string,
				variables: Record<string, string | number | null>,
			) =>
				HttpClientRequest.post(`${API}/graphql`).pipe(
					HttpClientRequest.bodyJson({ query, variables }),
					Effect.mapError(unexpected),
					Effect.flatMap(execute),
					Effect.flatMap((response) =>
						HttpClientResponse.schemaBodyJson(Schema.Struct({ data }))(response).pipe(
							// Past the limit, GraphQL answers 200 without data.
							Effect.mapError((cause) => (isLimited(response) ? limited() : unexpected(cause))),
						),
					),
					Effect.map((body) => body.data),
				);

			/**
			 * Pages of notifications by request, with the etags that let GitHub answer "not modified",
			 * which costs none of the hourly limit. By token, as etags are.
			 */
			const answered = yield* Cache.make({
				lookup: (_token: string) =>
					Effect.sync(() => new Map<string, { etag: string; batch: readonly Thread[] }>()),
				capacity: 1000,
				timeToLive: REUSE,
			});

			const threads = Effect.fnUntraced(function* (filter: Record<string, string | boolean>) {
				const { token } = yield* CurrentUser;
				const pages = yield* Cache.get(answered, token);
				const found: Thread[] = [];

				for (let page = 1; page <= MAX_PAGES; page++) {
					const params = { per_page: PAGE_SIZE, page, ...filter };
					const key = JSON.stringify(params);
					const last = pages.get(key);
					const response = yield* execute(
						HttpClientRequest.get(`${API}/notifications`).pipe(
							HttpClientRequest.setUrlParams(params),
							HttpClientRequest.setHeaders(last ? { "if-none-match": last.etag } : {}),
						),
					);
					const batch =
						last && response.status === 304
							? last.batch
							: yield* HttpClientResponse.schemaBodyJson(Schema.Array(Thread))(response).pipe(
									Effect.mapError(unexpected),
								);

					if ("etag" in response.headers) {
						pages.set(key, { etag: response.headers.etag, batch });
					}

					found.push(...batch);

					if (batch.length < PAGE_SIZE) {
						return { found, truncated: false };
					}
				}

				return { found, truncated: true };
			});

			const subjects = Effect.fnUntraced(function* (wanted: readonly Thread[], login: string) {
				const variables: Record<string, string | number> = {};
				const fields = wanted.map((thread, index) => {
					const n = index.toString();
					const [owner = "", name = ""] = thread.repository.full_name.split("/");

					variables[`o${n}`] = owner;
					variables[`r${n}`] = name;
					variables[`n${n}`] = subjectNumber(thread) ?? 0;

					return `s${n}: repository(owner: $o${n}, name: $r${n}) {
							viewerSubscription
							issueOrPullRequest(number: $n${n}) { type: __typename ...Pull ...Issue }
						}`;
				});
				const parameters = wanted.map((_, index) => {
					const n = index.toString();

					return `$o${n}: String!, $r${n}: String!, $n${n}: Int!`;
				});
				const data = yield* graphql(
					SubjectsData,
					`query(${parameters.join(", ")}) { ${fields.join("\n")} } ${FRAGMENTS}`,
					variables,
				);

				return wanted.flatMap((thread, index): [string, Subject][] => {
					const repository = data[`s${index.toString()}`];
					const node = repository?.issueOrPullRequest;

					return node
						? [[thread.id, toSubject(node, login, repository.viewerSubscription === "SUBSCRIBED")]]
						: [];
				});
			});

			const interdiff = Effect.fnUntraced(function* (query: InterdiffQuery) {
				const { owner, repo, number } = query;
				const data = yield* graphql(PullData, PULL, { owner, repo, number });
				const pull = data.repository?.pullRequest;

				if (!pull) {
					return yield* new GitHubError({ message: "GitHub has no such pull request" });
				}

				return yield* interdiffs.load(query, {
					title: pull.title,
					repoId: pull.repository.databaseId,
					bases: [
						pull.baseRefOid,
						...pull.timelineItems.nodes.flatMap((event) => event.beforeCommit?.oid ?? []),
					],
				});
			});
			const unchanged = yield* Cache.makeWith(
				(query: InterdiffQuery) => Effect.map(interdiff(query), ({ patch }) => patch === ""),
				{
					capacity: 5000,
					// The answer for two commits never changes; a failure may be GitHub's or git's bad moment.
					timeToLive: (exit) => (Exit.isSuccess(exit) ? "30 days" : "5 minutes"),
					requireServicesAt: "lookup",
				},
			);

			/** Subjects by thread and when it last changed, or null where GitHub shows none. */
			const reusable = yield* Cache.make({
				// By login: what someone may see is theirs alone.
				lookup: (_login: string) => Effect.sync(() => new Map<string, Subject | null>()),
				capacity: 1000,
				timeToLive: REUSE,
			});

			const load = Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const [unread, recent, me] = yield* Effect.all(
					[
						threads({}),
						threads({
							all: true,
							is_done: false,
							// To the hour, since GitHub only answers "not modified" to the same request.
							since: new Date(
								Math.floor(now / 3_600_000) * 3_600_000 - READ_DAYS * 86_400_000,
							).toISOString(),
						}),
						graphql(ViewerData, VIEWER, {
							search: "is:pr is:open review-requested:@me sort:updated-desc",
						}),
					],
					{ concurrency: "unbounded" },
				);
				const found = [
					...new Map(
						[...unread.found, ...recent.found].map((thread) => [thread.id, thread]),
					).values(),
				].toSorted((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
				const { login } = me.viewer;
				const viewer = {
					login,
					agents: (yield* CurrentUser).agents,
					reviewRequests: new Set(
						me.search.nodes.map(
							(pull) => `${pull.repository.nameWithOwner}#${pull.number.toString()}`,
						),
					),
				};
				const loadable = found.filter(
					(thread) =>
						subjectNumber(thread) !== null &&
						!isNoise({ ...thread.subject, reason: thread.reason }),
				);
				const known = yield* Cache.get(reusable, login);
				const version = (thread: Thread) => `${thread.id} ${thread.updated_at}`;
				const changed = loadable.filter((thread) => !known.has(version(thread)));
				const batches = Array.from({ length: Math.ceil(changed.length / BATCH) }, (_, index) =>
					changed.slice(index * BATCH, (index + 1) * BATCH),
				);

				yield* Effect.forEach(
					batches,
					(batch) =>
						Effect.map(subjects(batch, login), (pairs) => {
							const answers = new Map(pairs);

							for (const thread of batch) {
								known.set(version(thread), answers.get(thread.id) ?? null);
							}
						}),
					{ concurrency: 4, discard: true },
				);

				const same = new Set<string>();
				const checks = found.flatMap((thread) => {
					const subject = known.get(version(thread));
					const [owner = "", repo = ""] = thread.repository.full_name.split("/");

					return subject
						? spansToCheck(subject, thread.last_read_at, viewer).map((span) => ({
								owner,
								repo,
								number: subject.number,
								...span,
							}))
						: [];
				});
				// Git keeps going when this load stops waiting. Until it answers, a push counts as a change.
				const checking = yield* Effect.forkDetach(
					Effect.forEach(
						checks,
						(query) =>
							Effect.map(
								Effect.orElseSucceed(Cache.get(unchanged, query), () => false),
								(answer) => {
									if (answer) {
										same.add(spanKey(query));
									}
								},
							),
						{ concurrency: 8, discard: true },
					),
				);

				yield* Effect.timeoutOption(Fiber.join(checking), REBASE_WAIT);

				const listed = found.map((thread) => {
					const fetched = known.get(version(thread));

					return {
						thread,
						subject: fetched ? withUnchanged(fetched, same) : null,
						notification: {
							repo: thread.repository.full_name,
							type: thread.subject.type,
							title: thread.subject.title,
							reason: thread.reason,
							lastReadAt: thread.last_read_at,
						},
					};
				});
				const closedIssues = new Set(
					listed.flatMap(({ notification, subject }) =>
						subject?.state === "merged" && place(notification, subject, viewer) !== "waiting"
							? subject.closes
							: [],
					),
				);
				const hidden: Hidden[] = [];
				const items = listed.flatMap(({ thread, subject, notification }): Item[] => {
					const { repo } = notification;
					const placed = place(notification, subject, viewer, closedIssues);

					if (placed === "waiting") {
						return [];
					}

					const number = subjectNumber(thread);
					const row = {
						id: thread.id,
						repo,
						number,
						title: thread.subject.title,
						url: subject?.url ?? fallbackUrl(thread, number),
						updatedAt: thread.updated_at,
					};

					if (typeof placed === "object") {
						// Read and not done is already what "read" asks for.
						if (thread.unread || placed.as === "done") {
							hidden.push({ ...row, ...placed });
						}

						return [];
					}

					return [
						{
							...row,
							state: subject?.state ?? (failedOnMain(notification) ? "run-failed" : "other"),
							unread: thread.unread,
							author: subject?.author ? toPerson(subject.author, viewer) : null,
							ampThreads: subject?.ampThreads ?? [],
							sinceReview: subject && sinceReviewUrl(repo, subject),
							place: placed,
							...(subject
								? activitySince(repo, subject, thread.last_read_at, viewer)
								: { activity: [], fresh: false, truncated: false }),
						},
					];
				});

				return {
					fetchedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
					items,
					hidden,
					truncated: unread.truncated || recent.truncated,
				};
			});
			const loadPulls = Effect.gen(function* () {
				const pulls: Pull[] = [];
				let after: string | null = null;

				for (let page = 1; page <= MAX_PAGES; page++) {
					const data: typeof PullsData.Type = yield* graphql(PullsData, PULLS, { after });
					const { nodes, pageInfo } = data.viewer.pullRequests;

					pulls.push(...nodes.filter((node) => !node.repository.isArchived).map(toPull));
					after = pageInfo.hasNextPage ? pageInfo.endCursor : null;

					if (after === null) {
						break;
					}
				}

				return {
					fetchedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
					pulls,
					truncated: after !== null,
				};
			});

			/**
			 * Loads by token, which tabs share. Each runs on its own, so closing the tab that began it
			 * stops nobody else's.
			 */
			const share = Effect.fnUntraced(function* <A>(
				effect: Effect.Effect<A, GitHubError, CurrentUser>,
			) {
				const loads = yield* Cache.make({
					lookup: (_token: string) => Effect.forkDetach(effect),
					capacity: 1000,
					timeToLive: SHARED,
					requireServicesAt: "lookup",
				});

				return {
					forget: (token: string) => Cache.invalidate(loads, token),
					get: Effect.gen(function* () {
						const { token } = yield* CurrentUser;
						const exit = yield* Fiber.await(yield* Cache.get(loads, token));

						if (Exit.isFailure(exit)) {
							yield* Cache.invalidate(loads, token);
						}

						return yield* exit;
					}),
				};
			});
			const inbox = yield* share(load);
			const pulls = yield* share(loadPulls);

			/** Sends a change, after which lists from before it are out of date, even if GitHub times out. */
			const change = (request: HttpClientRequest.HttpClientRequest) =>
				Effect.flatMap(CurrentUser, ({ token }) =>
					Effect.asVoid(execute(request)).pipe(
						Effect.ensuring(Effect.andThen(Cache.invalidate(answered, token), inbox.forget(token))),
					),
				);
			const read = (id: string) =>
				change(HttpClientRequest.patch(`${API}/notifications/threads/${id}`));
			const done = (id: string) =>
				change(HttpClientRequest.delete(`${API}/notifications/threads/${id}`));

			return {
				inbox: inbox.get,
				pulls: pulls.get,
				forget: Effect.flatMap(CurrentUser, ({ token }) => inbox.forget(token)),
				read,
				done,
				clear: Effect.fnUntraced(function* ({ threads: listed }) {
					const results = yield* Effect.forEach(
						listed,
						({ id, as, updatedAt }) =>
							Effect.gen(function* () {
								const response = yield* execute(
									HttpClientRequest.get(`${API}/notifications/threads/${id}`),
								);
								const thread = yield* HttpClientResponse.schemaBodyJson(Thread)(response).pipe(
									Effect.mapError(unexpected),
								);

								if (thread.updated_at !== updatedAt) {
									// The next load shows what is new, instead of the list that lacks it.
									yield* inbox.forget((yield* CurrentUser).token);

									return [];
								}

								yield* as === "done" ? done(id) : read(id);

								return [id];
							}).pipe(Effect.orElseSucceed(() => null)),
						{ concurrency: 1 },
					);

					return {
						ids: results.flatMap((ids) => ids ?? []),
						failed: results.filter((ids) => ids === null).length,
					};
				}),
				publicActivity: Effect.fnUntraced(function* (login) {
					const get = <A>(path: string, params: Record<string, number> = {}) =>
						execute(
							HttpClientRequest.get(`${API}/users/${login}${path}`).pipe(
								HttpClientRequest.setUrlParams(params),
							),
						).pipe(
							Effect.flatMap((response) =>
								Effect.mapBoth(response.json, {
									onFailure: unexpected,
									// AgentScan's package reads these, and allows for missing fields.
									onSuccess: (body) => body as A,
								}),
							),
						);
					const [user, ...pages] = yield* Effect.all(
						[
							get<GitHubInput["user"]>(""),
							...[1, 2, 3].map((page) =>
								get<GitHubInput["events"]>("/events/public", { per_page: 100, page }),
							),
						] as const,
						{ concurrency: "unbounded" },
					);

					return { user, events: pages.flat() };
				}),
				interdiff,
			};
		}),
	);
}
