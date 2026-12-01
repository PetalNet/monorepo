// The few Socket.IO calls kuma-sync makes, spoken directly over Node's WebSocket (Engine.IO v4), so the tool has
// no dependencies. Kuma has no REST API for monitors; its own UI uses these same events.
// Kuma runs with disableAuth, so the server logs the socket in by itself and sends "autoLogin" after the lists.

import type { KumaMonitor } from "./plan.ts";

export interface DockerHost {
	id: number;
	name: string;
	dockerDaemon: string;
	dockerType: string;
}

export interface Notification {
	id: number;
	name: string;
}

interface Ack {
	ok: boolean;
	msg?: string;
	monitorID?: number;
	id?: number;
}

const NEEDED = ["autoLogin", "monitorList", "dockerHostList", "notificationList"];

export class Kuma {
	monitors: Record<string, KumaMonitor & Record<string, unknown>> = {};
	dockerHosts: DockerHost[] = [];
	notifications: Notification[] = [];
	readonly #ws: WebSocket;
	#next = 0;
	readonly #acks = new Map<
		number,
		{ resolve: (value: unknown[]) => void; reject: (error: Error) => void }
	>();
	#closed: Error | undefined;

	private constructor(ws: WebSocket) {
		this.#ws = ws;
	}

	static connect(base: string, timeoutMs = 20_000): Promise<Kuma> {
		const ws = new WebSocket(`${base.replace(/^http/, "ws")}/socket.io/?EIO=4&transport=websocket`);
		const kuma = new Kuma(ws);

		return new Promise((resolve, reject) => {
			const seen = new Set<string>();
			const fail = (error: Error) => {
				clearTimeout(timer);
				ws.close();
				reject(error);
			};

			const timer = setTimeout(() => {
				fail(
					new Error(
						`Kuma at ${base} did not send ${NEEDED.filter((e) => !seen.has(e)).join(", ")}`,
					),
				);
			}, timeoutMs);

			ws.addEventListener("error", () => {
				fail(new Error(`cannot reach Kuma at ${base}`));
			});

			ws.addEventListener("close", () => {
				kuma.#closed = new Error("Kuma closed the connection");

				for (const ack of kuma.#acks.values()) {
					ack.reject(kuma.#closed);
				}

				kuma.#acks.clear();
				fail(kuma.#closed);
			});

			ws.addEventListener("message", ({ data }) => {
				const text = String(data);

				if (text.startsWith("0")) {
					ws.send("40");
				} else if (text === "2") {
					ws.send("3");
				} else if (text.startsWith("44")) {
					fail(new Error(`Kuma refused the Socket.IO connection: ${text.slice(2)}`));
				} else if (text.startsWith("43")) {
					const [, id, body] = /^43(\d+)(.*)$/s.exec(text) ?? [];

					kuma.#acks.get(Number(id))?.resolve(JSON.parse(body ?? "[]") as unknown[]);
					kuma.#acks.delete(Number(id));
				} else if (text.startsWith("42")) {
					const [event, payload] = JSON.parse(text.slice(2)) as [string, unknown];

					if (event === "loginRequired") {
						fail(new Error("Kuma asks for a login; kuma-sync expects disableAuth"));

						return;
					}

					if (event === "monitorList") {
						kuma.monitors = payload as Kuma["monitors"];
					}

					if (event === "notificationList") {
						kuma.notifications = payload as Notification[];
					}

					if (event === "dockerHostList") {
						kuma.dockerHosts = payload as DockerHost[];
					}

					seen.add(event);

					if (NEEDED.every((e) => seen.has(e))) {
						clearTimeout(timer);
						resolve(kuma);
					}
				}
			});
		});
	}

	async call(event: string, ...args: unknown[]): Promise<Ack> {
		if (this.#closed) {
			throw this.#closed;
		}

		const id = this.#next++;
		const reply = new Promise<unknown[]>((resolve, reject) => {
			this.#acks.set(id, { resolve, reject });

			setTimeout(() => {
				reject(new Error(`Kuma did not answer ${event}`));
			}, 30_000).unref();
		});

		this.#ws.send(`42${String(id)}${JSON.stringify([event, ...args])}`);
		const [ack] = (await reply) as [Ack];

		if (!ack.ok) {
			throw new Error(`Kuma ${event} failed: ${ack.msg ?? "no reason given"}`);
		}

		return ack;
	}

	close() {
		this.#ws.close();
	}
}
