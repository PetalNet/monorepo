// usage: show current usage across every limited service and account the lab uses, and log it.
//
//   usage [status] [--json] [--log FILE]  print one line per source (or JSON with --json); with
//                                         --log, also append {"at", "services"} as one line to FILE
//
// Exits 1 when any source could not be read and 2 on a bad argument.
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { defaultSourceDeps, formatReport, readAllServices, sourceConfigFromEnv } from "./index.ts";

const USAGE = "usage: usage [--json] [--log FILE]";

/**
 * Runs the status command with `args` (after any `status`): reads every source, prints it, and logs
 * it with `--log`. `name` and `usage` label argument errors, so the `quota` command can share it.
 */
export async function runStatus(args: string[], name: string, usage: string): Promise<void> {
	const asJson = args.includes("--json");
	const logAt = args.indexOf("--log");
	const logFile = logAt === -1 ? undefined : args[logAt + 1];
	const unknown = args.filter(
		(arg, index) => arg !== "--json" && (logAt === -1 || (index !== logAt && index !== logAt + 1)),
	);

	if (logAt !== -1 && (logFile === undefined || logFile.startsWith("--"))) {
		process.stderr.write(`${name}: --log needs a file\n${usage}\n`);
		process.exitCode = 2;

		return;
	}

	if (unknown.length > 0) {
		process.stderr.write(`${name}: unknown option ${unknown.join(" ")}\n${usage}\n`);
		process.exitCode = 2;

		return;
	}

	const reports = await readAllServices(sourceConfigFromEnv(), defaultSourceDeps());

	if (logFile !== undefined) {
		mkdirSync(path.dirname(logFile), { recursive: true });

		appendFileSync(
			logFile,
			`${JSON.stringify({ at: new Date().toISOString(), services: reports })}\n`,
		);
	}

	if (asJson) {
		process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
	} else {
		process.stdout.write(`${formatReport(reports)}\n`);
	}

	if (reports.some((r) => r.status === "error")) {
		process.exitCode = 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	const [first, ...rest] = process.argv.slice(2);

	if (first === "-h" || first === "--help" || first === "help") {
		process.stdout.write(`${USAGE}\n`);
	} else {
		try {
			await runStatus(first === "status" ? rest : process.argv.slice(2), "usage", USAGE);
		} catch {
			process.stderr.write("usage: operation failed\n");
			process.exitCode = 1;
		}
	}
}
