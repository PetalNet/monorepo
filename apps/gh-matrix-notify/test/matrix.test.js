import test from "node:test";
import assert from "node:assert/strict";
import { MatrixSender } from "../src/matrix.js";

function mockFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { impl, calls };
}

const okResponse = () =>
  new Response(JSON.stringify({ event_id: "$evt123" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

test("sends m.text PUT with bearer token to the configured room", async () => {
  const { impl, calls } = mockFetch(okResponse);
  const sender = new MatrixSender({
    homeserver: "https://matrix.example.org",
    token: "test-token-not-real",
    roomIds: ["!room123:matrix.example.org"],
    fetchImpl: impl,
  });
  const eventId = await sender.sendText("hello", "!room123:matrix.example.org");
  assert.equal(eventId, "$evt123");
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.ok(url.startsWith("https://matrix.example.org/_matrix/client/v3/rooms/"));
  assert.ok(url.includes(encodeURIComponent("!room123:matrix.example.org")));
  assert.ok(url.includes("/send/m.room.message/"));
  assert.equal(init.method, "PUT");
  assert.equal(init.headers.Authorization, "Bearer test-token-not-real");
  const body = JSON.parse(init.body);
  assert.deepEqual(body, { msgtype: "m.text", body: "hello" });
});

test("txn ids are unique across sends", async () => {
  const { impl, calls } = mockFetch(okResponse);
  const sender = new MatrixSender({
    homeserver: "https://matrix.example.org",
    token: "t",
    roomIds: ["!r:matrix.example.org"],
    fetchImpl: impl,
  });
  await sender.sendText("a", "!r:matrix.example.org");
  await sender.sendText("b", "!r:matrix.example.org");
  const txn = (u) => u.split("/").pop();
  assert.notEqual(txn(calls[0].url), txn(calls[1].url));
});

test("HTTP error surfaces status but never the token", async () => {
  const { impl } = mockFetch(() => new Response("{}", { status: 403 }));
  const sender = new MatrixSender({
    homeserver: "https://matrix.example.org",
    token: "supersecret",
    roomIds: ["!r:matrix.example.org"],
    fetchImpl: impl,
  });
  await assert.rejects(
    () => sender.sendText("x", "!r:matrix.example.org"),
    (err) => {
      assert.ok(err.message.includes("403"));
      assert.equal(err.message.includes("supersecret"), false);
      return true;
    }
  );
});

test("constructor rejects bad config early", () => {
  assert.throws(() => new MatrixSender({ homeserver: "http://insecure", token: "t", roomIds: ["!r:s"] }));
  assert.throws(() => new MatrixSender({ homeserver: "https://hs", token: "", roomIds: ["!r:s"] }));
  assert.throws(() => new MatrixSender({ homeserver: "https://hs", token: "t", roomIds: ["room-without-bang"] }));
  assert.throws(() => new MatrixSender({ homeserver: "https://hs", token: "t", roomIds: [] }));
  assert.throws(() => new MatrixSender({ homeserver: "https://hs", token: "t" }));
});

test("refuses to send to a room that is not a configured target", async () => {
  const { impl, calls } = mockFetch(okResponse);
  const sender = new MatrixSender({ homeserver: "https://hs.example.org", token: "t", roomIds: ["!a:hs"], fetchImpl: impl });
  await assert.rejects(() => sender.sendText("x", "!other:hs"));
  assert.equal(calls.length, 0);
});
