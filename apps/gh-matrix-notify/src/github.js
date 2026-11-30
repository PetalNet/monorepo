/* oxlint-disable eslint/no-await-in-loop -- GitHub requests are sequential by design: they share one per-cycle request budget and rate-limit state. */
// GitHub REST client: notifications list + best-effort enrichment.
// Read-only except markThreadRead: after a thread is delivered we mark it read
// (PATCH /notifications/threads/{id}), which makes last_read_at a real watermark.

const API = "https://api.github.com";

// Latest REST API version (GET /versions -> ["2026-03-10","2022-11-28"]).
// Its breaking changes (merge_commit_sha, singular assignee, has_downloads, ...)
// touch no field this client reads.
const GITHUB_API_VERSION = "2026-03-10";
const USER_AGENT = "PetalNet/gh-matrix-notify";

function ghHeaders(token) {
	return {
		Authorization: `Bearer ${token}`,
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": GITHUB_API_VERSION,
		"User-Agent": USER_AGENT,
	};
}

/**
 * List unread notifications for the authenticated user.
 *
 * @param {{ token: string; fetchImpl?: typeof fetch; page?: number }} opts
 * @returns {Promise<object[]>} Raw notification threads
 */
export async function listNotifications({ token, fetchImpl = fetch }) {
	const res = await fetchImpl(`${API}/notifications?all=false&per_page=50`, {
		headers: ghHeaders(token),
	});

	// A bare 304 means a conditional request was made without a cached body to
	// replay; treating it as "no notifications" would silently skip work.
	if (!res.ok) {
		throw new Error(`GitHub /notifications failed: ${res.status}`);
	}

	const body = await res.json();

	if (!Array.isArray(body)) {
		throw new TypeError("GitHub /notifications: non-array body");
	}

	return body;
}

/** Resolve the authenticated GitHub user's login. */
export async function getViewerLogin({ token, fetchImpl = fetch }) {
	const res = await fetchImpl(`${API}/user`, { headers: ghHeaders(token) });

	if (!res.ok) {
		throw new Error(`GitHub /user failed: ${res.status}`);
	}

	const body = await res.json();

	if (typeof body?.login !== "string" || !body.login.trim()) {
		throw new Error("GitHub /user: missing login");
	}

	return body.login.trim();
}

/**
 * Convert a GitHub API subject URL to the human web URL. https://api.github.com/repos/o/r/pulls/42
 * -> https://github.com/o/r/pull/42 https://api.github.com/repos/o/r/issues/7 ->
 * https://github.com/o/r/issues/7 Returns "" when the shape is unrecognized.
 */
export function apiToHtmlUrl(apiUrl) {
	if (typeof apiUrl !== "string") {
		return "";
	}

	const m =
		/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/(pulls|issues|releases|commits)\/(.+)$/.exec(
			apiUrl,
		);

	if (!m) {
		return "";
	}

	const [, owner, repo, kind, rest] = m;
	const webKind =
		kind === "pulls"
			? "pull"
			: kind === "releases"
				? "releases/tag"
				: kind === "commits"
					? "commit"
					: "issues";

	return `https://github.com/${owner}/${repo}/${webKind}/${rest}`;
}

/**
 * A genuine comment/review endpoint. GitHub comment API URLs always carry a numeric id under
 * /comments/ or /reviews/ — e.g. .../repos/o/r/issues/comments/12345 (issue + PR conversation
 * comments) .../repos/o/r/pulls/comments/12345 (PR review/diff comments)
 * .../repos/o/r/commits/<sha>/comments/… (commit comments) .../repos/o/r/pulls/12/reviews/12345 (PR
 * reviews) A bare subject URL (.../pulls/350, .../issues/7) does NOT — and that is precisely what
 * GitHub puts in subject.latest_comment_url when a thread has no comment, so it must never be
 * mistaken for one.
 */
