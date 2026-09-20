#!/usr/bin/env node
// CLI entrypoint. Modes:
//   --once (default)  single poll cycle, exit 0/1
//   --loop            poll forever at POLL_INTERVAL_SEC
//   --dry-run         format + print instead of sending (no Matrix config needed)
import { loadConfig } from "../src/config.js";
import { MatrixSender } from "../src/matrix.js";
import { ShawnSender } from "../src/shawn.js";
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
      roomId: config.matrixRoomId,
    });

// Secondary delivery to the System room via shawn-send (reaches Janet, who does
// not read !hms). Off in --dry-run; disable with SHAWN_SEND=0; override bin path
// with SHAWN_SEND_BIN (used by tests).
const shawnEnabled = !dryRun && process.env.SHAWN_SEND !== "0";
const shawnSender = shawnEnabled
  ? new ShawnSender({
      log,
      ...(process.env.SHAWN_SEND_BIN ? { bin: process.env.SHAWN_SEND_BIN } : {}),
    })
  : null;

const deps = { sender, shawnSender, log, dryRun };

if (loop) {
  runLoop(config, deps); // never resolves
} else {
  runOnce(config, deps)
    .then((stats) => {
      log(
        `done: fetched=${stats.fetched} sent=${stats.sent} ` +
          `seen=${stats.skippedSeen} filtered=${stats.skippedReason} ` +
          `actor_filtered=${stats.skippedActor} no_content=${stats.skippedNoContent} errors=${stats.errors}`
      );
      process.exit(stats.errors > 0 ? 1 : 0);
    })
    .catch((err) => {
      log(`fatal: ${err?.message ?? err}`);
      process.exit(1);
    });
}
