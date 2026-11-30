// Rate-aware, budgeted wrapper around fetch for GitHub REST calls.
//
// Every GitHub request in a poll cycle goes through one wrapper, which
//   - enforces a strict per-cycle request budget (BudgetExhaustedError),
//   - honours rate limiting: on 429, or 403 with Retry-After /
//     x-ratelimit-remaining: 0, it waits (bounded) and retries once; a longer
//     wait throws RateLimitedError and records a persistent "not before" time so
//     the following cycles make no request at all until it passes,
//   - makes conditional requests (If-None-Match / If-Modified-Since) for a few
//     cacheable list/identity URLs, replaying the cached body on 304.
// The wrapper is fetch-compatible, so callers keep using plain fetch semantics.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import nodePath from "node:path";

// oxlint-disable-next-line effecttsgo/extends-native-error -- Zero-dependency Node service with no Effect failure channel.
class BudgetExhaustedError extends Error {
	constructor(limit) {
		super(`GitHub request budget for this cycle exhausted (${limit})`);
		this.name = "BudgetExhaustedError";
	}
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- Zero-dependency Node service with no Effect failure channel.
class RateLimitedError extends Error {
	constructor(untilMs) {
		super(`GitHub rate limited until ${new Date(untilMs).toISOString()}`);
		this.name = "RateLimitedError";
		this.untilMs = untilMs;
	}
}

/** Errors that mean "stop this cycle, try again later", not "something broke". */
export function isDeferral(err) {
	return err instanceof BudgetExhaustedError || err instanceof RateLimitedError;
}

/** Persistent HTTP cache: ETags/Last-Modified + bodies, and the backoff time. */
export class HttpCache {
	constructor(path) {
		this.path = path;
		this.data = { version: 1, entries: {}, notBefore: 0 };

		if (!path) {
			return;
		}

		try {
			const raw = JSON.parse(readFileSync(path, "utf8"));

			if (raw && typeof raw === "object" && raw.entries && typeof raw.entries === "object") {
				this.data.entries = raw.entries;
				this.data.notBefore = Number.isFinite(raw.notBefore) ? raw.notBefore : 0;
			}
		} catch {
			// missing/corrupt cache: just make unconditional requests
		}
	}

	get(url) {
		return this.data.entries[url] ?? null;
	}

	set(url, entry) {
		this.data.entries[url] = entry;
	}

	get notBefore() {
		return this.data.notBefore;
	}

	set notBefore(ms) {
		this.data.notBefore = ms;
	}

	save() {
		if (!this.path) {
			return;
		}

		mkdirSync(nodePath.dirname(this.path), { recursive: true });
		const tmp = `${this.path}.tmp`;

		writeFileSync(tmp, JSON.stringify(this.data));
		renameSync(tmp, this.path);
	}
}

// URLs whose responses are cached for conditional requests. PR activity lists
// are only fetched when a thread's updated_at changes, so an ETag would almost
// never match there; they are not cached.
const CACHEABLE = [
	/^https:\/\/api\.github\.com\/user$/,
	/^https:\/\/api\.github\.com\/notifications\?/,
];

// GitHub's guidance for secondary rate limits without headers: wait >= 1 min.
const DEFAULT_LIMIT_WAIT_MS = 60_000;

function limitWaitMs(res, now) {
	const retryAfter = res.headers.get("retry-after");

	if (retryAfter != null) {
		if (/^\d+$/.test(retryAfter)) {
			return Number(retryAfter) * 1000;
		}

		const retryAt = Date.parse(retryAfter);

		if (Number.isFinite(retryAt)) {
			return Math.max(0, retryAt - now);
		}
	}

	if (res.headers.get("x-ratelimit-remaining") === "0") {
		const reset = Number.parseInt(res.headers.get("x-ratelimit-reset") ?? "", 10);

		if (Number.isFinite(reset)) {
			return Math.max(0, reset * 1000 - now + 1000);
		}
	}

	return DEFAULT_LIMIT_WAIT_MS;
}

function isRateLimited(res) {
	if (res.status === 429) {
		return true;
	}

	if (res.status !== 403) {
		return false;
	}

	return res.headers.get("retry-after") != null || res.headers.get("x-ratelimit-remaining") === "0";
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {{
 * 	budget: number;
 * 	cache?: HttpCache;
 * 	sleep?: (ms: number) => Promise<void>;
 * 	now?: () => number;
 * 	maxWaitMs?: number;
 * 	log?: (m: string) => void;
 * }} opts
 * @returns {typeof fetch & { used: () => number }}
 */
export function makeGithubFetch(
	fetchImpl,
	{
		budget,
		cache = new HttpCache(null),
		sleep = (ms) =>
			new Promise((resolve) => {
				setTimeout(resolve, ms);
			}),
		now = Date.now,
		maxWaitMs = 30_000,
		log = () => undefined,
	},
) {
	let used = 0;

	const once = async (url, init) => {
		if (cache.notBefore > now()) {
			throw new RateLimitedError(cache.notBefore);
		}

		if (used >= budget) {
			throw new BudgetExhaustedError(budget);
		}

		used++;

		return fetchImpl(url, init);
	};

	const wrapped = async (url, init = {}) => {
		const u = String(url);
		const method = (init.method ?? "GET").toUpperCase();
		const cacheable = method === "GET" && CACHEABLE.some((re) => re.test(u));
		const cached = cacheable ? cache.get(u) : null;
		const headers = { ...init.headers };

		if (cached?.etag) {
			headers["If-None-Match"] = cached.etag;
		}

		if (cached?.lastModified) {
			headers["If-Modified-Since"] = cached.lastModified;
		}

		const req = { ...init, headers };

		let res = await once(u, req);

		if (isRateLimited(res)) {
			const wait = limitWaitMs(res, now());

			if (wait > maxWaitMs) {
				cache.notBefore = now() + wait;
				cache.save();
				log(`GitHub rate limited (HTTP ${res.status}); backing off ${Math.ceil(wait / 1000)}s`);

				throw new RateLimitedError(cache.notBefore);
			}

			log(
				`GitHub rate limited (HTTP ${res.status}); waiting ${Math.ceil(wait / 1000)}s then retrying once`,
			);

			await sleep(wait);
			res = await once(u, req);

			if (isRateLimited(res)) {
				cache.notBefore = now() + Math.max(limitWaitMs(res, now()), DEFAULT_LIMIT_WAIT_MS);
				cache.save();

				throw new RateLimitedError(cache.notBefore);
			}
		}

		if (cacheable && res.status === 304 && cached) {
			return new Response(cached.body, {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}

		if (cacheable && res.status === 200) {
			const etag = res.headers.get("etag");
			const lastModified = res.headers.get("last-modified");

			if (etag || lastModified) {
				const body = await res.text();

				cache.set(u, { etag, lastModified, body });
				cache.save();

				return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
			}
		}

		return res;
	};

	wrapped.used = () => used;

	return wrapped;
}
