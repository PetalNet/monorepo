import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { bucketWindowId, isRecord } from "./shared.ts";
import type { ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

export const META_CACHE_MS = 30 * 60_000;
const timeZone = "America/Chicago";
const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

function unread(summary: string, status: "error" | "signed-out" = "error"): ServiceReport {
	return { service: "meta", status, summary, limits: [] };
}

export function parseMetaUsage(text: string, now: number): ServiceReport {
	const match =
		/^Usage\s*\n([\w -]+) plan\s*\nWeekly limit resets on ([A-Z][a-z]{2}) (\d{1,2})\s*\n(\d+(?:\.\d+)?)% used$/mu.exec(
			text.trim(),
		);
	const [, plan, month, day, percent] = match ?? [];

	if (!plan || !month || !day || !percent) {
		return unread("unexpected Muse usage dialog");
	}

	const today = new Intl.DateTimeFormat("sv-SE", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(now);
	const m = months.indexOf(month);
	const md = `${String(m + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
	const year = Number(today.slice(0, 4)) + Number(md < today.slice(5));
	const utc = Date.UTC(year, m, Number(day));

	if (m === -1 || new Date(utc).getUTCMonth() !== m || !Number.isFinite(Number(percent))) {
		return unread("invalid Muse usage figures");
	}

	// At 00:00 UTC it is still the previous evening in Chicago. The DST transition
	// is after local midnight, so the hours left in that evening give midnight's offset.
	const hour = new Intl.DateTimeFormat("en-US", {
		timeZone,
		hour: "numeric",
		hourCycle: "h23",
	}).format(utc);
	const resetAtMs = utc + (24 - Number(hour)) * 3_600_000;

	return {
		service: "meta",
		status: "ok",
		plan: plan.trim().toLowerCase(),
		observedAtMs: now,
		summary: `7d ${percent}% used · resets ${month} ${day}`,
		limits: [
			{
				id: "meta:7d",
				label: "Muse weekly",
				usedPct: Number(percent),
				resetAtMs,
				windowMinutes: 10080,
				windowId: bucketWindowId(resetAtMs),
			},
		],
	};
}

async function readDialog(deps: SourceDeps): Promise<ServiceReport> {
	const browser = (...args: string[]) =>
		deps.exec(
			"env",
			["AGENT_BROWSER_NAMESPACE=meta", "agent-browser", "--session", "meta", "--restore", ...args],
			20_000,
		);

	try {
		if ((await browser("open", "https://muse.ai/settings/usage")).code !== 0) {
			return unread("cannot open Muse usage");
		}

		if ((await browser("wait", "--text", "% used", "--timeout", "2000")).code !== 0) {
			// Muse serves both chat and the sign-in prompt at its root URL.
			const login = await browser(
				"eval",
				`document.body.innerText.includes('Log in or create an account')`,
			);

			if (login.code === 0 && login.stdout.trim() === "true") {
				return unread("Muse requires sign-in", "signed-out");
			}

			// A restored deep link can show chat until the Settings menu item is selected.
			const settings = (role: string) =>
				browser("find", "role", role, "click", "--name", "Settings");

			if ((await settings("button")).code !== 0) {
				return unread("cannot open Muse settings menu");
			}

			const menu = await browser(
				"wait",
				"--fn",
				`!!document.querySelector('button[aria-expanded="true"], [role="button"][aria-expanded="true"]') && Array.from(document.querySelectorAll('[role="menuitem"]')).some(el => el.innerText.trim() === 'Settings')`,
				"--timeout",
				"8000",
			);

			if (menu.code !== 0 || (await settings("menuitem")).code !== 0) {
				return unread("cannot open Muse settings dialog");
			}

			if ((await browser("wait", "--text", "% used", "--timeout", "10000")).code !== 0) {
				return unread("Muse usage text not found");
			}
		}

		const result = await browser(
			"--json",
			"eval",
			`document.querySelector('[role="dialog"],dialog[open]')?.innerText`,
		);

		if (result.code !== 0) {
			return unread("cannot read Muse usage dialog");
		}

		const response: unknown = JSON.parse(result.stdout);
		const data = isRecord(response) ? response["data"] : undefined;
		const text = isRecord(data) ? data["result"] : undefined;

		return typeof text === "string"
			? parseMetaUsage(text, deps.now())
			: unread("Muse usage dialog not found");
	} finally {
		await browser("close");
	}
}

export async function readMeta(config: SourceConfig, deps: SourceDeps): Promise<ServiceReport> {
	let db: DatabaseSync | undefined;

	try {
		mkdirSync(config.metaCacheDir, { recursive: true, mode: 0o700 });
		db = new DatabaseSync(path.join(config.metaCacheDir, "meta.sqlite"));

		db.exec(
			"PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS reading (id INTEGER PRIMARY KEY, started INTEGER NOT NULL, report TEXT NOT NULL)",
		);

		const now = deps.now();
		// Reserve the read before opening the session, even across processes or an interrupted scrape.
		const reserved = db
			.prepare(`INSERT INTO reading VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET
			started=excluded.started WHERE reading.started <= ? RETURNING report`)
			.get(
				now,
				JSON.stringify(unread("Muse read in progress or interrupted")),
				now - META_CACHE_MS,
			);

		if (!reserved) {
			return JSON.parse(
				String(db.prepare("SELECT report FROM reading WHERE id=1").get()?.["report"]),
			) as ServiceReport;
		}

		let report: ServiceReport;

		try {
			report = await readDialog(deps);
		} catch {
			report = unread("cannot read Muse usage");
		}

		if (report.status !== "ok") {
			// Preserve the observation separately: consumers must not publish it as a current limit.
			const previous = JSON.parse(String(reserved["report"])) as ServiceReport;

			report.lastGood =
				previous.status === "ok"
					? { plan: previous.plan, observedAtMs: previous.observedAtMs, limits: previous.limits }
					: previous.lastGood;
		}

		db.prepare("UPDATE reading SET report=? WHERE id=1 AND started=?").run(
			JSON.stringify(report),
			now,
		);

		return report;
	} catch {
		return unread("Muse usage cache unavailable");
	} finally {
		db?.close();
	}
}
