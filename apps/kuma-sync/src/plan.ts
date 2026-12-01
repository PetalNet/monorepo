// Works out which Kuma monitors the lab's Authentik apps need, and what to change to get there.
// Pure: every input is a snapshot, so the whole plan can be tested and printed before anything is written.

export interface AuthentikApp {
	slug: string;
	name: string;
	launch_url?: string | null;
	meta_launch_url?: string | null;
	provider_obj?: { component?: string } | null;
}

export interface TraefikRouter {
	name: string;
	rule?: string;
	service: string;
	priority?: number;
	status?: string;
}

export interface TraefikService {
	name: string;
	loadBalancer?: { servers?: { url: string }[] };
}

export interface KumaMonitor {
	id: number;
	name: string;
	type: string;
	description?: string | null;
	url?: string | null;
	docker_container?: string | null;
	docker_host?: number | null;
	active?: boolean | number;
	pushToken?: string | null;
	interval?: number;
	maxretries?: number;
}

export interface Config {
	// Hosts under these domains are lab apps; anything else (chatgpt.com, claude.ai) is an OAuth client.
	domains: string[];
	// Matched against each app's slug and name: demos and previews get no monitor (Eli's call).
	skip: string;
	// The docker host's own address, where Traefik's 127.0.0.1 backends listen.
	self: string;
}

// What .14 exposes: published container ports, ports listening on every address, and ports listening on
// loopback only (which only kuma-probe on .14 can reach).
export interface Listeners {
	containers: Map<number, string>;
	lanPorts: Set<number>;
	loopbackPorts: Set<number>;
}

export interface Snapshot {
	apps: AuthentikApp[];
	routers: TraefikRouter[];
	services: TraefikService[];
	listeners: Listeners;
}

// A push target is probed by kuma-probe on .14 (PetalNet/petalnet-infra scripts/kuma-probe), which pushes the
// result to the monitor.
export type Target =
	| { type: "docker"; docker_container: string }
	| { type: "http"; url: string }
	| { type: "push"; url: string };

export interface Desired {
	host: string;
	name: string;
	slugs: string[];
	target: Target;
}

export interface Skipped {
	host: string;
	slugs: string[];
	reason: string;
}

export interface Plan {
	desired: Desired[];
	skipped: Skipped[];
	create: Desired[];
	update: { id: number; desired: Desired }[];
	resume: number[];
	// Only monitors whose app has left Authentik (or became a demo). A lab app whose backend is down or has no
	// route keeps its monitor: a down app is what the monitor is for.
	pause: { id: number; host: string }[];
	// Hand-made monitors that already look at a managed host: left alone, listed for a person to retire.
	overlaps: { id: number; name: string; host: string }[];
}

const MARK = "kuma-sync ";

const description = (d: Desired) => `${MARK}${d.host} (authentik: ${d.slugs.join(", ")})`;

export const managedHost = (m: KumaMonitor) =>
	m.description?.startsWith(MARK) ? (m.description.slice(MARK.length).split(" ")[0] ?? null) : null;

const hostOf = (url: string | null | undefined) => {
	if (!url || !/^https?:\/\//.test(url)) {
		return null;
	}

	try {
		return new URL(url).hostname;
	} catch {
		return null;
	}
};

const routerHosts = (rule: string) =>
	[...rule.matchAll(/Host\(([^)]*)\)/g)].flatMap((m) =>
		[...(m[1] ?? "").matchAll(/`([^`]+)`/g)].map((h) => h[1]),
	);

// Authentik's forward-auth callback is a path on the app's own host: PathPrefix(`/outpost.goauthentik.io/`).
const isOutpost = (rule: string) =>
	[...rule.matchAll(/Path(?:Prefix)?\(`([^`]*)`\)/g)].some((m) =>
		(m[1] ?? "").startsWith("/outpost.goauthentik.io/"),
	);

// The router that serves the app's pages: never Authentik's outpost callback, a plain Host rule over a
// path-specific one (an analytics script or API path routed elsewhere is not the app), and the first one whose
// service has a server (an http-to-https redirect router has none).
function backend(host: string, routers: TraefikRouter[], services: TraefikService[]) {
	const candidates = routers
		.flatMap((r) => (r.status !== "disabled" && r.rule ? [{ ...r, rule: r.rule }] : []))
		.filter((r) => routerHosts(r.rule).includes(host) && !isOutpost(r.rule))
		.toSorted((a, b) => {
			const pa = a.rule.includes("Path") ? 1 : 0;
			const pb = b.rule.includes("Path") ? 1 : 0;

			return pa - pb || (b.priority ?? 0) - (a.priority ?? 0);
		});

	for (const router of candidates) {
		const provider = router.name.split("@")[1];
		const name =
			router.service.includes("@") || !provider ? router.service : `${router.service}@${provider}`;
		const service = services.find((s) => s.name === name || s.name === router.service);
		const url = service?.loadBalancer?.servers?.[0]?.url;

		if (url) {
			return url;
		}
	}

	return null;
}

