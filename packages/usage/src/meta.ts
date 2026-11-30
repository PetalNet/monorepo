// Meta AI's free plan: a stub, since only a logged-in browser can read its usage page.
import type { ServiceReport } from "./types.ts";

/**
 * Meta AI shows its usage only on its Settings > Usage page, which needs a logged-in browser. Until
 * Parker approves one, this reports the source as unread rather than guessing.
 */
export function readMeta(): Promise<ServiceReport> {
	return Promise.resolve({
		service: "meta",
		status: "signed-out",
		summary: "not read: needs a logged-in browser on Settings > Usage",
		limits: [],
		plan: "free",
	});
}
