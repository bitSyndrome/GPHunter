/**
 * Claude Code hook logic (shared by the `ghost-hunter-hook` bin and the
 * `ghost-hunter hook` subcommand).
 *
 * HARD RULE: never block or fail Claude.
 *  - the hook only hands its input to a detached worker and exits; collecting
 *    and sending take longer than the SessionEnd budget ("Hook cancelled")
 *  - global watchdogs force exit(0)
 *  - every step is wrapped; all failures are swallowed
 *  - unreachable server -> enqueue to outbox, exit 0
 */
import { spawn } from "node:child_process";
import { loadConfig } from "./config.ts";
import {
  deriveProjectIdentity,
  countTurns,
  filesChanged,
  scanMaturity,
} from "./collect.ts";
import { postEvent, enqueue, flushOutbox } from "./send.ts";
import type { EventPayload, EventType } from "@gph/shared";

/**
 * Seconds Claude Code allows the hook (settings.json). Claude Code raises its
 * SessionEnd budget (1.5s by default) to match this.
 */
export const HOOK_TIMEOUT_SEC = 5;
const HOOK_WATCHDOG_MS = 4000;
const WORKER_WATCHDOG_MS = 120_000;
/** Set in the environment of the detached worker. */
const WORKER_ENV = "GPH_HOOK_WORKER";

interface HookInput {
  hook_event_name?: string;
  cwd?: string;
  session_id?: string;
  transcript_path?: string;
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let data = "";
    const t = setTimeout(() => resolve(data), 2000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => {
      clearTimeout(t);
      resolve(data);
    });
    process.stdin.on("error", () => {
      clearTimeout(t);
      resolve(data);
    });
  });
}

function mapEventType(name: string | undefined): EventType {
  return name === "SessionStart" ? "session_start" : "session_end";
}

async function collectAndSend(raw: string): Promise<void> {
  const cfg = loadConfig();
  if (!cfg) return; // not configured -> no-op

  let input: HookInput = {};
  try {
    if (raw.trim()) input = JSON.parse(raw) as HookInput;
  } catch {
    /* ignore bad input */
  }

  const cwd = input.cwd ?? process.cwd();
  const identity = deriveProjectIdentity(cwd);
  const eventType = mapEventType(input.hook_event_name);

  const payload: EventPayload = {
    device_id: cfg.deviceId,
    hostname: cfg.hostname,
    event_type: eventType,
    session_id: input.session_id,
    ts: new Date().toISOString(),
    project: {
      key: identity.key,
      alt_keys: identity.altKeys,
      name: identity.name,
      path: identity.path,
      repo_url: identity.repo_url,
    },
    metrics: {
      turns:
        eventType === "session_end" ? countTurns(input.transcript_path) : 0,
      duration_sec: 0,
      files_changed: filesChanged(cwd),
    },
    maturity_signals: scanMaturity(cwd),
  };

  // This event first, so a backlog can never cost us the new one.
  if (await postEvent(cfg, payload)) await flushOutbox(cfg, 10);
  else enqueue(payload);
}

/** Re-run this script detached, passing it the hook input. False if it failed. */
function spawnWorker(raw: string): Promise<boolean> {
  return new Promise((resolve) => {
    // Ignore the output streams: Claude Code waits on inherited ones.
    const child = spawn(
      process.execPath,
      [...process.execArgv, ...process.argv.slice(1)],
      {
        detached: true,
        windowsHide: true,
        stdio: ["pipe", "ignore", "ignore"],
        env: { ...process.env, [WORKER_ENV]: "1" },
      },
    );
    child.on("error", () => resolve(false));
    child.stdin.on("error", () => {});
    child.on("spawn", () => child.stdin.end(raw, () => resolve(true)));
  });
}

async function handOff(): Promise<void> {
  if (!loadConfig()) return;
  const raw = await readStdin();
  if (!(await spawnWorker(raw))) await collectAndSend(raw);
}

/** Run the hook end-to-end and exit 0 no matter what. */
export function runHook(): void {
  const isWorker = process.env[WORKER_ENV] === "1";
  const watchdog = setTimeout(
    () => process.exit(0),
    isWorker ? WORKER_WATCHDOG_MS : HOOK_WATCHDOG_MS,
  );
  watchdog.unref();
  (isWorker ? readStdin().then(collectAndSend) : handOff())
    .catch(() => {})
    .finally(() => process.exit(0));
}
