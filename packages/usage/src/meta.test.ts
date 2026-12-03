import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";

import { expect, it } from "vitest";

import {
	defaultSourceDeps,
	parseMetaUsage,
	readMeta,
	sourceConfigFromEnv,
	withHealth,
} from "./index.ts";

const dialog = "Usage\nFree plan\nWeekly limit resets on Dec 7\n3% used";
const now = Date.parse("2026-12-03T18:00:00Z");

it("reads the Muse plan and weekly limit from the settings dialog", () => {
	expect(parseMetaUsage(`Settings\nGeneral\n${dialog}  \nAbout`, now)).toMatchObject({
		status: "ok",
		plan: "free",
		limits: [
			{
				id: "meta:7d",
				usedPct: 3,
				windowMinutes: 10080,
				resetAtMs: Date.parse("2026-12-07T06:00:00Z"),
			},
		],
	});
});

it.each([
	["2026-12-30T22:00:00Z", "Jan 4", "2027-01-04T06:00:00Z"],
	// UTC is already Jan 1, but Dec 31 is still today in Chicago.
	["2027-01-01T01:00:00Z", "Dec 31", "2026-12-31T06:00:00Z"],
	["2027-01-01T16:00:00Z", "Dec 31", "2026-12-31T06:00:00Z"],
	["2028-03-01T18:00:00Z", "Feb 29", "2028-02-29T06:00:00Z"],
	// Midnight on fall-back Sunday is still in daylight time.
	["2026-10-30T18:00:00Z", "Nov 1", "2026-11-01T05:00:00Z"],
])("resolves %s's reset on %s to Chicago midnight", (at, date, expected) => {
	expect(parseMetaUsage(dialog.replace("Dec 7", date), Date.parse(at)).limits[0]?.resetAtMs).toBe(
		Date.parse(expected),
	);
});

it.each([
	"Settings\nStorage: 3% used",
	dialog.replace("Dec 7", "Feb 30"),
	dialog.replace("Dec 7", "Dec 25"),
])("rejects unexpected Muse text without publishing it", (text) => {
	expect(parseMetaUsage(text, now)).toMatchObject({ status: "error", limits: [] });
});

it("keeps successful and failed readings across collector ticks for 30 minutes", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "usage-meta-"));

	try {
		const config = sourceConfigFromEnv({ XDG_CACHE_HOME: dir });
		let at = now;
		let opens = 0;
		const deps = {
			...defaultSourceDeps(),
			now: () => at,
			exec: (_cmd: string, args: string[]) => {
				if (args.includes("open")) {
					opens++;
				}

				return Promise.resolve({
					code: opens === 1 ? 0 : 1,
					stdout: JSON.stringify({ data: { result: dialog } }),
					stderr: "",
				});
			},
		};
		const first = await readMeta(config, deps);

		expect(first.status).toBe("ok");
		at += 29 * 60_000;
		const cached = await readMeta(config, deps);

		expect(cached).toEqual(first);
		expect(withHealth(cached, at).health).toBe("ok");
		at += 60_000;
		const failed = await readMeta(config, deps);

		expect(failed).toMatchObject({
			status: "error",
			limits: [],
			lastGood: { observedAtMs: now, limits: first.limits, plan: "free" },
		});

		at += 5 * 60_000;
		expect(await readMeta(config, deps)).toEqual(failed);
		expect(opens).toBe(2);
	} finally {
		rmSync(dir, { recursive: true });
	}
});

it.each([false, true])(
	"reads from the Settings menu or reports a login prompt (signed out: %s)",
	async (signedOut) => {
		const dir = mkdtempSync(path.join(tmpdir(), "usage-meta-"));
		let menuOpen = false;
		let dialogOpen = false;
		let closed = false;
		let clicks = 0;

		try {
			const report = await readMeta(sourceConfigFromEnv({ XDG_CACHE_HOME: dir }), {
				...defaultSourceDeps(),
				now: () => now,
				exec: (_cmd, args) => {
					let code = 0;
					let value: unknown;

					if (!args.includes("--restore")) {
						return Promise.reject(new Error("lost restored session"));
					}

					if (args.includes("close")) {
						closed = true;

						return Promise.reject(new Error("cleanup failed"));
					} else if (args.includes("find")) {
						clicks++;

						if (args.includes("button")) {
							menuOpen = !menuOpen;
						}

						if (args.includes("menuitem")) {
							dialogOpen = menuOpen;
						}
					} else if (args.includes("wait")) {
						const document = {
							querySelector: () => menuOpen,
							querySelectorAll: (selector: string) =>
								selector.includes("menuitem")
									? menuOpen
										? [{ textContent: "SettingsCtrl+," }]
										: []
									: dialogOpen
										? [{ innerText: dialog }]
										: [],
						};

						code = Number(
							!vm.runInNewContext(args[args.indexOf("--fn") + 1] ?? "false", { document }),
						);
					} else if (args.includes("eval") && args.includes("--json")) {
						value = dialogOpen ? dialog : signedOut;
					}

					return Promise.resolve({
						code,
						stdout: JSON.stringify({ data: { result: value } }),
						stderr: "",
					});
				},
			});

			expect(report.status).toBe(signedOut ? "signed-out" : "ok");
			expect(clicks).toBe(signedOut ? 0 : 2);
			expect(closed).toBe(true);
		} finally {
			rmSync(dir, { recursive: true });
		}
	},
);
