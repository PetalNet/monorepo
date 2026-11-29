"""The Amp plugin that defines a head's agent mode: model, system prompt, tool list, and a tool.call guard.

A head session runs `amp -x --stream-json --stream-json-input -m janet-voice` in a per-tier directory, and Amp loads
project plugins from `.amp/plugins/` there. The head writes this plugin into each directory at startup.

Two layers keep the tool set closed:
- The mode's tool list replaces Amp's defaults, and `code_exec` and `tool_search` are excluded, so the model is sent only
  the listed tools. The head also refuses a session whose init event reports any other tool or MCP server.
- The `tool.call` handler rejects every tool call that runs on this machine and is not listed. Amp does not fire
  `tool.call` for tools that run on its servers (`code_exec`, `Task`, `skill`, and read_web_page); the list is what
  keeps those out.

The only web tool is web_search. read_web_page fetches from Amp's servers (checked: a fetch of an IP echo service showed
a Google Cloud address, not this host's), so no local check can see or refuse its URL, and it is not offered.
"""

import json
from pathlib import Path

MODE = "janet-voice"
NAME = "janet-voice.ts"
WEB_TOOLS = frozenset({"web_search"})
# Amp sends MCP tools through code mode unless both are excluded; the head's tools must reach the model directly.
EXCLUDED = ("code_exec", "tool_search")


def source(*, model: str, effort: str, instructions: str, tools: tuple[str, ...]) -> str:
    """The plugin file. Values are JSON literals, which TypeScript reads as they are."""
    lit = json.dumps
    return f"""// @amp-agent-mode {{"key":"{MODE}","label":"{MODE}"}}
// Written by janet_voice_head.amp_plugin at every head start. Edits are lost.
import type {{ PluginAPI }} from '@ampcode/plugin'

const ALLOWED = new Set<string>({lit(sorted(tools))})

export default function (amp: PluginAPI) {{
	const agent = amp.createAgent({{
		model: {lit(model)},
		instructions: {lit(instructions)},
		omitDefaultSystemPrompt: true,
		reasoningEffort: {lit(effort)},
		tools: {{ include: {lit(sorted(tools))}, exclude: {lit(list(EXCLUDED))} }},
		display: {{ label: '{MODE}' }},
	}})
	amp.registerAgentMode({{ key: '{MODE}', label: '{MODE}', agent: agent.definition }})
	amp.on('tool.call', async (event) => {{
		if (ALLOWED.has(event.tool)) {{
			return {{ action: 'allow' }}
		}}
		return {{ action: 'reject-and-continue', message: 'That tool is not available on a voice call.' }}
	}})
}}
"""


def install(directory: Path, **mode) -> Path:
    """Write the plugin for one tier into `directory/.amp/plugins` and return the directory."""
    plugins = directory / ".amp" / "plugins"
    plugins.mkdir(parents=True, exist_ok=True)
    (plugins / NAME).write_text(source(**mode), encoding="utf-8")
    return directory
