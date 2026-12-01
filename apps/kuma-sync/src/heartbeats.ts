// Heartbeat monitors: one Kuma push monitor per scheduled job on the docker host (nightly backups, cron watchers),
// so a job that fails or stops running shows up as down (PetalNet/petalnet-infra#145 step 6). The jobs are listed
// in ~/.config/kuma-heartbeat/jobs.json on that host, deployed from PetalNet/petalnet-infra
// scripts/kuma-heartbeat; each job's cron line runs through that directory's `kuma-heartbeat` wrapper, which pushes
// up or down from the job's exit status with the token kuma-sync writes for it.

import { monitorDefaults, type KumaMonitor } from "./plan.ts";

export interface Job {
	// The wrapper's name for the job, and the key of its token.
	job: string;
	name: string;
	// Seconds Kuma waits for a push before it marks the monitor down: the job's period plus its longest run.
	interval: number;
}

export interface HeartbeatPlan {
	create: Job[];
	update: { id: number; job: Job }[];
	resume: number[];
	pause: { id: number; job: string }[];
}

const MARK = "kuma-heartbeat ";

const description = (j: Job) => `${MARK}${j.job}`;

export const heartbeatJob = (m: KumaMonitor) =>
	m.description?.startsWith(MARK) ? (m.description.slice(MARK.length).split(" ")[0] ?? null) : null;

// jobs.json, as the docker host printed it: `null` when the file is missing, which leaves heartbeat monitors
// alone. A malformed list fails the run rather than pausing monitors.
export function parseJobs(line: string): Job[] | null {
	const value: unknown = JSON.parse(line);

	if (value === null) {
		return null;
	}

	if (!Array.isArray(value)) {
		throw new TypeError("jobs.json must be a list");
	}

	const seen = new Set<string>();

	return value.map((item: unknown) => {
		const j = item as Partial<Job> | null;

		if (
			typeof j?.job !== "string" ||
			!/^[a-z0-9][a-z0-9-]*$/.test(j.job) ||
			typeof j.name !== "string" ||
			j.name === "" ||
			typeof j.interval !== "number" ||
			!Number.isInteger(j.interval) ||
			j.interval < 60
		) {
			throw new TypeError(`bad job in jobs.json: ${JSON.stringify(item)}`);
		}

		if (seen.has(j.job)) {
			throw new TypeError(`job ${j.job} is listed twice in jobs.json`);
		}

		seen.add(j.job);

		return { job: j.job, name: j.name, interval: j.interval };
	});
}

export function planHeartbeats(jobs: Job[], monitors: KumaMonitor[]): HeartbeatPlan {
	const managed = new Map<string, KumaMonitor>();

	for (const m of monitors) {
		const job = heartbeatJob(m);

		if (job) {
			managed.set(job, m);
		}
	}

	const wanted = new Set(jobs.map((j) => j.job));
	const create: Job[] = [];
	const update: HeartbeatPlan["update"] = [];
	const resume: number[] = [];

	for (const j of jobs) {
		const m = managed.get(j.job);

		if (!m) {
			create.push(j);

			continue;
		}

		if (
			m.name !== j.name ||
			m.type !== "push" ||
			m.interval !== j.interval ||
			m.maxretries !== 0 ||
			!m.pushToken
		) {
			update.push({ id: m.id, job: j });
		}

		if (!m.active) {
			resume.push(m.id);
		}
	}

	const pause = [...managed]
		.filter(([job, m]) => !wanted.has(job) && Boolean(m.active))
		.map(([job, m]) => ({ id: m.id, job }));

	return { create, update, resume, pause };
}

// No retries: a job pushes once per run, so a pushed "down" would otherwise sit as pending until the next run,
// which for a nightly backup is a day later.
const owned = (j: Job) => ({
	type: "push",
	name: j.name,
	description: description(j),
	interval: j.interval,
	maxretries: 0,
});

export const createdHeartbeat = (j: Job, token: string) => ({
	...monitorDefaults,
	...owned(j),
	url: "https://",
	docker_container: "",
	docker_host: null,
	pushToken: token,
});

// An edit keeps the push token the wrapper already holds, and everything a person tuned, such as notifications.
export const editedHeartbeat = (existing: Record<string, unknown>, j: Job, token: string) => ({
	...existing,
	...owned(j),
	pushToken:
		typeof existing["pushToken"] === "string" && existing["pushToken"] !== ""
			? existing["pushToken"]
			: token,
});

// The wrapper's token file: job to push token, for every active heartbeat monitor.
export function heartbeatTokens(monitors: KumaMonitor[]): Record<string, string> {
	return Object.fromEntries(
		monitors.flatMap((m) => {
			const job = heartbeatJob(m);

			return job && m.active && m.pushToken ? [[job, m.pushToken]] : [];
		}),
	);
}
