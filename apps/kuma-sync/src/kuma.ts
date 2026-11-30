// The few Socket.IO calls kuma-sync makes, spoken directly over Node's WebSocket (Engine.IO v4), so the tool has
// no dependencies. Kuma has no REST API for monitors; its own UI uses these same events.
// Kuma runs with disableAuth, so the server logs the socket in by itself and sends "autoLogin".

import type { KumaMonitor } from "./plan.ts";

export interface DockerHost {
	id: number;
	name: string;
	dockerDaemon: string;
	dockerType: string;
}

interface Ack {
	ok: boolean;
	msg?: string;
	monitorID?: number;
	id?: number;
}

export class Kuma {
	monitors: Record<string, KumaMonitor & Record<string, unknown>> = {};
	dockerHosts: DockerHost[] = [];
	#ws: WebSocket;
	#next = 0;
	#acks = new Map<number, (value: unknown[]) => void>();

	private constructor(ws: WebSocket) {
		this.#ws = ws;
	}

	static connect(base: string, timeoutMs = 20_000): Promise<Kuma> {
		const ws = new WebSocket(`${base.replace(/^http/, "ws")}/socket.io/?EIO=4&transport=websocket`);
		const kuma = new Kuma(ws);
		return new Promise((resolve, reject) => {
			const seen = new Set<string>();
			const timer = setTimeout(() => {
				ws.close();
				reject(
					new Error(
						`Kuma at ${base} did not send ${["autoLogin", "monitorList", "dockerHostList"].filter((e) => !seen.has(e)).join(", ")}`,
					),
				);
			}, timeoutMs);
			ws.addEventListener("error", () => reject(new Error(`cannot reach Kuma at ${base}`)));
			ws.addEventListener("message", ({ data }) => {
				const text = String(data);
				if (text.startsWith("0")) ws.send("40");
				else if (text === "2") ws.send("3");
				else if (text.startsWith("43")) {
					const [, id, body] = /^43(\d+)(.*)$/s.exec(text) ?? [];
					kuma.#acks.get(Number(id))?.(JSON.parse(body ?? "[]"));
					kuma.#acks.delete(Number(id));
				} else if (text.startsWith("42")) {
					const [event, payload] = JSON.parse(text.slice(2)) as [string, unknown];
					if (event === "loginRequired") {
						clearTimeout(timer);
						ws.close();
						reject(new Error("Kuma asks for a login; kuma-sync expects disableAuth"));
						return;
					}
					if (event === "monitorList") kuma.monitors = payload as Kuma["monitors"];
					if (event === "dockerHostList") kuma.dockerHosts = payload as DockerHost[];
					seen.add(event);
					if (seen.has("autoLogin") && seen.has("monitorList") && seen.has("dockerHostList")) {
						clearTimeout(timer);
						resolve(kuma);
					}
				}
			});
		});
	}

	async call(event: string, ...args: unknown[]): Promise<Ack> {
		const id = this.#next++;
		const reply = new Promise<unknown[]>((resolve, reject) => {
			this.#acks.set(id, resolve);
			setTimeout(() => reject(new Error(`Kuma did not answer ${event}`)), 30_000).unref();
		});
		this.#ws.send(`42${id}${JSON.stringify([event, ...args])}`);
		const [ack] = (await reply) as [Ack];
		if (!ack?.ok) throw new Error(`Kuma ${event} failed: ${ack?.msg ?? "no reason given"}`);
		return ack;
	}

	close() {
		this.#ws.close();
	}
}
