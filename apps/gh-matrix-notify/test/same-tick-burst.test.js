// Regression: PetalNet/monorepo#669, 2026-11-17 22:43Z. Eli posted two comments
// 3s apart inside one poll tick. latest_comment_url pointed at the second, and
// only that one was relayed; the first was lost.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOnce as runOnceAt } from "../src/poller.js";

const NOW = Date.parse("2026-11-17T22:44:00Z");
const runOnce = (cfg, deps) => runOnceAt(cfg, { now: () => NOW, ...deps });
const VIEWER = "returnsvoidjanet";
const REPO = "https://api.github.com/repos/PetalNet/monorepo";

const mk = (id, login, body, created_at) => ({
  id, user: { login }, body, created_at, updated_at: created_at,
  html_url: `https://github.com/PetalNet/monorepo/pull/669#issuecomment-${id}`,
});
const first = mk(6963154684, "lishaduck", "Why are we addressing nits instead of rewriting?", "2026-11-17T22:43:17Z");
const second = mk(6963155868, "lishaduck", "Do better", "2026-11-17T22:43:20Z");

const notif = (type, latest, overrides = {}) => ({
  id: "9002",
  unread: true,
  reason: "author",
  updated_at: "2026-11-17T22:43:42Z",
  last_read_at: null,
  repository: { full_name: "PetalNet/monorepo" },
  subject: {
    title: "feat: thing",
    url: `${REPO}/${type === "PullRequest" ? "pulls" : "issues"}/669`,
    latest_comment_url: latest,
    type,
  },
  ...overrides,
});

function mockGithub({ notifications, comments }) {
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    const json = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (u.pathname === "/user") return json({ login: VIEWER });
    if (u.pathname === "/notifications") return json(notifications());
    for (const c of comments) if (u.pathname.endsWith(`/issues/comments/${c.id}`)) return json(c);
    const since = Date.parse(u.searchParams.get("since") ?? "") || 0;
    if (u.pathname.endsWith("/pulls/669/reviews")) return json([]);
    if (u.pathname.endsWith("/pulls/669/comments")) return json([]);
    if (u.pathname.endsWith("/issues/669/comments")) {
      return json(comments.filter((c) => Date.parse(c.updated_at) >= since));
    }
    if (/\/(pulls|issues)\/669$/.test(u.pathname)) return json({ state: "open" });
    return new Response("{}", { status: 404 });
  };
  return { fetchImpl };
}

const makeSender = () => {
  const sent = [];
  return { sent, roomIds: ["!r:example.org"], sendText: async (t) => (sent.push(t), `$e${sent.length}`) };
};
const config = (stateFile) => ({
  githubToken: "t", stateFile, pollIntervalSec: 120, maxPerPoll: 10,
  reasons: ["review_requested", "mention", "comment", "author", "assign", "team_mention"],
});
const tmpState = () => join(mkdtempSync(join(tmpdir(), "ghmn-burst-")), "seen.json");

const latestUrls = {
  PullRequest: {
    "genuine latest_comment_url (the real #669 shape)": `${REPO}/issues/comments/${second.id}`,
    "latest_comment_url is the PR itself": `${REPO}/pulls/669`,
  },
  Issue: { "genuine latest_comment_url": `${REPO}/issues/comments/${second.id}` },
};
for (const type of ["PullRequest", "Issue"]) {
  for (const [label, latest] of Object.entries(latestUrls[type])) {
    test(`two comments in one tick are both relayed, oldest first: ${type}, ${label}`, async () => {
      const sender = makeSender();
      const state = tmpState();
      const comments = [first, second];
      const r = await runOnce(config(state), {
        sender,
        fetchImpl: mockGithub({ notifications: () => [notif(type, latest)], comments }).fetchImpl,
      });
      assert.equal(r.sent, 2);
      assert.equal(sender.sent.length, 2);
      assert.match(sender.sent[0], /rewriting/);
      assert.match(sender.sent[1], /Do better/);

      // Next tick, thread bumped by an unrelated event: nothing re-sent.
      const again = await runOnce(config(state), {
        sender,
        fetchImpl: mockGithub({
          notifications: () => [notif(type, latest, { updated_at: "2026-11-17T22:50:00Z" })],
          comments,
        }).fetchImpl,
      });
      assert.equal(again.sent, 0);
      assert.equal(sender.sent.length, 2);
    });
  }
}

test("a third comment in a later tick is relayed alone", async () => {
  const sender = makeSender();
  const state = tmpState();
  const third = mk(6963200000, "lishaduck", "Also this", "2026-11-17T22:46:00Z");
  await runOnce(config(state), {
    sender,
    fetchImpl: mockGithub({ notifications: () => [notif("PullRequest", `${REPO}/issues/comments/${second.id}`)], comments: [first, second] }).fetchImpl,
  });
  await runOnce(config(state), {
    sender,
    fetchImpl: mockGithub({
      notifications: () => [notif("PullRequest", `${REPO}/issues/comments/${third.id}`, { updated_at: "2026-11-17T22:46:01Z" })],
      comments: [first, second, third],
    }).fetchImpl,
  });
  assert.equal(sender.sent.length, 3);
  assert.match(sender.sent[2], /Also this/);
});