const COMMENT_URL_RE = /\/(?:comments|reviews)\/\d+(?:$|[?#])/;

// oxlint-disable-next-line effecttsgo/extends-native-error -- Zero-dependency Node service with no Effect failure channel.
class TransientGithubError extends Error {
	constructor(msg, status) {
		super(msg);
		this.name = "TransientGithubError";
		this.status = status;
	}
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- Zero-dependency Node service with no Effect failure channel.
class IncompletePaginationError extends Error {
	constructor(msg) {
		super(msg);
		this.name = "IncompletePaginationError";
	}
}

/**
 * Enrichment from subject.latest_comment_url: the latest comment/review's author login, body
 * excerpt and exact html_url.
 *
 * Returns nulls ONLY for a positively identified no-comment case: there is no latest_comment_url,
 * it is not an api.github.com URL, it is the subject's own PR/issue URL, it is not a comment/review
 * endpoint, or the comment is gone (404/410). Fetching a PR/issue URL would surface the PR body and
 * author as though someone had just commented, which is exactly the false post this guard
 * prevents.
 *
 * Anything transient (network error, 5xx, other non-2xx, unparseable body) THROWS, so the poller
 * records an error and retries next cycle instead of persisting "no content" for a real comment.
 *
 * @param {object} n Raw notification thread
 * @param {{ token: string; fetchImpl?: typeof fetch }} opts
 * @returns {Promise<{ author: string | null; body: string | null; htmlUrl: string | null }>}
 */
export async function enrich(n, { token, fetchImpl = fetch }) {
	const NONE = { author: null, body: null, htmlUrl: null };
	const detailUrl = n?.subject?.latest_comment_url;
	const subjectUrl = n?.subject?.url;

	if (
		!detailUrl ||
		typeof detailUrl !== "string" ||
		!detailUrl.startsWith("https://api.github.com/") ||
		// No new comment: latest_comment_url points at the subject itself.
		detailUrl === subjectUrl ||
		// Not a comment/review endpoint (e.g. a PR/issue URL) -> not a comment.
		!COMMENT_URL_RE.test(detailUrl)
	) {
		return NONE;
	}

	const res = await fetchImpl(detailUrl, { headers: ghHeaders(token) });

	// Comment deleted.
	if (res.status === 404 || res.status === 410) {
		return NONE;
	}

	if (!res.ok) {
		throw new TransientGithubError(`GitHub comment fetch failed: ${res.status}`);
	}

	let d;

	try {
		d = await res.json();
	} catch {
		throw new TransientGithubError("GitHub comment fetch: unparseable body");
	}

	if (!d || typeof d !== "object") {
		throw new TransientGithubError("GitHub comment fetch: non-object body");
	}

	return {
		author: d?.user?.login ?? d?.author?.login ?? null,
		body: typeof d?.body === "string" ? d.body : null,
		htmlUrl: typeof d?.html_url === "string" ? d.html_url : null,
	};
}

const THREAD_URL_RE = /^https:\/\/api\.github\.com\/notifications\/threads\/\d+$/;

/**
 * Mark a delivered notification thread read. PATCH sets last_read_at to "now", so anything posted
 * after we listed the thread would be hidden by it. Re-read the thread first and skip when its
 * updated_at moved: it stays unread and is handled next cycle. Returns "read", "changed" (skipped)
 * or "no-url". Throws on a failed GET/PATCH; the caller treats that as non-fatal.
 */
export async function markThreadRead(n, { token, fetchImpl = fetch }) {
	const url = n?.url;

	if (typeof url !== "string" || !THREAD_URL_RE.test(url)) {
		return "no-url";
	}

	const get = await fetchImpl(url, { headers: ghHeaders(token) });

	if (!get.ok) {
		throw new TransientGithubError(`GitHub thread re-read failed: ${get.status}`);
	}

	const fresh = await get.json();

	if (fresh?.updated_at !== n.updated_at) {
		return "changed";
	}

	const res = await fetchImpl(url, { method: "PATCH", headers: ghHeaders(token) });

	if (!res.ok) {
		throw new TransientGithubError(`GitHub mark-read failed: ${res.status}`);
	}

	return "read";
}

/** Read a merge/close independently of the notification's sticky reason. */
export async function fetchSubjectTransition(n, { token, fetchImpl = fetch, since }) {
	const type = n?.subject?.type;
	const url = n?.subject?.url;
	const kind = type === "PullRequest" ? "pulls" : type === "Issue" ? "issues" : null;

	if (
		!kind ||
		typeof url !== "string" ||
		!new RegExp(`^https://api\\.github\\.com/repos/[^/]+/[^/]+/${kind}/\\d+$`).test(url)
	) {
		return null;
	}

	const read = async (endpoint) => {
		const res = await fetchImpl(endpoint, { headers: ghHeaders(token) });

		if (res.status === 404 || res.status === 410) {
			return null;
		}

		if (!res.ok) {
			throw new TransientGithubError(`GitHub subject fetch failed: ${res.status}`);
		}

		const body = await res.json();

		if (!body || typeof body !== "object" || Array.isArray(body)) {
			throw new TransientGithubError("GitHub subject fetch: non-object body");
		}

		return body;
	};

	const subject = await read(url);

	if (subject?.state !== "closed") {
		return null;
	}

	const merged = type === "PullRequest" && subject.merged_at != null;
	const at = ms(merged ? subject.merged_at : subject.closed_at);

	if (at == null || at <= since) {
		return null;
	}

	const action = merged ? "merged" : "closed";
	// The pulls endpoint has merged_by; the issues endpoint has closed_by.
	const actorSource =
		!merged && type === "PullRequest" ? await read(url.replace("/pulls/", "/issues/")) : subject;
	const actor = merged ? actorSource?.merged_by?.login : actorSource?.closed_by?.login;

	if (typeof actor !== "string" || !actor.trim()) {
		throw new TransientGithubError(`GitHub ${action} subject: missing actor`);
	}

	return { action, actor: actor.trim(), at };
}

// ---------------------------------------------------------------------------
// PR review activity fallback.
//
// For PR threads GitHub frequently does NOT point latest_comment_url at the
// review that caused the notification: it leaves it null or sets it to the PR's
// own URL. A CHANGES_REQUESTED review with inline comments (PetalNet/
// lishaduck-resume#4, thread 26120918069) arrived with latest_comment_url=null
// and was silently dropped as "no comment". So for those threads we look at
// the PR's actual review activity instead of trusting latest_comment_url.
// ---------------------------------------------------------------------------

const PULL_API_RE = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/;
const THREAD_API_RE =
	/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/(pulls|issues)\/(\d+)$/;

/** True when the subject is a PR or issue whose activity can be listed. */
export function hasListableActivity(n) {
	return (
		(n?.subject?.type === "PullRequest" || n?.subject?.type === "Issue") &&
		typeof n?.subject?.url === "string" &&
		THREAD_API_RE.test(n.subject.url)
	);
}

/** True when subject.latest_comment_url is a genuine comment/review endpoint. */
function hasGenuineCommentUrl(n) {
	const u = n?.subject?.latest_comment_url;

	return (
		typeof u === "string" &&
		u.startsWith("https://api.github.com/") &&
		u !== n?.subject?.url &&
		COMMENT_URL_RE.test(u)
	);
}

/**
 * True when this is a PullRequest thread whose latest_comment_url does not identify a comment
 * (null, the PR URL itself, or not a comment endpoint), so the real activity must be read from the
 * PR's reviews/comments.
 */
export function needsPullActivity(n) {
	return (
		n?.subject?.type === "PullRequest" &&
		typeof n?.subject?.url === "string" &&
		PULL_API_RE.test(n.subject.url) &&
		!hasGenuineCommentUrl(n)
	);
}

const MAX_PAGES = 5;
const MAX_INLINE = 5;

async function getPage(url, { token, fetchImpl }) {
	const res = await fetchImpl(url, { headers: ghHeaders(token) });
	const path = new URL(url).pathname;

	if (!res.ok) {
		throw new TransientGithubError(`GitHub GET ${path} failed: ${res.status}`, res.status);
	}

	let body;

	try {
		body = await res.json();
	} catch {
		throw new TransientGithubError(`GitHub GET ${path}: unparseable body`);
	}

	if (!Array.isArray(body)) {
		throw new TransientGithubError(`GitHub GET ${path}: non-array body`);
	}

	const link = res.headers?.get?.("link") ?? "";
	const rel = (name) => {
		const m = link.match(new RegExp(`<(https://api\\.github\\.com/[^>]+)>;\\s*rel="${name}"`));

		return m ? m[1] : null;
	};

	return { body, next: rel("next"), last: rel("last") };
}

/**
 * Forward pagination for endpoints filtered server-side by ?since=. Throws
 * IncompletePaginationError rather than silently returning a prefix.
 */
async function getSinceList(url, opts, maxPages) {
	const out = [];
	let next = url;

	for (let page = 0; next; page++) {
		if (page >= maxPages) {
			throw new IncompletePaginationError(
				`more than ${maxPages} pages at ${new URL(url).pathname}`,
			);
		}

		const p = await getPage(next, opts);

		out.push(...p.body);
		next = p.next;
	}

	return out;
}

/**
 * Reviews are returned oldest first with no since/sort parameter, so walk backwards from the LAST
 * page until a page reaches back to `since`. Throws IncompletePaginationError if that takes more
 * than maxPages.
 */
async function getRecentReviews(url, opts, since, maxPages) {
	const first = await getPage(url, opts);

	if (!first.last) {
		return first.body;
	}

	const lastUrl = new URL(first.last);
	const lastPage = Number.parseInt(lastUrl.searchParams.get("page") ?? "", 10);

	if (!Number.isInteger(lastPage) || lastPage < 2) {
		throw new IncompletePaginationError(`unexpected Link rel=last at ${new URL(url).pathname}`);
	}

	const out = [];
	let fetched = 1;

	for (let p = lastPage; p >= 2; p--) {
		if (fetched >= maxPages) {
			throw new IncompletePaginationError(
				`could not reach ${new Date(since).toISOString()} within ${maxPages} pages at ${new URL(url).pathname}`,
			);
		}

		lastUrl.searchParams.set("page", String(p));
		const page = await getPage(lastUrl.href, opts);

		fetched++;
		out.unshift(...page.body);

		const reachesSince = page.body.some((r) => {
			const t = Date.parse(r?.submitted_at ?? "");

			return Number.isFinite(t) && t <= since;
		});

		if (reachesSince) {
			return out;
		}
	}

	return [...first.body, ...out];
}

function ms(ts) {
	const t = Date.parse(ts ?? "");

	return Number.isFinite(t) ? t : null;
}

function login(obj) {
	const l = obj?.user?.login;

	return typeof l === "string" && l.trim() ? l.trim() : null;
}

const sameLogin = (a, b) => a != null && b != null && a.toLowerCase() === b.toLowerCase();

function inlineOf(c) {
	return {
		path: typeof c.path === "string" ? c.path : "?",
		line: Number.isInteger(c.line)
			? c.line
			: Number.isInteger(c.original_line)
				? c.original_line
				: null,
		body: typeof c.body === "string" ? c.body : "",
	};
}

/**
 * Read the PR's reviews, review (inline) comments and conversation comments newer than `since` as a
 * flat list of activity items. Inline comments are folded into their review ONLY when written by
 * the review's own author; any other inline comment (e.g. the viewer replying inside someone's
 * review) is never attributed to that reviewer. Requests are sequential.
 *
 * Throws TransientGithubError / IncompletePaginationError (and the request wrapper's deferral
 * errors); the poller then marks nothing and retries. PENDING (unsubmitted draft) reviews are
 * ignored.
 *
 * @param {object} n Raw notification thread (needsPullActivity(n) must be true)
 * @param {{ token: string; fetchImpl?: typeof fetch; since: number; maxPages?: number }} opts
 * @returns {Promise<
 * 	Array<{
 * 		key: string;
 * 		at: number;
 * 		author: string | null;
 * 		body: string | null;
 * 		htmlUrl: string | null;
 * 		reviewState: string | null;
 * 		inline: Array<{ path: string; line: number | null; body: string }>;
 * 		inlineTotal: number;
 * 	}>
 * >}
 */
export async function fetchPullActivity(
	n,
	{ token, fetchImpl = fetch, since, maxPages = MAX_PAGES },
) {
	const [, owner, repo, segment, num] = n.subject.url.match(THREAD_API_RE);
	const base = `${API}/repos/${owner}/${repo}`;
	const sinceIso = encodeURIComponent(new Date(since).toISOString());
	const opts = { token, fetchImpl };

	// Plain issues have only conversation comments; no reviews to read.
	const isPull = segment === "pulls";
	const reviews = isPull
		? await getRecentReviews(`${base}/pulls/${num}/reviews?per_page=100`, opts, since, maxPages)
		: [];
	const reviewComments = isPull
		? await getSinceList(
				`${base}/pulls/${num}/comments?per_page=100&since=${sinceIso}`,
				opts,
				maxPages,
			)
		: [];
	const issueComments = await getSinceList(
		`${base}/issues/${num}/comments?per_page=100&since=${sinceIso}`,
		opts,
		maxPages,
	);

	const byReview = new Map();

	for (const c of reviewComments) {
		const rid = c?.pull_request_review_id;

		if (rid == null) {
			continue;
		}

		if (!byReview.has(rid)) {
			byReview.set(rid, []);
		}

		byReview.get(rid).push(c);
	}

	const items = [];
	const reviewIds = new Set();

	for (const r of reviews) {
		if (r?.state === "PENDING" || r?.id == null) {
			continue;
		}

		reviewIds.add(r.id);
		const at = ms(r.submitted_at);

		if (at == null || at <= since) {
			continue;
		}

		const author = login(r);
		const own = (byReview.get(r.id) ?? [])
			.filter((c) => sameLogin(login(c), author))
			.toSorted((a, b) => (ms(a.created_at) ?? 0) - (ms(b.created_at) ?? 0));

		items.push({
			key: `review:${r.id}`,
			apiUrl: `${base}/pulls/${num}/reviews/${r.id}`,
			// Pre-fix state may know this review only by one of its inline comments.
			legacyUrls: [
				`${base}/pulls/${num}/reviews/${r.id}`,
				...own.map((c) => `${base}/pulls/comments/${c.id}`),
			],
			at,
			author,
			body: typeof r.body === "string" ? r.body : null,
			htmlUrl: typeof r.html_url === "string" ? r.html_url : null,
			reviewState: typeof r.state === "string" ? r.state : null,
			inline: own.slice(0, MAX_INLINE).map(inlineOf),
			inlineTotal: own.length,
		});
	}

	// Review comments not covered by a listed review, or written by someone
	// other than that review's author: each is its own item under its own author.
	const reviewAuthor = new Map(reviews.map((r) => [r?.id, login(r)]));

	for (const c of reviewComments) {
		const rid = c?.pull_request_review_id;

		if (rid != null && reviewIds.has(rid) && sameLogin(login(c), reviewAuthor.get(rid))) {
			continue;
		}

		const at = ms(c?.created_at);

		if (at == null || at <= since || c?.id == null) {
			continue;
		}

		items.push({
			key: `review-comment:${c.id}`,
			apiUrl: `${base}/pulls/comments/${c.id}`,
			legacyUrls: [`${base}/pulls/comments/${c.id}`],
			at,
			author: login(c),
			body: null,
			htmlUrl: typeof c.html_url === "string" ? c.html_url : null,
			reviewState: null,
			inline: [inlineOf(c)],
			inlineTotal: 1,
		});
	}

	for (const c of issueComments) {
		const at = ms(c?.created_at);

		if (at == null || at <= since || c?.id == null) {
			continue;
		}

		items.push({
			key: `issue-comment:${c.id}`,
			apiUrl: `${base}/issues/comments/${c.id}`,
			legacyUrls: [`${base}/issues/comments/${c.id}`],
			at,
			author: login(c),
			body: typeof c.body === "string" ? c.body : null,
			htmlUrl: typeof c.html_url === "string" ? c.html_url : null,
			reviewState: null,
			inline: [],
			inlineTotal: 0,
		});
	}

	return items;
}

/**
 * Decide what (if anything) to relay, based on the ACTUAL latest activity. Items at or before
 * `cutoff` are not relayed (catch-up cap) but reported.
 *
 * - Newest item by the viewer -> {kind: "viewer", others}
 * - Newest item by someone else -> {kind: "pick", others}
 * - Newest item with no known author -> {kind: "unknown"} (fail closed)
 * - Nothing after cutoff -> {kind: "none"} `others` is every live item by other people, oldest first.
 *   All of them are relayed: several can land within one poll tick, and the viewer's own items are
 *   never relayed.
 *
 * @returns {{ kind: string; item?: object; capped: object[]; newestAt: number | null }}
 */
export function selectActivity(items, { viewerLogin, cutoff }) {
	let newestAt = null;

	for (const it of items) {
		if (newestAt == null || it.at > newestAt) {
			newestAt = it.at;
		}
	}

	const capped = items.filter(
		(it) => it.at <= cutoff && it.author && !sameLogin(it.author, viewerLogin),
	);
	const live = items.filter((it) => it.at > cutoff);

	if (live.length === 0) {
		return { kind: "none", capped, newestAt };
	}

	const newest = live.reduce((a, b) => (b.at > a.at ? b : a));

	if (!newest.author) {
		return { kind: "unknown", capped, newestAt };
	}

	const others = live
		.filter((it) => it.author && !sameLogin(it.author, viewerLogin))
		.toSorted((a, b) => a.at - b.at);

	return {
		kind: sameLogin(newest.author, viewerLogin) ? "viewer" : "pick",
		others,
		capped,
		newestAt,
	};
}
