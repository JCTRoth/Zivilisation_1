#!/usr/bin/env node
/**
 * One-command debug session: the authoritative server under the Node
 * inspector and the Vite UI, side by side.
 *
 *   npm run dev:debug
 *
 * The server runs in this terminal with `--inspect`, so a debugger can attach
 * to it (chrome://inspect, or the VS Code "attach" config printed at startup).
 * The UI is the normal Vite dev server with hot reload, so UI breakpoints are
 * just browser devtools breakpoints.
 *
 * Options:
 *   --logs               enable the verbose AI/turn pipeline logs (CIV_DEBUG_LOGS=1)
 *   --inspect-port <n>   Node inspector port (default 9229)
 *   --no-inspect         start the server without the inspector
 *   --web-port <n>       Vite port (default 3000)
 *   --server-port <n>    HTTP port (default 8787)
 *   --ws-port <n>        WebSocket port (default 8788)
 *   --dry-run            print the plan without starting anything
 *   --help               show this help
 *
 * Environment:
 *   PORT, WS_PORT, WEB_PORT   server, WebSocket and Vite ports (8787/8788/3000)
 *   PG_URL   when set, the server uses Postgres instead of the local SQLite
 *            file. Start one with `docker compose up -d postgres` and pass the
 *            localhost:5433 URL from .env (see scripts/dev-local.mjs).
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const argv = process.argv.slice(2);

const cfg = {
  inspect: true,
  inspectPort: '9229',
  logs: false,
  webPort: process.env.WEB_PORT || '3000',
  serverPort: process.env.PORT || '8787',
  wsPort: process.env.WS_PORT || '8788',
};

function readOption(name, set) {
  const index = argv.indexOf(name);
  if (index === -1) return;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) fail(`${name} needs a value`);
  set(value);
}

const USAGE = `
Usage: npm run dev:debug [-- --logs | --inspect-port <n> | --no-inspect |
                          --web-port <n> | --server-port <n> | --ws-port <n> |
                          --dry-run | --help]

Starts the authoritative server under the Node inspector and the Vite UI.

  --logs               enable the verbose AI/turn pipeline logs
  --inspect-port <n>   Node inspector port (default 9229)
  --no-inspect         start the server without the inspector
  --web-port <n>       Vite port (default 3000)
  --server-port <n>    HTTP port (default 8787)
  --ws-port <n>        WebSocket port (default 8788)
  --dry-run            print the plan without starting anything
  --help               show this help

Environment: PORT (8787), WS_PORT (8788), WEB_PORT (3000);
             PG_URL (Postgres instead of the local SQLite file).
`.trim();

function fail(message) {
  console.error(`[dev:debug] ERROR: ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(`[dev:debug] ${message}`);
}

function portValue(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`${label} must be a port between 1 and 65535 (got "${value}")`);
  }
  return String(port);
}

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}

const booleanOptions = new Set(['--help', '-h', '--no-inspect', '--logs', '--dry-run']);
const valueOptions = new Set(['--inspect-port', '--web-port', '--server-port', '--ws-port']);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (booleanOptions.has(arg)) continue;
  if (valueOptions.has(arg)) { i += 1; continue; }
  fail(`unknown option '${arg}' (try --help)`);
}

const dryRun = argv.includes('--dry-run');
if (argv.includes('--no-inspect')) cfg.inspect = false;
if (argv.includes('--logs')) cfg.logs = true;
readOption('--inspect-port', (v) => { cfg.inspectPort = v; });
readOption('--web-port', (v) => { cfg.webPort = v; });
readOption('--server-port', (v) => { cfg.serverPort = v; });
readOption('--ws-port', (v) => { cfg.wsPort = v; });

if (cfg.inspect) cfg.inspectPort = portValue(cfg.inspectPort, '--inspect-port');
cfg.webPort = portValue(cfg.webPort, '--web-port/WEB_PORT');
cfg.serverPort = portValue(cfg.serverPort, '--server-port/PORT');
cfg.wsPort = portValue(cfg.wsPort, '--ws-port/WS_PORT');

const serverArgs = [];
if (cfg.inspect) serverArgs.push(`--inspect=${cfg.inspectPort}`);
serverArgs.push('--import', 'tsx', 'packages/server/src/main.ts');

const webArgs = ['run', 'dev', '--', '--port', cfg.webPort];
const serverUrl = `http://localhost:${cfg.serverPort}`;
const lobbyUrl = `http://localhost:${cfg.webPort}/?lobby=${serverUrl}`;

const serverEnv = {
  PORT: cfg.serverPort,
  WS_PORT: cfg.wsPort,
  ...(cfg.logs ? { CIV_DEBUG_LOGS: '1' } : {}),
};
const webEnv = { VITE_GAME_SERVER: serverUrl };

if (dryRun) {
  log('dry run — no processes will be started');
  log(`server: node ${serverArgs.join(' ')}  (PORT=${cfg.serverPort} WS_PORT=${cfg.wsPort}${cfg.logs ? ' CIV_DEBUG_LOGS=1' : ''})`);
  log(`ui:     npm ${webArgs.join(' ')}  (VITE_GAME_SERVER=${serverUrl})`);
  log(`lobby:  ${lobbyUrl}`);
  log(`URLs:   ui http://localhost:${cfg.webPort} · server ${serverUrl} · ws :${cfg.wsPort}`
    + (cfg.inspect ? ` · inspector :${cfg.inspectPort}` : ''));
  process.exit(0);
}

const binExtension = isWindows ? '.cmd' : '';
for (const bin of ['tsx', 'vite']) {
  if (!existsSync(join(root, 'node_modules', '.bin', bin + binExtension))) {
    fail(`'${bin}' is not installed — run \`npm install\` in the repository root first.`);
  }
}

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(port) });
    socket.setTimeout(300);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
  });
}

const ports = [
  ['web', cfg.webPort, '--web-port'],
  ['server', cfg.serverPort, '--server-port'],
  ['WebSocket', cfg.wsPort, '--ws-port'],
  ...(cfg.inspect ? [['inspector', cfg.inspectPort, '--inspect-port']] : []),
];
for (const [name, port, override] of ports) {
  if (await portInUse(port)) {
    fail(`${name} port ${port} is already in use. Stop the other process or set ${override}.`);
  }
}

let shuttingDown = false;
const children = [];

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutting down...');
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    }
  }
  await Promise.race([
    Promise.all(children.map((child) => child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => child.once('exit', resolve)))),
    delay(5000),
  ]);
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

const npmCmd = isWindows ? 'npm.cmd' : 'npm';

function start(name, command, commandArgs, extraEnv = {}) {
  const child = spawn(command, commandArgs, {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
    // Windows cannot execute a .cmd shim directly; spawn it through cmd.exe.
    shell: isWindows && command === npmCmd,
  });
  child.on('error', (error) => {
    console.error(`[dev:debug] failed to start ${name}: ${error.message}`);
    void shutdown(1);
  });
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    log(`${name} exited (${signal ?? code}); stopping the other processes`);
    void shutdown(code ?? 1);
  });
  children.push(child);
  return child;
}

async function waitForServer(timeoutMs = 30_000) {
  const url = `http://127.0.0.1:${cfg.serverPort}/health`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return true;
    } catch {
      // Not listening yet — keep polling.
    }
    await delay(300);
  }
  return false;
}

start('server', process.execPath, serverArgs, serverEnv);
start('web', npmCmd, webArgs, webEnv);

log(`ui          http://localhost:${cfg.webPort}`);
log(`lobby       ${lobbyUrl}`);
log(`server      http://localhost:${cfg.serverPort} (ws :${cfg.wsPort})`);
if (cfg.inspect) {
  log(`inspector   ws://127.0.0.1:${cfg.inspectPort}`);
  log('attach with chrome://inspect, or VS Code launch config:');
  log(`  { "type": "node", "request": "attach", "name": "server", "port": ${cfg.inspectPort} }`);
}
if (cfg.logs) {
  log('verbose pipeline logs: ON (server). For the UI: localStorage.setItem(\'civ.debugLogs\', \'1\') and reload.');
}
if (!process.env.PG_URL) log('storage: local SQLite server.db (set PG_URL for Postgres)');
log('Ctrl-C stops both processes.');

if (await waitForServer()) {
  log('server /health is OK.');
} else {
  log('WARNING: server did not answer /health within 30s — see its output above.');
}
