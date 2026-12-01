import hmac
import json
import logging
import os
import sys
import time
import uuid
from pathlib import Path

import uvicorn
from mcp.server.fastmcp import FastMCP
from starlette.responses import JSONResponse

from grants import PromptError
from matrix_transport import MatrixTransport
from turns import Refused, Turns, request_uuid


def application(turns, token):
    if len(token) < 32:
        raise ValueError("A dedicated bearer token is required")
    mcp = FastMCP(
        "Muse finished turns",
        stateless_http=True,
        json_response=True,
        max_request_body_size=65536,
    )

    async def send(prompt, request_id, conversation_id=None):
        try:
            result = await turns.ask(
                prompt, request_id, conversation_id=conversation_id
            )
            return (
                {"conversation_id": conversation_id, **result}
                if conversation_id
                else result
            )
        except (Refused, PromptError) as exc:
            return {"error": str(exc)}
        except Exception:  # noqa: BLE001 - never serialize an SDK exception into MCP.
            return {"error": "Transport unavailable; check the same request ID"}

    @mcp.tool()
    async def ask_public(prompt: str, request_id: str) -> dict:
        """Send the exact keyed text emitted by the grant helper. Its UUID identifies this turn. An expired or interrupted turn requires operator reconciliation."""
        return await send(prompt, request_id)

    @mcp.tool()
    async def start(prompt: str, request_id: str) -> dict:
        """Start a Muse task. Use a fresh UUID; it is also the conversation ID. The prompt goes to Muse over WhatsApp. Do not include secrets or restricted material. Retry with the same UUID and text to observe, not resend."""
        try:
            conversation_id = request_uuid(request_id)
        except Refused as exc:
            return {"error": str(exc)}
        return await send(prompt, request_id, conversation_id)

    @mcp.tool(name="continue")
    async def continue_thread(
        conversation_id: str, prompt: str, request_id: str
    ) -> dict:
        """Send a follow-up to an existing Muse task. Use a new request UUID, distinct from the conversation ID. Never include secrets or restricted material. Retry with exactly the same IDs and text to observe, not resend."""
        try:
            conversation_id = request_uuid(conversation_id)
            if request_uuid(request_id) == conversation_id:
                raise Refused(
                    "Follow-up request ID must differ from the conversation ID"
                )
        except Refused as exc:
            return {"error": str(exc)}
        return await send(prompt, request_id, conversation_id)

    @mcp.tool()
    async def status(conversation_id: str, limit: int = 10, offset: int = 0) -> dict:
        """Read a Muse conversation's local status and paginated prompt/reply history. Does not contact Muse."""
        try:
            return turns.history(conversation_id, limit=limit, offset=offset)
        except Refused as exc:
            return {"error": str(exc)}

    @mcp.tool(name="list")
    async def list_threads(limit: int = 10, offset: int = 0) -> dict:
        """List local Muse conversations newest activity first. Use status to read a conversation's history. Does not contact Muse."""
        try:
            return turns.history(limit=limit, offset=offset)
        except Refused as exc:
            return {"error": str(exc)}

    @mcp.custom_route("/v1/chat/completions", methods=["POST"])
    async def complete(request):
        try:
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > 65536:
                    return JSONResponse(
                        {"error": {"message": "Request too large"}}, status_code=413
                    )
                body.extend(chunk)
            data = json.loads(body)
            if (
                not isinstance(data, dict)
                or set(data) - {"model", "messages", "stream"}
                or data.get("model") != "muse-chat"
                or data.get("stream", False) is not False
            ):
                raise ValueError
            messages = data["messages"]
            if (
                not isinstance(messages, list)
                or len(messages) != 1
                or set(messages[0]) != {"role", "content"}
                or messages[0]["role"] != "user"
                or not isinstance(messages[0]["content"], str)
            ):
                raise ValueError
            text = messages[0]["content"]
            key = request.headers.get("idempotency-key") or str(
                uuid.uuid5(uuid.NAMESPACE_URL, "muse-chat:" + text)
            )
            result = await turns.ask(text, key)
            if result["kind"] != "text":
                raise Refused(result["message"])
            return JSONResponse(
                {
                    "id": "chatcmpl-" + key,
                    "object": "chat.completion",
                    "model": "muse-chat",
                    "created": int(time.time()),
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": result["text"]},
                            "finish_reason": "stop",
                        }
                    ],
                }
            )
        except (Refused, PromptError) as exc:
            return JSONResponse({"error": {"message": str(exc)}}, status_code=409)
        except (ValueError, KeyError, TypeError):
            return JSONResponse(
                {
                    "error": {
                        "message": "Expected one non-streaming user text; history, tools and files are not accepted"
                    }
                },
                status_code=400,
            )

    app = mcp.streamable_http_app()

    async def authenticated(scope, receive, send):
        if scope["type"] == "http":
            supplied = dict(scope["headers"]).get(b"authorization", b"")
            if not hmac.compare_digest(supplied, b"Bearer " + token.encode()):
                return await JSONResponse({"error": "unauthorized"}, status_code=401)(
                    scope, receive, send
                )
        await app(scope, receive, send)

    return authenticated


def main():
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    config = json.loads(Path(sys.argv[1]).read_text())
    root = Path(config["state_dir"])
    if not root.is_dir() or root.stat().st_mode & 0o077:
        raise SystemExit("A private state directory is required")
    route = config["route"]
    if not {route["user"], route["peer"]} <= set(route["members"]):
        raise SystemExit("Account and peer must both be expected members")
    transport = MatrixTransport(
        route, root, Path(config["matrix_token_file"]).read_text().strip()
    )
    turns = Turns(root / "turns.sqlite3", route, Path(config["grant_file"]), transport)
    # Start Matrix once per server, not once per stateless MCP request.
    app = application(turns, Path(config["api_token_file"]).read_text().strip())

    async def service(scope, receive, send):
        if scope["type"] == "lifespan":
            async with transport.running(turns):
                await app(scope, receive, send)
        else:
            await app(scope, receive, send)

    uvicorn.run(
        service,
        host="127.0.0.1",
        port=config.get("port", 8080),
        access_log=False,
        log_config=None,
        lifespan="on",
    )


if __name__ == "__main__":
    main()
