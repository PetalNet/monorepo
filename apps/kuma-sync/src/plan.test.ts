import { describe, expect, it } from "vitest";

import {
	afterApply,
	created,
	edited,
	parseSnapshot,
	plan,
	probeTargets,
	type AuthentikApp,
	type Config,
	type KumaMonitor,
	type Listeners,
	type Snapshot,
} from "./plan.ts";

const config: Config = {
	domains: ["example.dev"],
	skip: String.raw`\b(demo|preview)\b`,
	self: "10.0.0.14",
};

const listeners: Listeners = {
	containers: new Map([
		[4173, "board-app"],
		[9000, "auth-server"],
	]),
	lanPorts: new Set([32810]),
	loopbackPorts: new Set([7682]),
};

const proxy = (slug: string, name: string, url: string): AuthentikApp => ({
	slug,
	name,
	launch_url: url,
	provider_obj: { component: "ak-provider-proxy-form" },
});

// A forward-auth app: the outpost callback goes to Authentik, a higher-priority path router goes elsewhere, a
// redirect router has no servers, and the plain Host router is the app.
const routers = [
	{
		name: "board-outpost@file",
		rule: "Host(`board.example.dev`) && PathPrefix(`/outpost.goauthentik.io/`)",
		service: "auth",
		priority: 100,
	},
	{
		name: "board-script@file",
		rule: "Host(`board.example.dev`) && Path(`/js/script.js`)",
		service: "analytics",
		priority: 90,
	},
	{
		name: "board-redirect@file",
		rule: "Host(`board.example.dev`)",
		service: "noop@internal",
		priority: 20,
	},
	{ name: "board@file", rule: "Host(`board.example.dev`)", service: "board", priority: 10 },
	{
		name: "media@file",
		rule: "Host(`media.example.dev`) || Host(`tv.example.dev`)",
		service: "media",
	},
	{ name: "cloud@file", rule: "Host(`cloud.example.dev`)", service: "cloud" },
	{ name: "local@file", rule: "Host(`local.example.dev`)", service: "local" },
	{ name: "dead@file", rule: "Host(`dead.example.dev`)", service: "dead" },
	{ name: "democracy@file", rule: "Host(`democracy.example.dev`)", service: "media" },
];
const services = [
	{ name: "auth@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:9000" }] } },
	{ name: "analytics@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:8000" }] } },
	{ name: "noop@internal" },
	{ name: "board@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:4173" }] } },
	{ name: "media@file", loadBalancer: { servers: [{ url: "http://10.0.0.15:8096" }] } },
	{ name: "cloud@file", loadBalancer: { servers: [{ url: "h2c://127.0.0.1:32810/" }] } },
	{ name: "local@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:7682" }] } },
	{ name: "dead@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:8093" }] } },
];

const apps = [
	{
		slug: "board-oidc",
		name: "Board (OIDC)",
		launch_url: "https://board.example.dev",
		provider_obj: { component: "ak-provider-oauth2-form" },
	},
	proxy("board", "Board", "https://board.example.dev/"),
	proxy("tv", "TV", "https://tv.example.dev"),
	proxy("cloud", "Cloud", "https://cloud.example.dev"),
	proxy("local", "Local", "https://local.example.dev"),
	proxy("dead", "Dead", "https://dead.example.dev"),
	proxy("democracy", "Democracy", "https://democracy.example.dev"),
	proxy("board-demo", "Board demo", "https://board-demo.example.dev"),
	proxy("gone", "Gone", "https://gone.example.dev"),
	{ slug: "chat", name: "Chat client", launch_url: "https://chat.other.com" },
	{ slug: "native", name: "Native", launch_url: "dev.example.native:" },
];

const snapshot: Snapshot = { apps, routers, services, listeners };

