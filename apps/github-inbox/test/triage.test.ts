import { describe, expect, it } from "vitest";

import {
	activitySince,
	ampThreadsIn,
	place as placeOf,
	withUnchanged,
	type Event,
	type Notification,
	type Subject,
} from "../src/lib/server/triage.ts";

const strict = "flint-fyi/flint";
const viewer = { login: "me", reviewRequests: new Set([`${strict}#7`]) };
const person = (login: string) => ({ login, avatarUrl: null, bot: false, user: true });
const day = (n: number) => `2026-01-0${n.toString()}T00:00:00Z`;

const subject = (over: Partial<Subject> = {}): Subject => ({
	pull: true,
	number: 1,
	state: "open",
	url: "https://github.com/flint-fyi/flint/pull/1",
	author: person("author"),
	labels: [],
	assignees: [],
	closes: [],
	events: [],
	ignoredAt: null,
	ampThreads: [],
	changedSinceReview: false,
	sinceReview: null,
	unchanged: new Set(),
	partial: false,
	...over,
});
const notification = (over: Partial<Notification> = {}): Notification => ({
	repo: strict,
	type: "PullRequest",
	title: "",
	reason: "review_requested",
	lastReadAt: day(3),
	...over,
});
const comment = (login: string, at: string, body = "words"): Event => ({
	kind: "comment",
	at,
	actor: person(login),
	url: `https://github.com/${strict}/pull/1#${at}`,
	body,
	html: `<p>${body}</p>`,
});
const commit = (oid: string, at: string): Event => ({
	kind: "commits",
	at,
	actor: person("author"),
	url: `#${oid}`,
	oid,
	headline: `commit ${oid}`,
});
const forcePush = (before: string, after: string, at: string): Event => ({
	kind: "force_push",
	at,
	actor: person("author"),
	url: "",
	before,
	after,
});

const end = (kind: "merged" | "closed", login: string, at: string): Event => ({
	kind,
	at,
	actor: person(login),
	url: "",
});
const review = (
	kind: "approved" | "changes_requested",
	login: string,
	at: string,
	body = "",
): Event => ({
	kind,
	at,
	actor: person(login),
	url: `https://github.com/${strict}/pull/1`,
	body,
	html: "",
});
const place = (...args: Parameters<typeof placeOf>) => {
	const result = placeOf(...args);

	return typeof result === "string" ? result : result.as;
};

const mine = { author: person("me") };
const waiting = { labels: ["status: waiting for author"] };

