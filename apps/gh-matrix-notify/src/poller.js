// Orchestration: fetch -> filter -> dedupe -> enrich -> format -> send -> persist.
// GitHub side is strictly read-only; Matrix side only ever posts m.text.
import { getViewerLogin, listNotifications, enrich } from "./github.js";
import { formatNotification } from "./format.js";
import { SeenStore } from "./dedupe.js";

/**
 * One poll cycle.
 * @param {object} config from loadConfig()
 * @param {{sender?: {sendText(t: string): Promise<string>},
 *          shawnSender?: {sendText(t: string): Promise<void>},
 *          fetchImpl?: typeof fetch,
 *          log?: (msg: string) => void, dryRun?: boolean}} deps
 * @returns {Promise<{fetched: number, sent: number, skippedSeen: number,
 *                    skippedReason: number, skippedActor: number, errors: number}>}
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
      const detail = await enrich(n, { token: config.githubToken, fetchImpl });
      if (
        !detail.author ||
        detail.author.toLowerCase() === normalizedViewerLogin
      ) {
        stats.skippedActor++;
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
          `actor_filtered=${stats.skippedActor} errors=${stats.errors}`
      );
    } catch (err) {
      log(`poll cycle failed: ${err?.message ?? err}`);
    }
    await new Promise((r) => setTimeout(r, config.pollIntervalSec * 1000));
  }
}
