// Secondary, fail-soft delivery to the E2EE System room via `shawn-send`.
//
// Why this exists: the primary Matrix post goes to !hms as @janet. That reaches
// Parker + Eli, but NOT Janet herself — !hms is not in her matrix-channel read
// allowlist, and it is a self-post (@janet is not notified of her own messages).
// `shawn-send` re-delivers the SAME text as @shawn into the System room
// (!systemroom), which Janet DOES read, from a non-self sender, so she
// actually gets pinged.
//
// This is best-effort: a shawn-send failure must never break the GitHub poll,
// so sendText() never rejects — it logs and resolves.
import { execFile } from "node:child_process";

const DEFAULT_BIN = "/usr/local/bin/shawn-send";

export class ShawnSender {
  /**
   * @param {{bin?: string, severity?: string, source?: string,
   *          log?: (msg: string) => void, timeoutMs?: number}} [opts]
   */
  constructor({
    bin = DEFAULT_BIN,
    severity = "info",
    source = "gh-notify",
    log = () => {},
    timeoutMs = 15000,
  } = {}) {
    this.bin = bin;
    this.severity = severity;
    this.source = source;
    this.log = log;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Deliver `text` via shawn-send. Never rejects — logs on failure and resolves.
   * Args are passed as an argv array (execFile, no shell), so newlines and shell
   * metacharacters in the notification text are safe.
   * @param {string} text
   * @returns {Promise<void>}
   */
  sendText(text) {
    return new Promise((resolve) => {
      try {
        execFile(
          this.bin,
          [this.severity, this.source, text],
          { timeout: this.timeoutMs },
          (err) => {
            if (err) {
              this.log(`shawn-send delivery failed (non-fatal): ${err.message}`);
            }
            resolve();
          }
        );
      } catch (err) {
        // Synchronous spawn failure (e.g. bin missing) — still fail-soft.
        this.log(`shawn-send spawn failed (non-fatal): ${err?.message ?? err}`);
        resolve();
      }
    });
  }
}
