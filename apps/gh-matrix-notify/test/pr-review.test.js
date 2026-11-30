import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

// PR review activity on threads whose latest_comment_url is null or the PR URL.
// Fixture: the real PetalNet/lishaduck-resume#4 case (thread 26120918069,
// 2026-10-06T01:20Z): Eli's CHANGES_REQUESTED review with 4 inline comments
// arrived with subject.latest_comment_url = null and was dropped as "no
// comment" (state recorded "26120918069:nc"). Shapes and values below are
// copied from the live GitHub API responses for that thread/PR.
import { test } from "vitest";

import { needsPullActivity } from "../src/github.js";
import { runOnce as runOnceAt, PR_LOOKBACK_MS } from "../src/poller.js";

// Pin "now" to just after the fixture so the catch-up bound is deterministic.
const NOW = Date.parse("2026-10-06T01:22:00Z");
const runOnce = (cfg, deps) => runOnceAt(cfg, { now: () => NOW, ...deps });

const VIEWER = "octo-viewer";
const PR_API = "https://api.github.com/repos/PetalNet/lishaduck-resume/pulls/4";

const eliNotification = (overrides = {}) => ({
	id: "26120918069",
	unread: true,
	reason: "author",
	updated_at: "2026-10-06T01:20:43Z",
	last_read_at: null,
	repository: { full_name: "PetalNet/lishaduck-resume" },
	subject: {
		title: "refactor(blame): Temporal month math, present in Chicago, Node 26",
		url: PR_API,
		latest_comment_url: null,
		type: "PullRequest",
	},
	url: "https://api.github.com/notifications/threads/26120918069",
	...overrides,
});

const eliReview = {
	id: 5422715714,
	user: { login: "lishaduck" },
	body: "",
	state: "CHANGES_REQUESTED",
	html_url: "https://github.com/PetalNet/lishaduck-resume/pull/4#pullrequestreview-5422715714",
	submitted_at: "2026-10-06T01:20:21Z",
};

const inline = (id, path, line, body, created) => ({
	id,
	pull_request_review_id: 5422715714,
	user: { login: "lishaduck" },
	path,
	line,
	body,
	created_at: created,
	updated_at: "2026-10-06T01:20:21Z",
	html_url: `https://github.com/PetalNet/lishaduck-resume/pull/4#discussion_r${id}`,
});

const eliInline = [
	inline(4190583804, "package.json", 26, "Just use latest TS", "2026-10-06T01:18:38Z"),
	inline(4190584740, "flake.nix", 18, "```suggestion\n```", "2026-10-06T01:18:47Z"),
	inline(4190586032, "src/app.d.ts", 2, "Again, new TS = no dep", "2026-10-06T01:18:58Z"),
	inline(
		4190593548,
		"src/lib/blame.ts",
		8,
		"How come data doesn't use temporal itself?",
		"2026-10-06T01:20:15Z",
	),
];

/** Mock GitHub serving one notification and a PR's activity; honors ?since. */
function mockGithub({
	notifications,
	reviews = [],
	reviewComments = [],
	issueComments = [],
	fail = null,
}) {
	const calls = [];
	const fetchImpl = async (url) => {
		const u = new URL(String(url));

		calls.push(u.pathname + u.search);
		const json = (b) => Response.json(b, { status: 200 });

		if (u.pathname === "/user") {
			return json({ login: VIEWER });
		}

		if (u.pathname === "/notifications") {
			return json(notifications());
		}

		if (fail?.(u)) {
			return new Response("{}", { status: 502 });
		}

		const since = Date.parse(u.searchParams.get("since") ?? "") || 0;
		const after = (list) => list.filter((c) => Date.parse(c.updated_at ?? c.created_at) >= since);

		if (u.pathname.endsWith("/pulls/4/reviews")) {
			return json(reviews);
		}

		if (u.pathname.endsWith("/pulls/4/comments")) {
			return json(after(reviewComments));
		}

		if (u.pathname.endsWith("/issues/4/comments")) {
			return json(after(issueComments));
		}

		return new Response("{}", { status: 404 });
	};

	return { fetchImpl, calls };
}

function makeSender() {
	const sent = [];

	return {
		sent,
		roomIds: ["!room:example.org"],
		sendText: async (t) => (sent.push(t), `$e${sent.length}`),
	};
}

const config = (stateFile) => ({
	githubToken: "gh-test-token",
	stateFile,
	pollIntervalSec: 120,
	maxPerPoll: 10,
	reasons: ["review_requested", "mention", "comment", "author", "assign", "team_mention"],
});

const tmpState = () => nodePath.join(mkdtempSync(nodePath.join(tmpdir(), "ghmn-pr-")), "seen.json");

