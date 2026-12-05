"""A stand-in for `amp` that speaks the stream-json shapes captured from amp 0.0.1795924841 (see session.py).

`threads markdown <id>` prints the file given with --fake-markdown. `-x --stream-json --stream-json-input -m janet-voice`
reads the agent mode from the plugin the head wrote into the working directory and answers each user line.
"""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

argv = sys.argv[1:]
log_path = argv[argv.index("--fake-log") + 1]
THREAD = "T-fake-" + str(os.getpid())
WARM_DELAY = 0.8 if "--fake-slow-warm" in argv else 0


def log(entry: dict) -> None:
    with open(log_path, "a", encoding="utf-8") as file:
        file.write(json.dumps(entry) + "\n")


if "threads" in argv and argv[argv.index("threads") + 1] == "markdown":
    log({"markdown": argv[argv.index("markdown") + 1], "env": sorted(os.environ)})
    if "--fake-no-markdown" in argv:
        sys.exit(1)
    if "--fake-slow-markdown" in argv:
        time.sleep(1.5)
    sys.stdout.write(Path(argv[argv.index("--fake-markdown") + 1]).read_text())
    sys.exit(0)


def out(event: dict) -> None:
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def mode() -> dict:
    plugin = (Path.cwd() / ".amp" / "plugins" / "janet-voice.ts").read_text()
    tools = json.loads(re.search(r"new Set<string>\((\[.*?\])\)", plugin)[1])
    model = json.loads(re.search(r"model: (\".*?\"),", plugin)[1])
    instructions = json.loads(re.search(r"instructions: (\".*\"),\n", plugin)[1])
    return {"tools": tools, "model": model, "instructions": instructions}


MODE = mode()
SERVERS = json.loads(argv[argv.index("--mcp-config") + 1])
log({"argv": argv, "cwd": os.getcwd(), "env": sorted(os.environ), "mode": MODE})


def init() -> None:
    tools = [t for t in MODE["tools"] if not t.startswith("mcp__") or t.split("__")[1] in SERVERS]
    if "--fake-leak-tools" in argv:
        tools.append("shell_command")
    servers = [*SERVERS, *(["leaked"] if "--fake-leak-server" in argv else [])]
    out({"type": "system", "subtype": "init", "session_id": THREAD, "tools": tools,
         "mcp_servers": [{"name": name, "status": "connected"} for name in servers], "agent_mode": "medium"})


def assistant(content: list[dict], stop: str, usage: dict | None = None) -> None:
    message = {"type": "message", "role": "assistant", "content": content, "stop_reason": stop, **({"usage": usage} if usage else {})}
    out({"type": "assistant", "message": message, "parent_tool_use_id": None, "session_id": THREAD})


def text(value: str) -> dict:
    return {"type": "text", "text": value}


def call_tool(server: str, name: str, arguments: dict) -> dict:
    """Run one MCP tool the way Amp would and hand the result back to the model."""
    config = SERVERS[server]
    request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
    proc = subprocess.run([config["command"], *config["args"]], input=json.dumps(request) + "\n", capture_output=True, text=True, timeout=5, check=True)
    result = json.loads(proc.stdout)["result"]
    out({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "TU-" + name,
         "content": result["content"][0]["text"], "is_error": result["isError"]}]}, "parent_tool_use_id": None, "session_id": THREAD})
    return result


