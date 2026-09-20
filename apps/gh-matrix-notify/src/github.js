// GitHub REST client: notifications list + best-effort enrichment.
// Read-only: we never mark notifications read or mutate anything on GitHub.

const API = "https://api.github.com";

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "gh-matrix-notify (petalcat lab, task-432)",
  };
}

/**
 * List unread notifications for the authenticated user.
 * @param {{token: string, fetchImpl?: typeof fetch, page?: number}} opts
 * @returns {Promise<Array<object>>} raw notification threads
 */
export async function listNotifications({ token, fetchImpl = fetch }) {
  const res = await fetchImpl(`${API}/notifications?all=false&per_page=50`, {
    headers: ghHeaders(token),
  });
  if (res.status === 304) return [];
  if (!res.ok) {
    throw new Error(`GitHub /notifications failed: ${res.status}`);
  }
  const body = await res.json();
  if (!Array.isArray(body)) throw new Error("GitHub /notifications: non-array body");
  return body;
}

/** Resolve the authenticated GitHub user's login. */
export async function getViewerLogin({ token, fetchImpl = fetch }) {
  const res = await fetchImpl(`${API}/user`, { headers: ghHeaders(token) });
  if (!res.ok) throw new Error(`GitHub /user failed: ${res.status}`);
  const body = await res.json();
  if (typeof body?.login !== "string" || !body.login.trim()) {
    throw new Error("GitHub /user: missing login");
  }
  return body.login.trim();
}

/**
 * Convert a GitHub API subject URL to the human web URL.
 * https://api.github.com/repos/o/r/pulls/42  -> https://github.com/o/r/pull/42
 * https://api.github.com/repos/o/r/issues/7  -> https://github.com/o/r/issues/7
 * Returns "" when the shape is unrecognized.
 */
export function apiToHtmlUrl(apiUrl) {
  if (typeof apiUrl !== "string") return "";
  const m = apiUrl.match(
    /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/(pulls|issues|releases|commits)\/(.+)$/
  );
  if (!m) return "";
  const [, owner, repo, kind, rest] = m;
  const webKind = kind === "pulls" ? "pull" : kind === "releases" ? "releases/tag" : kind === "commits" ? "commit" : "issues";
  return `https://github.com/${owner}/${repo}/${webKind}/${rest}`;
}

/**
 * A genuine comment/review endpoint. GitHub comment API URLs always carry a
 * numeric id under /comments/ or /reviews/ — e.g.
 *   .../repos/o/r/issues/comments/12345    (issue + PR conversation comments)
 *   .../repos/o/r/pulls/comments/12345     (PR review/diff comments)
 *   .../repos/o/r/commits/<sha>/comments/… (commit comments)
 *   .../repos/o/r/pulls/12/reviews/12345   (PR reviews)
 * A bare subject URL (.../pulls/350, .../issues/7) does NOT — and that is
 * precisely what GitHub puts in subject.latest_comment_url when a thread has
 * no comment, so it must never be mistaken for one.
 */
const COMMENT_URL_RE = /\/(?:comments|reviews)\/\d+(?:$|[?#])/;

/**
 * Best-effort enrichment: fetch the latest *comment/review* to get its author
 * login, a body excerpt, and the exact html_url.
 *
 * Fail-closed contract: we only follow subject.latest_comment_url when it is a
 * genuine comment/review endpoint. When a notification has no new comment,
 * GitHub sets latest_comment_url equal to the subject's own PR/issue URL (or
 * leaves it null). Fetching that would surface the PR/issue *body* and its
 * *author* as though someone had just commented — which is exactly the false
 * "new comment by <author>" post this guard exists to prevent. In that case we
 * return nulls so the poller's actor filter drops the notification.
 * Failures also degrade to nulls; the poller fails closed when the actor is
 * unknown.
 * @param {object} n raw notification thread
 * @param {{token: string, fetchImpl?: typeof fetch}} opts
 * @returns {Promise<{author: string|null, body: string|null, htmlUrl: string|null}>}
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
  try {
    const res = await fetchImpl(detailUrl, { headers: ghHeaders(token) });
    if (!res.ok) return NONE;
    const d = await res.json();
    return {
      author: d?.user?.login ?? d?.author?.login ?? null,
      body: typeof d?.body === "string" ? d.body : null,
      htmlUrl: typeof d?.html_url === "string" ? d.html_url : null,
    };
  } catch {
    return NONE;
  }
}