describe("place", () => {
	it.each([
		["a pending review", { number: 7 }, "inbox"],
		["a pull request nobody has reviewed", {}, "inbox"],
		["a draft awaiting my review", { number: 7, state: "draft" }, "inbox"],
		["a quiet draft", { state: "draft" }, "read"],
		[
			"a draft that mentions me",
			{ state: "draft", events: [comment("author", day(4), "@me, thoughts?")] },
			"inbox",
		],
		[
			"a draft where only a bot commented",
			{
				state: "draft",
				events: [
					{
						...comment("codecov", day(4)),
						actor: { login: "codecov", avatarUrl: null, bot: true, user: false },
					},
				],
			},
			"read",
		],
		[
			"a draft where someone commented after me",
			{ state: "draft", events: [comment("me", day(2)), comment("other", day(4))] },
			"inbox",
		],
		[
			"a draft whose author has not answered me",
			{ state: "draft", events: [comment("me", day(4))] },
			"read",
		],
		[
			"my draft where only I commented",
			{ ...mine, state: "draft", events: [comment("me", day(4))] },
			"read",
		],
		[
			"a comment on my draft",
			{ ...mine, state: "draft", events: [comment("other", day(4))] },
			"inbox",
		],
		["one waiting for its author, where I said nothing", waiting, "waiting"],
		[
			"a merge I have not seen",
			{ state: "merged", events: [end("merged", "other", day(4))] },
			"inbox",
		],
		["a merge I have seen", { state: "merged", events: [end("merged", "other", day(2))] }, "done"],
		["my own merge", { state: "merged", events: [end("merged", "me", day(4))] }, "done"],
		[
			"a close I have not seen",
			{ state: "closed", events: [end("closed", "other", day(4))] },
			"inbox",
		],
		["a pending review, waiting for the author", { ...waiting, number: 7 }, "waiting"],
		["mine, waiting for me", { ...waiting, ...mine }, "inbox"],
		["my quiet draft", { ...mine, state: "draft" }, "read"],
		[
			"a comment on my merged pull request",
			{ ...mine, state: "merged", events: [comment("other", day(4))] },
			"waiting",
		],
		["an unread mention", { events: [comment("author", day(4), "@me, thoughts?")] }, "inbox"],
		[
			"a mention after a merge I have seen",
			{ state: "merged", events: [comment("other", day(4), "@me, thoughts?")] },
			"waiting",
		],
		[
			"a quoted mention after a merge I have seen",
			{ state: "merged", events: [comment("other", day(4), "> @me\n\nsure")] },
			"done",
		],
		[
			"a mention of a longer name after a merge I have seen",
			{ state: "merged", events: [comment("other", day(4), "@me-too")] },
			"done",
		],
		[
			"the author's answer, which I have read",
			{ events: [comment("me", day(1)), comment("author", day(2))] },
			"inbox",
		],
		["a push after my comment", { events: [comment("me", day(2)), commit("a", day(4))] }, "inbox"],
		["my unanswered review", { events: [review("changes_requested", "me", day(2))] }, "read"],
		[
			"my review, then a push of older commits",
			{ changedSinceReview: true, events: [review("changes_requested", "me", day(2))] },
			"inbox",
		],
		[
			"my review, then only a rebase",
			{ events: [review("changes_requested", "me", day(2)), commit("a", day(4))] },
			"read",
		],
		[
			"a review request I only commented on",
			{ number: 7, events: [comment("me", day(4))] },
			"inbox",
		],
		[
			"the author's answer to me",
			{ events: [comment("me", day(2)), comment("author", day(4))] },
			"inbox",
		],
		[
			"other people talking after me",
			{ events: [comment("me", day(2)), comment("other", day(4))] },
			"inbox",
		],
		[
			"other people talking after me, which I have read",
			{ events: [comment("me", day(1)), comment("other", day(2))] },
			"read",
		],
		[
			"a plain approval after my comment",
			{ events: [comment("me", day(2)), review("approved", "other", day(4))] },
			"read",
		],
		[
			"other people talking after I approved",
			{ events: [review("approved", "me", day(2)), comment("other", day(4))] },
			"inbox",
		],
		[
			"people talking after I approved and it merged",
			{ state: "merged", events: [review("approved", "me", day(2)), comment("other", day(4))] },
			"inbox",
		],
	] satisfies [string, Partial<Subject>, string][])(
		"places %s in a strict repository",
		(_, over, expected) => {
			expect(place(notification(), subject(over), viewer)).toBe(expected);
		},
	);

	it("applies strict rules only to pull requests in strict repositories", () => {
		expect(place(notification({ repo: "a/b" }), subject(waiting), viewer)).toBe("inbox");

		expect(place(notification(), subject({ pull: false, state: "issue-open" }), viewer)).toBe(
			"inbox",
		);
	});

	it.each([
		["nothing", [], {}, "done"],
		["only a merge", [end("merged", "other", day(4))], {}, "done"],
		["another plain approval", [review("approved", "other", day(4))], {}, "done"],
		["another review with words", [review("approved", "other", day(4), "one thing")], {}, "inbox"],
		["a comment", [comment("other", day(4))], {}, "inbox"],
		["a comment I have read", [comment("other", day(3))], {}, "inbox"],
		["a push of older commits", [], { changedSinceReview: true }, "inbox"],
		["my request for changes", [review("changes_requested", "me", day(4))], {}, "inbox"],
	] satisfies [string, Event[], Partial<Subject>, string][])(
		"places a pull request I approved, followed by %s",
		(_, after, over, expected) => {
			expect(
				place(
					notification({ repo: "a/b" }),
					subject({
						...over,
						events: [comment("other", day(1)), review("approved", "me", day(2)), ...after],
					}),
					viewer,
				),
			).toBe(expected);
		},
	);

	it("brings an approved pull request back for a change, but not for a rebase", () => {
		const pushed = subject({
			changedSinceReview: true,
			sinceReview: { before: "a", after: "b" },
			// Rebasing gives the approved commit a date after the approval.
			events: [review("approved", "me", day(2)), commit("b", day(4)), forcePush("a", "b", day(5))],
		});

		for (const repo of ["a/b", strict]) {
			const placed = (unchanged: string[]) =>
				place(notification({ repo }), withUnchanged(pushed, new Set(unchanged)), viewer);

			expect(placed([])).toBe("inbox");
			expect(placed(["a..c"])).toBe("inbox");
			expect(placed(["a..b"])).toBe("done");
		}
	});

	it("hides drafts in every repository until someone discusses them or asks me", () => {
		const draft = subject({ state: "draft" });

		expect(place(notification({ repo: "a/b" }), draft, viewer)).toBe("read");
		expect(place(notification({ repo: "a/b", reason: "subscribed" }), draft, viewer)).toBe("read");

		const discussed = { ...draft, events: [comment("other", day(4))] };

		expect(place(notification({ repo: "a/b" }), discussed, viewer)).toBe("inbox");

		const requested: Event = {
			kind: "review_requested",
			at: day(4),
			actor: person("author"),
			url: "",
		};

		expect(place(notification({ repo: "a/b" }), { ...draft, events: [requested] }, viewer)).toBe(
			"inbox",
		);
	});

	it("gives subscriptions, agents and security their own pages", () => {
		const elsewhere = { repo: "a/b", reason: "subscribed" };
		const byAgent = subject({
			author: { login: "copilot-swe-agent", avatarUrl: null, bot: true, user: false },
		});

		expect(place(notification(elsewhere), subject(), viewer)).toBe("tabs");
		expect(place(notification(elsewhere), byAgent, viewer)).toBe("agents");

		expect(place(notification({ type: "RepositoryVulnerabilityAlert" }), null, viewer)).toBe(
			"security",
		);

		expect(
			place(
				notification({ reason: "security_alert" }),
				subject({ author: { login: "dependabot", avatarUrl: null, bot: true, user: false } }),
				viewer,
			),
		).toBe("security");
	});

	it.each([
		["CI workflow run failed for main branch", "inbox"],
		["CI workflow run, Attempt #2 failed for main branch", "inbox"],
		["CI workflow run failed at startup for master branch", "inbox"],
		["CI workflow run failed for fix-main branch", "done"],
		["CI workflow run failed for feat/main branch", "done"],
		["CI workflow run succeeded for main branch", "done"],
		["Retry failed for main workflow run cancelled for main branch", "done"],
	])("places the run %j", (title, expected) => {
		const run = { type: "CheckSuite", reason: "ci_activity", title };

		expect(place(notification(run), null, viewer)).toBe(expected);
	});

	it("hides an issue that a pull request closed, unless the issue has other news", () => {
		const closed = new Set(["a/b#1"]);
		const placed = (events: Event[], issues = closed, lastReadAt = day(3)) =>
			place(
				notification({ repo: "a/b", type: "Issue", lastReadAt }),
				subject({ pull: false, state: "issue-closed", events }),
				viewer,
				issues,
			);
		const close = end("closed", "other", day(5));

		expect(placed([comment("other", day(2)), close])).toBe("done");
		expect(placed([end("closed", "me", day(5))])).toBe("done");
		expect(placed([close, comment("me", day(6))])).toBe("done");
		expect(placed([comment("other", day(4)), close])).toBe("inbox");
		expect(placed([close, comment("other", day(6))])).toBe("inbox");
		expect(placed([close], new Set(["a/b#2"]))).toBe("inbox");
		expect(placed([close], closed, day(6))).toBe("inbox");
	});

	it("clears Actions, releases and what bots open", () => {
		const byBot = subject({
			author: { login: "renovate", avatarUrl: null, bot: true, user: false },
		});

		expect(place(notification({ type: "Release" }), null, viewer)).toBe("done");
		expect(place(notification({ reason: "ci_activity" }), null, viewer)).toBe("done");
		expect(place(notification({ repo: "a/b" }), byBot, viewer)).toBe("done");
	});

	it("shows what allcontributors opens, also in a strict repository", () => {
		const author = { login: "allcontributors", avatarUrl: null, bot: true, user: false };

		expect(place(notification(), subject({ author }), viewer)).toBe("inbox");
		expect(place(notification({ repo: "a/b" }), subject({ author }), viewer)).toBe("inbox");
		expect(place(notification(), subject({ author, state: "merged" }), viewer)).toBe("done");
	});

	it("hides a thread only while an ignored comment is its only news", () => {
		const elsewhere = notification({ repo: "a/b" });
		const events = [comment("author", day(2))];

		expect(place(elsewhere, subject({ events, ignoredAt: day(4) }), viewer)).toBe("read");

		expect(
			place(
				elsewhere,
				subject({ events: [...events, comment("author", day(5))], ignoredAt: day(4) }),
				viewer,
			),
		).toBe("inbox");
	});

	it("shows a thread whose subject could not be loaded", () => {
		expect(place(notification(), null, viewer)).toBe("inbox");
	});
});

