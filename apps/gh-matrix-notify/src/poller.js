// Orchestration: fetch -> filter -> dedupe -> enrich -> classify -> send -> persist.
// GitHub side is strictly read-only; Matrix side only ever posts m.text.
import {
  getViewerLogin,
  listNotifications,
  enrich,
  fetchSubjectTransition,
  needsPullActivity,
  fetchPullActivity,
  selectActivity,
} from "./github.js";
import { formatNotification } from "./format.js";
import { SeenStore } from "./dedupe.js";
import { makeGithubFetch, HttpCache, isDeferral } from "./http.js";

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

// When a PR thread has no activity watermark yet (first time we see it, or the
// watermark was pruned), only consider review activity this close to the
// thread's updated_at. GitHub bumps updated_at within seconds of the activity
// that caused the notification, so this catches the triggering review without
// replaying a PR's whole history.
export const PR_LOOKBACK_MS = 15 * 60 * 1000;
// ...and by default never relay first-sight activity older than this. Unread
// threads can sit in the notifications list for months. Suppressed items are
// logged and get an audit marker (see handlePullActivity); raise
// PR_CATCHUP_HOURS to recover after a long outage.
export const DEFAULT_CATCHUP_HOURS = 24;
// Strict cap on GitHub requests per poll cycle (all calls, incl. enrichment).
export const DEFAULT_MAX_REQUESTS_PER_POLL = 60;

/**
 * One poll cycle.
 * @param {object} config from loadConfig()
 * @param {{sender?: {roomIds: string[],
 *                    sendText(t: string, roomId: string, txnKey: string): Promise<string>},
 *          fetchImpl?: typeof fetch,
 *          log?: (msg: string) => void, dryRun?: boolean,
 *          now?: () => number, sleep?: (ms: number) => Promise<void>}} deps
 * @returns {Promise<{fetched: number, sent: number, skippedSeen: number,
 *                    skippedReason: number, skippedActor: number,
 *                    skippedNoContent: number, skippedCapped: number,
 *                    errors: number, requests: number, deferred: string|null}>}
 */
