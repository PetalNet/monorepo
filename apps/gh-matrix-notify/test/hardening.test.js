import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

// Review follow-ups for PR #2: transient failures, pagination, catch-up cap
// audit, Matrix idempotency, viewer suppression, API budget / rate limits /
// conditional requests, config validation. Each test fails on the code before
// its fix.
import { test } from "vitest";

import { loadConfig } from "../src/config.js";
import { enrich } from "../src/github.js";
import { MatrixSender, txnIdFor } from "../src/matrix.js";
import { runOnce as runOnceRaw } from "../src/poller.js";

const ROOT = nodePath.join(import.meta.dirname, "..");
const VIEWER = "octo-viewer";
const NOW = Date.parse("2026-10-06T01:22:00Z");
const runOnce = (cfg, deps) =>
	runOnceRaw(cfg, { now: () => NOW, sleep: () => Promise.resolve(), ...deps });
const tmpState = () =>
	nodePath.join(mkdtempSync(nodePath.join(tmpdir(), "ghmn-hard-")), "seen.json");
const readState = (p) => JSON.parse(readFileSync(p, "utf8")).entries;
const json = (b, init = {}) => Response.json(b, { status: 200, ...init });

const prNotif = (id, num, updated = "2026-10-06T01:20:43Z", extra = {}) => ({
	id: String(id),
	reason: "author",
	updated_at: updated,
	repository: { full_name: "acme/app" },
	subject: {
		title: `pr ${num}`,
		type: "PullRequest",
		url: `https://api.github.com/repos/acme/app/pulls/${num}`,
		latest_comment_url: null,
	},
	...extra,
});
const review = (id, login, at, extra = {}) => ({
	id,
	user: { login },
	state: "CHANGES_REQUESTED",
	body: `review ${id}`,
	submitted_at: at,
	html_url: `https://github.com/acme/app/pull/1#pullrequestreview-${id}`,
	...extra,
});

/** Router-style GitHub mock. routes: (url: URL, init) => Response|undefined */
function gh(notifications, routes = () => undefined) {
	const calls = [];
	let inFlight = 0;
	let maxInFlight = 0;
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(String(url));

		calls.push({ path: u.pathname + u.search, headers: init.headers ?? {} });
		inFlight++;
		maxInFlight = Math.max(maxInFlight, inFlight);

		await new Promise((resolve) => {
			setImmediate(resolve);
		});

		try {
			if (u.pathname === "/user") {
				return json({ login: VIEWER });
			}

			if (u.pathname === "/notifications") {
				return json(typeof notifications === "function" ? notifications() : notifications);
			}

			const r = routes(u, init);

			if (r) {
				return r;
			}

			if (/\/(reviews|comments)$/.test(u.pathname)) {
				return json([]);
			}

			return new Response("{}", { status: 404 });
		} finally {
			inFlight--;
		}
	};

	return { fetchImpl, calls, maxInFlight: () => maxInFlight };
}

function sender() {
	const sent = [];

	return { sent, roomIds: ["!room:example.org"], sendText: async (t) => (sent.push(t), "$e") };
}

const cfg = (stateFile, extra = {}) => ({
	githubToken: "g",
	stateFile,
	pollIntervalSec: 120,
	maxPerPoll: 10,
	reasons: [],
	...extra,
});

// --- 1. transient enrichment failures --------------------------------------

test("1: transient comment-fetch failure is an error, not 'no content', and retries", async () => {
	const state = tmpState();
	const n = {
		...prNotif(1, 1),
		reason: "comment",
		subject: {
			...prNotif(1, 1).subject,
			latest_comment_url: "https://api.github.com/repos/acme/app/issues/comments/9",
		},
	};
	let fail = true;
	const g = gh([n], (u) => {
		if (u.pathname.endsWith("/issues/comments/9")) {
			return fail
				? new Response("bad gateway", { status: 502 })
				: json({
						user: { login: "rev" },
						body: "real",
						html_url: "https://github.com/acme/app/pull/1#issuecomment-9",
					});
		}
	});
	const s = sender();
	const r1 = await runOnce(cfg(state), { sender: s, fetchImpl: g.fetchImpl });

	assert.equal(r1.errors, 1);
	assert.equal(r1.skippedNoContent, 0);

	assert.equal(
		Object.keys(readState(state)).some((k) => k.startsWith("1:")),
		false,
		"nothing persisted",
	);

	fail = false;
	const r2 = await runOnce(cfg(state), { sender: s, fetchImpl: g.fetchImpl });

	assert.equal(r2.sent, 1);
	assert.ok(s.sent[0].includes("> real"));
});

