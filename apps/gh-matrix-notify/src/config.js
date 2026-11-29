// Configuration. All secrets come from files or env — never hardcoded.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseHomeserver, ROOM_ID_RE } from "./matrix.js";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function readSecretFile(path) {
  return readFileSync(path, "utf8").trim();
}

/**
 * Build runtime config from an env object (process.env in production).
 * GitHub token:  GH_TOKEN or GH_TOKEN_FILE (required).
 * Viewer login:  resolved authoritatively through GET /user once per run.
 * Matrix:        MATRIX_HOMESERVER, MATRIX_TOKEN or MATRIX_TOKEN_FILE, and
 *                MATRIX_ROOM_IDS (comma-separated !room:server ids). Messages
 *                are posted as whichever account the token belongs to.
 * @param {Record<string, string|undefined>} env
 * @param {{requireMatrix?: boolean}} [opts] requireMatrix=false for --dry-run.
 */
export function loadConfig(env, { requireMatrix = true } = {}) {
  let githubToken = env.GH_TOKEN || null;
  if (!githubToken && env.GH_TOKEN_FILE) githubToken = readSecretFile(env.GH_TOKEN_FILE);
  if (!githubToken) throw new Error("no GitHub token: set GH_TOKEN_FILE (preferred) or GH_TOKEN");

  let matrixToken = env.MATRIX_TOKEN || null;
  if (!matrixToken && env.MATRIX_TOKEN_FILE) {
    matrixToken = readSecretFile(env.MATRIX_TOKEN_FILE);
  }
  const matrixHomeserver = env.MATRIX_HOMESERVER ? parseHomeserver(env.MATRIX_HOMESERVER) : null;
  if (env.MATRIX_HOMESERVER && !matrixHomeserver)
    throw new Error("MATRIX_HOMESERVER must be an https:// URL with a host");
  const matrixRoomIds = (env.MATRIX_ROOM_IDS || "")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  if (requireMatrix) {
    if (!matrixHomeserver)
      throw new Error("MATRIX_HOMESERVER must be set to an https:// URL with a host");
    if (!matrixToken)
      throw new Error(
        "no Matrix token: set MATRIX_TOKEN_FILE (preferred) or MATRIX_TOKEN"
      );
    if (!matrixRoomIds.length)
      throw new Error("MATRIX_ROOM_IDS must list at least one !room:server id");
  }
  // Validate room shapes whenever given, even in dry-run, so a typo fails at
  // startup instead of on the first event.
  for (const r of matrixRoomIds) {
    if (!ROOM_ID_RE.test(r)) throw new Error(`MATRIX_ROOM_IDS: not a !room:server id: ${r}`);
  }

  return {
    githubToken,
    matrixHomeserver,
    matrixToken,
    matrixRoomIds,
    stateFile: env.STATE_FILE || join(PROJECT_ROOT, "state", "seen.json"),
    pollIntervalSec: clampInt(env.POLL_INTERVAL_SEC, 60, 3600, 120),
    maxPerPoll: clampInt(env.MAX_PER_POLL, 1, 50, 10),
    // Strict cap on GitHub requests per cycle, enrichment included.
    maxRequestsPerPoll: clampInt(env.MAX_REQUESTS_PER_POLL, 5, 1000, 60),
    // First-sight PR activity older than this is held back (logged + audited).
    catchupHours: clampInt(env.PR_CATCHUP_HOURS, 1, 24 * 90, 24),
    // Comma-separated GitHub notification "reason" filter; empty = all reasons.
    reasons: (env.NOTIFY_REASONS || "")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean),
    // Merged/closed notices whose actor is listed here are not posted (but are
    // marked seen). Logins are compared case-insensitively. Set empty to disable.
    skipMergedBy: (env.SKIP_MERGED_BY ?? DEFAULT_SKIP_MERGED_BY.join(","))
      .split(",")
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean),
  };
}

export const DEFAULT_SKIP_MERGED_BY = ["renovate[bot]", "dependabot[bot]"];

function clampInt(raw, min, max, dflt) {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}
