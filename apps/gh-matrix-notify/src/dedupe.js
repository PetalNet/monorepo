// Persistent dedupe: remembers (thread id + updated_at) pairs we've delivered,
// so restarts never re-spam the room and updated threads notify again.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import nodePath from "node:path";

const MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000; // prune entries older than 45 days

export class SeenStore {
	/**
	 * @param {string} path JSON state file
	 * @param {{ now?: () => number }} [options] Clock that decides which entries are old enough to
	 *   prune
	 */
	constructor(path, { now = Date.now } = {}) {
		this.path = path;
		this.now = now;
		/** @type {Record<string, number>} key -> epoch ms recorded */
		this.entries = {};
		this.load();
	}

	load() {
		try {
			const raw = JSON.parse(readFileSync(this.path, "utf8"));

			if (raw && typeof raw === "object" && raw.entries && typeof raw.entries === "object") {
				for (const [k, v] of Object.entries(raw.entries)) {
					if (typeof k === "string" && typeof v === "number") {
						this.entries[k] = v;
					}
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

	/** Raw numeric value for a key (e.g. a per-thread watermark), or null. */
	get(key) {
		return this.has(key) ? this.entries[key] : null;
	}

	/**
	 * Per-thread activity watermark for PR threads whose latest_comment_url does not identify a
	 * comment: epoch ms of the newest review/comment already processed. Stored as a normal entry, so
	 * it is pruned like any other (the poller then falls back to a short lookback window).
	 */
	static watermarkKey(n) {
		return `${n?.id ?? "?"}:watermark`;
	}

	/** Gate key: this thread at this updated_at was already processed. */
	static updatedKey(n) {
		return `${n?.id ?? "?"}:updated:${n?.updated_at ?? "?"}`;
	}

	/**
	 * Audit marker: this PR activity item was held back by the catch-up cap. Distinct from every
	 * seen/no-content key so it can be found and recovered.
	 */
	static cappedKey(n, itemKey) {
		return `${n?.id ?? "?"}:capped:${itemKey}`;
	}

	/** Per-room delivery record for a message deduped under `key`. */
	static roomKey(key, roomId) {
		return `${key}>${roomId}`;
	}

	/** Dedupe key for one concrete PR activity item (review / comment). */
	static itemKey(n, itemKey) {
		return `${n?.id ?? "?"}:${itemKey}`;
	}

	prune(now = this.now()) {
		this.entries = Object.fromEntries(
			Object.entries(this.entries).filter(([, v]) => now - v <= MAX_AGE_MS),
		);
	}

	save() {
		this.prune();
		mkdirSync(nodePath.dirname(this.path), { recursive: true });
		const tmp = `${this.path}.tmp`;

		writeFileSync(tmp, JSON.stringify({ version: 1, entries: this.entries }));
		renameSync(tmp, this.path); // atomic on same filesystem
	}
}
