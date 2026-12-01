// Local LLM: the llama.cpp server on the 3080, whether it is up, and its busy slots (no model call).
import { isRecord, asString } from "./shared.ts";
import type { ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

/**
 * Reads whether the local llama.cpp server is up, which model it serves, and how many slots are
 * busy.
 */
export async function readLocalLlm(config: SourceConfig, deps: SourceDeps): Promise<ServiceReport> {
	const json = async (route: string, headers?: Record<string, string>): Promise<unknown> => {
		const response = await deps.http(`${config.localLlmUrl}${route}`, {
			timeoutMs: 5_000,
			headers,
		});

		return response.ok ? JSON.parse(response.text) : undefined;
	};

	try {
		const health = await json("/health");

		if (!isRecord(health) || health["status"] !== "ok") {
			const msg = `down (${isRecord(health) ? String(health["status"]) : "no answer"})`;

			return { service: "local-llm", status: "error", summary: msg, limits: [], error: msg };
		}

		let headers: Record<string, string> | undefined;

		if (config.localLlmKeyFile) {
			try {
				const key = deps.readFile(config.localLlmKeyFile).trim();

				if (key !== "") {
					headers = { Authorization: `Bearer ${key}` };
				}
			} catch {
				// Report the configuration error below without exposing the path or its contents.
			}

			if (!headers) {
				const msg = "up · API key file unreadable or empty";

				return { service: "local-llm", status: "error", summary: msg, limits: [], error: msg };
			}
		}

		const props = await json("/props", headers).catch(() => undefined);
		const sleeping = isRecord(props) && props["is_sleeping"] === true;
		// llama.cpp serves /props from cache while asleep; /slots would reload the model.
		const slots =
			isRecord(props) && !sleeping
				? await json("/slots", headers).catch(() => undefined)
				: undefined;
		const busy = Array.isArray(slots)
			? slots.filter((slot) => isRecord(slot) && slot["is_processing"] === true).length
			: undefined;
		const total = Array.isArray(slots) ? slots.length : undefined;
		const modelPath = isRecord(props) ? asString(props["model_path"]) : undefined;
		const model = modelPath
			?.split(/[\\/]/u)
			.at(-1)
			?.replace(/\.gguf$/u, "");
		const load = sleeping
			? "idle (model unloaded)"
			: busy === undefined || total === undefined
				? "load unknown"
				: `${String(busy)}/${String(total)} slots busy`;

		return {
			service: "local-llm",
			status: "ok",
			summary: ["up", model, load].filter((part) => part !== undefined).join(" · "),
			// Load is not a quota, so it stays out of `limits`, which the threshold watcher alerts on.
			limits: [],
			plan: "local",
			observedAtMs: deps.now(),
		};
	} catch {
		return {
			service: "local-llm",
			status: "error",
			summary: "down (no answer)",
			limits: [],
			error: "down",
		};
	}
}