describe("plan", () => {
	const p = plan(snapshot, [], config);
	const by = (host: string) => p.desired.find((d) => d.host === host);

	it("checks the container behind a forward-auth app, past the outpost, path and redirect routers", () => {
		expect(by("board.example.dev")).toEqual({
			host: "board.example.dev",
			name: "Board",
			slugs: ["board", "board-oidc"],
			target: { type: "docker", docker_container: "board-app" },
		});
	});

	it("treats only an outpost path as the outpost, not the string anywhere in the rule", () => {
		const sneaky = [
			{
				name: "x@file",
				rule: "Host(`x.example.dev`) && HeadersRegexp(`Referer`, `evil.com/?outpost.goauthentik.io`)",
				service: "board",
			},
		];

		const x = plan(
			{ ...snapshot, apps: [proxy("x", "X", "https://x.example.dev")], routers: sneaky },
			[],
			config,
		);

		expect(x.desired[0]?.target).toEqual({ type: "docker", docker_container: "board-app" });
	});

	it("finds a host listed second in a router rule and keeps a remote backend's address", () => {
		expect(by("tv.example.dev")?.target).toEqual({ type: "http", url: "http://10.0.0.15:8096" });
	});

	it("rewrites a LAN-wide loopback backend to an http URL on the host address Kuma can reach", () => {
		expect(by("cloud.example.dev")?.target).toEqual({
			type: "http",
			url: "http://10.0.0.14:32810/",
		});
	});

	it("gives an app that listens only on loopback a push target for kuma-probe", () => {
		expect(by("local.example.dev")?.target).toEqual({
			type: "push",
			url: "http://127.0.0.1:7682/",
		});

		const v6 = plan(
			{
				...snapshot,
				apps: [{ slug: "l", name: "L", launch_url: "https://local.example.dev" }],
				services: [
					{ name: "local@file", loadBalancer: { servers: [{ url: "http://[::1]:7682/" }] } },
				],
			},
			[],
			config,
		);

		expect(v6.desired[0]?.target).toEqual({ type: "push", url: "http://[::1]:7682/" });
	});

	it("skips what it cannot or should not check, with the reason, matching demo only as a word", () => {
		expect(p.skipped.map((s) => [s.host, s.reason])).toEqual([
			["board-demo.example.dev", "demo or preview"],
			["chat.other.com", "outside the lab's domains"],
			["dead.example.dev", "nothing listens on port 8093"],
			["gone.example.dev", "no Traefik route"],
		]);

		expect(p.desired.map((d) => d.host)).toEqual([
			"board.example.dev",
			"cloud.example.dev",
			"democracy.example.dev",
			"local.example.dev",
			"tv.example.dev",
		]);
	});
});

describe("reconcile", () => {
	const first = plan(snapshot, [], config);
	const wanted = (host: string) => {
		const d = first.desired.find((x) => x.host === host);

		if (!d) {
			throw new Error(`no desired monitor for ${host}`);
		}

		return d;
	};

	// A monitor as kuma-sync created it, the way Kuma's monitorList returns it.
	const as = (id: number, host: string, over: Partial<KumaMonitor> = {}): KumaMonitor => ({
		...created(wanted(host), 1, `tok-${host}`),
		id,
		active: true,
		...over,
	});

	const all = () => first.desired.map((d, i) => as(i + 1, d.host));
	const unchanged = (p: ReturnType<typeof plan>) => [p.create, p.update, p.resume, p.pause];

	it("doesn't rewrite a monitor when Authentik returns the same apps in another order", () => {
		const reordered = { ...snapshot, apps: snapshot.apps.toReversed() };

		expect(unchanged(plan(reordered, all(), config))).toEqual([[], [], [], []]);

		// Two differently named non-proxy apps on one host: the name must not follow Authentik's order.
		const twins = [
			{ slug: "tv-b", name: "Beta", launch_url: "https://tv.example.dev" },
			{ slug: "tv-a", name: "Alpha", launch_url: "https://tv.example.dev" },
		];
		const names = [twins, twins.toReversed()].map(
			(order) => plan({ ...snapshot, apps: order }, [], config).desired[0]?.name,
		);

		expect(names).toEqual(["Alpha", "Alpha"]);
	});

	it("creates everything on an empty Kuma and nothing on a second run", () => {
		expect(first.create).toHaveLength(5);
		expect(unchanged(plan(snapshot, all(), config))).toEqual([[], [], [], []]);
	});

	it("keeps the monitor of an app whose container is down", () => {
		const down = {
			...snapshot,
			listeners: {
				containers: new Map(),
				lanPorts: listeners.lanPorts,
				loopbackPorts: new Set<number>(),
			},
		};
		const p = plan(down, all(), config);

		expect(p.skipped.find((s) => s.host === "board.example.dev")?.reason).toMatch(
			/nothing listens/,
		);

		expect(p.skipped.find((s) => s.host === "local.example.dev")?.reason).toMatch(
			/nothing listens/,
		);

		expect(unchanged(p)).toEqual([[], [], [], []]);
	});

	it("updates a monitor whose backend moved, and pauses only one whose app left Authentik", () => {
		const monitors = [
			as(1, "board.example.dev", { docker_container: "old-board" }),
			...all().slice(1),
			{
				id: 8,
				name: "Old",
				type: "http",
				url: "http://x",
				description: "kuma-sync old.example.dev (authentik: old)",
				active: true,
			},
			{
				id: 9,
				name: "Older",
				type: "http",
				url: "http://x",
				description: "kuma-sync older.example.dev (authentik: o)",
				active: false,
			},
		];
		const p = plan(snapshot, monitors, config);

		expect(p.update.map((u) => u.id)).toEqual([1]);
		expect(p.pause).toEqual([{ id: 8, host: "old.example.dev" }]);
	});

	it("resumes a paused monitor whose app is back", () => {
		const monitors = [as(1, "board.example.dev", { active: false }), ...all().slice(1)];

		expect(plan(snapshot, monitors, config).resume).toEqual([1]);
	});

	it("never touches a hand-made monitor, but reports one on a managed host", () => {
		const hand = {
			id: 9,
			name: "Board (public)",
			type: "http",
			url: "https://board.example.dev/",
			description: null,
		};
		const p = plan(snapshot, [hand], config);

		expect(p.overlaps).toEqual([{ id: 9, name: "Board (public)", host: "board.example.dev" }]);
		expect([...p.update, ...p.pause].some((x) => x.id === 9)).toBe(false);
	});

	it("keeps what a person tuned when it edits a monitor", () => {
		const existing = {
			id: 1,
			name: "Old",
			notificationIDList: { 3: true },
			parent: 7,
			interval: 300,
			maxretries: 5,
		};
		const out = edited(existing, wanted("board.example.dev"), 2, "unused");

		expect(out).toMatchObject({
			notificationIDList: { 3: true },
			parent: 7,
			interval: 300,
			maxretries: 5,
		});

		expect(out).toMatchObject({
			name: "Board",
			type: "docker",
			docker_container: "board-app",
			docker_host: 2,
		});
	});
});

