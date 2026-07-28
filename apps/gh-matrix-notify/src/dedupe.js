// Persistent dedupe: remembers (thread id + updated_at) pairs we've delivered,
// so restarts never re-spam the room and updated threads notify again.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";

const MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000; // prune entries older than 45 days

export class SeenStore {
  /** @param {string} path JSON state file */
  constructor(path) {
    this.path = path;
    /** @type {Record<string, number>} key -> epoch ms recorded */
    this.entries = {};
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (raw && typeof raw === "object" && raw.entries && typeof raw.entries === "object") {
        for (const [k, v] of Object.entries(raw.entries)) {
          if (typeof k === "string" && typeof v === "number") this.entries[k] = v;
        }
      }
    } catch {
      // missing or corrupt state file -> start empty (worst case: one re-send)
      this.entries = {};
    }
  }

  /** Stable dedupe key for a notification thread. */
  static key(n) {
    return `${n?.id ?? "?"}:${n?.subject?.latest_comment_url ?? "nc"}`;
  }

  has(key) {
    return Object.hasOwn(this.entries, key);
  }

  add(key, now = Date.now()) {
    this.entries[key] = now;
  }

  prune(now = Date.now()) {
    for (const [k, v] of Object.entries(this.entries)) {
      if (now - v > MAX_AGE_MS) delete this.entries[k];
    }
  }

  save() {
    this.prune();
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, entries: this.entries }));
    renameSync(tmp, this.path); // atomic on same filesystem
  }
}
