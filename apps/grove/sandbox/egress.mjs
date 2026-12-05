#!/usr/bin/env node
// Grove's egress proxy for engine containers. They sit on an internal Docker network whose only
// way out is this proxy, which tunnels HTTPS (CONNECT to port 443) to allowed hosts and refuses
// everything else. GROVE_EGRESS_ALLOW is a comma-separated list of hosts; a leading "." also allows
// every subdomain. Each decision is logged as one line, with the requested host JSON-encoded so a
// request cannot forge log lines: allow "<host>" or deny "<host>:<port>".
import { createServer } from "node:http";
import { connect } from "node:net";

const allow = (process.env.GROVE_EGRESS_ALLOW ?? "")
	.split(",")
	.map((entry) => entry.trim().toLowerCase())
	.filter(Boolean);

/** @param {string} host */
const allowed = (host) =>
	allow.some((entry) =>
		entry.startsWith(".") ? host.endsWith(entry) || host === entry.slice(1) : host === entry,
	);

const server = createServer((request, response) => {
	console.log(`deny ${JSON.stringify(request.headers.host ?? "")} (plain HTTP)`);
	response.writeHead(403).end("Grove egress allows HTTPS to listed hosts only\n");
});

server.on("connect", (request, client, head) => {
	const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(request.url ?? "");
	const host = match?.[1]?.toLowerCase() ?? "";
	const port = Number(match?.[2]);

	if (port !== 443 || !allowed(host)) {
		console.log(`deny ${JSON.stringify(request.url ?? "")}`);
		client.end("HTTP/1.1 403 Forbidden\r\n\r\n");

		return;
	}

	console.log(`allow ${JSON.stringify(host)}`);

	const upstream = connect(port, host, () => {
		client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		upstream.write(head);
		upstream.pipe(client);
		client.pipe(upstream);
	});
	const close = () => {
		upstream.destroy();
		client.destroy();
	};

	upstream.on("error", close);
	client.on("error", close);
});

server.listen(3128, () => {
	console.log(`grove-egress allows ${allow.join(", ") || "nothing"}`);
});