export async function runOnce(config, deps = {}) {
  const {
    sender,
    fetchImpl = fetch,
    log = () => {},
    dryRun = false,
    now = Date.now,
    sleep,
  } = deps;
  const store = new SeenStore(config.stateFile);
  const stats = {
    fetched: 0,
    sent: 0,
    skippedSeen: 0,
    skippedReason: 0,
    skippedActor: 0,
    skippedNoContent: 0,
    skippedCapped: 0,
    errors: 0,
    requests: 0,
    deferred: null,
  };

  // Every GitHub request this cycle goes through one budgeted, rate-aware,
  // conditional-request wrapper.
  const gh = makeGithubFetch(fetchImpl, {
    budget: config.maxRequestsPerPoll ?? DEFAULT_MAX_REQUESTS_PER_POLL,
    cache: new HttpCache(`${config.stateFile}.http.json`),
    now,
    log,
    ...(sleep ? { sleep } : {}),
  });
  const catchupMs = (config.catchupHours ?? DEFAULT_CATCHUP_HOURS) * 60 * 60 * 1000;

  const defer = (err) => {
    stats.deferred = err.message;
    log(`cycle deferred: ${err.message}`);
  };

  let viewerLogin;
  let notifications;
  try {
    viewerLogin = await getViewerLogin({ token: config.githubToken, fetchImpl: gh });
    notifications = await listNotifications({ token: config.githubToken, fetchImpl: gh });
  } catch (err) {
    if (!isDeferral(err)) throw err;
    defer(err);
    stats.requests = gh.used();
    return stats;
  }
  const normalizedViewerLogin = viewerLogin.toLowerCase();
  stats.fetched = notifications.length;

  // Oldest first so the room reads chronologically.
  notifications.sort((a, b) =>
    String(a?.updated_at ?? "").localeCompare(String(b?.updated_at ?? ""))
  );

  // Deliver one message to every configured room. Each room's delivery is
  // recorded under its own key, so a partial failure retries only the rooms
  // that failed (next cycle) and never re-posts to the rooms that succeeded.
  // The room key is also the Matrix transaction key, so a retry after an
  // ambiguous send (accepted, but the response was lost) is deduplicated by
  // the homeserver. Throws if any room failed, so the caller does not mark
  // the item done.
  const deliver = async (text, key) => {
    if (dryRun) {
      log(`DRY RUN, would send:\n${text}`);
      return;
    }
    let failure = null;
    for (const roomId of sender.roomIds) {
      const roomKey = SeenStore.roomKey(key, roomId);
      if (store.has(roomKey)) continue;
      try {
        await sender.sendText(text, roomId, roomKey);
        store.add(roomKey);
        store.save();
      } catch (err) {
        failure ??= err;
        log(`delivery to a room failed: ${err?.message ?? err}`);
      }
    }
    if (failure) throw failure;
  };

  let delivered = 0;
  for (const n of notifications) {
    let finishState = () => {};
    // State events precede reason filters and comment dedupe: GitHub can keep
    // both "mention" and the same latest_comment_url when a PR is merged.
    if (n?.subject?.type === "PullRequest" || n?.subject?.type === "Issue") {
      const stateGate = `${SeenStore.updatedKey(n)}:state`;
      const stateWatermark = `${n?.id ?? "?"}:state-watermark`;
      if (!store.has(stateGate)) {
        if (delivered >= config.maxPerPoll) break;
        try {
          const updatedAt = Date.parse(n?.updated_at ?? "");
          const lastRead = Date.parse(n?.last_read_at ?? "");
          const previous = store.get(stateWatermark);
          const fallback = Math.max(
            (Number.isFinite(updatedAt) ? updatedAt : now()) - PR_LOOKBACK_MS,
            now() - catchupMs,
          );
          const since = Math.max(
            Number.isFinite(lastRead) ? lastRead : -Infinity,
            previous ?? (Number.isFinite(lastRead) ? lastRead : fallback),
          );
          const transition = await fetchSubjectTransition(n, {
            token: config.githubToken, fetchImpl: gh, since,
          });
          if (transition) {
            const key = `subject:${n.subject.url}:${transition.action}:${transition.at}`;
            if (!store.has(key)) {
              await deliver(formatNotification(n, transition), key);
              store.add(key);
              stats.sent++;
              delivered++;
            } else {
              stats.skippedSeen++;
            }
            // Consume this update so a restart cannot turn the same merge
            // back into a mention. Future comment updates keep their old path.
            store.add(SeenStore.updatedKey(n));
            store.add(SeenStore.key(n));
            store.add(`${stateGate}:delivered`);
            store.add(SeenStore.watermarkKey(n), transition.at);
          }
          finishState = () => {
            store.add(stateGate);
            if (Number.isFinite(updatedAt)) store.add(stateWatermark, Math.max(previous ?? -Infinity, updatedAt));
            store.save();
          };
          if (transition) {
            finishState();
            continue;
          }
        } catch (err) {
          if (isDeferral(err)) {
            defer(err);
            break;
          }
          stats.errors++;
          log(`error reading subject state for thread ${n?.id ?? "?"}: ${err?.message ?? err}`);
          continue;
        }
      } else if (store.has(`${stateGate}:delivered`)) {
        stats.skippedSeen++;
        continue;
      }
    }
    if (
      n?.reason === "ci_activity" ||
      n?.reason === "state_change" ||
      (config.reasons.length && !config.reasons.includes(n?.reason))
    ) {
      stats.skippedReason++;
      finishState();
      continue;
    }
    if (needsPullActivity(n)) {
      // PR thread whose latest_comment_url is null / the PR itself: the real
      // review activity has to be read from the PR. Gate on updated_at so an
      // unchanged thread costs no API calls on every poll.
      const gate = SeenStore.updatedKey(n);
      if (store.has(gate)) {
        stats.skippedSeen++;
        finishState();
        continue;
      }
      if (delivered >= config.maxPerPoll) break;
      try {
        const sent = await handlePullActivity(n, {
          config, store, stats, fetchImpl: gh, viewerLogin, deliver, gate,
          now: now(), catchupMs, log,
        });
        if (sent) delivered++;
        finishState();
      } catch (err) {
        if (isDeferral(err)) {
          defer(err);
          break;
        }
        // Fail closed: nothing posted, nothing marked, retried next cycle.
        stats.errors++;
        log(`error handling PR activity for thread ${n?.id ?? "?"}: ${err?.message ?? err}`);
      }
      continue;
    }

    const key = SeenStore.key(n);
    if (store.has(key)) {
      stats.skippedSeen++;
      finishState();
      continue;
    }
    if (delivered >= config.maxPerPoll) break; // stay light; catch up next cycle

    try {
      // enrich() resolves a commenter ONLY from a genuine comment/review
      // endpoint and returns nulls only for a positively identified
      // no-comment case; transient failures throw (caught below, not marked).
      const detail = await enrich(n, { token: config.githubToken, fetchImpl: gh });
      const commenter = detail.author ? detail.author.toLowerCase() : null;

      // Actor filter: never notify about the viewer's OWN comment/review.
      if (commenter && commenter === normalizedViewerLogin) {
        stats.skippedActor++;
        store.add(key);
        store.save();
        finishState();
        continue;
      }

      // Fail closed on the fake-comment case: no genuine comment by another
      // person AND the reason is not actionable-on-its-own. review_requested /
      // mention / team_mention / assign fall through and surface by reason.
      if (!commenter && !SURFACE_WITHOUT_COMMENT.has(n?.reason)) {
        stats.skippedNoContent++;
        store.add(key);
        store.save();
        finishState();
        continue;
      }

      await deliver(formatNotification(n, detail), key);
      store.add(key);
      delivered++;
      stats.sent++;
      // Persist after each successful send: a crash mid-batch never re-sends.
      store.save();
      finishState();
    } catch (err) {
      if (isDeferral(err)) {
        defer(err);
        break;
      }
      stats.errors++;
      log(`error delivering ${key}: ${err?.message ?? err}`);
    }
  }
  store.save();
  stats.requests = gh.used();
  return stats;
}

