import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeenStore } from "../src/dedupe.js";

function tmpStatePath() {
  return join(mkdtempSync(join(tmpdir(), "ghmn-test-")), "seen.json");
}

test("has/add roundtrip and persistence across instances", () => {
  const path = tmpStatePath();
  const a = new SeenStore(path);
  assert.equal(a.has("1:t1"), false);
  a.add("1:t1");
  a.save();

  const b = new SeenStore(path);
  assert.equal(b.has("1:t1"), true);
  assert.equal(b.has("1:t2"), false); // same thread, new updated_at -> notify again
});

test("key combines id and latest comment url", () => {
  assert.equal(
    SeenStore.key({ id: "9", subject: { latest_comment_url: "https://api.github.com/x/comments/5" } }),
    "9:https://api.github.com/x/comments/5"
  );
  // no comment -> stable "nc" so updated_at bumps (pushes/labels) do not re-notify
  assert.equal(SeenStore.key({ id: "9" }), "9:nc");
  assert.equal(SeenStore.key({}), "?:nc");
});

test("corrupt state file starts empty instead of crashing", () => {
  const path = tmpStatePath();
  writeFileSync(path, "{not json!!");
  const s = new SeenStore(path);
  assert.equal(s.has("anything"), false);
  s.add("x");
  s.save();
  const reloaded = new SeenStore(path);
  assert.equal(reloaded.has("x"), true);
});

test("prune drops entries older than the retention window", () => {
  const path = tmpStatePath();
  const s = new SeenStore(path);
  const now = Date.now();
  s.add("old", now - 100 * 24 * 60 * 60 * 1000);
  s.add("fresh", now);
  s.prune(now);
  assert.equal(s.has("old"), false);
  assert.equal(s.has("fresh"), true);
});

test("save writes valid versioned JSON atomically", () => {
  const path = tmpStatePath();
  const s = new SeenStore(path);
  s.add("k1");
  s.save();
  const raw = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(raw.version, 1);
  assert.ok(Object.hasOwn(raw.entries, "k1"));
});

test("does not treat prototype keys as seen", () => {
  const path = tmpStatePath();
  const s = new SeenStore(path);
  assert.equal(s.has("toString"), false);
  assert.equal(s.has("__proto__"), false);
});
