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
/** Issues the app asked GitHub about. */
const asked = new Set<number>();

const notifications = () =>
	[...updatedAt].map(([number, updated_at]) => ({
		id: number.toString(),
		reason: "mention",
		unread: true,
		updated_at,
		last_read_at: null,
		repository: { full_name: "a/b", html_url: "https://github.com/a/b" },
		subject: {
			title: "t",
			type: "Issue",
			url: `https://api.github.com/repos/a/b/issues/${number.toString()}`,
		},
	}));

/** GitHub, where a token is its owner's login. */
const answer = async (request: Request) => {
	if (!request.url.endsWith("/graphql")) {
		return Response.json(notifications());
	}

	const login = request.headers.get("authorization")?.replace("Bearer ", "");

	if (login === "limited") {
		return Response.json(
			{ errors: [{ type: "RATE_LIMITED" }] },
			{ headers: { "x-ratelimit-remaining": "0" } },
		);
	}

	const { variables } = (await request.json()) as { variables: Record<string, string | number> };

	if ("search" in variables) {
		return Response.json({ data: { viewer: { login }, search: { nodes: [] } } });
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

		const { items } = yield* (yield* GitHub).inbox;

		expect(items).toHaveLength(2);

		return new Set(asked);
	}).pipe(Effect.provideService(CurrentUser, { login, avatarUrl: null, token: login }));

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

			yield* TestClock.adjust("3 minutes");

			expect(yield* load("me")).toEqual(new Set());

			// What one person may see says nothing about another.
			expect(yield* load("you")).toEqual(new Set([1, 2]));

			updatedAt.set(2, "2026-01-01T00:01:00Z");

			expect(yield* load("me")).toEqual(new Set([2]));

			yield* TestClock.adjust("1 minute");

			expect(yield* load("me")).toEqual(new Set([1, 2]));
		}),
	);

	it.effect("says so when GraphQL's request limit is used up", () =>
		Effect.gen(function* () {
			const failure = yield* Effect.flip(load("limited"));

			expect(failure.message).toContain("request limit");
		}),
	);
});
