import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { test } from "vitest";

import { runOnce } from "../src/poller.js";

const MERGED = "2026-10-17T01:05:17Z";

function fixture({
	reason = "mention",
	type = "PullRequest",
	lastRead = "2026-10-17T01:00:00Z",
} = {}) {
	const url = `https://api.github.com/repos/PetalNet/monorepo/${type === "Issue" ? "issues" : "pulls"}/479`;
	const n = {
		id: "479",
		reason,
		updated_at: MERGED,
		last_read_at: lastRead,
		repository: { full_name: "PetalNet/monorepo" },
		subject: { type, title: "Fix widget", url, latest_comment_url: null },
	};
	const f = {
		n,
		state: { state: "closed", merged_at: MERGED, merged_by: { login: "lishaduck" } },
		closedBy: "closer",
		fail: false,
		sent: [],
		calls: [],
	};
	const config = {
		githubToken: "test",
		stateFile: nodePath.join(mkdtempSync(nodePath.join(tmpdir(), "ghmn-state-")), "seen.json"),
		maxPerPoll: 10,
		reasons: ["mention"],
	};
	const fetchImpl = async (u) => {
		f.calls.push(u);
		const json = (v) => Response.json(v);

		if (u.endsWith("/user")) {
			return json({ login: "lishaduck" });
		}

		if (u.includes("/notifications?")) {
			return json([n]);
		}

		if (u === url) {
			return f.fail ? new Response("{}", { status: 502 }) : json(f.state);
		}

		if (u.endsWith("/issues/479")) {
			return json({ state: "closed", closed_by: { login: f.closedBy } });
		}

		if (u.includes("/comments/9")) {
			return json({ user: { login: "reviewer" }, body: "a comment" });
		}

		if (/\/(reviews|comments)\?/.test(u)) {
			return json([]);
		}

		throw new Error(`Unexpected URL: ${u}`);
	};

	f.config = config;

	f.run = (
		sender = { roomIds: ["!test:example.org"], sendText: async (text) => f.sent.push(text) },
	) =>
		runOnce(config, {
			fetchImpl,
			sender,
			now: () => Date.parse("2026-10-17T01:06:00Z"),
			sleep: () => Promise.resolve(),
		});

	return f;
}