/**
 * PR thread with no usable latest_comment_url: read the PR's activity since the
 * thread's watermark, decide on the ACTUAL latest activity (viewer -> suppress),
 * dedupe on the chosen item and notify with the review state + excerpt.
 * Returns true when sent. Throws on GitHub failure or incomplete pagination
 * (caller fails closed: nothing marked, retried next cycle).
 */
async function handlePullActivity(n, { config, store, stats, fetchImpl, viewerLogin, deliver, gate, now, catchupMs, log }) {
  const id = n?.id ?? "?";
  const wmKey = SeenStore.watermarkKey(n);
  const updatedAt = Date.parse(n?.updated_at ?? "");
  const watermark = store.get(wmKey);
  // since: what we fetch. cutoff: what we may relay. They differ only on first
  // sight of a thread, where the catch-up cap applies.
  const since = watermark ?? (Number.isFinite(updatedAt) ? updatedAt : now) - PR_LOOKBACK_MS;
  const cutoff = watermark ?? Math.max(since, now - catchupMs);

  const items = await fetchPullActivity(n, { token: config.githubToken, fetchImpl, since });
  const sel = selectActivity(items, { viewerLogin, cutoff });

  if (sel.capped.length) {
    // Never silent: say what the catch-up cap held back, and leave a distinct
    // audit marker per item (not the normal no-content/seen keys).
    log(
      `WARNING catch-up cap suppressed ${sel.capped.length} item(s) on thread ${id} ` +
        `(updated_at=${n?.updated_at}, cutoff=${new Date(cutoff).toISOString()}, ` +
        `reason=first sight older than ${catchupMs / 3600000}h; raise PR_CATCHUP_HOURS ` +
        `and delete key ${gate} to recover): ${sel.capped.map((c) => c.key).join(", ")}`
    );
    for (const c of sel.capped) store.add(SeenStore.cappedKey(n, c.key), now);
    stats.skippedCapped++;
  }

  const finish = () => {
    store.add(gate);
    if (sel.newestAt != null && (watermark == null || sel.newestAt > watermark)) {
      store.add(wmKey, sel.newestAt);
    }
    store.save();
  };

  if (sel.kind === "pick") {
    const itemKey = SeenStore.itemKey(n, sel.item.key);
    if (store.has(itemKey)) {
      stats.skippedSeen++;
      finish();
      return false;
    }
    await deliver(formatNotification(n, sel.item), itemKey);
    store.add(itemKey);
    stats.sent++;
    // Persist right after the send: a crash never re-sends this item.
    finish();
    return true;
  }
  if (sel.kind === "viewer") {
    // The latest activity is the viewer's own: suppress, and do NOT surface an
    // older review in its place.
    stats.skippedActor++;
    finish();
    return false;
  }
  if (sel.kind === "none" && SURFACE_WITHOUT_COMMENT.has(n?.reason)) {
    // review_requested / mention / ... with no comment: surface by reason, as
    // before, deduped on the legacy thread key.
    const key = SeenStore.key(n);
    if (store.has(key)) {
      stats.skippedSeen++;
      finish();
      return false;
    }
    await deliver(formatNotification(n, {}), key);
    store.add(key);
    stats.sent++;
    finish();
    return true;
  }
  // "none" (positively no activity in the window) or "unknown" (newest item has
  // no resolvable author: fail closed).
  if (!(sel.kind === "none" && sel.capped.length)) stats.skippedNoContent++;
  finish();
  return false;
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
          `capped=${stats.skippedCapped} errors=${stats.errors} requests=${stats.requests}` +
          (stats.deferred ? ` deferred="${stats.deferred}"` : "")
      );
    } catch (err) {
      log(`poll cycle failed: ${err?.message ?? err}`);
    }
    await new Promise((r) => setTimeout(r, config.pollIntervalSec * 1000));
  }
}
