import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

// Regression: PetalNet/monorepo#669, 2026-11-17. Eli commented at 21:21:15Z and
// the viewer commented 2s later, so the thread's latest_comment_url pointed at
// the viewer's comment. The viewer filter dropped the whole update and Eli's
// comment was never delivered.
import { test } from "vitest";

import { runOnce as runOnceAt } from "../src/poller.js";

const NOW = Date.parse("2026-11-17T21:21:53Z");
const runOnce = (cfg, deps) => runOnceAt(cfg, { now: () => NOW, ...deps });
const VIEWER = "returnsvoidjanet";
const REPO = "https://api.github.com/repos/PetalNet/monorepo";

const eliComment = {
	id: 6961350001,
	user: { login: "lishaduck" },
	body: "Is this using our in-house effect-api package?",
	created_at: "2026-11-17T21:21:15Z",
	updated_at: "2026-11-17T21:21:15Z",
	html_url: "https://github.com/PetalNet/monorepo/pull/669#issuecomment-6961350001",
};
const viewerComment = {
	id: 6961354610,
	user: { login: VIEWER },
	body: "Checking.",
	created_at: "2026-11-17T21:21:17Z",
	updated_at: "2026-11-17T21:21:17Z",
	html_url: "https://github.com/PetalNet/monorepo/pull/669#issuecomment-6961354610",
};

const notif = (type, overrides = {}) => {
	const seg = type === "PullRequest" ? "pulls" : "issues";

	return {
		id: "9001",
		unread: true,
		reason: "author",
		updated_at: "2026-11-17T21:21:17Z",
		last_read_at: null,
		repository: { full_name: "PetalNet/monorepo" },
		subject: {
			title: "feat: thing",
			url: `${REPO}/${seg}/669`,
			latest_comment_url: `${REPO}/issues/comments/${viewerComment.id}`,
			type,
		},
		...overrides,
	};
};

function mockGithub({ notifications, issueComments, reviews = [], reviewComments = [] }) {
	const paths = [];
	const fetchImpl = async (url) => {
		const u = new URL(String(url));

		paths.push(u.pathname);
		const json = (b) => Response.json(b, { status: 200 });

		if (u.pathname === "/user") {
			return json({ login: VIEWER });
		}

		if (u.pathname === "/notifications") {
			return json(notifications());
		}

		if (u.pathname.endsWith(`/issues/comments/${viewerComment.id}`)) {
			return json(viewerComment);
		}

		if (u.pathname.endsWith(`/issues/comments/${eliComment.id}`)) {
			return json(eliComment);
		}

		const since = Date.parse(u.searchParams.get("since") ?? "") || 0;
		const after = (l) => l.filter((c) => Date.parse(c.updated_at ?? c.created_at) >= since);

		if (u.pathname.endsWith("/pulls/669/reviews")) {
			return json(reviews);
		}

		if (u.pathname.endsWith("/pulls/669/comments")) {
			return json(after(reviewComments));
		}

		if (u.pathname.endsWith("/issues/669/comments")) {
			return json(after(issueComments));
		}

		// not merged/closed
		if (/\/(pulls|issues)\/669$/.test(u.pathname)) {
			return json({ state: "open" });
		}

		return new Response("{}", { status: 404 });
	};

	return { fetchImpl, paths };
}

const makeSender = () => {
	const sent = [];

	return {
		sent,
		roomIds: ["!r:example.org"],
		sendText: async (t) => (sent.push(t), `$e${sent.length}`),
	};
};

const config = (stateFile) => ({
	githubToken: "t",
	stateFile,
	pollIntervalSec: 120,
	maxPerPoll: 10,
	reasons: ["review_requested", "mention", "comment", "author", "assign", "team_mention"],
});
const tmpState = () => nodePath.join(mkdtempSync(nodePath.join(tmpdir(), "ghmn-vi-")), "seen.json");

for (const type of ["PullRequest", "Issue"]) {
	test(`viewer comment 2s after another person's: the other person's comment is still delivered (${type})`, async () => {
		const sender = makeSender();
		const state = tmpState();
		const gh = mockGithub({
			notifications: () => [notif(type)],
			issueComments: [eliComment, viewerComment],
		});
		const r = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

		assert.equal(r.sent, 1);
		assert.equal(sender.sent.length, 1);
		assert.match(sender.sent[0], /effect-api package/);
		assert.match(sender.sent[0], /lishaduck/);

		assert.equal(
			sender.sent[0].includes("Checking."),
			false,
			"viewer's own comment never delivered",
		);

		// Next poll with an updated_at bump and nothing new: never re-delivered.
		const again = await runOnce(config(state), {
			sender,
			fetchImpl: mockGithub({
				notifications: () => [notif(type, { updated_at: "2026-11-17T21:30:00Z" })],
				issueComments: [eliComment, viewerComment],
			}).fetchImpl,
		});

		assert.equal(again.sent, 0);
		assert.equal(sender.sent.length, 1);
	});
}

