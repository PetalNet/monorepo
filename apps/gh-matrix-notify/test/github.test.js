import test from "node:test";
import assert from "node:assert/strict";
import { apiToHtmlUrl, getViewerLogin, listNotifications, enrich } from "../src/github.js";

test("apiToHtmlUrl converts pulls and issues", () => {
  assert.equal(
    apiToHtmlUrl("https://api.github.com/repos/PetalNet/tasks/pulls/42"),
    "https://github.com/PetalNet/tasks/pull/42"
  );
  assert.equal(
    apiToHtmlUrl("https://api.github.com/repos/o/r/issues/7"),
    "https://github.com/o/r/issues/7"
  );
  assert.equal(apiToHtmlUrl("https://evil.com/repos/o/r/pulls/1"), "");
  assert.equal(apiToHtmlUrl(null), "");
});

test("listNotifications sends auth header and parses array", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify([{ id: "1" }]), { status: 200 });
  };
  const out = await listNotifications({ token: "tok", fetchImpl });
  assert.equal(out.length, 1);
  assert.ok(calls[0].url.startsWith("https://api.github.com/notifications"));
  assert.equal(calls[0].init.headers.Authorization, "Bearer tok");
  assert.equal(calls[0].init.headers["X-GitHub-Api-Version"], "2026-03-10");
  assert.equal(calls[0].init.headers["User-Agent"], "PetalNet/gh-matrix-notify");
});

test("no outward-facing header leaks an internal task id", async () => {
  let headers;
  await getViewerLogin({
    token: "t",
    fetchImpl: async (_u, init) => {
      headers = init.headers;
      return new Response(JSON.stringify({ login: "x" }), { status: 200 });
    },
  });
  for (const [k, v] of Object.entries(headers)) {
    if (k === "Authorization") continue;
    assert.equal(/task-\d+/i.test(String(v)), false, `${k}: ${v}`);
  }
});

test("listNotifications: bare 304 and 401 both throw (never a silent empty list)", async () => {
  await assert.rejects(
    () => listNotifications({ token: "t", fetchImpl: async () => new Response(null, { status: 304 }) }),
    /304/
  );
  await assert.rejects(
    () => listNotifications({ token: "t", fetchImpl: async () => new Response("{}", { status: 401 }) }),
    /401/
  );
});

test("getViewerLogin returns the authenticated user's login", async () => {
  const login = await getViewerLogin({
    token: "t",
    fetchImpl: async () =>
      new Response(JSON.stringify({ login: "octo-viewer" }), { status: 200 }),
  });
  assert.equal(login, "octo-viewer");
});

test("enrich only fetches api.github.com URLs", async () => {
  let fetched = false;
  const fetchImpl = async () => {
    fetched = true;
    return new Response("{}", { status: 200 });
  };
  const out = await enrich(
    { subject: { latest_comment_url: "https://evil.com/steal-token" } },
    { token: "t", fetchImpl }
  );
  assert.equal(fetched, false);
  assert.deepEqual(out, { author: null, body: null, htmlUrl: null });
});

test("enrich returns nulls without fetching when there is no comment URL", async () => {
  const out = await enrich(
    { subject: { url: "https://api.github.com/repos/o/r/pulls/1" } },
    { token: "t", fetchImpl: async () => { throw new Error("net down"); } }
  );
  assert.deepEqual(out, { author: null, body: null, htmlUrl: null });
});

test("enrich fails closed when latest_comment_url is the subject PR/issue URL (no real comment)", async () => {
  // Regression: PetalNet/monorepo#350. A non-comment event on an old PR; GitHub
  // set subject.latest_comment_url to the PR's own API URL. Old code fetched the
  // PR and surfaced its body+author as a fake "new comment by <author>".
  let fetched = false;
  const fetchImpl = async () => {
    fetched = true;
    return new Response(
      JSON.stringify({
        user: { login: "lishaduck" },
        body: "the PR body text",
        html_url: "https://github.com/PetalNet/monorepo/pull/350",
      }),
      { status: 200 }
    );
  };
  const prUrl = "https://api.github.com/repos/PetalNet/monorepo/pulls/350";
  const out = await enrich(
    { subject: { url: prUrl, latest_comment_url: prUrl } },
    { token: "t", fetchImpl }
  );
  assert.equal(fetched, false, "must not fetch the PR itself as if it were a comment");
  assert.deepEqual(out, { author: null, body: null, htmlUrl: null });
});

test("enrich fails closed when latest_comment_url is a bare PR/issue URL != subject.url", async () => {
  // Defense in depth: even if latest_comment_url differs from subject.url, a
  // bare issues/pulls URL is not a comment endpoint and must not be followed.
  let fetched = false;
  const out = await enrich(
    {
      subject: {
        url: "https://api.github.com/repos/o/r/pulls/12",
        latest_comment_url: "https://api.github.com/repos/o/r/issues/9",
      },
    },
    { token: "t", fetchImpl: async () => { fetched = true; return new Response("{}", { status: 200 }); } }
  );
  assert.equal(fetched, false);
  assert.deepEqual(out, { author: null, body: null, htmlUrl: null });
});

test("enrich follows a genuine comment/review endpoint", async () => {
  const fetchImpl = async (url) => {
    assert.ok(String(url).includes("/comments/"));
    return new Response(
      JSON.stringify({
        user: { login: "codexbot" },
        body: "a real review comment",
        html_url: "https://github.com/o/r/pull/1#issuecomment-1",
      }),
      { status: 200 }
    );
  };
  const out = await enrich(
    {
      subject: {
        url: "https://api.github.com/repos/o/r/pulls/1",
        latest_comment_url: "https://api.github.com/repos/o/r/issues/comments/12345",
      },
    },
    { token: "t", fetchImpl }
  );
  assert.equal(out.author, "codexbot");
  assert.equal(out.body, "a real review comment");
});
