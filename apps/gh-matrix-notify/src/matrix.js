// Minimal Matrix client-server API sender. Token is injected via config —
// never hardcoded, never logged. Plain-text m.text only (lab convention).
import { randomUUID } from "node:crypto";

export class MatrixSender {
  /**
   * @param {{homeserver: string, token: string, roomId: string, fetchImpl?: typeof fetch}} opts
   */
  constructor({ homeserver, token, roomId, fetchImpl = fetch }) {
    if (!homeserver?.startsWith("https://")) throw new Error("homeserver must be https");
    if (!token) throw new Error("missing Matrix token");
    if (!roomId?.startsWith("!")) throw new Error("roomId must be a !room:server id");
    this.homeserver = homeserver.replace(/\/+$/, "");
    this.token = token;
    this.roomId = roomId;
    this.fetchImpl = fetchImpl;
  }

  /**
   * Send a plain-text message. Returns the event_id.
   * @param {string} text
   * @returns {Promise<string>}
   */
  async sendText(text) {
    const txnId = `ghnotify-${Date.now()}-${randomUUID()}`;
    const url =
      `${this.homeserver}/_matrix/client/v3/rooms/` +
      `${encodeURIComponent(this.roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`;
    const res = await this.fetchImpl(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ msgtype: "m.text", body: text }),
    });
    if (!res.ok) {
      // Do not include response body verbatim in the error (may echo token-adjacent
      // details); status code is enough to debug.
      throw new Error(`Matrix send failed: HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data?.event_id) throw new Error("Matrix send: no event_id in response");
    return data.event_id;
  }
}