test("1: enrich throws on network/5xx/parse failures, nulls only on positive no-comment", async () => {
	const n = {
		subject: {
			url: "https://api.github.com/repos/o/r/pulls/1",
			latest_comment_url: "https://api.github.com/repos/o/r/issues/comments/5",
		},
	};

	await assert.rejects(() =>
		enrich(n, {
			token: "t",
			fetchImpl: async () => {
				throw new Error("ECONNRESET");
			},
		}),
	);

	await assert.rejects(() =>
		enrich(n, { token: "t", fetchImpl: async () => new Response("x", { status: 500 }) }),
	);

	await assert.rejects(() =>
		enrich(n, { token: "t", fetchImpl: async () => new Response("not json", { status: 200 }) }),
	);

	assert.deepEqual(
		await enrich(n, { token: "t", fetchImpl: async () => new Response("{}", { status: 404 }) }),
		{ author: null, body: null, htmlUrl: null },
	);
});

// --- 2. pagination ----------------------------------------------------------

const link = (base, page, last) =>
	`<${base}?per_page=100&page=${page + 1}>; rel="next", <${base}?per_page=100&page=${last}>; rel="last"`;

test("2: reviews are read from the LAST page, so current reviews on long PRs are found", async () => {
	const base = "https://api.github.com/repos/acme/app/pulls/1/reviews";
	const fetchedPages = [];
	const g = gh([prNotif(1, 1)], (u) => {
		if (!u.pathname.endsWith("/pulls/1/reviews")) {
			return;
		}

		const page = Number(u.searchParams.get("page") ?? "1");

		fetchedPages.push(page);

		if (page === 9) {
			return json([
				review(900, "old", "2026-10-01T00:00:00Z"),
				review(901, "eli", "2026-10-06T01:20:21Z"),
			]);
		}

		return json([review(page, "old", "2026-09-01T00:00:00Z")], {
			headers: { link: link(base, page, 9) },
		});
	});
	const s = sender();
	const r = await runOnce(cfg(tmpState()), { sender: s, fetchImpl: g.fetchImpl });

	assert.equal(r.sent, 1, JSON.stringify(r));
	assert.ok(s.sent[0].includes("by eli"));
	assert.deepEqual(fetchedPages, [1, 9]);
});

test("2: incomplete pagination is an error and marks neither gate nor watermark", async () => {
	const state = tmpState();
	const base = "https://api.github.com/repos/acme/app/pulls/1/reviews";
	const g = gh([prNotif(1, 1)], (u) => {
		if (!u.pathname.endsWith("/pulls/1/reviews")) {
			return;
		}

		const page = Number(u.searchParams.get("page") ?? "1");

		// every page is newer than since -> can never reach back within the cap
		return json([review(page, "eli", "2026-10-06T01:20:00Z")], {
			headers: { link: link(base, page, 50) },
		});
	});
	const r = await runOnce(cfg(state), { sender: sender(), fetchImpl: g.fetchImpl });

	assert.equal(r.errors, 1);
	assert.equal(r.sent, 0);
	const keys = Object.keys(readState(state));

	assert.equal(keys.includes("1:updated:2026-10-06T01:20:43Z"), false);
	assert.equal(keys.includes("1:watermark"), false);
});

