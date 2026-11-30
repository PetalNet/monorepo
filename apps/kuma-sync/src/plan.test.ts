import { describe, expect, it } from "vitest";

import {
	description,
	plan,
	type AuthentikApp,
	type Config,
	type KumaMonitor,
	type Listeners,
} from "./plan.ts";

const config: Config = { domains: ["example.dev"], skip: "demo|preview", self: "10.0.0.14" };

const listeners: Listeners = {
	containers: new Map([
		[4173, "board-app"],
		[9000, "auth-server"],
	]),
	lanPorts: new Set([32810]),
};

const proxy = (slug: string, name: string, url: string): AuthentikApp => ({
	slug,
	name,
	launch_url: url,
	provider_obj: { component: "ak-provider-proxy-form" },
});

// A forward-auth app: the outpost callback goes to Authentik, a higher-priority path router goes elsewhere,
// and the plain Host router is the app.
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
	{ name: "board@file", rule: "Host(`board.example.dev`)", service: "board", priority: 10 },
	{
		name: "media@file",
		rule: "Host(`media.example.dev`) || Host(`tv.example.dev`)",
		service: "media",
	},
	{ name: "cloud@file", rule: "Host(`cloud.example.dev`)", service: "cloud" },
	{ name: "local@file", rule: "Host(`local.example.dev`)", service: "local" },
];
const services = [
	{ name: "auth@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:9000" }] } },
	{ name: "analytics@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:8000" }] } },
	{ name: "board@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:4173" }] } },
	{ name: "media@file", loadBalancer: { servers: [{ url: "http://10.0.0.15:8096" }] } },
	{ name: "cloud@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:32810/" }] } },
	{ name: "local@file", loadBalancer: { servers: [{ url: "http://127.0.0.1:7682" }] } },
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
	proxy("board-demo", "Board demo", "https://board-demo.example.dev"),
	proxy("gone", "Gone", "https://gone.example.dev"),
	{ slug: "chat", name: "Chat client", launch_url: "https://chat.other.com" },
	{ slug: "native", name: "Native", launch_url: "dev.example.native:" },
];

describe("plan", () => {
	const p = plan(apps, routers, services, listeners, [], config);
	const by = (host: string) => p.desired.find((d) => d.host === host);

	it("checks the container behind a forward-auth app, not Authentik or a path route", () => {
		expect(by("board.example.dev")).toEqual({
			host: "board.example.dev",
			name: "Board",
			slugs: ["board-oidc", "board"],
			target: { type: "docker", docker_container: "board-app" },
		});
	});

	it("finds a host listed second in a router rule and keeps a remote backend's address", () => {
		expect(by("tv.example.dev")?.target).toEqual({ type: "http", url: "http://10.0.0.15:8096" });
	});

	it("rewrites a LAN-wide loopback backend to the host address Kuma can reach", () => {
		expect(by("cloud.example.dev")?.target).toEqual({
			type: "http",
			url: "http://10.0.0.14:32810/",
		});
	});

	it("skips what it cannot or should not check, with the reason", () => {
		expect(p.skipped.map((s) => [s.host, s.reason])).toEqual([
			["board-demo.example.dev", "demo or preview"],
			["chat.other.com", "outside the lab's domains"],
			["gone.example.dev", "no Traefik route"],
			["local.example.dev", "listens on 127.0.0.1:7682 only, which Kuma's container can't reach"],
		]);
		expect(p.desired.map((d) => d.host)).toEqual([
			"board.example.dev",
			"cloud.example.dev",
			"tv.example.dev",
		]);
	});
});

describe("reconcile", () => {
	const first = plan(apps, routers, services, listeners, [], config);
	const as = (id: number, host: string, over: Partial<KumaMonitor> = {}): KumaMonitor => {
		const d = first.desired.find((x) => x.host === host)!;
		return {
			id,
			name: d.name,
			type: d.target.type,
			description: description(d),
			url: d.target.type === "http" ? d.target.url : "https://",
			docker_container: d.target.type === "docker" ? d.target.docker_container : "",
			active: true,
			...over,
		};
	};

	it("creates everything on an empty Kuma and nothing on a second run", () => {
		expect(first.create).toHaveLength(3);
		const monitors = [
			as(1, "board.example.dev"),
			as(2, "cloud.example.dev"),
			as(3, "tv.example.dev"),
		];
		const again = plan(apps, routers, services, listeners, monitors, config);
		expect([again.create, again.update, again.pause]).toEqual([[], [], []]);
	});

	it("updates a monitor whose backend moved, and pauses one whose app is gone", () => {
		const monitors = [
			as(1, "board.example.dev", { docker_container: "old-board" }),
			as(2, "cloud.example.dev"),
			as(3, "tv.example.dev"),
			{
				id: 4,
				name: "Old",
				type: "http",
				url: "http://x",
				description: "kuma-sync old.example.dev (authentik: old)",
				active: 1,
			},
			{
				id: 5,
				name: "Older",
				type: "http",
				url: "http://x",
				description: "kuma-sync older.example.dev (authentik: o)",
				active: 0,
			},
		];
		const p = plan(apps, routers, services, listeners, monitors, config);
		expect(p.update.map((u) => u.id)).toEqual([1]);
		expect(p.pause).toEqual([{ id: 4, host: "old.example.dev" }]);
	});

	it("never touches a hand-made monitor, but reports one on a managed host", () => {
		const hand = {
			id: 9,
			name: "Board (public)",
			type: "http",
			url: "https://board.example.dev/",
			description: null,
		};
		const p = plan(apps, routers, services, listeners, [hand], config);
		expect(p.overlaps).toEqual([{ id: 9, name: "Board (public)", host: "board.example.dev" }]);
		expect([...p.update, ...p.pause].some((x) => x.id === 9)).toBe(false);
	});
});