describe("activitySince", () => {
	const since = (events: Event[], at: string | null = day(3)) =>
		activitySince(strict, subject({ events }), at, "me");

	it("counts only what other people did since the last read", () => {
		const { activity, fresh } = since([
			comment("author", day(2)),
			comment("author", day(4)),
			comment("me", day(4)),
			comment("author", day(5), "latest"),
		]);

		expect(fresh).toBe(true);

		expect(activity).toMatchObject([
			{
				actor: { login: "author" },
				text: "left 2 comments",
				excerpt: "<p>latest</p>",
				url: `https://github.com/${strict}/pull/1#${day(5)}`,
			},
		]);
	});

	it("covers several force-pushes with one interdiff, and lists only later commits", () => {
		const { activity } = since([
			commit("b", day(4)),
			forcePush("a", "b", day(5)),
			forcePush("b", "c", day(6)),
			commit("d", day(7)),
		]);

		expect(activity).toMatchObject([
			{ text: "pushed a commit", url: "#d" },
			{
				text: "force-pushed 2 times",
				url: "/flint-fyi/flint/pull/1/interdiff?before=a&after=c",
			},
		]);
	});

	it("starts a force-push's interdiff at my review, and says when nothing changed", () => {
		const pushed = subject({
			sinceReview: { before: "reviewed", after: "c" },
			events: [forcePush("a", "b", day(4)), forcePush("b", "c", day(5))],
		});
		const line = (unchanged: string[]) =>
			activitySince(strict, withUnchanged(pushed, new Set(unchanged)), day(3), "me").activity;
		const url = "/flint-fyi/flint/pull/1/interdiff";

		expect(line([])).toMatchObject([{ kind: "force_push", url: `${url}?before=reviewed&after=c` }]);

		expect(line(["a..c"])).toMatchObject([
			{
				kind: "rebase",
				text: "force-pushed 2 times, same changes",
				url: `${url}?before=a&after=c`,
			},
		]);

		// Back to what I reviewed, though not to what it was before the push.
		expect(line(["reviewed..c"])).toMatchObject([
			{ kind: "force_push", url: `${url}?before=a&after=c` },
		]);
	});

	it("links several commits to the changes since the last one before them", () => {
		const { activity } = since([commit("a", day(2)), commit("b", day(4)), commit("c", day(5))]);

		expect(activity).toMatchObject([
			{
				text: "pushed 2 commits",
				url: "https://github.com/flint-fyi/flint/pull/1/files/a..c",
			},
		]);
	});

	it("falls back to the latest thing that happened", () => {
		expect(since([comment("author", day(1)), comment("other", day(2))])).toMatchObject({
			fresh: false,
			activity: [{ actor: { login: "other" }, text: "commented" }],
		});
	});
});

describe("ampThreadsIn", () => {
	it("finds trailers, bare or linked, also when a squash wrapped them", () => {
		const id = (n: number) => `T-01a23e0a-5f1b-77c9-9bf1-5a0d2da989b${n.toString()}`;
		const link = (n: number) => `https://ampcode.com/threads/${id(n)}`;

		expect(
			ampThreadsIn(
				`fix: x (#1)\n\nSee ${link(9)}\n\nAmp-Thread-ID: ${id(1)}\nAmp-Thread-ID:\n${link(2)}\nCo-authored-by: Amp`,
			),
		).toStrictEqual([link(1), link(2)]);
	});
});