test("2: comment lists with more pages than the cap fail instead of returning a prefix", async () => {
	const state = tmpState();
	const g = gh([prNotif(1, 1)], (u) => {
		if (!u.pathname.endsWith("/pulls/1/comments")) {
			return;
		}

		const page = Number(u.searchParams.get("page") ?? "1");

		return json([], {
			headers: {
				link: `<https://api.github.com/repos/acme/app/pulls/1/comments?page=${page + 1}>; rel="next"`,
			},
		});
	});
	const r = await runOnce(cfg(state), { sender: sender(), fetchImpl: g.fetchImpl });

	assert.equal(r.errors, 1);
	assert.equal(Object.keys(readState(state)).includes("1:updated:2026-10-06T01:20:43Z"), false);
});

// --- 3. catch-up cap audit ---------------------------------------------------

test("3: catch-up cap logs a warning and leaves a distinct audit marker; recoverable", async () => {
	const state = tmpState();
	const n = prNotif(7, 1, "2026-08-06T22:23:34Z");
	const g = gh([n], (u) => {
		if (u.pathname.endsWith("/issues/1/comments")) {
			return json([
				{
					id: 3,
					user: { login: "rev" },
					body: "old but real",
					created_at: "2026-08-06T22:23:30Z",
					updated_at: "2026-08-06T22:23:30Z",
					html_url: "https://github.com/acme/app/pull/1#issuecomment-3",
				},
			]);
		}
	});
	const logs = [];
	const s = sender();
	const r = await runOnce(cfg(state), {
		sender: s,
		fetchImpl: g.fetchImpl,
		log: (m) => logs.push(m),
	});

	assert.equal(r.sent, 0);
	assert.equal(r.skippedCapped, 1);
	assert.equal(r.skippedNoContent, 0);
	const w = logs.find((m) => m.includes("WARNING catch-up cap"));

	assert.ok(w, logs.join("\n"));

	assert.ok(
		w.includes("thread 7") &&
			w.includes("updated_at=2026-08-06T22:23:34Z") &&
			w.includes("cutoff=2026-10-05T01:22:00.000Z"),
		w,
	);

	assert.ok(Object.keys(readState(state)).includes("7:capped:issue-comment:3"));

	// Recovery: raise the cap and drop the gate key named in the warning.
	const st = JSON.parse(readFileSync(state, "utf8"));

	delete st.entries["7:updated:2026-08-06T22:23:34Z"];
	delete st.entries["7:watermark"];
	(await import("node:fs")).writeFileSync(state, JSON.stringify(st));

	const r2 = await runOnce(cfg(state, { catchupHours: 24 * 90 }), {
		sender: s,
		fetchImpl: g.fetchImpl,
	});

	assert.equal(r2.sent, 1);
});

// --- 4. Matrix idempotency ---------------------------------------------------

test("4: a retry after an ambiguous send reuses the txn id, so the homeserver posts once", async () => {
	const state = tmpState();
	const n = {
		...prNotif(1, 1),
		reason: "comment",
		subject: {
			...prNotif(1, 1).subject,
			latest_comment_url: "https://api.github.com/repos/acme/app/issues/comments/9",
		},
	};
	const g = gh([n], (u) =>
		u.pathname.endsWith("/issues/comments/9")
			? json({
					user: { login: "rev" },
					body: "x",
					html_url: "https://github.com/acme/app/pull/1#issuecomment-9",
				})
			: undefined,
	);
	const events = new Map(); // txn path -> event (homeserver idempotency)
	let loseResponse = true;
	const hs = async (url) => {
		const path = new URL(String(url)).pathname;

		if (!events.has(path)) {
			events.set(path, `$ev${events.size + 1}`);
		}

		if (loseResponse) {
			throw new Error("socket hang up after server accepted");
		}

		return json({ event_id: events.get(path) });
	};

	const mx = new MatrixSender({
		homeserver: "https://hs.example.org",
		token: "m",
		roomIds: ["!a:example.org"],
		fetchImpl: hs,
	});
	const r1 = await runOnce(cfg(state), { sender: mx, fetchImpl: g.fetchImpl });

	assert.equal(r1.errors, 1);
	loseResponse = false;
	const r2 = await runOnce(cfg(state), { sender: mx, fetchImpl: g.fetchImpl });

	assert.equal(r2.sent, 1);
	assert.equal(events.size, 1, "same transaction both times -> one event");
});

