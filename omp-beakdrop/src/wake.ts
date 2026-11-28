// omp-beakdrop wake service. Bundled into dist/wake.js (core included, no lazy imports), so replacing the package
// directory during an upgrade does not break the running process.
//   run              pull wake events and start omp runs (what launchd runs)
//   install-agent    write the LaunchAgent plist and load it
//   uninstall-agent  unload it and remove the plist
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startWake, type Logger } from "../../core/src/index.ts";
import pkg from "../package.json" with { type: "json" };
import { CONFIG_FILE, loadConfig } from "./config.ts";
import { conversation, makeTrigger } from "./run.ts";

export const LABEL = "dev.beakdrop.omp-beakdrop";
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const LOG_FILE = join(homedir(), "Library", "Logs", "beakdrop", "omp-beakdrop.log");

const line = (level: string) => (msg: string, fields?: Record<string, unknown>) =>
	console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));
const log: Logger = { info: line("info"), warn: line("warn"), error: line("error") };

/** True when the package on disk is not the version this process runs (upgrade or rollback, or uninstalled). */
export function versionChanged(packageJson: string, running: string): boolean {
	try {
		return (JSON.parse(readFileSync(packageJson, "utf8")) as { version?: unknown }).version !== running;
	} catch {
		return true;
	}
}

async function run(): Promise<void> {
	const cfg = loadConfig();
	const packageJson = join(dirname(resolve(process.argv[1]!)), "..", "package.json");
	const handle = startWake({
		url: cfg.url,
		identities: cfg.identities.map(i => ({ agent: i.agent, token: i.token })),
		client: `omp-beakdrop/${pkg.version}`,
		stateFile: cfg.stateFile,
		maxConcurrent: cfg.maxConcurrent,
		trigger: makeTrigger(cfg, log),
		conversation,
		log,
		shouldDrain: () => versionChanged(packageJson, pkg.version),
	});
	for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => void handle.stop());
	log.info("started", { version: pkg.version, identities: cfg.identities.map(i => i.agent) });
	await handle.done;
	log.info("stopped", { version: pkg.version });
	process.exit(0); // launchd (KeepAlive) starts the installed version again
}

/** LaunchAgent plist: absolute runtime and script paths; the script path holds no version number. */
export function plist(runtime: string, script: string, ompDir: string, extraEnv: Record<string, string>): string {
	const env = { PATH: [...new Set([ompDir, dirname(runtime), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":"), ...extraEnv };
	const str = (s: string) => `<string>${s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</string>`;
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>${str(LABEL)}
	<key>ProgramArguments</key><array>${str(runtime)}${str(script)}${str("run")}</array>
	<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key>${str(v)}`).join("")}</dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>30</integer>
	<key>ProcessType</key><string>Background</string>
	<key>StandardOutPath</key>${str(LOG_FILE)}
	<key>StandardErrorPath</key>${str(LOG_FILE)}
</dict>
</plist>
`;
}

function launchctl(...args: string[]): void {
	execFileSync("/bin/launchctl", args, { stdio: "inherit" });
}

function installAgent(): void {
	const cfg = loadConfig(); // fail here, not in launchd, when the config is wrong
	mkdirSync(dirname(PLIST), { recursive: true });
	mkdirSync(dirname(LOG_FILE), { recursive: true });
	// Carried into the service: omp's embedded Bun as the runtime, and a non-default config path.
	const extraEnv = Object.fromEntries(
		(["BUN_BE_BUN", "BEAKDROP_CONFIG"] as const).flatMap(k => (process.env[k] ? [[k, process.env[k]!]] : [])),
	);
	writeFileSync(PLIST, plist(process.execPath, resolve(process.argv[1]!), dirname(cfg.omp), extraEnv));
	const domain = `gui/${process.getuid!()}`;
	try {
		launchctl("bootout", `${domain}/${LABEL}`);
	} catch {} // not loaded yet
	// bootout returns before the job is gone; bootstrap fails with error 5 until it is (stop() may wait up to ~10 s).
	for (let i = 0; i < 60; i++) {
		try {
			execFileSync("/bin/launchctl", ["print", `${domain}/${LABEL}`], { stdio: "ignore" });
		} catch {
			break;
		}
		Bun.sleepSync(500);
	}
	launchctl("bootstrap", domain, PLIST);
	console.log(`Loaded ${LABEL} (${PLIST}); log: ${LOG_FILE}`);
}

function uninstallAgent(): void {
	try {
		launchctl("bootout", `gui/${process.getuid!()}/${LABEL}`);
	} catch {}
	rmSync(PLIST, { force: true });
	console.log(`Removed ${LABEL}`);
}

if (import.meta.main) {
	const cmd = process.argv[2];
	try {
		if (cmd === "run") await run();
		else if (cmd === "install-agent") installAgent();
		else if (cmd === "uninstall-agent") uninstallAgent();
		else {
			console.error(`usage: ${process.argv[1]} run | install-agent | uninstall-agent\nconfig: ${CONFIG_FILE}`);
			process.exit(2);
		}
	} catch (err) {
		console.error(String(err instanceof Error ? err.message : err));
		process.exit(1);
	}
}
