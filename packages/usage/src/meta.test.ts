import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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
	expect(parseMetaUsage(`Settings\nGeneral\n${dialog}\nAbout`, now)).toMatchObject({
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
	// Midnight on fall-back Sunday is still in daylight time.
	["2026-10-30T18:00:00Z", "Nov 1", "2026-11-01T05:00:00Z"],
])("resolves %s's reset on %s to Chicago midnight", (at, date, expected) => {
	expect(parseMetaUsage(dialog.replace("Dec 7", date), Date.parse(at)).limits[0]?.resetAtMs).toBe(
		Date.parse(expected),
	);
});

it.each(["Settings\nStorage: 3% used", dialog.replace("Dec 7", "Feb 30")])(
	"rejects unexpected Muse text without publishing it",
	(text) => {
		expect(parseMetaUsage(text, now)).toMatchObject({ status: "error", limits: [] });
	},
);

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
