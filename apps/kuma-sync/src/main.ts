// kuma-sync: give every Authentik app on the lab a Kuma monitor that checks the app itself, and keep them in step.
//
//   kuma-sync [--apply] [--host docker@10.10.10.14]
//
// Without --apply it prints the plan and changes nothing. Everything is read on the docker host over one ssh
// call, so the Authentik token never leaves it; Kuma is reached through an ssh port forward.

import { spawn, spawnSync } from "node:child_process";

import { Kuma } from "./kuma.ts";
import { description, plan, type Config, type Desired, type Listeners } from "./plan.ts";

const config: Config = {
	domains: ["petalcat.dev", "petalcat.net"],
	skip: "demo|preview|prototype|maint-bypass",
	self: "10.10.10.14",
};

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const host = args.includes("--host") ? args[args.indexOf("--host") + 1]! : "docker@10.10.10.14";

// One remote call prints one JSON line per source. The token is read and used on the docker host only.
const remote = String.raw`set -e
T=$(~/.local/bin/vault get authentik-token)
for p in 1 2 3; do curl -sf -H "Authorization: Bearer $T" "http://127.0.0.1:9010/api/v3/core/applications/?page_size=100&page=$p&superuser_full_list=true" || printf '{"results":[]}'; echo; done
curl -sf "http://127.0.0.1:8080/api/http/routers?per_page=1000"; echo
curl -sf "http://127.0.0.1:8080/api/http/services?per_page=1000"; echo
docker ps --format '{{json .}}' | jq -sc 'map({Names, Ports})'
ss -ltnH | awk '{print $4}' | jq -Rsc 'split("\n") | map(select(. != ""))'`;

// The script travels as base64 so no shell on the way expands it, and its errors are not echoed: a shell that
// expanded the token line would print the token.
const script = Buffer.from(remote).toString("base64");
const out = spawnSync(
	"ssh",
	["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, `echo ${script} | base64 -d | bash`],
	{
		encoding: "utf8",
		maxBuffer: 64 << 20,
	},
);
if (out.status !== 0) throw new Error(`reading the docker host failed (ssh exit ${out.status})`);
const lines = out.stdout
	.split("\n")
	.filter(Boolean)
	.map((l) => JSON.parse(l));
const ps = lines.at(-2) as { Names: string; Ports: string }[];
const ss = lines.at(-1) as string[];
const services = lines.at(-3);
const routers = lines.at(-4);
const apps = lines.slice(0, -4).flatMap((page) => page.results);

const listeners: Listeners = { containers: new Map(), lanPorts: new Set() };
for (const { Names, Ports } of ps)
	for (const m of Ports.matchAll(/(?:[\d.]+|\[::\]):(\d+)->\d+\/tcp/g))
		listeners.containers.set(Number(m[1]), Names);
for (const addr of ss) {
	const m = /^(0\.0\.0\.0|\*|\[::\]):(\d+)$/.exec(addr);
	if (m) listeners.lanPorts.add(Number(m[2]));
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
		`${port}:127.0.0.1:3001`,
		host,
	],
	{ stdio: "ignore" },
);
let kuma: Kuma | undefined;
try {
	for (let i = 0; !kuma; i++) {
		await new Promise((r) => setTimeout(r, 500));
		kuma = await Kuma.connect(`http://127.0.0.1:${port}`).catch((e) => {
			if (i > 20) throw e;
			return undefined;
		});
	}
	const p = plan(apps, routers, services, listeners, Object.values(kuma.monitors), config);

	const show = (d: Desired) =>
		`${d.name} <${d.host}> ${d.target.type === "docker" ? `container ${d.target.docker_container}` : d.target.url}`;
	console.log(
		`${p.desired.length} apps to monitor: ${p.create.length} new, ${p.update.length} changed, ${p.pause.length} to pause`,
	);
	for (const d of p.create) console.log(`  + ${show(d)}`);
	for (const u of p.update) console.log(`  ~ #${u.id} ${show(u.desired)}`);
	for (const x of p.pause) console.log(`  - #${x.id} ${x.host} (no longer an Authentik app)`);
	console.log(`${p.skipped.length} hosts skipped:`);
	for (const s of p.skipped) console.log(`  . ${s.host} (${s.slugs.join(", ")}): ${s.reason}`);
	if (p.overlaps.length) console.log(`hand-made monitors on a managed host, left as they are:`);
	for (const o of p.overlaps) console.log(`  = #${o.id} ${o.name} <${o.host}>`);

	if (!apply) {
		console.log("dry run; pass --apply to write");
	} else {
		let dockerHost = kuma.dockerHosts.find((h) => h.dockerDaemon === "/var/run/docker.sock")?.id;
		if (!dockerHost && p.desired.some((d) => d.target.type === "docker"))
			dockerHost = (
				await kuma.call(
					"addDockerHost",
					{ name: "rackbaby (.14)", dockerType: "socket", dockerDaemon: "/var/run/docker.sock" },
					null,
				)
			).id;
		for (const d of p.create) await kuma.call("add", monitor(d, dockerHost ?? null));
		for (const u of p.update)
			await kuma.call("editMonitor", {
				...kuma.monitors[u.id],
				...monitor(u.desired, dockerHost ?? null),
				id: u.id,
			});
		for (const x of p.pause) await kuma.call("pauseMonitor", x.id);
		console.log("applied");
	}
} finally {
	kuma?.close();
	tunnel.kill();
}

// A new monitor, from Kuma's own form defaults. A backend that answers at all (even 401 or a redirect to its
// login) is up; a refused connection, timeout or 5xx is down. No notification yet: alert delivery is the
// one-bot step of the plan.
function monitor(d: Desired, dockerHost: number | null) {
	return {
		type: d.target.type,
		name: d.name,
		description: description(d),
		parent: null,
		url: d.target.type === "http" ? d.target.url : "https://",
		docker_container: d.target.type === "docker" ? d.target.docker_container : "",
		docker_host: d.target.type === "docker" ? dockerHost : null,
		method: "GET",
		interval: 60,
		retryInterval: 60,
		resendInterval: 0,
		maxretries: 2,
		timeout: 48,
		maxredirects: 0,
		accepted_statuscodes: ["200-299", "300-399", "400-499"],
		ignoreTls: true,
		upsideDown: false,
		expiryNotification: false,
		domainExpiryNotification: false,
		notificationIDList: {},
		active: true,
		protocol: null,
		location: "world",
		ipFamily: null,
		wsSubprotocol: "",
		saveResponse: false,
		saveErrorResponse: true,
		responseMaxLength: 1024,
		dns_resolve_type: "A",
		dns_resolve_server: "",
		proxyId: null,
		basic_auth_user: "",
		basic_auth_pass: "",
		bearer_token: "",
		authMethod: null,
		httpBodyEncoding: "json",
		kafkaProducerBrokers: [],
		kafkaProducerSaslOptions: { mechanism: "None" },
		rabbitmqNodes: [],
		conditions: [],
		cacheBust: false,
		gamedigGivenPortOnly: true,
		remote_browser: null,
		screenshot_delay: 0,
	};
}
