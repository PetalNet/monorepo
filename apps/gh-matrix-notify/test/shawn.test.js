// ShawnSender fail-soft behavior + poller integration (same text to both sinks).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShawnSender } from "../src/shawn.js";
import { runOnce } from "../src/poller.js";

const tmpDir = () => mkdtempSync(join(tmpdir(), "ghmn-shawn-"));

test("ShawnSender passes severity/source/text as argv to the bin", async () => {
  const dir = tmpDir();
  const argOut = join(dir, "args.txt");
  const fakeBin = join(dir, "shawn-send");
  // Capture argv, one per line, so we can assert the exact args were forwarded.
  writeFileSync(fakeBin, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argOut}"\n`);
  chmodSync(fakeBin, 0o755);

  const s = new ShawnSender({ bin: fakeBin });
  await s.sendText("hello\nworld");
  const { readFileSync } = await import("node:fs");
  const lines = readFileSync(argOut, "utf8").split("\n");
  assert.equal(lines[0], "info");
  assert.equal(lines[1], "gh-notify");
  // Newline in the text is preserved as a single argv entry (argv[2] spans it).
  assert.ok(readFileSync(argOut, "utf8").includes("hello\nworld"));
});

test("ShawnSender resolves (never throws) when the bin exits non-zero", async () => {
  const dir = tmpDir();
  const fakeBin = join(dir, "shawn-send");
  writeFileSync(fakeBin, `#!/usr/bin/env bash\nexit 3\n`);
  chmodSync(fakeBin, 0o755);
  const logs = [];
  const s = new ShawnSender({ bin: fakeBin, log: (m) => logs.push(m) });
  await assert.doesNotReject(() => s.sendText("x"));
  assert.ok(logs.some((m) => m.includes("shawn-send delivery failed")));
});

test("ShawnSender resolves when the bin is missing", async () => {
  const s = new ShawnSender({ bin: "/nonexistent/shawn-send-xyz", log: () => {} });
  await assert.doesNotReject(() => s.sendText("x"));
});

// --- poller integration ---

const NOTIF = (id, updatedAt) => ({
  id,
  reason: "review_requested",
  updated_at: updatedAt,
  repository: { full_name: "PetalNet/tasks" },
  subject: {
    title: `PR title ${id}`,
    type: "PullRequest",
    url: `https://api.github.com/repos/PetalNet/tasks/pulls/${id}`,
    latest_comment_url: `https://api.github.com/repos/PetalNet/tasks/pulls/comments/${id}`,
  },
});

const githubFetch = async (url) => {
  if (String(url).endsWith("/user")) {
    return new Response(JSON.stringify({ login: "returnsvoidjanet" }), { status: 200 });
  }
  if (String(url).includes("/notifications")) {
    return new Response(JSON.stringify([NOTIF("1", "2026-07-07T01:00:00Z")]), { status: 200 });
  }
  if (String(url).includes("/pulls/comments/")) {
    return new Response(
      JSON.stringify({
        user: { login: "codexbot" },
        body: "review this",
        html_url: "https://github.com/PetalNet/tasks/pull/1",
      }),
      { status: 200 }
    );
  }
  return new Response("{}", { status: 404 });
};

const baseConfig = (stateFile) => ({
  githubToken: "gh",
  matrixHomeserver: "https://matrix.example.org",
  matrixToken: "mx",
  matrixRoomId: "!room:matrix.example.org",
  stateFile,
  pollIntervalSec: 120,
  maxPerPoll: 10,
  reasons: [],
});

test("poller sends the SAME text to both the Matrix sender and shawnSender", async () => {
  const state = join(tmpDir(), "seen.json");
  const matrixSent = [];
  const shawnSent = [];
  const sender = { sendText: async (t) => (matrixSent.push(t), "$evt") };
  const shawnSender = { sendText: async (t) => void shawnSent.push(t) };

  const stats = await runOnce(baseConfig(state), { sender, shawnSender, fetchImpl: githubFetch });
  assert.equal(stats.sent, 1);
  assert.equal(matrixSent.length, 1);
  assert.equal(shawnSent.length, 1);
  assert.equal(shawnSent[0], matrixSent[0]);
  assert.ok(shawnSent[0].startsWith("[gh-notify] PetalNet/tasks PR #1"));
});

test("poller still delivers when shawnSender is absent (backwards compatible)", async () => {
  const state = join(tmpDir(), "seen.json");
  const matrixSent = [];
  const sender = { sendText: async (t) => (matrixSent.push(t), "$evt") };
  const stats = await runOnce(baseConfig(state), { sender, fetchImpl: githubFetch });
  assert.equal(stats.sent, 1);
  assert.equal(matrixSent.length, 1);
});
