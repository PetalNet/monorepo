// kuma-sync: give every Authentik app on the lab a Kuma monitor that checks the app itself, and keep them in step.
//
//   kuma-sync [--apply] [--force] [--host docker@10.10.10.14 | --host local]
//
// Without --apply it prints the plan and changes nothing. Everything is read on the docker host over one ssh
// call, so the Authentik token never leaves it; Kuma is reached through an ssh port forward. With `--host local` it
// runs on the docker host itself (its systemd --user timer there): the same commands run in a local shell and Kuma
// is reached on its loopback port.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import {
	createdHeartbeat,
	editedHeartbeat,
	heartbeatJob,
	heartbeatTokens,
	parseJobs,
	planHeartbeats,
} from "./heartbeats.ts";
import { Kuma } from "./kuma.ts";
import {
	afterApply,
	created,
	edited,
	managedHost,
	parseSnapshot,
	plan,
	probeTargets,
	type Config,
	type Desired,
} from "./plan.ts";

const config: Config = {
	domains: ["petalcat.dev", "petalcat.net"],
	skip: String.raw`\b(demos?|previews?|prototypes?|maint-bypass)\b`,
	self: "10.10.10.14",
};

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const force = args.includes("--force");
const host =
	(args.includes("--host") ? args[args.indexOf("--host") + 1] : undefined) ?? "docker@10.10.10.14";
const local = host === "local";
const FEED = "Lab feed";

// Runs a shell command on the docker host: over ssh, or in a local shell with `--host local`.
function run(command: string, input?: string) {
	return local
		? spawnSync("bash", ["-c", command], { input, encoding: "utf8", maxBuffer: 64 << 20 })
		: spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", host, command], {
				input,
				encoding: "utf8",
				maxBuffer: 64 << 20,
			});
}

// Prints the heartbeat job list (or null without one), then the five JSON lines parseSnapshot reads. Any failed read fails the whole run (set -e), so an Authentik
// outage can't look like "no apps". The token stays in shell variables and reaches curl on a file descriptor,
// never in an argument list.
const remote = String.raw`set -euo pipefail
T=$(~/.local/bin/vault get authentik-token)
auth() { printf 'header = "Authorization: Bearer %s"\n' "$T"; }
jobs=~/.config/kuma-heartbeat/jobs.json
if [ -e "$jobs" ]; then jq -c . "$jobs"; else echo null; fi
apps='[]'; page=1
while [ "$page" != 0 ]; do
  body=$(curl -sf -K <(auth) "http://127.0.0.1:9010/api/v3/core/applications/?page_size=100&page=$page&superuser_full_list=true")
  apps=$(jq -sc '.[0] + .[1].results' <(printf '%s' "$apps") <(printf '%s' "$body"))
  page=$(jq -r '.pagination.next // 0' <<<"$body")
done
echo "$apps"
curl -sf "http://127.0.0.1:8080/api/http/routers?per_page=1000"; echo
curl -sf "http://127.0.0.1:8080/api/http/services?per_page=1000"; echo
docker ps --format '{{json .}}' | jq -sc 'map({Names, Ports})'
ss -ltnH | awk '{print $4}' | jq -Rsc 'split("\n") | map(select(. != ""))'`;

// The script travels as base64 so no shell on the way expands it, and its errors are not echoed.
const script = Buffer.from(remote).toString("base64");
const out = run(`echo ${script} | base64 -d | bash`);

if (out.status !== 0) {
	throw new Error(`reading the docker host failed (exit ${String(out.status)})`);
}

const split = out.stdout.indexOf("\n");
const jobs = parseJobs(out.stdout.slice(0, split));
const snapshot = parseSnapshot(out.stdout.slice(split + 1));

if (snapshot.apps.length === 0) {
	throw new Error("Authentik returned no applications; refusing to plan");
}

const port = local ? 3001 : 30000 + Math.floor(Math.random() * 20000);
const tunnel = local
	? undefined
	: spawn(
			"ssh",
			[
				"-N",
				"-o",
				"BatchMode=yes",
				"-o",
				"ExitOnForwardFailure=yes",
				"-L",
				`${String(port)}:127.0.0.1:3001`,
				"--",
				host,
			],
			{ stdio: "ignore" },
		);
const sleep = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

// The forward takes a moment to listen; try for about ten seconds.
async function connect(tries: number): Promise<Kuma> {
	await sleep(500);

	return Kuma.connect(`http://127.0.0.1:${String(port)}`).catch((error: unknown) => {
		if (tries <= 1) {
			throw error;
		}

		return connect(tries - 1);
	});
}

