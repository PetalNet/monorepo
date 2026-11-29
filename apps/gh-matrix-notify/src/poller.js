// Orchestration: fetch -> filter -> dedupe -> enrich -> classify -> send -> persist.
// GitHub side is read-only except marking delivered threads read; Matrix side only ever posts m.text.
import {
  getViewerLogin,
  listNotifications,
  enrich,
  fetchSubjectTransition,
  needsPullActivity,
  hasListableActivity,
  markThreadRead,
  fetchPullActivity,
  selectActivity,
} from "./github.js";
import { formatNotification } from "./format.js";
import { SeenStore } from "./dedupe.js";
import { DEFAULT_SKIP_MERGED_BY } from "./config.js";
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
 *                    skippedNoContent: number, skippedCapped: number, skippedBotState: number,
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
    skippedBotState: 0,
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

  const skipMergedBy = config.skipMergedBy ?? DEFAULT_SKIP_MERGED_BY;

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

  // Best effort and never fatal: the delivery is already recorded. Marking read
  // is what makes last_read_at a watermark for later cycles.
  const markRead = async (n) => {
    if (dryRun) return;
    try {
      const outcome = await markThreadRead(n, { token: config.githubToken, fetchImpl: gh });
      if (outcome === "changed") log(`thread ${n?.id ?? "?"} changed since listing; left unread`);
    } catch (err) {
      log(`mark-read failed for thread ${n?.id ?? "?"}: ${err?.message ?? err}`);
    }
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
              if (skipMergedBy.includes(String(transition.actor).toLowerCase())) {
                stats.skippedBotState++;
              } else {
                await deliver(formatNotification(n, transition), key);
                stats.sent++;
                delivered++;
              }
              store.add(key);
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
            await markRead(n);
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
        const { sent, done } = await handlePullActivity(n, {
          config, store, stats, fetchImpl: gh, viewerLogin, deliver, gate,
          now: now(), catchupMs, log, floor: Date.parse(n?.last_read_at ?? ""),
        });
        delivered += sent;
        finishState();
        if (done) await markRead(n);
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
        // The thread's latest comment is the viewer's, but someone else may
        // have commented between the last delivery and it. Relay those.
        let sent = 0;
        let done = false;
        const actorBefore = stats.skippedActor;
        if (hasListableActivity(n)) {
          ({ sent, done } = await handlePullActivity(n, {
            config, store, stats, fetchImpl: gh, viewerLogin, deliver,
            gate: SeenStore.updatedKey(n), now: now(), catchupMs, log,
            floor: Date.parse(n?.last_read_at ?? ""), viewerLatest: true,
            budget: config.maxPerPoll - delivered,
          }));
        }
        if (!sent && stats.skippedActor === actorBefore) stats.skippedActor++;
        delivered += sent;
        // Mark the thread done only when every item was handled (the gate is
        // set by finish()); a per-poll-cap stop retries next cycle.
        const complete = !hasListableActivity(n) || store.has(SeenStore.updatedKey(n));
        if (complete) store.add(key);
        store.save();
        finishState();
        if (done) await markRead(n);
        continue;
      }

      // latest_comment_url names only the newest comment, but several can land
      // in one poll tick. Relay the earlier ones first so none is lost.
      if (commenter && hasListableActivity(n)) {
        const limit = config.maxPerPoll - delivered - 1;
        const sentBefore = stats.sent;
        let more;
        try {
          ({ more } = await deliverEarlierSiblings(n, {
            config, store, stats, fetchImpl: gh, viewerLogin, deliver, now: now(), catchupMs, limit, log,
          }));
        } finally {
          delivered += stats.sent - sentBefore; // counts sends made before a throw too
        }
        if (more) continue; // over the per-poll cap: the latest goes out next cycle too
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
      await markRead(n);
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
 * PR/issue thread whose latest_comment_url is unusable or the viewer's: read the
 * thread's activity since its watermark, relay other people's, never the viewer's,
 * dedupe on the chosen item and notify with the review state + excerpt.
 * viewerLatest: the caller already knows the newest comment is the viewer's, so
 * an empty listing means "suppress", never "surface by reason".
 * Returns true when sent. Throws on GitHub failure or incomplete pagination
 * (caller fails closed: nothing marked, retried next cycle).
 */
async function handlePullActivity(n, { config, store, stats, fetchImpl, viewerLogin, deliver, gate, now, catchupMs, log, floor, viewerLatest = false, budget = Infinity }) {
  const id = n?.id ?? "?";
  const wmKey = SeenStore.watermarkKey(n);
  const updatedAt = Date.parse(n?.updated_at ?? "");
  const watermark = store.get(wmKey);
  // since: what we fetch. cutoff: what we may relay. They differ only on first
  // sight of a thread, where the catch-up cap applies.
  // floor: the thread's last_read_at (a real watermark now that delivered threads
  // are marked read); nothing before it is news. One second of slack: it has
  // second resolution.
  const since = Math.max(
    watermark ?? (Number.isFinite(updatedAt) ? updatedAt : now) - PR_LOOKBACK_MS,
    Number.isFinite(floor) ? floor - 1000 : -Infinity,
  );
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

  if (sel.kind === "pick" || sel.kind === "viewer") {
    // Relay every other person's item, oldest first, skipping anything already
    // delivered (by item key, or by the legacy latest_comment_url key the
    // normal path used for it). The newest item being the viewer's own never
    // hides the others.
    let sent = 0;
    for (const item of sel.others) {
      const itemKey = SeenStore.itemKey(n, item.key);
      if (store.has(itemKey) || item.legacyUrls.some((u) => store.has(`${id}:${u}`))) {
        stats.skippedSeen++;
        continue;
      }
      if (sent >= budget) {
        // Over the per-poll cap: leave the gate and watermark alone so the
        // rest go out next cycle (sent ones are deduped by item key).
        store.save();
        return { sent, done: false };
      }
      await deliver(formatNotification(n, item), itemKey);
      store.add(itemKey);
      store.save();
      stats.sent++;
      sent++;
    }
    if (!sent && sel.kind === "viewer") stats.skippedActor++;
    finish();
    // done: every other person's item is delivered or already seen, so the
    // thread may be marked read. Capped items are not delivered: leave unread.
    return { sent, done: !sel.capped.length };
  }
  if (sel.kind === "none" && !viewerLatest && SURFACE_WITHOUT_COMMENT.has(n?.reason)) {
    // review_requested / mention / ... with no comment: surface by reason, as
    // before, deduped on the legacy thread key.
    const key = SeenStore.key(n);
    if (store.has(key)) {
      stats.skippedSeen++;
      finish();
      return { sent: 0, done: false };
    }
    await deliver(formatNotification(n, {}), key);
    store.add(key);
    stats.sent++;
    finish();
    return { sent: 1, done: false };
  }
  // "none" (positively no activity in the window) or "unknown" (newest item has
  // no resolvable author: fail closed).
  if (!(sel.kind === "none" && sel.capped.length)) stats.skippedNoContent++;
  finish();
  return { sent: 0, done: false };
}

/**
 * Other people's comments/reviews on this thread that are older than the one
 * latest_comment_url names, not yet delivered: relayed oldest first, ahead of
 * the latest. A 404 from the listing means there is nothing to list; any other
 * failure throws (fail closed, retried next cycle).
 * Returns how many were sent and whether the per-poll `limit` cut the rest off.
 */
async function deliverEarlierSiblings(n, { config, store, stats, fetchImpl, viewerLogin, deliver, now, catchupMs, limit, log }) {
  const id = n?.id ?? "?";
  const updatedAt = Date.parse(n?.updated_at ?? "");
  const floor = Date.parse(n?.last_read_at ?? "");
  const since = Math.max(
    store.get(SeenStore.watermarkKey(n)) ?? (Number.isFinite(updatedAt) ? updatedAt : now) - PR_LOOKBACK_MS,
    Number.isFinite(floor) ? floor - 1000 : -Infinity,
    now - catchupMs,
  );
  let items;
  try {
    items = await fetchPullActivity(n, { token: config.githubToken, fetchImpl, since });
  } catch (err) {
    if (err?.status === 404) {
      log(`WARNING activity listing 404 for thread ${id}; earlier comments in this tick cannot be checked: ${err.message}`);
      return { sent: 0, more: false };
    }
    throw err;
  }
  const latestUrl = n.subject.latest_comment_url;
  const latest = items.find((it) => it.legacyUrls.includes(latestUrl));
  const pending = items
    .filter((it) => it !== latest && (!latest || it.at <= latest.at))
    .filter((it) => it.author && it.author.toLowerCase() !== viewerLogin.toLowerCase())
    .filter((it) => !store.has(SeenStore.itemKey(n, it.key)) && !it.legacyUrls.some((u) => store.has(`${id}:${u}`)))
    .sort((a, b) => a.at - b.at);
  let sent = 0;
  for (const item of pending) {
    if (sent >= limit) return { sent, more: true };
    const itemKey = SeenStore.itemKey(n, item.key);
    await deliver(formatNotification(n, item), itemKey);
    store.add(itemKey);
    store.save();
    stats.sent++;
    sent++;
  }
  return { sent, more: false };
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
          `capped=${stats.skippedCapped} bot_state=${stats.skippedBotState} errors=${stats.errors} requests=${stats.requests}` +
          (stats.deferred ? ` deferred="${stats.deferred}"` : "")
      );
    } catch (err) {
      log(`poll cycle failed: ${err?.message ?? err}`);
    }
    await new Promise((r) => setTimeout(r, config.pollIntervalSec * 1000));
  }
}
