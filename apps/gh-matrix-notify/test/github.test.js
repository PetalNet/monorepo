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
});

test("listNotifications: 304 -> empty, 401 -> throws", async () => {
  assert.deepEqual(
    await listNotifications({ token: "t", fetchImpl: async () => new Response(null, { status: 304 }) }),
    []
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
      new Response(JSON.stringify({ login: "returnsvoidjanet" }), { status: 200 }),
  });
  assert.equal(login, "returnsvoidjanet");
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

test("enrich degrades to nulls on error", async () => {
  const out = await enrich(
    { subject: { url: "https://api.github.com/repos/o/r/pulls/1" } },
    { token: "t", fetchImpl: async () => { throw new Error("net down"); } }
  );
  assert.deepEqual(out, { author: null, body: null, htmlUrl: null });
});