function target(url: string, config: Config, listeners: Listeners): Target | string {
	const u = new URL(url);
	const scheme = u.protocol === "https:" ? "https:" : "http:";

	if (u.hostname.endsWith(".ts.net")) {
		return "served from a Mac over Tailscale, which sleeps";
	}

	if (!["127.0.0.1", "localhost", "[::1]", config.self].includes(u.hostname)) {
		return { type: "http", url: scheme === u.protocol ? url : `${scheme}//${u.host}${u.pathname}` };
	}

	const port = Number(u.port || (scheme === "https:" ? 443 : 80));
	const container = listeners.containers.get(port);

	if (container) {
		return { type: "docker", docker_container: container };
	}

	if (listeners.lanPorts.has(port)) {
		return { type: "http", url: `${scheme}//${config.self}:${String(port)}${u.pathname}` };
	}

	if (listeners.loopbackPorts.has(port)) {
		// Traefik reaches it on the route's own loopback address, so kuma-probe does too.
		const loopback = u.hostname === "[::1]" ? "[::1]" : "127.0.0.1";

		return { type: "push", url: `${scheme}//${loopback}:${String(port)}${u.pathname}` };
	}

	return `nothing listens on port ${String(port)}`;
}

export function plan(snapshot: Snapshot, monitors: KumaMonitor[], config: Config): Plan {
	const { apps, routers, services, listeners } = snapshot;
	const skip = new RegExp(config.skip, "i");
	const byHost = new Map<string, AuthentikApp[]>();

	for (const app of apps) {
		const host = hostOf(app.launch_url ?? app.meta_launch_url);

		if (host) {
			byHost.set(host, [...(byHost.get(host) ?? []), app]);
		}
	}

	const desired: Desired[] = [];
	const skipped: Skipped[] = [];
	// Lab apps that should have a monitor, whether or not this run could resolve their backend.
	const lab = new Set<string>();

	for (const [host, group] of [...byHost].toSorted(([a], [b]) => a.localeCompare(b))) {
		const slugs = group.map((a) => a.slug);
		const no = (reason: string) => skipped.push({ host, slugs, reason });

		if (!config.domains.some((d) => host === d || host.endsWith(`.${d}`))) {
			no("outside the lab's domains");

			continue;
		}

		// Sorted by slug: Authentik's order for apps on one host isn't stable, and the name and slugs must be.
		const live = group
			.filter((a) => !skip.test(a.slug) && !skip.test(a.name))
			.toSorted((a, b) => a.slug.localeCompare(b.slug, "en"));

		if (live.length === 0) {
			no("demo or preview");

			continue;
		}

		lab.add(host);
		const url = backend(host, routers, services);

		if (!url) {
			no("no Traefik route");

			continue;
		}

		const t = target(url, config, listeners);

		if (typeof t === "string") {
			no(t);

			continue;
		}

		// The proxy app's name is the human one; its OIDC twin is usually "<name> (OIDC)".
		const named =
			live.find((a) => a.provider_obj?.component === "ak-provider-proxy-form") ?? live[0];

		desired.push({
			host,
			name: named?.name ?? host,
			slugs: live.map((a) => a.slug),
			target: t,
		});
	}

	const managed = new Map<string, KumaMonitor>();

	for (const m of monitors) {
		const host = managedHost(m);

		if (host) {
			managed.set(host, m);
		}
	}

	const wanted = new Set(desired.map((d) => d.host));

	const create: Desired[] = [];
	const update: Plan["update"] = [];
	const resume: number[] = [];

	for (const d of desired) {
		const m = managed.get(d.host);

		if (!m) {
			create.push(d);

			continue;
		}

		if (differs(m, d)) {
			update.push({ id: m.id, desired: d });
		}

		if (!m.active) {
			resume.push(m.id);
		}
	}

	const pause = [...managed]
		.filter(([host, m]) => !lab.has(host) && Boolean(m.active))
		.map(([host, m]) => ({ id: m.id, host }));
	const overlaps = monitors
		.filter((m) => !managedHost(m))
		.flatMap((m) => {
			const host = hostOf(m.url);

			return host && wanted.has(host) ? [{ id: m.id, name: m.name, host }] : [];
		});

	return { desired, skipped, create, update, resume, pause, overlaps };
}

function differs(m: KumaMonitor, d: Desired) {
	if (m.name !== d.name || m.type !== d.target.type || m.description !== description(d)) {
		return true;
	}

	return d.target.type === "docker"
		? m.docker_container !== d.target.docker_container
		: m.url !== d.target.url;
}

