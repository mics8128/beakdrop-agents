// omp-beakdrop wake service. Bundled into dist/wake.js (core included, no lazy imports), so replacing the package
// directory during an upgrade does not break the running process.
//   run              pull wake events and start omp runs (what launchd or systemd runs)
//   install-agent    macOS: write the LaunchAgent plist and load it; Linux: write a systemd user unit and start it
//   uninstall-agent  stop it and remove the plist or unit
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
const UNIT_NAME = `${LABEL}.service`;
const UNIT = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", UNIT_NAME);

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
		identities: cfg.identities.map(i => ({ agent: i.agent, token: i.token, pollMinutes: i.pollMinutes })),
		pollMinutes: cfg.pollMinutes,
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
	process.exit(0); // launchd (KeepAlive) or systemd (Restart=always) starts the installed version again
}

/** The service's environment: PATH with omp's and the runtime's directories first, plus carried variables. */
function serviceEnv(runtime: string, ompDir: string, extraEnv: Record<string, string>): Record<string, string> {
	const path = [ompDir, dirname(runtime), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
	return { PATH: [...new Set(path)].join(":"), ...extraEnv };
}

/** LaunchAgent plist: absolute runtime and script paths; the script path holds no version number. */
export function plist(runtime: string, script: string, ompDir: string, extraEnv: Record<string, string>): string {
	const env = serviceEnv(runtime, ompDir, extraEnv);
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

/** A double-quoted systemd unit value; `%` is a specifier and `$` (in ExecStart) a variable, so both are escaped. */
function unitQuote(s: string, exec: boolean): string {
	if (/[\0\n\r]/.test(s)) throw new Error(`unit values cannot contain line breaks: ${JSON.stringify(s)}`);
	let q = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
	if (exec) q = q.replace(/\$/g, "$$$$");
	return `"${q}"`;
}

/** systemd user unit: absolute runtime and script paths, restarted after any exit; output goes to the journal. */
export function systemdUnit(runtime: string, script: string, ompDir: string, extraEnv: Record<string, string>): string {
	const env = serviceEnv(runtime, ompDir, extraEnv);
	return `[Unit]
Description=Beakdrop wake service for omp

[Service]
Type=exec
ExecStart=${[runtime, script, "run"].map(s => unitQuote(s, true)).join(" ")}
${Object.entries(env).map(([k, v]) => `Environment=${unitQuote(`${k}=${v}`, false)}`).join("\n")}
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
`;
}

function launchctl(...args: string[]): void {
	execFileSync("/bin/launchctl", args, { stdio: "inherit" });
}

function systemctl(...args: string[]): void {
	execFileSync("systemctl", ["--user", ...args], { stdio: "inherit" });
}

/**
 * The runtime the service runs on. Under omp's embedded Bun (BUN_BE_BUN) it is the configured omp path, not
 * process.execPath: Bun resolves that to the real file (e.g. /opt/omp/releases/<ver>/omp), which would pin the unit to
 * one omp release and break it once that release is removed.
 */
export function serviceRuntime(env: Record<string, string>, omp: string, execPath = process.execPath): string {
	return env.BUN_BE_BUN ? omp : execPath;
}

function installAgent(): void {
	const cfg = loadConfig(); // fail here, not in launchd or systemd, when the config is wrong
	// Carried into the service: omp's embedded Bun as the runtime, and a non-default config path.
	const extraEnv = Object.fromEntries(
		(["BUN_BE_BUN", "BEAKDROP_CONFIG"] as const).flatMap(k => (process.env[k] ? [[k, process.env[k]!]] : [])),
	);
	const args = [serviceRuntime(extraEnv, cfg.omp), resolve(process.argv[1]!), dirname(cfg.omp), extraEnv] as const;
	if (process.platform === "linux") {
		mkdirSync(dirname(UNIT), { recursive: true });
		writeFileSync(UNIT, systemdUnit(...args));
		systemctl("daemon-reload");
		systemctl("enable", UNIT_NAME);
		systemctl("restart", UNIT_NAME); // a running service stops (runs in progress are retried) and starts again
		console.log(`Started ${UNIT_NAME} (${UNIT}); log: journalctl --user -u ${UNIT_NAME}`);
		return;
	}
	if (process.platform !== "darwin") throw new Error(`install-agent supports macOS and Linux, not ${process.platform}`);
	mkdirSync(dirname(PLIST), { recursive: true });
	mkdirSync(dirname(LOG_FILE), { recursive: true });
	writeFileSync(PLIST, plist(...args));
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
	if (process.platform === "linux") {
		try {
			systemctl("disable", "--now", UNIT_NAME);
		} catch {} // not installed
		rmSync(UNIT, { force: true });
		systemctl("daemon-reload");
	} else {
		try {
			launchctl("bootout", `gui/${process.getuid!()}/${LABEL}`);
		} catch {}
		rmSync(PLIST, { force: true });
	}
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
