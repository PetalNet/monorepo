import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { CurrentUser } from "../src/lib/server/current-user.ts";
import { GitHub } from "../src/lib/server/github.ts";
import { Interdiffs } from "../src/lib/server/interdiff.ts";

/** When each issue's notification last changed. */
const updatedAt = new Map([
	[1, "2026-01-01T00:00:00Z"],
	[2, "2026-01-01T00:00:00Z"],
]);
/** Issues marked as read. */
const read = new Set<string>();
/** Issues the app asked GitHub about. */
const asked = new Set<number>();
/** How GitHub answered each request for a list of notifications. */
const listed: number[] = [];

const notifications = () =>
	[...updatedAt].map(([number, updated_at]) => ({
		id: number.toString(),
		reason: "mention",
		unread: !read.has(number.toString()),
		updated_at,
		last_read_at: null,
		repository: { full_name: "a/b", html_url: "https://github.com/a/b" },
		subject: {
			title: "t",
			type: "Issue",
			url: `https://api.github.com/repos/a/b/issues/${number.toString()}`,
		},
	}));

/** An open pull request, as GraphQL gives it. */
const pull = (
	number: number,
	{ archived = false, isDraft = false, reviewDecision = "REVIEW_REQUIRED", state = "PENDING" } = {},
) => ({
	number,
	title: "t",
	url: `https://github.com/a/b/pull/${number.toString()}`,
	isDraft,
	updatedAt: "2026-01-01T00:00:00Z",
	reviewDecision,
	repository: { nameWithOwner: "a/b", isArchived: archived },
	statusCheckRollup: { state },
});

/** GitHub, where a token is its owner's login. */
const answer = async (request: Request) => {
	const login = request.headers.get("authorization")?.replace("Bearer ", "");

	if (request.method === "PATCH") {
		read.add(request.url.split("/").at(-1) ?? "");

		return new Response(null, { status: 205 });
	}

	if (!request.url.endsWith("/graphql")) {
		const list = notifications();
		// An etag only means something for the same address.
		const etag = JSON.stringify(
			`${request.url} ${list.map((n) => `${n.updated_at} ${n.unread.toString()}`).join(",")}`,
		);
		const status = request.headers.get("if-none-match") === etag ? 304 : 200;

		listed.push(status);

		return new Response(status === 304 ? null : JSON.stringify(list), {
			status,
			headers: { etag },
		});
	}

	if (login === "limited") {
		return Response.json(
			{ errors: [{ type: "RATE_LIMITED" }] },
			{ headers: { "x-ratelimit-remaining": "0" } },
		);
	}

	const { variables } = (await request.json()) as {
		variables: Record<string, string | number | null>;
	};

	if ("search" in variables) {
		return Response.json({ data: { viewer: { login }, search: { nodes: [] } } });
	}

	if ("after" in variables) {
		const first = variables.after === null;

		return Response.json({
			data: {
				viewer: {
					pullRequests: {
						pageInfo: { hasNextPage: first, endCursor: "one" },
						nodes: first
							? [pull(1, { isDraft: true }), pull(2, { archived: true })]
							: [pull(3, { reviewDecision: "APPROVED", state: "ERROR" })],
					},
				},
			},
		});
	}

	for (const value of Object.values(variables)) {
		if (typeof value === "number") {
			asked.add(value);
		}
	}

	return Response.json({ data: {} });
};

const client = HttpClient.make((request) =>
	Effect.gen(function* () {
		const sent = yield* Effect.orDie(HttpClientRequest.toWeb(request));

		return HttpClientResponse.fromWeb(request, yield* Effect.promise(() => answer(sent)));
	}),
);

/** Loads someone's inbox, and says which issues that asked GitHub about. */
const load = (login: string) =>
	Effect.gen(function* () {
		asked.clear();
		listed.length = 0;

		const { items } = yield* (yield* GitHub).inbox;

		expect(items).toHaveLength(2);

		return new Set(asked);
	}).pipe(
		Effect.provideService(CurrentUser, {
			login,
			avatarUrl: null,
			token: login,
			agents: new Set<string>(),
		}),
	);

layer(
	GitHub.layer.pipe(
		Layer.provide([
			Layer.succeed(HttpClient.HttpClient, client),
			Layer.succeed(Interdiffs, { load: () => Effect.die("no pull requests here") }),
		]),
	),
)("GitHub", (it) => {
	it.effect("asks again only about threads that changed or were loaded a while ago", () =>
		Effect.gen(function* () {
			expect(yield* load("me")).toEqual(new Set([1, 2]));

			yield* TestClock.adjust("1 minute");

			expect(yield* load("me")).toEqual(new Set());

			// What one person may see says nothing about another.
			expect(yield* load("you")).toEqual(new Set([1, 2]));

			updatedAt.set(2, "2026-01-01T00:01:00Z");

			yield* TestClock.adjust("1 minute");

			expect(yield* load("me")).toEqual(new Set([2]));

			yield* TestClock.adjust("2 minutes");

			expect(yield* load("me")).toEqual(new Set([1, 2]));
		}),
	);

	it.effect("shares a load between tabs, then asks only for what is new", () =>
		Effect.gen(function* () {
			yield* Effect.all([load("tabs"), load("tabs")], { concurrency: "unbounded" });

			// Unread ones, and those from the last week.
			expect(listed).toEqual([200, 200]);

			yield* TestClock.adjust("30 seconds");
			yield* load("tabs");

			expect(listed).toEqual([]);

			yield* TestClock.adjust("30 seconds");
			yield* load("tabs");

			expect(listed).toEqual([304, 304]);
		}),
	);

	it.effect("never shows a list from before a notification was marked", () =>
		Effect.gen(function* () {
			const github = yield* GitHub;
			const unread = Effect.map(github.inbox, ({ items }) =>
				items.filter((item) => item.unread).map(({ id }) => id),
			);

			expect(yield* unread).toEqual(expect.arrayContaining(["1", "2"]));

			yield* github.read("1");

			expect(yield* unread).toEqual(["2"]);
		}).pipe(
			Effect.provideService(CurrentUser, {
				login: "marks",
				avatarUrl: null,
				token: "marks",
				agents: new Set<string>(),
			}),
		),
	);

	it.effect("lists every page of my open pull requests, except in archived repositories", () =>
		Effect.gen(function* () {
			const { pulls, truncated } = yield* (yield* GitHub).pulls;

			expect(truncated).toBe(false);

			expect(pulls).toMatchObject([
				{ number: 1, draft: true, review: null, checks: "running" },
				{ number: 3, draft: false, review: "approved", checks: "failed" },
			]);
		}).pipe(
			Effect.provideService(CurrentUser, {
				login: "me",
				avatarUrl: null,
				token: "me",
				agents: new Set<string>(),
			}),
		),
	);

	it.effect("says so when GraphQL's request limit is used up", () =>
		Effect.gen(function* () {
			const failure = yield* Effect.flip(load("limited"));

			expect(failure.message).toContain("request limit");
		}),
	);
});
