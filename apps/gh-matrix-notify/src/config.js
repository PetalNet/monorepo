// Configuration. All secrets come from files or env — never hardcoded.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function readSecretFile(path) {
  return readFileSync(path, "utf8").trim();
}

/**
 * Build runtime config from an env object (process.env in production).
 * GitHub token:  GH_TOKEN or GH_TOKEN_FILE (default: lab shared PAT path).
 * Viewer login:  resolved authoritatively through GET /user once per run.
 * Matrix:        MATRIX_TOKEN or MATRIX_TOKEN_FILE, MATRIX_ROOM_ID,
 *                MATRIX_HOMESERVER (default https://matrix.example.org).
 * @param {Record<string, string|undefined>} env
 * @param {{requireMatrix?: boolean}} [opts] requireMatrix=false for --dry-run.
 */
export function loadConfig(env, { requireMatrix = true } = {}) {
  const ghTokenFile =
    env.GH_TOKEN_FILE || "/etc/gh-matrix-notify/github-pat";
  const githubToken = env.GH_TOKEN || readSecretFile(ghTokenFile);
  if (!githubToken) throw new Error("empty GitHub token");

  let matrixToken = env.MATRIX_TOKEN || null;
  if (!matrixToken && env.MATRIX_TOKEN_FILE) {
    matrixToken = readSecretFile(env.MATRIX_TOKEN_FILE);
  }
  const matrixRoomId = env.MATRIX_ROOM_ID || null;
  if (requireMatrix) {
    if (!matrixToken)
      throw new Error(
        "no Matrix token: set MATRIX_TOKEN_FILE (preferred) or MATRIX_TOKEN"
      );
    if (!matrixRoomId || !matrixRoomId.startsWith("!"))
      throw new Error("MATRIX_ROOM_ID must be set to a !room:server id");
  }

  return {
    githubToken,
    matrixHomeserver: (env.MATRIX_HOMESERVER || "https://matrix.example.org").replace(/\/+$/, ""),
    matrixToken,
    matrixRoomId,
    stateFile: env.STATE_FILE || join(PROJECT_ROOT, "state", "seen.json"),
    pollIntervalSec: clampInt(env.POLL_INTERVAL_SEC, 60, 3600, 120),
    maxPerPoll: clampInt(env.MAX_PER_POLL, 1, 50, 10),
    // Comma-separated GitHub notification "reason" filter; empty = all reasons.
    reasons: (env.NOTIFY_REASONS || "")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean),
  };
}

function clampInt(raw, min, max, dflt) {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}
