/** One line of a thread's transcript, derived from a logged event. */
export interface TranscriptLine {
	readonly kind: "user" | "assistant" | "tool" | "result" | "system" | "brake";
	readonly text: string;
	/** True for a sub-agent's work: frames that name the Task tool call they belong to. */
	readonly subAgent?: boolean;
}

const record = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const str = (value: unknown): string => {
	if (typeof value === "string") {
		return value;
	}

	return value === undefined || value === null ? "" : JSON.stringify(value);
};

const blocks = (message: unknown) => {
	const content = record(message).content;

	return Array.isArray(content) ? content.map(record) : [];
};

const engineLines = (data: Record<string, unknown>): TranscriptLine[] => {
	if (data.type === "assistant") {
		return blocks(data.message).flatMap((block): TranscriptLine[] => {
			if (block.type === "text") {
				return [{ kind: "assistant", text: str(block.text) }];
			}

			if (block.type === "tool_use") {
				return [{ kind: "tool", text: `${str(block.name)} ${JSON.stringify(block.input)}` }];
			}

			return [];
		});
	}

	if (data.type === "user") {
		return blocks(data.message)
			.filter((block) => block.type === "tool_result")
			.map((block) => ({
				kind: "tool",
				text: `→ ${typeof block.content === "string" ? block.content : JSON.stringify(block.content)}`,
			}));
	}

	if (data.type === "rate_limit_event") {
		const info = record(data.rate_limit_info);

		return [
			{
				kind: "brake",
				text: `Rate limit ${str(info.rateLimitType)}: ${str(info.status)}`,
			},
		];
	}

	if (data.type === "result") {
		return [
			{
				kind: "result",
				text: `${data.is_error ? "Turn failed" : "Turn done"}${data.result ? `: ${str(data.result)}` : ""}`,
			},
		];
	}

	if (data.type === "system" && data.subtype === "init") {
		return [
			{
				kind: "system",
				text: `Engine ${str(data.claude_code_version)} · ${str(data.model)} · key source ${str(data.apiKeySource)}`,
			},
		];
	}

	return [];
};

export const renderEvent = (type: string, payload: unknown): TranscriptLine[] => {
	const data = record(payload);

	switch (type) {
		case "user_message": {
			return [{ kind: "user", text: str(data.text) }];
		}
		case "engine": {
			const lines = engineLines(data);

			return typeof data.parent_tool_use_id === "string"
				? lines.map((line) => ({ ...line, subAgent: true }))
				: lines;
		}
		case "thread_created": {
			return [];
		}
		default: {
			const reason = str(data.reason ?? data.until);

			return [
				{
					kind: "system",
					text: `${type.replaceAll("_", " ")}${reason ? `: ${reason}` : ""}`,
				},
			];
		}
	}
};