def answer(prompt: str) -> None:
    said = prompt.rsplit(" says: ", 1)[-1]
    if "--fake-slow-first" in argv and "says" in prompt:
        time.sleep(1.0)
    if "[Voice head warm-up" in prompt:
        time.sleep(WARM_DELAY)
        return assistant([text("ready")], "end_turn")
    if "conversation is over" in prompt:
        if "--fake-slow-summary" in argv:
            time.sleep(2)
        return assistant([text("They talked about test things.")], "end_turn")
    if said.startswith("fake-call-tools:"):
        speech = [text("All set.")] if "--fake-call-speech" in argv else []
        for name in said.removeprefix("fake-call-tools:").split(","):
            assistant([*speech, {"type": "tool_use", "id": "TU-" + name, "name": "mcp__janet_call__" + name, "input": {}}], "tool_use")
            speech = []
            log({"call_tool": name, "result": call_tool("janet_call", name, {})})
        if "--fake-call-relay" in argv:
            return assistant([text("All set.\n<relay>\nask: schedule the reminder\ncommitment: the reminder will be relayed\n</relay>")], "end_turn")
        return assistant([text("All set.")] if "--fake-call-speech" in argv else [], "end_turn")
    if "what builders are running?" in said:
        if "janet_lab" not in SERVERS:
            return assistant([text("I cannot check the lab on this call.")], "end_turn")
        assistant([text("Let me check."), {"type": "tool_use", "id": "TU-builders", "name": "mcp__janet_lab__builders", "input": {}}], "tool_use")
        result = call_tool("janet_lab", "builders", {})
        log({"lab_result": result["content"][0]["text"], "lab_error": result["isError"]})
        return assistant([text("The running builders are: " + result["content"][0]["text"].replace("\n", "; ") + ".")], "end_turn")
    if "lookup" in said:
        # A lookup: a spoken bridge line, then the tool call, then the answer, with no space between the texts.
        assistant([text("One sec, checking."), {"type": "tool_use", "id": "TU-search", "name": "web_search", "input": {"objective": "hours"}}], "tool_use")
        time.sleep(0.5)
        out({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "TU-search", "content": "[]"}]},
             "parent_tool_use_id": None, "session_id": THREAD})
        return assistant([text("It closes at nine.")], "end_turn")
    if "--fake-timing" in argv:
        assistant([{"type": "tool_use", "id": "TU-search", "name": "web_search", "input": {}}], "tool_use",
                  {"input_tokens": 7, "cache_read_input_tokens": 100, "output_tokens": 4})
        time.sleep(0.12)
        return assistant([text("Hello there.\n")], "end_turn", {"input_tokens": 3, "cache_read_input_tokens": 200, "cache_creation_input_tokens": 20, "output_tokens": 2})
    if "buy milk" in said:
        # A reply whose relay block is written after the caller has already cut it off. With --fake-relay-gate the
        # test says when, so the relay lands after whatever it waits on rather than after a guessed delay.
        if "--fake-relay-gate" in argv:
            gate = Path(argv[argv.index("--fake-relay-gate") + 1])
            deadline = time.monotonic() + 60
            while not gate.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
        else:
            time.sleep(1)
        return assistant([text("Sure, I will have main remind you.\n<relay>\nask: remind Parker to buy milk\ncommitment: main will remind him\n</relay>")], "end_turn")
    if "count" in said:
        # Long enough to be cut off before the whole message exists.
        time.sleep(2)
        if "--fake-stale-ask" in argv:
            # The abandoned turn still tries to close the call after the caller moved on.
            assistant([{"type": "tool_use", "id": "TU-stale", "name": "mcp__janet_call__ask_to_end_call", "input": {}}], "tool_use")
            log({"call_tool": "ask_to_end_call", "result": call_tool("janet_call", "ask_to_end_call", {})})
        return assistant([text(" ".join(f"Number {n}." for n in range(1, 200)))], "end_turn")
    replies = {"silentcase": "", "fillercase": "Go ahead, I'm listening.",
               "relayfirst": "<RELAY>\nask: do the first thing\n</RELAY>\nSure thing.",
               "tworelays": "Okay.\n<relay>\nask: first thing\n</relay>\nAlso noted.\n[relay]\nask: second thing\n[/relay]\nDone.",
               "onlyrelay": "<relay>\nask: quiet thing\n</relay>"}
    for word, reply in replies.items():
        if word in said:
            return assistant([text(reply)] if reply else [], "end_turn")
    if "order" in said:
        return assistant([text(f"I will pass that to main. <relay>\nask: {said}\ncommitment: main will handle it\n</relay>")], "end_turn")
    if "code word" in said:
        word = re.search(r"code word is (\w+)", HISTORY)
        return assistant([text(f"The code word is {word[1] if word else 'unknown'}.")], "end_turn")
    if "what did I hear" in said:
        heard = prompt.split('Only this much was heard: "', 1)[1].split('"', 1)[0] if "Only this much" in prompt else "everything"
        return assistant([text(f"You heard: {heard}.")], "end_turn")
    return assistant([text(f"You said {said}. That is all I know.")], "end_turn")


started = False
HISTORY = ""  # everything this thread has been sent, as a model would remember it
for line in sys.stdin:
    message = json.loads(line)
    prompt = "".join(block.get("text", "") for block in message["message"]["content"])
    log({"prompt": prompt})
    HISTORY += prompt + "\n"
    if not started:
        started = True
        init()
    out({"type": "user", "message": message["message"], "parent_tool_use_id": None, "session_id": THREAD})
    answer(prompt)
out({"type": "result", "subtype": "success", "is_error": False, "session_id": THREAD})