for (const reason of ["mention", "state_change", "subscribed"]) {
	test(`#479 ${reason} + merged says merged by lishaduck, even for the viewer`, async () => {
		const f = fixture({ reason });

		await f.run();
		assert.match(f.sent[0] ?? "", /PR #479 — merged by lishaduck/);
		assert.doesNotMatch(f.sent[0], /mentioned|untrusted/);
		await f.run();
		f.n.updated_at = "2026-10-17T01:05:30Z";
		await f.run();
		assert.equal(f.sent.length, 1);
	});
}

test("plain mention stays mentioned", async () => {
	const f = fixture();

	f.state = { state: "open" };
	await f.run();
	assert.match(f.sent[0], /— mentioned —/);
});

for (const type of ["PullRequest", "Issue"]) {
	test(`${type} closes use the closing actor`, async () => {
		const f = fixture({ type, reason: "state_change" });

		f.state = { state: "closed", closed_at: MERGED, closed_by: { login: "closer" } };

		if (type === "PullRequest") {
			delete f.state.closed_by;
		}

		await f.run();
		assert.match(f.sent[0] ?? "", /— closed by closer/);
	});
}

test("merge at or before last_read_at does not replace a mention", async () => {
	const f = fixture({ lastRead: MERGED });

	await f.run();
	assert.match(f.sent[0], /— mentioned —/);
});

test("previous poll detects merge despite the same comment URL already being seen", async () => {
	const f = fixture({ lastRead: null });

	f.n.updated_at = "2026-10-17T01:00:00Z";

	f.n.subject.latest_comment_url =
		"https://api.github.com/repos/PetalNet/monorepo/issues/comments/9";

	const merged = f.state;

	f.state = { state: "open" };
	await f.run();
	assert.match(f.sent[0], /by reviewer/);
	f.state = merged;
	f.n.updated_at = MERGED;
	await f.run();
	assert.match(f.sent[1] ?? "", /merged by lishaduck/);
});

test("subject fetch failure retries without posting a misleading mention", async () => {
	const f = fixture();

	f.fail = true;
	assert.equal((await f.run()).errors, 1);
	assert.equal(f.sent.length, 0);
	f.fail = false;
	await f.run();
	assert.match(f.sent[0], /merged by lishaduck/);
});

test("failed merge delivery retries", async () => {
	const f = fixture();

	assert.equal(
		(
			await f.run({
				roomIds: ["!test:example.org"],
				sendText: async () => {
					throw new Error("offline");
				},
			})
		).errors,
		1,
	);

	await f.run();
	assert.match(f.sent[0], /merged by lishaduck/);
});

test("explicit last_read_at finds a merge outside the initial lookback", async () => {
	const f = fixture({ lastRead: "2026-10-16T00:00:00Z" });

	f.state.merged_at = "2026-10-16T01:05:17Z";
	await f.run();
	assert.match(f.sent[0], /merged by lishaduck/);
});

test("first sight with no last_read_at finds a recent merge", async () => {
	const f = fixture({ lastRead: null });

	await f.run();
	assert.match(f.sent[0], /merged by lishaduck/);
});

test("old merged PR with no last_read_at keeps its mention", async () => {
	const f = fixture({ lastRead: null });

	f.state.merged_at = "2026-09-01T01:05:17Z";
	await f.run();
	assert.match(f.sent[0], /— mentioned —/);
});

test("comments after the merge keep their author and body", async () => {
	const f = fixture();

	await f.run();
	f.n.updated_at = "2026-10-17T01:06:00Z";

	f.n.subject.latest_comment_url =
		"https://api.github.com/repos/PetalNet/monorepo/issues/comments/9";

	await f.run();
	assert.equal(f.sent.length, 2);
	assert.match(f.sent[1], /by reviewer/);
	assert.match(f.sent[1], /> a comment/);
	assert.doesNotMatch(f.sent[1], /merged/);
});

test("merge dedupe survives a changed thread id", async () => {
	const f = fixture();

	await f.run();
	f.n.id = "another-thread";
	assert.equal((await f.run()).sent, 0);
	assert.equal(f.sent.length, 1);
});

test("partial room failure retries only the failed room", async () => {
	const f = fixture();
	const posted = [];
	let fail = true;
	const sender = {
		roomIds: ["!one:example.org", "!two:example.org"],
		sendText: async (text, room, key) => {
			if (room === "!two:example.org" && fail) {
				throw new Error("offline");
			}

			posted.push({ text, room, key });
		},
	};

	assert.equal((await f.run(sender)).errors, 1);
	fail = false;
	await f.run(sender);

	assert.deepEqual(
		posted.map((p) => p.room),
		sender.roomIds,
	);

	assert.ok(posted.every((p) => p.text.includes("merged by lishaduck")));
});

test("unknown merge actor retries instead of attributing to the PR author", async () => {
	const f = fixture();

	delete f.state.merged_by;
	f.state.user = { login: "author" };
	assert.equal((await f.run()).errors, 1);
	assert.equal(f.sent.length, 0);
	f.state.merged_by = { login: "lishaduck" };
	await f.run();
	assert.match(f.sent[0], /merged by lishaduck/);
});

test("reopened subjects do not report their old close", async () => {
	const f = fixture({ type: "Issue" });

	f.state = { state: "open", closed_at: MERGED, closed_by: { login: "closer" } };
	await f.run();
	assert.match(f.sent[0], /— mentioned —/);
});

for (const [action, login] of [
	["merged", "renovate[bot]"],
	["merged", "Dependabot[bot]"],
	["closed", "renovate[bot]"],
]) {
	test(`${action} by ${login} is not posted, is marked seen and counted`, async () => {
		const f = fixture({ reason: "state_change" });

		f.state =
			action === "merged"
				? { state: "closed", merged_at: MERGED, merged_by: { login } }
				: { state: "closed", closed_at: MERGED };

		f.closedBy = login;
		const stats = await f.run();

		assert.equal(f.sent.length, 0);
		assert.equal(stats.skippedBotState, 1);
		assert.equal(stats.sent, 0);
		const again = await f.run();

		assert.equal(f.sent.length, 0);
		assert.equal(again.skippedBotState, 0);
	});
}

test("SKIP_MERGED_BY empty posts bot merges; human merges always post", async () => {
	const f = fixture({ reason: "state_change" });

	f.state = { state: "closed", merged_at: MERGED, merged_by: { login: "renovate[bot]" } };
	f.config.skipMergedBy = [];
	await f.run();
	assert.match(f.sent[0] ?? "", /merged by renovate\[bot\]/);
});

test("loadConfig parses SKIP_MERGED_BY with a bot default", async () => {
	const { loadConfig } = await import("../src/config.js");
	const base = { GH_TOKEN: "x" };

	assert.deepEqual(loadConfig(base, { requireMatrix: false }).skipMergedBy, [
		"renovate[bot]",
		"dependabot[bot]",
	]);

	assert.deepEqual(
		loadConfig({ ...base, SKIP_MERGED_BY: "A[bot], b" }, { requireMatrix: false }).skipMergedBy,
		["a[bot]", "b"],
	);

	assert.deepEqual(
		loadConfig({ ...base, SKIP_MERGED_BY: "" }, { requireMatrix: false }).skipMergedBy,
		[],
	);
});
