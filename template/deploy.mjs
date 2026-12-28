// `npm run deploy`, which the Deploy button's build runs: deploys, then ends the log with what to do next.
import { spawn } from "node:child_process";

const child = spawn("wrangler", ["deploy", ...process.argv.slice(2)], { stdio: ["inherit", "pipe", "inherit"] });
let output = "";
child.stdout.on("data", (chunk) => {
	output += chunk;
	process.stdout.write(chunk);
});
child.on("close", (code) => {
	process.exitCode = code ?? 1;
	if (code !== 0) return;
	const url = /https:\/\/[\w.-]+\.workers\.dev/.exec(output)?.[0] ?? "<your Worker's workers.dev address>";
	const line = "=".repeat(60);
	console.log(`\n${line}\n  Iris is deployed. ONE MORE STEP, open:\n\n  ${url}/setup\n\n  and enter the password you chose.\n${line}\n`);
});
