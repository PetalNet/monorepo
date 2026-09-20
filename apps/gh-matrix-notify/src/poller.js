// Orchestration: fetch -> filter -> dedupe -> enrich -> classify -> send -> persist.
// GitHub side is strictly read-only; Matrix side only ever posts m.text.
import { getViewerLogin, listNotifications, enrich } from "./github.js";
import { formatNotification } from "./format.js";
import { SeenStore } from "./dedupe.js";

// Reasons that are actionable on their own and carry no comment: they surface
// by their own framing (review requested / mentioned / assigned / team
// mentioned) with NO author and NO body — never as a fake "comment by X".
// A genuine comment/review by another person (enrich found a commenter) is
// always posted as a comment regardless of reason; these only govern the
// no-comment case.
const SURFACE_WITHOUT_COMMENT = new Set([
  "review_requested",
  "mention",
  "team_mention",
  "assign",
]);

/**
 * One poll cycle.
 * @param {object} config from loadConfig()
 * @param {{sender?: {sendText(t: string): Promise<string>},
 *          shawnSender?: {sendText(t: string): Promise<void>},
 *          fetchImpl?: typeof fetch,
 *          log?: (msg: string) => void, dryRun?: boolean}} deps
 * @returns {Promise<{fetched: number, sent: number, skippedSeen: number,
 *                    skippedReason: number, skippedActor: number,
 *                    skippedNoContent: number, errors: number}>}
 */
export async function runOnce(config, deps = {}) {
  const {
    sender,
    shawnSender = null,
    fetchImpl = fetch,
    log = () => {},
    dryRun = false,
  } = deps;
  const store = new SeenStore(config.stateFile);
  const stats = {
    fetched: 0,
    sent: 0,
    skippedSeen: 0,
    skippedReason: 0,
    skippedActor: 0,
    skippedNoContent: 0,
    errors: 0,
  };

  const viewerLogin = await getViewerLogin({
    token: config.githubToken,
    fetchImpl,
  });
  const normalizedViewerLogin = viewerLogin.toLowerCase();

  const notifications = await listNotifications({
    token: config.githubToken,
    fetchImpl,
  });
  stats.fetched = notifications.length;

  // Oldest first so the room reads chronologically.
  notifications.sort((a, b) =>
    String(a?.updated_at ?? "").localeCompare(String(b?.updated_at ?? ""))
  );

  let delivered = 0;
  for (const n of notifications) {
    if (
      n?.reason === "ci_activity" ||
      n?.reason === "state_change" ||
      (config.reasons.length && !config.reasons.includes(n?.reason))
    ) {
      stats.skippedReason++;
      continue;
    }
    const key = SeenStore.key(n);
    if (store.has(key)) {
      stats.skippedSeen++;
      continue;
    }
    if (delivered >= config.maxPerPoll) break; // stay light; catch up next cycle

    try {
      // enrich() resolves a commenter ONLY from a genuine comment/review
      // endpoint; a comment-less thread (latest_comment_url == the PR/issue
      // URL) yields a null author here — never the PR author + body.
      const detail = await enrich(n, { token: config.githubToken, fetchImpl });
      const commenter = detail.author ? detail.author.toLowerCase() : null;

      // Actor filter: never notify about the viewer's OWN comment/review.
      if (commenter && commenter === normalizedViewerLogin) {
        stats.skippedActor++;
        store.add(key);
        store.save();
        continue;
      }

      // Fail closed on the fake-comment case: no genuine comment by another
      // person AND the reason is not actionable-on-its-own. This is what stops
      // a comment-less "comment"/"author" notification (GitHub set
      // latest_comment_url to the PR/issue URL) from being posted as a false
      // "new comment by <author>" carrying the PR body. review_requested /
      // mention / team_mention / assign fall through and surface by reason.
      if (!commenter && !SURFACE_WITHOUT_COMMENT.has(n?.reason)) {
        stats.skippedNoContent++;
        store.add(key);
        store.save();
        continue;
      }

      const text = formatNotification(n, detail);
      if (dryRun) {
        log(`DRY RUN, would send:\n${text}`);
      } else {
        await sender.sendText(text);
        // Also fan the SAME text out to the System room via @shawn so Janet
        // (who does not read !hms, and would not be pinged by her own post)
        // actually gets notified. Fail-soft: shawnSender.sendText never rejects.
        if (shawnSender) await shawnSender.sendText(text);
      }
      store.add(key);
      delivered++;
      stats.sent++;
      // Persist after each successful send: a crash mid-batch never re-sends.
      store.save();
    } catch (err) {
      stats.errors++;
      log(`error delivering ${key}: ${err?.message ?? err}`);
    }
  }
  store.save();
  return stats;
}

/** Continuous loop with a fixed interval. */
export async function runLoop(config, deps = {}) {
  const log = deps.log ?? (() => {});
  for (;;) {
    try {
      const stats = await runOnce(config, deps);
      log(
        `poll: fetched=${stats.fetched} sent=${stats.sent} ` +
          `seen=${stats.skippedSeen} filtered=${stats.skippedReason} ` +
          `actor_filtered=${stats.skippedActor} no_content=${stats.skippedNoContent} ` +
          `errors=${stats.errors}`
      );
    } catch (err) {
      log(`poll cycle failed: ${err?.message ?? err}`);
    }
    await new Promise((r) => setTimeout(r, config.pollIntervalSec * 1000));
  }
}