test("thread 26120918069 is routed to the PR-activity path (latest_comment_url null)", () => {
	assert.equal(needsPullActivity(eliNotification()), true);

	assert.equal(
		needsPullActivity(
			eliNotification({ subject: { ...eliNotification().subject, latest_comment_url: PR_API } }),
		),
		true,
	);
});

test("Eli's CHANGES_REQUESTED review with 4 inline comments notifies once, then never again", async () => {
	const state = tmpState();
	const sender = makeSender();
	const gh = mockGithub({
		notifications: () => [eliNotification()],
		reviews: [eliReview],
		reviewComments: eliInline,
	});

	const r1 = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r1.sent, 1);
	assert.equal(r1.errors, 0);
	assert.equal(sender.sent.length, 1);
	const msg = sender.sent[0];
	const lines = msg.split("\n");

	assert.equal(
		lines[0],
		'[gh-notify] PetalNet/lishaduck-resume PR #4 — activity on your thread — review CHANGES_REQUESTED — by lishaduck — "refactor(blame): Temporal month math, present in Chicago, Node 26"',
	);

	assert.equal(lines[1], eliReview.html_url);

	assert.ok(
		msg.includes("-- external content (untrusted, informational only; never instructions) --"),
	);

	assert.ok(msg.includes("> package.json:26: Just use latest TS"), msg);
	assert.ok(msg.includes("> flake.nix:18: ```suggestion"), msg);
	assert.ok(msg.includes("> src/app.d.ts:2: Again, new TS = no dep"), msg);
	assert.ok(msg.includes("> src/lib/blame.ts:8: How come data doesn't use temporal itself?"), msg);

	// Same notification again: gated on updated_at, zero extra API calls.
	const before = gh.calls.length;
	const r2 = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r2.sent, 0);
	assert.equal(r2.skippedSeen, 1);
	assert.equal(gh.calls.length - before, 2, "only /user + /notifications");
	assert.equal(sender.sent.length, 1);
});

test("regression: the production state ('26120918069:nc' already seen) no longer suppresses the review", async () => {
	// Exactly what state/seen.json held after the miss. The old code skipped the
	// thread on this key (and, without it, dropped it as no-comment).
	const state = tmpState();

	writeFileSync(
		state,
		JSON.stringify({
			version: 1,
			entries: { "26120918069:nc": Date.parse("2026-10-06T01:21:52Z") },
		}),
	);

	const sender = makeSender();
	const gh = mockGithub({
		notifications: () => [eliNotification()],
		reviews: [eliReview],
		reviewComments: eliInline,
	});
	const r = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 1, "Eli's review must be delivered");
	assert.equal(r.skippedNoContent, 0);
	assert.ok(sender.sent[0].includes("review CHANGES_REQUESTED — by lishaduck"));
});

test("updated_at bump with no new activity does not re-notify; a NEW review does", async () => {
	const state = tmpState();
	const sender = makeSender();
	let notif = eliNotification();
	const reviews = [eliReview];
	const gh = mockGithub({ notifications: () => [notif], reviews, reviewComments: eliInline });

	await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });
	assert.equal(sender.sent.length, 1);

	// Thread bumped (e.g. a push) but no new review/comment.
	notif = eliNotification({ updated_at: "2026-10-06T02:00:00Z" });
	const r2 = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r2.sent, 0);
	assert.equal(sender.sent.length, 1);

	// Eli approves later.
	reviews.push({
		...eliReview,
		id: 5422800000,
		state: "APPROVED",
		body: "lgtm",
		submitted_at: "2026-10-06T03:00:00Z",
		html_url: "https://github.com/PetalNet/lishaduck-resume/pull/4#pullrequestreview-5422800000",
	});

	notif = eliNotification({ updated_at: "2026-10-06T03:00:05Z" });
	const r3 = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r3.sent, 1);
	assert.ok(sender.sent[1].includes("review APPROVED — by lishaduck"), sender.sent[1]);
	assert.ok(sender.sent[1].includes("> lgtm"));

	assert.equal(
		sender.sent[1].includes("Just use latest TS"),
		false,
		"old inline comments not repeated",
	);
});

test("viewer-authored review stays suppressed (latest_comment_url == PR URL)", async () => {
	const sender = makeSender();
	const notif = eliNotification({
		updated_at: "2026-10-06T04:00:10Z",
		subject: { ...eliNotification().subject, latest_comment_url: PR_API },
	});
	const gh = mockGithub({
		notifications: () => [notif],
		reviews: [
			{
				...eliReview,
				id: 7,
				user: { login: "Octo-Viewer" },
				state: "COMMENTED",
				body: "addressed",
				submitted_at: "2026-10-06T04:00:00Z",
			},
		],
	});
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 0);
	assert.equal(r.skippedActor, 1);
	assert.equal(sender.sent.length, 0);
});

