import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import type { EventPayload } from "@gph/shared";

const ROOT = path.resolve(import.meta.dirname, "../..");
const NODE_TS = [process.execPath, "--experimental-strip-types"];

/** Every agent must behave the same, so each test runs against all of them. */
const AGENTS: Record<string, string[]> = {
  node: [...NODE_TS, path.join(ROOT, "cli/src/cli.ts")],
  python: ["python3", path.join(ROOT, "scripts/ghost_hunter.py")],
  shell: ["bash", path.join(ROOT, "scripts/ghost-hunter.sh")],
};

/** Claude Code's default SessionEnd budget. */
const BUDGET_MS = 1500;

interface Fixture {
  home: string;
  project: string;
  env: NodeJS.ProcessEnv;
  input: string;
}

function fixture(serverUrl: string): Fixture {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gph-hook-"));
  // Non-ASCII on purpose: Windows profile folders often are.
  const project = path.join(home, "한글프로젝트");
  const config = path.join(home, "config");
  fs.mkdirSync(project);
  fs.mkdirSync(config);
  const transcript = path.join(project, "t.jsonl");
  fs.writeFileSync(transcript, '{"type":"assistant"}\n{"type":"assistant"}\n');
  fs.writeFileSync(
    path.join(config, "config.json"),
    JSON.stringify({ serverUrl, token: "t", deviceId: "d", hostname: "h" }),
  );
  return {
    home,
    project,
    env: {
      ...process.env,
      HOME: home,
      GPH_CONFIG_DIR: config,
      // What Python picks for stdin on a Korean Windows.
      PYTHONIOENCODING: "cp949",
    },
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      session_id: "s1",
      cwd: project,
      transcript_path: transcript,
    }),
  };
}

/** Run the hook; resolves once it exits AND closes its output streams. */
function runHook(
  agent: string[],
  fx: Fixture,
): Promise<{ code: number | null; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(agent[0], [...agent.slice(1), "hook"], { env: fx.env });
    child.stdout.resume();
    child.stderr.resume();
    child.on("close", (code) => resolve({ code, ms: Date.now() - started }));
    child.stdin.end(fx.input);
  });
}

async function waitFor<T>(get: () => T | undefined): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = get();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out");
}

for (const [name, agent] of Object.entries(AGENTS)) {
  test(`${name}: hook returns within budget while a slow server still gets the event`, async () => {
    const received: EventPayload[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () =>
        setTimeout(() => {
          received.push(JSON.parse(body) as EventPayload);
          res.end("{}");
        }, 2500),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const fx = fixture(`http://127.0.0.1:${port}`);
    try {
      const { code, ms } = await runHook(agent, fx);
      assert.equal(code, 0);
      assert.ok(ms < BUDGET_MS, `hook took ${ms}ms`);

      const event = await waitFor(() => received[0]);
      assert.equal(event.event_type, "session_end");
      assert.equal(event.project.name, "한글프로젝트");
      assert.equal(event.metrics?.turns, 2);
    } finally {
      server.close();
    }
  });

  test(`${name}: unreachable server queues the event`, async () => {
    const fx = fixture("http://127.0.0.1:9");
    const outbox = path.join(fx.home, "config", "outbox");
    const { code } = await runHook(agent, fx);
    assert.equal(code, 0);
    const event = await waitFor(() => {
      try {
        const [file] = fs.readdirSync(outbox);
        return JSON.parse(
          fs.readFileSync(path.join(outbox, file), "utf8"),
        ) as EventPayload;
      } catch {
        return undefined;
      }
    });
    assert.equal(event.session_id, "s1");
  });

  test(`${name}: init raises the timeout of hooks installed by older versions`, () => {
    const fx = fixture("http://127.0.0.1:9");
    const settings = path.join(fx.home, ".claude", "settings.json");
    const old = { type: "command", command: "ghost-hunter-hook", timeout: 2 };
    const other = { type: "command", command: "echo hi", timeout: 1 };
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(
      settings,
      JSON.stringify({ hooks: { SessionEnd: [{ hooks: [other, old] }] } }),
    );
    for (let i = 0; i < 2; i++) {
      execFileSync(agent[0], [...agent.slice(1), "init"], { env: fx.env });
    }
    const { hooks } = JSON.parse(fs.readFileSync(settings, "utf8"));
    assert.deepEqual(hooks.SessionEnd, [
      { hooks: [other, { ...old, timeout: 5 }] },
    ]);
    assert.equal(hooks.SessionStart.length, 1);
    assert.equal(hooks.SessionStart[0].hooks[0].timeout, 5);
  });
}
