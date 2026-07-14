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
 * Best-effort enrichment: fetch the latest comment (or the subject itself)
 * to get author login, a body excerpt, and the exact html_url.
 * Failures degrade to nulls; the poller fails closed when the actor is unknown.
 * @param {object} n raw notification thread
 * @param {{token: string, fetchImpl?: typeof fetch}} opts
 * @returns {Promise<{author: string|null, body: string|null, htmlUrl: string|null}>}
 */
export async function enrich(n, { token, fetchImpl = fetch }) {
  const detailUrl = n?.subject?.latest_comment_url || n?.subject?.url;
  if (!detailUrl || !detailUrl.startsWith("https://api.github.com/")) {
    return { author: null, body: null, htmlUrl: null };
  }
  try {
    const res = await fetchImpl(detailUrl, { headers: ghHeaders(token) });
    if (!res.ok) return { author: null, body: null, htmlUrl: null };
    const d = await res.json();
    return {
      author: d?.user?.login ?? d?.author?.login ?? null,
      body: typeof d?.body === "string" ? d.body : null,
      htmlUrl: typeof d?.html_url === "string" ? d.html_url : null,
    };
  } catch {
    return { author: null, body: null, htmlUrl: null };
  }
}
