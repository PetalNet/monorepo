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
}

export interface Config {
	// Hosts under these domains are lab apps; anything else (chatgpt.com, claude.ai) is an OAuth client.
	domains: string[];
	// Matched against each app's slug and name: demos and previews get no monitor (Eli's call).
	skip: string;
	// The docker host's own address, where Traefik's 127.0.0.1 backends listen.
	self: string;
}

// What .14 exposes: published container ports, and which other ports listen on every address.
export interface Listeners {
	containers: Map<number, string>;
	lanPorts: Set<number>;
}

export type Target = { type: "docker"; docker_container: string } | { type: "http"; url: string };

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
	pause: { id: number; host: string }[];
	// Hand-made monitors that already look at a managed host: left alone, listed for a person to retire.
	overlaps: { id: number; name: string; host: string }[];
}

const MARK = "kuma-sync ";

export const description = (d: Desired) => `${MARK}${d.host} (authentik: ${d.slugs.join(", ")})`;

export const managedHost = (m: KumaMonitor) =>
	m.description?.startsWith(MARK) ? (m.description.slice(MARK.length).split(" ")[0] ?? null) : null;

const hostOf = (url: string | null | undefined) => {
	if (!url || !/^https?:\/\//.test(url)) return null;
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

// The router that serves the app's pages: never Authentik's outpost callback, and a plain Host rule over a
// path-specific one (an analytics script or API path routed elsewhere is not the app).
export function backend(host: string, routers: TraefikRouter[], services: TraefikService[]) {
	const candidates = routers
		.filter((r) => r.status !== "disabled" && r.rule && routerHosts(r.rule).includes(host))
		.filter((r) => !r.rule!.includes("outpost.goauthentik.io"))
		.sort((a, b) => {
			const pa = /Path/.test(a.rule!) ? 1 : 0;
			const pb = /Path/.test(b.rule!) ? 1 : 0;
			return pa - pb || (b.priority ?? 0) - (a.priority ?? 0);
		});
	const router = candidates[0];
	if (!router) return null;
	const provider = router.name.split("@")[1];
	const name =
		router.service.includes("@") || !provider ? router.service : `${router.service}@${provider}`;
	const service = services.find((s) => s.name === name || s.name === router.service);
	return service?.loadBalancer?.servers?.[0]?.url ?? null;
}

export function target(url: string, config: Config, listeners: Listeners): Target | string {
	const u = new URL(url);
	if (u.hostname.endsWith(".ts.net")) return "served from a Mac over Tailscale, which sleeps";
	if (!["127.0.0.1", "localhost", config.self].includes(u.hostname)) return { type: "http", url };
	const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
	const container = listeners.containers.get(port);
	if (container) return { type: "docker", docker_container: container };
	if (listeners.lanPorts.has(port))
		return { type: "http", url: `${u.protocol}//${config.self}:${port}${u.pathname}` };
	return `listens on ${u.hostname}:${port} only, which Kuma's container can't reach`;
}

export function plan(
	apps: AuthentikApp[],
	routers: TraefikRouter[],
	services: TraefikService[],
	listeners: Listeners,
	monitors: KumaMonitor[],
	config: Config,
): Plan {
	const skip = new RegExp(config.skip, "i");
	const byHost = new Map<string, AuthentikApp[]>();
	for (const app of apps) {
		const host = hostOf(app.launch_url ?? app.meta_launch_url);
		if (host) byHost.set(host, [...(byHost.get(host) ?? []), app]);
	}

	const desired: Desired[] = [];
	const skipped: Skipped[] = [];
	for (const [host, group] of [...byHost].sort(([a], [b]) => a.localeCompare(b))) {
		const slugs = group.map((a) => a.slug);
		const no = (reason: string) => skipped.push({ host, slugs, reason });
		if (!config.domains.some((d) => host === d || host.endsWith(`.${d}`))) {
			no("outside the lab's domains");
			continue;
		}
		const live = group.filter((a) => !skip.test(a.slug) && !skip.test(a.name));
		if (live.length === 0) {
			no("demo or preview");
			continue;
		}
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
			live.find((a) => a.provider_obj?.component === "ak-provider-proxy-form") ?? live[0]!;
		desired.push({ host, name: named.name, slugs: live.map((a) => a.slug), target: t });
	}

	const managed = new Map<string, KumaMonitor>();
	for (const m of monitors) {
		const host = managedHost(m);
		if (host) managed.set(host, m);
	}
	const wanted = new Set(desired.map((d) => d.host));

	const create: Desired[] = [];
	const update: Plan["update"] = [];
	for (const d of desired) {
		const m = managed.get(d.host);
		if (!m) create.push(d);
		else if (differs(m, d)) update.push({ id: m.id, desired: d });
	}
	const pause = [...managed]
		.filter(([host, m]) => !wanted.has(host) && Boolean(m.active))
		.map(([host, m]) => ({ id: m.id, host }));
	const overlaps = monitors
		.filter((m) => !managedHost(m))
		.flatMap((m) => {
			const host = hostOf(m.url);
			return host && wanted.has(host) ? [{ id: m.id, name: m.name, host }] : [];
		});

	return { desired, skipped, create, update, pause, overlaps };
}

function differs(m: KumaMonitor, d: Desired) {
	if (m.name !== d.name || m.type !== d.target.type || m.description !== description(d))
		return true;
	return d.target.type === "docker"
		? m.docker_container !== d.target.docker_container
		: m.url !== d.target.url;
}
