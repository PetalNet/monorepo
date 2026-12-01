import { describe, expect, it } from "vitest";

import {
	createdHeartbeat,
	editedHeartbeat,
	heartbeatTokens,
	parseJobs,
	planHeartbeats,
	type Job,
} from "./heartbeats.ts";
import type { KumaMonitor } from "./plan.ts";

const kuma: Job = { job: "backup-kuma", name: "Backup: Kuma", interval: 90_000 };
const bridges: Job = { job: "bridge-watch", name: "Watcher: bridges", interval: 600 };

const beat = (j: Job, over: Partial<KumaMonitor> = {}): KumaMonitor => ({
	id: 0,
	name: j.name,
	type: "push",
	description: `kuma-heartbeat ${j.job}`,
	interval: j.interval,
	maxretries: 0,
	pushToken: `tok-${j.job}`,
	active: 1,
	...over,
});

describe("parseJobs", () => {
	it("leaves heartbeat monitors alone without a jobs file, and rejects a bad one instead of pausing", () => {
		expect(parseJobs("null")).toBeNull();
		expect(parseJobs(JSON.stringify([kuma]))).toStrictEqual([kuma]);
		expect(() => parseJobs("{}")).toThrow(/must be a list/);
		expect(() => parseJobs(JSON.stringify([{ ...kuma, interval: 30 }]))).toThrow(/bad job/);
		expect(() => parseJobs(JSON.stringify([{ ...kuma, job: "Backup Kuma" }]))).toThrow(/bad job/);
		expect(() => parseJobs(JSON.stringify([kuma, { ...kuma, name: "again" }]))).toThrow(/twice/);
	});
});

describe("planHeartbeats", () => {
	it("creates, retunes, resumes and pauses only its own monitors", () => {
		const monitors: KumaMonitor[] = [
			beat(kuma, { id: 1, interval: 3600 }),
			beat(bridges, { id: 2, active: 0 }),
			beat({ job: "retired", name: "Old", interval: 600 }, { id: 3 }),
			{
				id: 4,
				name: "Offsite",
				type: "push",
				description: "Heartbeat from backup-offsite.sh",
				active: 1,
			},
			{
				id: 5,
				name: "Glovebox",
				type: "push",
				description: "kuma-sync glovebox.petalcat.dev (x)",
				active: 1,
			},
		];
		const penpot: Job = { job: "backup-penpot", name: "Backup: Penpot", interval: 90_000 };

		expect(planHeartbeats([kuma, bridges, penpot], monitors)).toStrictEqual({
			create: [penpot],
			update: [{ id: 1, job: kuma }],
			resume: [2],
			pause: [{ id: 3, job: "retired" }],
		});

		expect(planHeartbeats([kuma], [beat(kuma, { id: 1 })])).toStrictEqual({
			create: [],
			update: [],
			resume: [],
			pause: [],
		});
	});

	it("fixes a monitor someone gave retries, since a nightly job's one down push would wait a day", () => {
		expect(planHeartbeats([kuma], [beat(kuma, { id: 1, maxretries: 2 })]).update).toHaveLength(1);
	});
});

describe("heartbeat monitors", () => {
	it("keeps the token the wrapper holds and what a person tuned when it edits", () => {
		const existing = { ...beat(kuma, { id: 1, interval: 60 }), notificationIDList: { "1": true } };
		const e = editedHeartbeat(existing, kuma, "new-token");

		expect(e).toMatchObject({
			pushToken: "tok-backup-kuma",
			interval: 90_000,
			notificationIDList: { "1": true },
		});

		expect(editedHeartbeat({ ...existing, pushToken: null }, kuma, "new-token").pushToken).toBe(
			"new-token",
		);

		expect(createdHeartbeat(kuma, "t")).toMatchObject({
			type: "push",
			maxretries: 0,
			pushToken: "t",
			active: true,
		});
	});

	it("hands the wrapper tokens for active heartbeat monitors only", () => {
		expect(
			heartbeatTokens([
				beat(kuma, { id: 1 }),
				beat(bridges, { id: 2, active: false }),
				{
					id: 3,
					name: "x",
					type: "push",
					description: "kuma-sync a.petalcat.dev",
					pushToken: "p",
					active: 1,
				},
			]),
		).toStrictEqual({ "backup-kuma": "tok-backup-kuma" });
	});
});
