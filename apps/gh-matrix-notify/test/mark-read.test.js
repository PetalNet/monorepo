import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

// Eli: GitHub does not notify you of your own activity, so after the bot
// delivers a thread it marks it read (PATCH /notifications/threads/{id}).
// That makes last_read_at a real watermark for "other people's activity since".
import { test } from "vitest";

import { runOnce as runOnceAt } from "../src/poller.js";

const NOW = Date.parse("2026-11-17T21:21:53Z");
const runOnce = (cfg, deps) => runOnceAt(cfg, { now: () => NOW, ...deps });
const VIEWER = "returnsvoidjanet";
const REPO = "https://api.github.com/repos/PetalNet/monorepo";
const THREAD = "https://api.github.com/notifications/threads/9001";

const comment = (id, login, body, t) => ({
	id,
	user: { login },
	body,
	created_at: t,
	updated_at: t,
	html_url: `https://github.com/PetalNet/monorepo/pull/669#issuecomment-${id}`,
});
const eli = comment(
	6961350001,
	"lishaduck",
	"Is this using our in-house effect-api package?",
	"2026-11-17T21:21:15Z",
);
const mine = comment(6961354610, VIEWER, "Checking.", "2026-11-17T21:21:17Z");

const notif = (o = {}) => ({
	id: "9001",
	unread: true,
	reason: "author",
	updated_at: "2026-11-17T21:21:17Z",
	last_read_at: null,
	url: THREAD,
	repository: { full_name: "PetalNet/monorepo" },
	subject: {
		title: "feat: thing",
		url: `${REPO}/issues/669`,
		latest_comment_url: `${REPO}/issues/comments/${mine.id}`,
		type: "Issue",
	},
	...o,
});

function mockGithub({
	notifications,
	issueComments,
	freshUpdatedAt = "2026-11-17T21:21:17Z",
	patchStatus = 205,
}) {
	const log = [];
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(String(url));
		const method = (init.method ?? "GET").toUpperCase();

		log.push(`${method} ${u.pathname}`);
		const json = (b) => Response.json(b, { status: 200 });

		if (u.pathname === "/user") {
			return json({ login: VIEWER });
		}

		if (u.pathname === "/notifications") {
			return json(notifications());
		}

		if (u.pathname === "/notifications/threads/9001") {
			if (method === "PATCH") {
				return new Response(null, { status: patchStatus });
			}

			return json({ id: "9001", updated_at: freshUpdatedAt });
		}

		if (u.pathname.endsWith(`/issues/comments/${mine.id}`)) {
			return json(mine);
		}

		if (u.pathname.endsWith(`/issues/comments/${eli.id}`)) {
			return json(eli);
		}

		const since = Date.parse(u.searchParams.get("since") ?? "") || 0;

		if (u.pathname.endsWith("/issues/669/comments")) {
			return json(issueComments.filter((c) => Date.parse(c.updated_at) >= since));
		}

		if (u.pathname.endsWith("/issues/669")) {
			return json({ state: "open" });
		}

		return new Response("{}", { status: 404 });
	};

	return { fetchImpl, log };
}

const makeSender = (order) => {
	const sent = [];

	return {
		sent,
		roomIds: ["!r:example.org"],
		sendText: async (t) => (order?.push("SEND"), sent.push(t), "$e"),
	};
};

const config = (stateFile, o = {}) => ({
	githubToken: "t",
	stateFile,
	pollIntervalSec: 120,
	maxPerPoll: 10,
	reasons: ["review_requested", "mention", "comment", "author", "assign", "team_mention"],
	...o,
});
const tmpState = () => nodePath.join(mkdtempSync(nodePath.join(tmpdir(), "ghmn-mr-")), "seen.json");
const patches = (log) => log.filter((l) => l.startsWith("PATCH"));