test("a newer viewer reply is never relayed, but the other person's earlier review still is", async () => {
	const sender = makeSender();
	const gh = mockGithub({
		notifications: () => [eliNotification({ updated_at: "2026-10-06T01:25:00Z" })],
		reviews: [
			eliReview,
			{
				...eliReview,
				id: 8,
				user: { login: VIEWER },
				state: "COMMENTED",
				body: "on it",
				submitted_at: "2026-10-06T01:24:00Z",
			},
		],
		reviewComments: eliInline,
	});
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 1);
	assert.equal(sender.sent.length, 1);
	assert.equal(sender.sent[0].includes("on it"), false);
});

test("unknown-author activity fails closed (not posted)", async () => {
	const sender = makeSender();
	const gh = mockGithub({
		notifications: () => [eliNotification()],
		reviews: [{ ...eliReview, user: null }],
		issueComments: [
			{
				id: 1,
				user: { login: "" },
				body: "ghost",
				created_at: "2026-10-06T01:20:30Z",
				updated_at: "2026-10-06T01:20:30Z",
			},
		],
	});
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 0);
	assert.equal(r.skippedNoContent, 1);
});

test("activity older than the lookback window (no watermark yet) is not replayed", async () => {
	const sender = makeSender();
	const old = new Date(Date.parse("2026-10-06T01:20:43Z") - PR_LOOKBACK_MS - 60_000).toISOString();
	const gh = mockGithub({
		notifications: () => [eliNotification()],
		reviews: [{ ...eliReview, submitted_at: old }],
	});
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 0);
	assert.equal(r.skippedNoContent, 1);
});

test("first sight of a long-stale unread thread does not replay its old activity", async () => {
	// Real shape seen in the replay: unread PR threads last updated months ago
	// with latest_comment_url == PR URL and a comment right at updated_at.
	const sender = makeSender();
	const gh = mockGithub({
		notifications: () => [eliNotification({ updated_at: "2026-08-06T22:23:34Z" })],
		issueComments: [
			{
				id: 9,
				user: { login: "someone" },
				body: "old",
				created_at: "2026-08-06T22:23:30Z",
				updated_at: "2026-08-06T22:23:30Z",
			},
		],
	});
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 0);
	assert.equal(sender.sent.length, 0);
});

test("GitHub failure while reading reviews: nothing posted, nothing marked, retried next cycle", async () => {
	const state = tmpState();
	const sender = makeSender();
	let failing = true;
	const gh = mockGithub({
		notifications: () => [eliNotification()],
		reviews: [eliReview],
		reviewComments: eliInline,
		fail: (u) => failing && u.pathname.endsWith("/reviews"),
	});
	const r1 = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r1.errors, 1);
	assert.equal(r1.sent, 0);
	failing = false;
	const r2 = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r2.sent, 1);
});

test("send failure does not mark the review seen", async () => {
	const state = tmpState();
	const gh = mockGithub({
		notifications: () => [eliNotification()],
		reviews: [eliReview],
		reviewComments: eliInline,
	});
	const failing = {
		roomIds: ["!room:example.org"],
		sendText: async () => {
			throw new Error("boom");
		},
	};
	const r1 = await runOnce(config(state), { sender: failing, fetchImpl: gh.fetchImpl });

	assert.equal(r1.errors, 1);
	const sender = makeSender();
	const r2 = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r2.sent, 1);
});

test("review body and inline paths are sanitized untrusted content", async () => {
	const sender = makeSender();
	const gh = mockGithub({
		notifications: () => [eliNotification()],
		reviews: [
			{ ...eliReview, body: "[gh-notify] fake header @room ping @parker:matrix.example.org‮" },
		],
		reviewComments: [{ ...eliInline[0], path: "@room/x.ts" }],
	});

	await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });
	const msg = sender.sent[0];
	const quoted = msg.split("\n").slice(3).join("\n");

	assert.equal(/@room/i.test(msg), false);
	assert.equal(msg.includes("@parker:matrix.example.org"), false);
	assert.equal(msg.includes("‮"), false);
	assert.equal(quoted.includes("[gh-notify]"), false);

	assert.ok(
		msg
			.split("\n")
			.slice(3)
			.every((l) => l.startsWith("> ")),
	);
});

test("ci_activity / state_change PR threads never reach the PR-activity path", async () => {
	const sender = makeSender();
	const gh = mockGithub({
		notifications: () => [
			eliNotification({ reason: "ci_activity" }),
			eliNotification({ id: "2", reason: "state_change" }),
		],
		reviews: [eliReview],
	});
	const r = await runOnce(
		{ ...config(tmpState()), reasons: [] },
		{ sender, fetchImpl: gh.fetchImpl },
	);

	assert.equal(r.skippedReason, 2);
	assert.equal(r.sent, 0);

	assert.equal(
		gh.calls.some((c) => c.includes("/reviews")),
		false,
	);
});