function show(d: Desired) {
	const where =
		d.target.type === "docker" ? `container ${d.target.docker_container}` : d.target.url;

	return `${d.name} <${d.host}> ${d.target.type === "push" ? `push from kuma-probe: ${where}` : where}`;
}

let kuma: Kuma | undefined;

try {
	kuma = await connect(20);
	const monitors = Object.values(kuma.monitors);
	const p = plan(snapshot, monitors, config);
	const report: string[] = [
		`${String(p.desired.length)} apps to monitor: ${String(p.create.length)} new, ${String(p.update.length)} changed, ${String(p.resume.length)} to resume, ${String(p.pause.length)} to pause`,
		...p.create.map((d) => `  + ${show(d)}`),
		...p.update.map((u) => `  ~ #${String(u.id)} ${show(u.desired)}`),
		...p.resume.map((id) => `  > #${String(id)} resumed`),
		...p.pause.map((x) => `  - #${String(x.id)} ${x.host} (no longer an Authentik app)`),
		`${String(p.skipped.length)} hosts skipped:`,
		...p.skipped.map((s) => `  . ${s.host} (${s.slugs.join(", ")}): ${s.reason}`),
		...(p.overlaps.length > 0 ? ["hand-made monitors on a managed host, left as they are:"] : []),
		...p.overlaps.map((o) => `  = #${String(o.id)} ${o.name} <${o.host}>`),
	];

	const h = jobs ? { jobs: jobs.length, ...planHeartbeats(jobs, monitors) } : null;

	report.push(
		...(h
			? [
					`${String(h.jobs)} heartbeat jobs: ${String(h.create.length)} new, ${String(h.update.length)} changed, ${String(h.resume.length)} to resume, ${String(h.pause.length)} to pause`,
					...h.create.map((j) => `  + ${j.name} <${j.job}> every ${String(j.interval)}s`),
					...h.update.map(
						(u) =>
							`  ~ #${String(u.id)} ${u.job.name} <${u.job.job}> every ${String(u.job.interval)}s`,
					),
					...h.resume.map((id) => `  > #${String(id)} resumed`),
					...h.pause.map((x) => `  - #${String(x.id)} <${x.job}> (no longer in jobs.json)`),
				]
			: ["no heartbeat jobs.json on the docker host; heartbeat monitors left as they are"]),
	);

	const feed = kuma.notifications.find((n) => n.name === FEED)?.id;

	report.push(
		feed === undefined
			? `no "${FEED}" notification yet: --apply creates it and attaches it to every monitor`
			: `"${FEED}" notification #${String(feed)} goes on new monitors`,
	);

	console.log(report.join("\n"));

	const managed = monitors.filter((m) => managedHost(m)).length;

	if (p.pause.length > 0 && p.pause.length * 2 >= managed && !force) {
		throw new Error(
			`would pause ${String(p.pause.length)} of ${String(managed)} managed monitors; pass --force if that is right`,
		);
	}

	const beats = monitors.filter((m) => heartbeatJob(m)).length;

	if (h && h.pause.length > 0 && h.pause.length * 2 >= beats && !force) {
		throw new Error(
			`would pause ${String(h.pause.length)} of ${String(beats)} heartbeat monitors; pass --force if that is right`,
		);
	}

	if (apply) {
		let dockerHost =
			kuma.dockerHosts.find((dh) => dh.dockerDaemon === "/var/run/docker.sock")?.id ?? null;

		if (dockerHost === null && p.desired.some((d) => d.target.type === "docker")) {
			const added = await kuma.call(
				"addDockerHost",
				{ name: "rackbaby (.14)", dockerType: "socket", dockerDaemon: "/var/run/docker.sock" },
				null,
			);

			dockerHost = added.id ?? null;
		}

		const k = kuma;
		const feedID = feed ?? (await addFeed(k));
		const alerts = { notificationIDList: { [String(feedID)]: true } };
		const token = () => randomBytes(24).toString("base64url");
		const creates = p.create.map((d) => ({ ...created(d, dockerHost, token()), ...alerts }));
		const edits = p.update.map((u) => ({
			...edited(k.monitors[u.id] ?? {}, u.desired, dockerHost, token()),
			id: u.id,
		}));
		const beatCreates =
			h?.create.map((j) => ({ ...createdHeartbeat(j, token()), ...alerts })) ?? [];
		const beatEdits =
			h?.update.map((u) => ({
				...editedHeartbeat(k.monitors[u.id] ?? {}, u.job, token()),
				id: u.id,
			})) ?? [];
		// Kuma's error text can quote the saved row; keep push tokens out of what this run prints.
		const tokens = [...creates, ...edits, ...beatCreates, ...beatEdits].flatMap((m) =>
			"pushToken" in m && typeof m.pushToken === "string" ? [m.pushToken] : [],
		);
		const redacted = (call: Promise<unknown>) =>
			call.catch((error: unknown) => {
				throw new Error(tokens.reduce((msg, t) => msg.replaceAll(t, "***"), String(error)));
			});
		// One change at a time: Kuma starts each monitor as it saves it, and the lab box has 4 CPUs. Resume comes
		// after edit, which leaves a paused monitor paused. If a step fails, kuma-probe's list isn't rewritten; the
		// next run starts from Kuma's own monitors and writes it whole.
		const steps = [
			...creates.map((monitor) => () => redacted(k.call("add", monitor))),
			...edits.map((monitor) => () => redacted(k.call("editMonitor", monitor))),
			...p.resume.map((id) => () => k.call("resumeMonitor", id)),
			...p.pause.map((x) => () => k.call("pauseMonitor", x.id)),
			...beatCreates.map((monitor) => () => redacted(k.call("add", monitor))),
			...beatEdits.map((monitor) => () => redacted(k.call("editMonitor", monitor))),
			...(h?.resume ?? []).map((id) => () => k.call("resumeMonitor", id)),
			...(h?.pause ?? []).map((x) => () => k.call("pauseMonitor", x.id)),
		];

		await steps.reduce<Promise<unknown>>((done, step) => done.then(step), Promise.resolve());

		const after = afterApply(
			monitors,
			[...creates, ...beatCreates],
			[...edits, ...beatEdits],
			[...p.resume, ...(h?.resume ?? [])],
			[...p.pause, ...(h?.pause ?? [])].map((x) => x.id),
		);
		const targets = probeTargets(after);

		writeSecret("~/.config/kuma-probe", "targets.json", targets);
		console.log(`kuma-probe targets: ${String(targets.length)}`);

		if (h) {
			const beatTokens = heartbeatTokens(after);

			writeSecret("~/.config/kuma-heartbeat", "tokens.json", beatTokens);
			console.log(`heartbeat tokens: ${String(Object.keys(beatTokens).length)}`);
		}

		console.log("applied");
	} else {
		console.log("dry run; pass --apply to write");
	}
} finally {
	kuma?.close();
	tunnel?.kill();
}

