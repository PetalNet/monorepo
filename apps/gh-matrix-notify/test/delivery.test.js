import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

// One generic, config-driven Matrix sender: any homeserver, any account, one or
// more target rooms. No secondary/fallback delivery paths.
import { test } from "vitest";

import { loadConfig } from "../src/config.js";
import { MatrixSender } from "../src/matrix.js";
import { runOnce } from "../src/poller.js";

const ROOT = nodePath.join(import.meta.dirname, "..");
const tmp = () => mkdtempSync(nodePath.join(tmpdir(), "ghmn-deliv-"));

test("loadConfig: homeserver, token file and room list all come from env", () => {
	const dir = tmp();

	writeFileSync(nodePath.join(dir, "gh"), "gh-token\n");
	writeFileSync(nodePath.join(dir, "mx"), "mx-token\n");

	const c = loadConfig({
		GH_TOKEN_FILE: nodePath.join(dir, "gh"),
		MATRIX_HOMESERVER: "https://hs.example.org/",
		MATRIX_TOKEN_FILE: nodePath.join(dir, "mx"),
		MATRIX_ROOM_IDS: " !a:example.org, !b:example.org ,",
	});

	assert.equal(c.githubToken, "gh-token");
	assert.equal(c.matrixHomeserver, "https://hs.example.org");
	assert.equal(c.matrixToken, "mx-token");
	assert.deepEqual(c.matrixRoomIds, ["!a:example.org", "!b:example.org"]);
});

test("loadConfig: no built-in defaults for tokens, homeserver or rooms", () => {
	const base = {
		GH_TOKEN: "g",
		MATRIX_HOMESERVER: "https://hs.example.org",
		MATRIX_TOKEN: "m",
		MATRIX_ROOM_IDS: "!a:example.org",
	};

	assert.doesNotThrow(() => loadConfig(base));
	assert.throws(() => loadConfig({ ...base, GH_TOKEN: undefined }), /GitHub token/);
	assert.throws(() => loadConfig({ ...base, MATRIX_HOMESERVER: undefined }), /MATRIX_HOMESERVER/);

	assert.throws(
		() => loadConfig({ ...base, MATRIX_HOMESERVER: "http://hs.example.org" }),
		/MATRIX_HOMESERVER/,
	);

	assert.throws(() => loadConfig({ ...base, MATRIX_TOKEN: undefined }), /Matrix token/);
	assert.throws(() => loadConfig({ ...base, MATRIX_ROOM_IDS: undefined }), /MATRIX_ROOM_IDS/);

	assert.throws(
		() => loadConfig({ ...base, MATRIX_ROOM_IDS: "!a:example.org,oops" }),
		/MATRIX_ROOM_IDS/,
	);

	// dry-run needs only the GitHub token
	assert.doesNotThrow(() => loadConfig({ GH_TOKEN: "g" }, { requireMatrix: false }));
});

const NOTIF = {
	id: "1",
	reason: "comment",
	updated_at: "2026-10-06T01:00:00Z",
	repository: { full_name: "acme/widgets" },
	subject: {
		title: "t",
		type: "PullRequest",
		url: "https://api.github.com/repos/acme/widgets/pulls/1",
		latest_comment_url: "https://api.github.com/repos/acme/widgets/issues/comments/5",
	},
};

const github = async (url) => {
	const u = String(url);

	if (u.endsWith("/user")) {
		return Response.json({ login: "viewer" }, { status: 200 });
	}

	if (u.includes("/notifications")) {
		return Response.json([NOTIF], { status: 200 });
	}

	if (u.includes("/issues/comments/5")) {
		return Response.json(
			{
				user: { login: "reviewer" },
				body: "hi",
				html_url: "https://github.com/acme/widgets/pull/1#issuecomment-5",
			},
			{ status: 200 },
		);
	}

	return new Response("{}", { status: 404 });
};

function matrix({ failRoom = null } = {}) {
	const posts = [];
	const fetchImpl = async (url, init) => {
		const room = decodeURIComponent(String(url).split("/rooms/")[1].split("/")[0]);

		if (room === failRoom) {
			return new Response("{}", { status: 500 });
		}

		posts.push({ room, body: JSON.parse(init.body).body });

		return Response.json({ event_id: `$${posts.length}` }, { status: 200 });
	};

	return { posts, fetchImpl };
}

const cfg = (stateFile) => ({
	githubToken: "g",
	stateFile,
	pollIntervalSec: 120,
	maxPerPoll: 10,
	reasons: [],
});
const HS = "https://hs.example.org";

test("multiple target rooms each get the same message exactly once", async () => {
	const state = nodePath.join(tmp(), "seen.json");
	const mx = matrix();
	const sender = new MatrixSender({
		homeserver: HS,
		token: "m",
		roomIds: ["!a:example.org", "!b:example.org"],
		fetchImpl: mx.fetchImpl,
	});
	const r1 = await runOnce(cfg(state), { sender, fetchImpl: github });

	assert.equal(r1.sent, 1);

	assert.deepEqual(
		mx.posts.map((p) => p.room),
		["!a:example.org", "!b:example.org"],
	);

	assert.equal(mx.posts[0].body, mx.posts[1].body);

	assert.ok(
		mx.posts[0].body.startsWith("[gh-notify] acme/widgets PR #1 — new comment — by reviewer"),
	);

	const r2 = await runOnce(cfg(state), { sender, fetchImpl: github });

	assert.equal(r2.sent, 0);
	assert.equal(mx.posts.length, 2);
});

test("a failed room is retried next cycle without re-posting to the rooms that succeeded", async () => {
	const state = nodePath.join(tmp(), "seen.json");
	const rooms = ["!a:example.org", "!b:example.org"];
	const bad = matrix({ failRoom: "!b:example.org" });
	const r1 = await runOnce(cfg(state), {
		sender: new MatrixSender({
			homeserver: HS,
			token: "m",
			roomIds: rooms,
			fetchImpl: bad.fetchImpl,
		}),
		fetchImpl: github,
	});

	assert.equal(r1.errors, 1);
	assert.equal(r1.sent, 0);

	assert.deepEqual(
		bad.posts.map((p) => p.room),
		["!a:example.org"],
	);

	const good = matrix();
	const r2 = await runOnce(cfg(state), {
		sender: new MatrixSender({
			homeserver: HS,
			token: "m",
			roomIds: rooms,
			fetchImpl: good.fetchImpl,
		}),
		fetchImpl: github,
	});

	assert.equal(r2.sent, 1);

	assert.deepEqual(
		good.posts.map((p) => p.room),
		["!b:example.org"],
	);
});

test("no secondary/fallback senders or deployment-specific values in shipped files", () => {
	assert.equal(existsSync(nodePath.join(ROOT, "src", "shawn.js")), false);

	const files = [
		...readdirSync(nodePath.join(ROOT, "src")).map((f) => nodePath.join(ROOT, "src", f)),
		...readdirSync(nodePath.join(ROOT, "bin")).map((f) => nodePath.join(ROOT, "bin", f)),
		...readdirSync(nodePath.join(ROOT, "deploy")).map((f) => nodePath.join(ROOT, "deploy", f)),
		nodePath.join(ROOT, "README.md"),
		nodePath.join(ROOT, "package.json"),
	];
	const banned = /shawn|janet|system room|petalcat|\/home\/docker|task-\d+|![A-Za-z]{18}:/i;

	for (const f of files) {
		const m = banned.exec(readFileSync(f, "utf8"));

		assert.equal(m, null, `${f} contains ${m?.[0]}`);
	}
});