describe("push monitors", () => {
	const first = plan(snapshot, [], config);
	const local = first.desired.find((d) => d.host === "local.example.dev");

	if (!local) {
		throw new Error("no local");
	}

	it("creates one with a push token and an interval twice kuma-probe's minute", () => {
		expect(created(local, 1, "tok")).toMatchObject({
			type: "push",
			pushToken: "tok",
			interval: 120,
			url: "http://127.0.0.1:7682/",
		});
	});

	it("keeps an existing push token when it edits, and gives one to a monitor that becomes push", () => {
		expect(edited({ id: 3, pushToken: "kept" }, local, 1, "new")).toMatchObject({
			pushToken: "kept",
		});

		expect(edited({ id: 3, type: "http", interval: 60 }, local, 1, "new")).toMatchObject({
			type: "push",
			pushToken: "new",
			interval: 120,
		});

		expect(
			edited({ id: 3, type: "push", interval: 300, pushToken: "k" }, local, 1, "n"),
		).toMatchObject({
			interval: 300,
		});
	});

	it("lists every active managed push monitor for kuma-probe, and nothing else", () => {
		const push = { ...created(local, 1, "tok"), id: 1, active: true };
		const monitors: KumaMonitor[] = [
			push,
			{ ...push, id: 2, active: false },
			{ ...push, id: 3, description: "hand-made", pushToken: "hand" },
			{ ...push, id: 4, pushToken: null },
			{
				id: 5,
				name: "Board",
				type: "http",
				url: "http://x/",
				description: "kuma-sync board.example.dev (authentik: b)",
				active: true,
			},
		];

		expect(probeTargets(monitors)).toEqual([
			{ host: "local.example.dev", url: "http://127.0.0.1:7682/", token: "tok" },
		]);
	});
});

describe("afterApply feeds kuma-probe", () => {
	const local = plan(snapshot, [], config).desired.find((d) => d.host === "local.example.dev");

	if (!local) {
		throw new Error("no local");
	}

	const push = (id: number, token: string, active = true): KumaMonitor => ({
		...created(local, 1, token),
		id,
		active,
	});

	it("lists new and converted push monitors with their payload tokens, and drops paused ones", () => {
		const http: KumaMonitor = {
			id: 4,
			name: "Local",
			type: "http",
			url: "http://x/",
			description: "kuma-sync local.example.dev (authentik: l)",
			active: true,
		};
		const existing: KumaMonitor[] = [
			push(1, "keep"),
			push(2, "to-pause"),
			push(3, "to-resume", false),
			http,
			{ ...push(5, "hand"), description: "hand-made" },
		];
		const converted = { ...edited({ ...http }, local, 1, "converted"), id: 4 };
		const after = afterApply(existing, [created(local, 1, "new")], [converted], [3], [2]);

		expect(
			probeTargets(after)
				.map((t) => t.token)
				.toSorted(),
		).toEqual(["converted", "keep", "new", "to-resume"]);
	});
});

describe("parseSnapshot", () => {
	it("reads published container ports and LAN-wide listeners, and rejects a short answer", () => {
		const ps = [
			{ Names: "board-app", Ports: "127.0.0.1:4173->4173/tcp, 10.0.0.14:2283->2283/tcp" },
		];
		const ss = ["0.0.0.0:32810", "127.0.0.1:7682", "[::]:9010", "*:8080"];
		const stdout = `${[[], [], [], ps, ss].map((x) => JSON.stringify(x)).join("\n")}\n`;
		const s = parseSnapshot(stdout);

		expect([...s.listeners.containers]).toEqual([
			[4173, "board-app"],
			[2283, "board-app"],
		]);

		expect([...s.listeners.lanPorts]).toEqual([32810, 9010, 8080]);
		expect([...s.listeners.loopbackPorts]).toEqual([7682]);
		expect(() => parseSnapshot("[]\n[]\n")).toThrow(/expected 5 lines/);
	});
});