test("4: txn id is stable per logical key and differs per room", () => {
	assert.equal(txnIdFor("1:review:5>!a:x"), txnIdFor("1:review:5>!a:x"));
	assert.notEqual(txnIdFor("1:review:5>!a:x"), txnIdFor("1:review:5>!b:x"));
	assert.match(txnIdFor("k"), /^ghnotify-[0-9a-f]{40}$/);
});

// --- 5. viewer suppression ---------------------------------------------------

test("5: newest activity by the viewer is never relayed, but another person's earlier review still is", async () => {
	const g = gh([prNotif(1, 1, "2026-10-06T01:25:00Z")], (u) => {
		if (u.pathname.endsWith("/pulls/1/reviews")) {
			return json([
				review(1, "eli", "2026-10-06T01:20:21Z"),
				review(2, VIEWER, "2026-10-06T01:24:00Z", { state: "COMMENTED", body: "on it" }),
			]);
		}
	});
	const s = sender();
	const r = await runOnce(cfg(tmpState()), { sender: s, fetchImpl: g.fetchImpl });

	assert.equal(r.sent, 1);
	assert.equal(s.sent.length, 1);
	assert.equal(s.sent[0].includes("on it"), false);
});

test("5: viewer-authored inline text is never attributed to another reviewer", async () => {
	const c = (id, login, body) => ({
		id,
		pull_request_review_id: 1,
		user: { login },
		path: "a.ts",
		line: id,
		body,
		created_at: "2026-10-06T01:19:00Z",
		updated_at: "2026-10-06T01:20:21Z",
	});
	const g = gh([prNotif(1, 1)], (u) => {
		if (u.pathname.endsWith("/pulls/1/reviews")) {
			return json([review(1, "eli", "2026-10-06T01:20:21Z", { body: "" })]);
		}

		if (u.pathname.endsWith("/pulls/1/comments")) {
			return json([c(1, "eli", "eli says fix"), c(2, VIEWER, "VIEWER SECRET DRAFT")]);
		}
	});
	const s = sender();

	await runOnce(cfg(tmpState()), { sender: s, fetchImpl: g.fetchImpl });
	assert.equal(s.sent.length, 1);
	assert.ok(s.sent[0].includes("a.ts:1: eli says fix"));
	assert.equal(s.sent[0].includes("VIEWER SECRET DRAFT"), false);
});

// --- 6. API budget, serialization, rate limits, conditional requests --------

test("6: strict per-poll request budget; deferred threads are not marked and finish later", async () => {
	const state = tmpState();
	const notifs = [1, 2, 3, 4, 5].map((i) => prNotif(i, i));
	const g = gh(notifs, (u) => {
		const m = u.pathname.match(/\/pulls\/(\d+)\/reviews$/);

		if (m) {
			return json([review(Number(m[1]) * 10, "eli", "2026-10-06T01:20:00Z")]);
		}
	});
	const s = sender();
	const r1 = await runOnce(cfg(state, { maxRequestsPerPoll: 8 }), {
		sender: s,
		fetchImpl: g.fetchImpl,
	});

	assert.ok(r1.requests <= 8, `used ${r1.requests}`);
	assert.ok(r1.deferred, "cycle reports deferral");
	assert.equal(r1.errors, 0);
	assert.equal(r1.sent, 1); // 2 (user+notifications) + 4 calls per thread, including subject state

	for (let i = 0; i < 5 && s.sent.length < 5; i++) {
		// oxlint-disable-next-line eslint/no-await-in-loop -- Each cycle resumes from the previous cycle's state.
		await runOnce(cfg(state, { maxRequestsPerPoll: 8 }), { sender: s, fetchImpl: g.fetchImpl });
	}

	assert.equal(s.sent.length, 5, "every thread eventually notified exactly once");
	assert.equal(new Set(s.sent).size, 5);
});

test("6: PR activity requests are serialized (no concurrent GitHub calls)", async () => {
	const g = gh([prNotif(1, 1)]);

	await runOnce(cfg(tmpState()), { sender: sender(), fetchImpl: g.fetchImpl });
	assert.equal(g.maxInFlight(), 1);
});