// The one bot feed (PetalNet/petalnet-infra#145 step 7): a webhook to shawn-relay on the docker host, which posts
// each down and up through shawn-send with a link to the monitor; its token is the feed token, which opens only the
// relay's /grafana and /kuma. Created once, attached to every monitor that
// exists then (Kuma's applyExisting, hand-made ones included) and to every monitor kuma-sync creates after. The
// relay's token is read on the docker host and kept out of what this run prints.
async function addFeed(k: Kuma) {
	const read = run("cat ~/.claude/shared/shawn-feed-token");
	const relayToken = read.stdout.trim();

	if (read.status !== 0 || relayToken === "") {
		throw new Error("reading shawn-relay's feed token on the docker host failed");
	}

	const added = await k
		.call(
			"addNotification",
			{
				name: FEED,
				type: "webhook",
				isDefault: false,
				applyExisting: true,
				active: true,
				webhookURL: `http://${config.self}:9911/kuma`,
				webhookContentType: "json",
				webhookAdditionalHeaders: JSON.stringify({ Authorization: `Bearer ${relayToken}` }),
			},
			null,
		)
		.catch((error: unknown) => {
			throw new Error(String(error).replaceAll(relayToken, "***"));
		});

	if (added.id === undefined) {
		throw new Error(`Kuma created "${FEED}" without returning its id`);
	}

	console.log(`created "${FEED}" notification #${String(added.id)} on every monitor`);

	return added.id;
}

// kuma-probe's list and the heartbeat wrapper's tokens hold push tokens, so each is written 0600 on the docker
// host and travels on stdin, never in an argument.
function writeSecret(dir: string, file: string, data: unknown) {
	const written = run(
		`umask 077 && mkdir -p ${dir} && cat > ${dir}/${file}.new && mv -f ${dir}/${file}.new ${dir}/${file}`,
		`${JSON.stringify(data, null, 1)}\n`,
	);

	if (written.status !== 0) {
		throw new Error(`writing ${dir}/${file} failed (exit ${String(written.status)})`);
	}
}