test("only the viewer commented: still suppressed, nothing delivered", async () => {
	const sender = makeSender();
	const gh = mockGithub({ notifications: () => [notif("Issue")], issueComments: [viewerComment] });
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 0);
	assert.equal(r.skippedActor, 1);
});

test("other person's comment already delivered under its own latest_comment_url is not re-sent", async () => {
	const sender = makeSender();
	const state = tmpState();
	// Poll 1: latest_comment_url is Eli's comment -> delivered via the normal path.
	const first = notif("Issue", {
		updated_at: "2026-11-17T21:21:16Z",
		subject: {
			...notif("Issue").subject,
			latest_comment_url: `${REPO}/issues/comments/${eliComment.id}`,
		},
	});

	await runOnce(config(state), {
		sender,
		fetchImpl: mockGithub({ notifications: () => [first], issueComments: [eliComment] }).fetchImpl,
	});

	assert.equal(sender.sent.length, 1);

	// Poll 2: the viewer's comment is now latest.
	const r = await runOnce(config(state), {
		sender,
		fetchImpl: mockGithub({
			notifications: () => [notif("Issue")],
			issueComments: [eliComment, viewerComment],
		}).fetchImpl,
	});

	assert.equal(r.sent, 0);
	assert.equal(sender.sent.length, 1);
});

test("viewer's comment on a PR with another person's review in between: review delivered", async () => {
	const sender = makeSender();
	const review = {
		id: 77,
		user: { login: "lishaduck" },
		body: "needs work",
		state: "CHANGES_REQUESTED",
		html_url: "https://github.com/PetalNet/monorepo/pull/669#pullrequestreview-77",
		submitted_at: "2026-11-17T21:21:10Z",
	};
	const gh = mockGithub({
		notifications: () => [notif("PullRequest")],
		issueComments: [viewerComment],
		reviews: [review],
	});
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 1);
	assert.match(sender.sent[0], /needs work/);
});

test("a review already delivered via its inline comment's latest_comment_url is not re-sent", async () => {
	const sender = makeSender();
	const state = tmpState();
	const review = {
		id: 77,
		user: { login: "lishaduck" },
		body: "",
		state: "COMMENTED",
		html_url: "https://github.com/PetalNet/monorepo/pull/669#pullrequestreview-77",
		submitted_at: "2026-11-17T21:21:10Z",
	};
	const inlineC = {
		id: 500,
		pull_request_review_id: 77,
		user: { login: "lishaduck" },
		path: "a.ts",
		line: 1,
		body: "fix this",
		created_at: "2026-11-17T21:21:09Z",
		updated_at: "2026-11-17T21:21:10Z",
		html_url: "https://github.com/PetalNet/monorepo/pull/669#discussion_r500",
	};
	// Pre-fix state: delivered under the inline comment's URL.
	const first = notif("PullRequest", {
		updated_at: "2026-11-17T21:21:11Z",
		subject: { ...notif("PullRequest").subject, latest_comment_url: `${REPO}/pulls/comments/500` },
	});
	const base = mockGithub({
		notifications: () => [first],
		issueComments: [],
		reviews: [review],
		reviewComments: [inlineC],
	});
	const fetch1 = async (u) =>
		String(u).endsWith("/pulls/comments/500")
			? Response.json(inlineC, { status: 200 })
			: base.fetchImpl(u);

	await runOnce(config(state), { sender, fetchImpl: fetch1 });
	assert.equal(sender.sent.length, 1);

	const r = await runOnce(config(state), {
		sender,
		fetchImpl: mockGithub({
			notifications: () => [notif("PullRequest")],
			issueComments: [viewerComment],
			reviews: [review],
			reviewComments: [inlineC],
		}).fetchImpl,
	});

	assert.equal(r.sent, 0);
	assert.equal(sender.sent.length, 1);
});

test("maxPerPoll bounds the viewer path; the rest go out next poll, once", async () => {
	const sender = makeSender();
	const state = tmpState();
	const mk = (id, t) => ({
		id,
		user: { login: "lishaduck" },
		body: `c${id}`,
		created_at: t,
		updated_at: t,
		html_url: `https://github.com/x#${id}`,
	});
	const others = [
		mk(1, "2026-11-17T21:21:10Z"),
		mk(2, "2026-11-17T21:21:11Z"),
		mk(3, "2026-11-17T21:21:12Z"),
	];
	const gh = () =>
		mockGithub({
			notifications: () => [notif("Issue")],
			issueComments: [...others, viewerComment],
		});
	const cfg = { ...config(state), maxPerPoll: 2 };

	await runOnce(cfg, { sender, fetchImpl: gh().fetchImpl });
	assert.equal(sender.sent.length, 2);
	await runOnce(cfg, { sender, fetchImpl: gh().fetchImpl });
	assert.equal(sender.sent.length, 3);
	await runOnce(cfg, { sender, fetchImpl: gh().fetchImpl });
	assert.equal(sender.sent.length, 3);
});