test("6: 429 with Retry-After waits and retries once", async () => {
	let first = true;
	const sleeps = [];
	const g = gh([prNotif(1, 1)], (u) => {
		if (u.pathname.endsWith("/pulls/1/reviews") && first) {
			first = false;

			return new Response("{}", { status: 429, headers: { "retry-after": "2" } });
		}

		if (u.pathname.endsWith("/pulls/1/reviews")) {
			return json([review(5, "eli", "2026-10-06T01:20:00Z")]);
		}
	});
	const s = sender();
	const r = await runOnce(cfg(tmpState()), {
		sender: s,
		fetchImpl: g.fetchImpl,
		sleep: async (ms) => void sleeps.push(ms),
	});

	assert.deepEqual(sleeps, [2000]);
	assert.equal(r.sent, 1);
});

test("6: HTTP-date Retry-After persists its two-hour backoff", async () => {
	const state = tmpState();
	const retryAt = new Date(NOW + 2 * 60 * 60 * 1000).toUTCString();
	const g = gh([prNotif(1, 1)], (u) => {
		if (u.pathname.endsWith("/pulls/1/reviews")) {
			return new Response("{}", { status: 429, headers: { "retry-after": retryAt } });
		}
	});
	const r = await runOnce(cfg(state), { sender: sender(), fetchImpl: g.fetchImpl });
	const { notBefore } = JSON.parse(readFileSync(`${state}.http.json`, "utf8"));

	assert.ok(r.deferred?.includes("rate limited"), JSON.stringify(r));
	assert.ok(notBefore >= NOW + 2 * 60 * 60 * 1000 - 1000, `notBefore ${notBefore}`);
	assert.ok(notBefore > NOW + 60_000, "did not fall back to the 60s default");
});

test("6: past HTTP-date Retry-After waits zero milliseconds", async () => {
	let first = true;
	const sleeps = [];
	const g = gh([prNotif(1, 1)], (u) => {
		if (u.pathname.endsWith("/pulls/1/reviews") && first) {
			first = false;

			return new Response("{}", {
				status: 429,
				headers: { "retry-after": new Date(NOW - 1000).toUTCString() },
			});
		}

		if (u.pathname.endsWith("/pulls/1/reviews")) {
			return json([review(5, "eli", "2026-10-06T01:20:00Z")]);
		}
	});

	await runOnce(cfg(tmpState()), {
		sender: sender(),
		fetchImpl: g.fetchImpl,
		sleep: async (ms) => void sleeps.push(ms),
	});

	assert.deepEqual(sleeps, [0]);
});

test("6: garbage Retry-After falls back to the default wait", async () => {
	const state = tmpState();
	const g = gh([prNotif(1, 1)], (u) => {
		if (u.pathname.endsWith("/pulls/1/reviews")) {
			return new Response("{}", { status: 429, headers: { "retry-after": "later maybe" } });
		}
	});
	const r = await runOnce(cfg(state), { sender: sender(), fetchImpl: g.fetchImpl });
	const { notBefore } = JSON.parse(readFileSync(`${state}.http.json`, "utf8"));

	assert.ok(r.deferred?.includes("rate limited"), JSON.stringify(r));
	assert.equal(notBefore, NOW + 60_000);
});

test("6: primary rate limit (403, remaining 0, far reset) defers and later cycles make no request", async () => {
	const state = tmpState();
	const reset = Math.floor(NOW / 1000) + 3600;
	const g = gh([prNotif(1, 1)], (u) => {
		if (u.pathname.endsWith("/pulls/1/reviews")) {
			return new Response("{}", {
				status: 403,
				headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
			});
		}
	});
	const r1 = await runOnce(cfg(state), { sender: sender(), fetchImpl: g.fetchImpl });

	assert.ok(r1.deferred?.includes("rate limited"), JSON.stringify(r1));
	assert.equal(r1.errors, 0);
	assert.equal(Object.keys(readState(state)).includes("1:updated:2026-10-06T01:20:43Z"), false);
	const before = g.calls.length;
	const r2 = await runOnce(cfg(state), { sender: sender(), fetchImpl: g.fetchImpl });

	assert.equal(g.calls.length, before, "no request while backing off");
	assert.ok(r2.deferred);
});

