// kuma-sync: give every Authentik app on the lab a Kuma monitor that checks the app itself, and keep them in step.
//
//   kuma-sync [--apply] [--force] [--host docker@10.10.10.14]
//
// Without --apply it prints the plan and changes nothing. Everything is read on the docker host over one ssh
// call, so the Authentik token never leaves it; Kuma is reached through an ssh port forward.

import { spawn, spawnSync } from "node:child_process";

import { Kuma } from "./kuma.ts";
import {
	created,
	edited,
	managedHost,
	parseSnapshot,
	plan,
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

// Prints the five JSON lines parseSnapshot reads. Any failed read fails the whole run (set -e), so an Authentik
// outage can't look like "no apps". The token stays in shell variables and reaches curl on a file descriptor,
// never in an argument list.
const remote = String.raw`set -euo pipefail
T=$(~/.local/bin/vault get authentik-token)
auth() { printf 'header = "Authorization: Bearer %s"\n' "$T"; }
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
const out = spawnSync(
	"ssh",
	[
		"-o",
		"BatchMode=yes",
		"-o",
		"ConnectTimeout=10",
		"--",
		host,
		`echo ${script} | base64 -d | bash`,
	],
	{ encoding: "utf8", maxBuffer: 64 << 20 },
);

if (out.status !== 0) {
	throw new Error(`reading the docker host failed (ssh exit ${String(out.status)})`);
}

const snapshot = parseSnapshot(out.stdout);

if (snapshot.apps.length === 0) {
	throw new Error("Authentik returned no applications; refusing to plan");
}

const port = 30000 + Math.floor(Math.random() * 20000);
const tunnel = spawn(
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
	return `${d.name} <${d.host}> ${d.target.type === "docker" ? `container ${d.target.docker_container}` : d.target.url}`;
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

	console.log(report.join("\n"));

	const managed = monitors.filter((m) => managedHost(m)).length;

	if (p.pause.length > 0 && p.pause.length * 2 >= managed && !force) {
		throw new Error(
			`would pause ${String(p.pause.length)} of ${String(managed)} managed monitors; pass --force if that is right`,
		);
	}

	if (apply) {
		let dockerHost =
			kuma.dockerHosts.find((h) => h.dockerDaemon === "/var/run/docker.sock")?.id ?? null;

		if (dockerHost === null && p.desired.some((d) => d.target.type === "docker")) {
			const added = await kuma.call(
				"addDockerHost",
				{ name: "rackbaby (.14)", dockerType: "socket", dockerDaemon: "/var/run/docker.sock" },
				null,
			);

			dockerHost = added.id ?? null;
		}

		const k = kuma;
		// One change at a time: Kuma starts each monitor as it saves it, and the lab box has 4 CPUs. Resume comes
		// after edit, which leaves a paused monitor paused.
		const steps = [
			...p.create.map((d) => () => k.call("add", created(d, dockerHost))),
			...p.update.map(
				(u) => () =>
					k.call("editMonitor", {
						...edited(k.monitors[u.id] ?? {}, u.desired, dockerHost),
						id: u.id,
					}),
			),
			...p.resume.map((id) => () => k.call("resumeMonitor", id)),
			...p.pause.map((x) => () => k.call("pauseMonitor", x.id)),
		];

		await steps.reduce<Promise<unknown>>((done, step) => done.then(step), Promise.resolve());
		console.log("applied");
	} else {
		console.log("dry run; pass --apply to write");
	}
} finally {
	kuma?.close();
	tunnel.kill();
}
