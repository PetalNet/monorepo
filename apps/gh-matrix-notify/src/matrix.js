// Minimal Matrix client-server API sender. Posts plain-text m.text messages to
// one or more rooms as whichever account the access token belongs to. The
// homeserver, token and room list all come from config; nothing is hardcoded.
// The token is never logged.
import { createHash, randomUUID } from "node:crypto";

// Full Matrix room ID shape: !opaque:server, server = hostname, IPv4 or
// [IPv6], optional :port.
export const ROOM_ID_RE = /^![^:\s]+:(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/** Parse an https homeserver base URL with a real host, or return null. */
export function parseHomeserver(raw) {
  if (typeof raw !== "string") return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !u.hostname || u.username || u.password || u.search || u.hash) {
    return null;
  }
  return u.href.replace(/\/+$/, "");
}

/**
 * Stable Matrix transaction id for a logical delivery (item + room). Reusing
 * the same txnId on retry makes the homeserver treat it as a retransmission,
 * so an ambiguous send (accepted, response lost) never posts twice.
 */
export function txnIdFor(key) {
  return `ghnotify-${createHash("sha256").update(String(key)).digest("hex").slice(0, 40)}`;
}

export class MatrixSender {
  /**
   * @param {{homeserver: string, token: string, roomIds: string[],
   *          fetchImpl?: typeof fetch}} opts
   */
  constructor({ homeserver, token, roomIds, fetchImpl = fetch }) {
    const hs = parseHomeserver(homeserver);
    if (!hs) throw new Error("homeserver must be an https:// URL with a host");
    if (!token) throw new Error("missing Matrix token");
    if (!Array.isArray(roomIds) || roomIds.length === 0) {
      throw new Error("at least one room id is required");
    }
    for (const r of roomIds) {
      if (typeof r !== "string" || !ROOM_ID_RE.test(r)) {
        throw new Error("room ids must be !room:server ids");
      }
    }
    this.homeserver = hs;
    this.token = token;
    this.roomIds = [...new Set(roomIds)];
    this.fetchImpl = fetchImpl;
  }

  /**
   * Send a plain-text message to one configured room. Returns the event_id.
   * @param {string} text
   * @param {string} roomId must be one of this.roomIds
   * @param {string} [txnKey] logical delivery key; the same key always yields
   *   the same transaction id (idempotent retries). Omitted -> random.
   * @returns {Promise<string>}
   */
  async sendText(text, roomId, txnKey) {
    if (!this.roomIds.includes(roomId)) throw new Error("room is not a configured target");
    const txnId = txnKey != null ? txnIdFor(txnKey) : `ghnotify-${randomUUID()}`;
    const url =
      `${this.homeserver}/_matrix/client/v3/rooms/` +
      `${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`;
    const res = await this.fetchImpl(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ msgtype: "m.text", body: text }),
    });
    if (!res.ok) {
      // Do not include the response body (may echo token-adjacent details);
      // the status code is enough to debug.
      throw new Error(`Matrix send failed: HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data?.event_id) throw new Error("Matrix send: no event_id in response");
    return data.event_id;
  }
}