// The fields kuma-sync owns. An update sends only these over the existing monitor, so notifications, groups,
// intervals and anything else a person tuned stay as they are.
function owned(d: Desired, dockerHost: number | null) {
	return {
		type: d.target.type,
		name: d.name,
		description: description(d),
		url: d.target.type === "docker" ? "https://" : d.target.url,
		docker_container: d.target.type === "docker" ? d.target.docker_container : "",
		docker_host: d.target.type === "docker" ? dockerHost : null,
	};
}

// A monitor that becomes a push monitor takes kuma-probe's interval, and keeps its push token or takes the new one.
export const edited = (
	existing: Record<string, unknown>,
	d: Desired,
	dockerHost: number | null,
	token: string,
) => ({
	...existing,
	...owned(d, dockerHost),
	...(d.target.type === "push" && existing["type"] !== "push" ? { interval: 120 } : {}),
	...(d.target.type === "push" && !existing["pushToken"] ? { pushToken: token } : {}),
});

// Kuma's own form defaults for a new monitor, shared with the heartbeat monitors (heartbeats.ts).
export const monitorDefaults = {
	parent: null,
	method: "GET",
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

// A new monitor, from Kuma's own form defaults. A backend that answers at all (even 401 or a redirect to its
// login) is up; a refused connection, timeout or 5xx is down. No notification yet: alert delivery is the
// one-bot step of the plan.
export function created(d: Desired, dockerHost: number | null, token: string) {
	return {
		...owned(d, dockerHost),
		// kuma-probe pushes every minute; Kuma marks a push monitor down when no push arrives in an interval.
		...(d.target.type === "push" ? { pushToken: token } : {}),
		...monitorDefaults,
		interval: d.target.type === "push" ? 120 : 60,
	};
}

// The docker host's answer: one JSON line each for the Authentik apps, Traefik routers, Traefik services,
// `docker ps` and the listening addresses.
export function parseSnapshot(stdout: string): Snapshot {
	const lines = stdout.split("\n").filter(Boolean);

	if (lines.length !== 5) {
		throw new Error(`expected 5 lines from the docker host, got ${String(lines.length)}`);
	}

	const [apps, routers, services, ps, ss] = lines.map((l): unknown => JSON.parse(l)) as [
		AuthentikApp[],
		TraefikRouter[],
		TraefikService[],
		{ Names: string; Ports: string }[],
		string[],
	];
	const listeners: Listeners = {
		containers: new Map(),
		lanPorts: new Set(),
		loopbackPorts: new Set(),
	};

	for (const { Names, Ports } of ps) {
		for (const m of Ports.matchAll(/(?:[\d.]+|\[::\]):(\d+)->\d+\/tcp/g)) {
			listeners.containers.set(Number(m[1]), Names);
		}
	}

	for (const addr of ss) {
		const m = /^(0\.0\.0\.0|\*|\[::\]|127\.0\.0\.1|\[::1\]):(\d+)$/.exec(addr);

		if (m) {
			(m[1] === "127.0.0.1" || m[1] === "[::1]" ? listeners.loopbackPorts : listeners.lanPorts).add(
				Number(m[2]),
			);
		}
	}

	return { apps, routers, services, listeners };
}

interface ProbeTarget {
	host: string;
	url: string;
	token: string;
}

// kuma-probe's list: every active push monitor kuma-sync owns. An app that stops listening keeps its monitor and
// stays on the list, so the probe pushes down instead of going quiet.
export function probeTargets(monitors: KumaMonitor[]): ProbeTarget[] {
	return monitors.flatMap((m) => {
		const host = managedHost(m);

		return host && m.type === "push" && m.active && m.url && m.pushToken
			? [{ host, url: m.url, token: m.pushToken }]
			: [];
	});
}

// What Kuma holds once an apply's steps are done: its monitors, with the edits, new monitors, resumes and pauses.
export function afterApply(
	monitors: KumaMonitor[],
	creates: Record<string, unknown>[],
	edits: (Record<string, unknown> & { id: number })[],
	resume: number[],
	pause: number[],
): KumaMonitor[] {
	const after = new Map<number | string, KumaMonitor>(monitors.map((m) => [m.id, m]));

	for (const [i, m] of creates.entries()) {
		after.set(`new-${String(i)}`, { ...m, id: 0, active: true } as KumaMonitor);
	}

	for (const m of edits) {
		after.set(m.id, m as unknown as KumaMonitor);
	}

	for (const [ids, active] of [
		[resume, true],
		[pause, false],
	] as const) {
		for (const id of ids) {
			const m = after.get(id);

			if (m) {
				after.set(id, { ...m, active });
			}
		}
	}

	return [...after.values()];
}