test("a delivered thread is marked read exactly once, after the send", async () => {
	const order = [];
	const sender = makeSender(order);
	const gh = mockGithub({ notifications: () => [notif()], issueComments: [eli, mine] });
	const f = gh.fetchImpl;
	const fetchImpl = (u, i) => ((i?.method ?? "GET") === "PATCH" && order.push("PATCH"), f(u, i));
	const r = await runOnce(config(tmpState()), { sender, fetchImpl });

	assert.equal(r.sent, 1);
	assert.deepEqual(patches(gh.log), ["PATCH /notifications/threads/9001"]);
	assert.deepEqual(order, ["SEND", "PATCH"]);
});

test("not marked read when the thread changed since it was listed (a comment may be unseen)", async () => {
	const sender = makeSender();
	const gh = mockGithub({
		notifications: () => [notif()],
		issueComments: [eli, mine],
		freshUpdatedAt: "2026-11-17T21:21:50Z",
	});
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 1);
	assert.equal(patches(gh.log).length, 0);
});

test("dry run never PATCHes", async () => {
	const gh = mockGithub({ notifications: () => [notif()], issueComments: [eli, mine] });

	await runOnce(config(tmpState()), { fetchImpl: gh.fetchImpl, dryRun: true, sender: null });
	assert.equal(patches(gh.log).length, 0);
});

test("a failing PATCH does not unmark or re-send the delivery", async () => {
	const sender = makeSender();
	const state = tmpState();
	const gh = mockGithub({
		notifications: () => [notif()],
		issueComments: [eli, mine],
		patchStatus: 500,
	});
	const r = await runOnce(config(state), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 1);
	assert.equal(r.errors, 0);

	const again = await runOnce(config(state), {
		sender,
		fetchImpl: mockGithub({ notifications: () => [notif()], issueComments: [eli, mine] }).fetchImpl,
	});

	assert.equal(again.sent, 0);
	assert.equal(sender.sent.length, 1);
});

test("a thread with nothing delivered is not marked read", async () => {
	const sender = makeSender();
	const gh = mockGithub({
		notifications: () => [notif({ reason: "subscribed" })],
		issueComments: [eli, mine],
	});
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 0);
	assert.equal(patches(gh.log).length, 0);
});

test("a viewer-only thread is suppressed and marked read", async () => {
	const sender = makeSender();
	const gh = mockGithub({ notifications: () => [notif()], issueComments: [mine] });
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 0);
	assert.equal(sender.sent.length, 0);
	assert.equal(patches(gh.log).length, 1);
});

test("last_read_at is the watermark: activity at or before it is not relayed, later activity is", async () => {
	const sender = makeSender();
	const later = comment(6961354000, "lishaduck", "A later question", "2026-11-17T21:21:17Z");
	// Read at 21:21:16: Eli's 21:21:15 comment was seen; the 21:21:17 one was not.
	const gh = mockGithub({
		notifications: () => [notif({ last_read_at: "2026-11-17T21:21:16Z" })],
		issueComments: [eli, later, mine],
	});
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 1);
	assert.match(sender.sent[0], /A later question/);
	assert.equal(sender.sent[0].includes("effect-api"), false);
});

test("an unknown-author newest item leaves the thread unread (nothing delivered, others undelivered)", async () => {
	const sender = makeSender();
	const ghost = {
		id: 6961354700,
		user: null,
		body: "ghost",
		created_at: "2026-11-17T21:21:18Z",
		updated_at: "2026-11-17T21:21:18Z",
	};
	const gh = mockGithub({ notifications: () => [notif()], issueComments: [eli, mine, ghost] });
	const r = await runOnce(config(tmpState()), { sender, fetchImpl: gh.fetchImpl });

	assert.equal(r.sent, 0);
	assert.equal(patches(gh.log).length, 0);
});

test("items held back by the catch-up cap leave the thread unread", async () => {
	const sender = makeSender();
	const gh = mockGithub({ notifications: () => [notif()], issueComments: [eli, mine] });
	// cutoff = NOW - 37s = 21:21:16: Eli (21:21:15) is capped, the viewer's 21:21:17 is live.
	const r = await runOnce(config(tmpState(), { catchupHours: 37 / 3600 }), {
		sender,
		fetchImpl: gh.fetchImpl,
	});

	assert.equal(r.sent, 0);
	assert.equal(r.skippedCapped, 1);
	assert.equal(patches(gh.log).length, 0);
});