test("6: conditional requests on /user and /notifications replay the cached body on 304", async () => {
	const state = tmpState();
	const n = {
		...prNotif(1, 1),
		reason: "comment",
		subject: {
			...prNotif(1, 1).subject,
			latest_comment_url: "https://api.github.com/repos/acme/app/issues/comments/9",
		},
	};
	const seen = [];
	let commentOk = false;
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(String(url));
		const inm = init.headers?.["If-None-Match"];

		seen.push({ path: u.pathname, inm });

		if (u.pathname === "/user") {
			return inm === '"u1"'
				? new Response(null, { status: 304 })
				: json({ login: VIEWER }, { headers: { etag: '"u1"' } });
		}

		if (u.pathname === "/notifications") {
			return inm === '"n1"'
				? new Response(null, { status: 304 })
				: json([n], { headers: { etag: '"n1"' } });
		}

		if (u.pathname.endsWith("/issues/comments/9")) {
			return commentOk
				? json({
						user: { login: "rev" },
						body: "x",
						html_url: "https://github.com/acme/app/pull/1#issuecomment-9",
					})
				: new Response("", { status: 502 });
		}

		return new Response("{}", { status: 404 });
	};

	const s = sender();

	await runOnce(cfg(state), { sender: s, fetchImpl }); // comment fetch fails -> retry next cycle
	commentOk = true;
	const r2 = await runOnce(cfg(state), { sender: s, fetchImpl });
	const second = seen.slice(-5); // user, notifications, subject state, comment, activity listing (404 here)

	assert.equal(second[0].inm, '"u1"');
	assert.equal(second[1].inm, '"n1"');
	assert.equal(r2.sent, 1, "304 replayed the cached notifications, so the retry still happens");
});

// --- config validation -------------------------------------------------------

test("config: homeserver parsed with URL (https + host) and full room-id shape", () => {
	const base = {
		GH_TOKEN: "g",
		MATRIX_HOMESERVER: "https://hs.example.org",
		MATRIX_TOKEN: "m",
		MATRIX_ROOM_IDS: "!a:example.org",
	};

	for (const hs of [
		"https://",
		"https://?x",
		"ftp://hs.example.org",
		"https://user:pw@hs.example.org",
		"not a url",
	]) {
		assert.throws(() => loadConfig({ ...base, MATRIX_HOMESERVER: hs }), /MATRIX_HOMESERVER/, hs);
	}

	for (const r of ["!", "!abc", "!:example.org", "!a:", "!a b:example.org", "#alias:example.org"]) {
		assert.throws(() => loadConfig({ ...base, MATRIX_ROOM_IDS: r }), /MATRIX_ROOM_IDS/, r);
	}

	assert.doesNotThrow(() =>
		loadConfig({ ...base, MATRIX_ROOM_IDS: "!a:example.org,!b:[::1]:8448,!c:10.0.0.1" }),
	);

	assert.throws(
		() => new MatrixSender({ homeserver: "https://", token: "t", roomIds: ["!a:example.org"] }),
	);

	assert.throws(
		() => new MatrixSender({ homeserver: "https://hs.example.org", token: "t", roomIds: ["!"] }),
	);
});

test("config: bad config exits non-zero at startup", () => {
	const r = spawnSync(
		process.execPath,
		[nodePath.join(ROOT, "bin", "gh-matrix-notify.js"), "--once"],
		{
			env: {
				PATH: process.env.PATH,
				GH_TOKEN: "g",
				MATRIX_HOMESERVER: "https://",
				MATRIX_TOKEN: "m",
				MATRIX_ROOM_IDS: "!a:example.org",
			},
			encoding: "utf8",
			timeout: 10000,
		},
	);

	assert.equal(r.status, 2, r.stderr);
	assert.match(r.stderr, /config error: MATRIX_HOMESERVER/);
});
