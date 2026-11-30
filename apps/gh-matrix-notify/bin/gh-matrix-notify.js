#!/usr/bin/env node
// CLI entrypoint. Modes:
//   --once (default)  single poll cycle, exit 0/1
//   --loop            poll forever at POLL_INTERVAL_SEC
//   --dry-run         format + print instead of sending (no Matrix config needed)
import { loadConfig } from "../src/config.js";
import { MatrixSender } from "../src/matrix.js";
import { runOnce, runLoop } from "../src/poller.js";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const loop = args.has("--loop");

const log = (msg) => console.error(`[gh-matrix-notify] ${new Date().toISOString()} ${msg}`);

let config;
try {
  config = loadConfig(process.env, { requireMatrix: !dryRun });
} catch (err) {
  log(`config error: ${err.message}`);
  process.exit(2);
}

const sender = dryRun
  ? null
  : new MatrixSender({
      homeserver: config.matrixHomeserver,
      token: config.matrixToken,
      roomIds: config.matrixRoomIds,
    });

const deps = { sender, log, dryRun };

if (loop) {
  runLoop(config, deps); // never resolves
} else {
  runOnce(config, deps)
    .then((stats) => {
      log(
        `done: fetched=${stats.fetched} sent=${stats.sent} ` +
          `seen=${stats.skippedSeen} filtered=${stats.skippedReason} ` +
          `actor_filtered=${stats.skippedActor} no_content=${stats.skippedNoContent} ` +
          `capped=${stats.skippedCapped} errors=${stats.errors} requests=${stats.requests}` +
          (stats.deferred ? ` deferred="${stats.deferred}"` : "")
      );
      process.exit(stats.errors > 0 ? 1 : 0);
    })
    .catch((err) => {
      log(`fatal: ${err?.message ?? err}`);
      process.exit(1);
    });
}
