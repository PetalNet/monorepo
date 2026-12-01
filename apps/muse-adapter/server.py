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

from matrix_transport import MatrixTransport
from turns import Refused, Turns


def application(turns, token):
    if len(token) < 32:
        raise ValueError("A dedicated bearer token is required")
    mcp = FastMCP(
        "Muse finished turns",
        stateless_http=True,
        json_response=True,
        max_request_body_size=65536,
    )

    @mcp.tool()
    async def ask_public(prompt: str, request_id: str) -> dict:
        """Send one preapproved public text. Its UUID identifies this turn. An expired or interrupted turn requires operator reconciliation."""
        try:
            return await turns.ask(prompt, request_id)
        except Refused as exc:
            return {"error": str(exc)}
        except Exception:  # noqa: BLE001 - never serialize an SDK exception into MCP.
            return {"error": "Transport unavailable; check the same request ID"}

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
        except (ValueError, KeyError, TypeError):
            return JSONResponse(
                {
                    "error": {
                        "message": "Expected one non-streaming user text; history, tools and files are not accepted"
                    }
                },
                status_code=400,
            )
        except Refused as exc:
            return JSONResponse({"error": {"message": str(exc)}}, status_code=409)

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
    grants = json.loads(Path(config["grant_file"]).read_text())
    if any(type(v) is not int or v > time.time() + 86400 for v in grants.values()):
        raise SystemExit("Public prompt grants must expire within 24 hours")
    turns = Turns(root / "turns.sqlite3", route, grants, transport)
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
