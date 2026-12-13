import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

vi.setConfig({ testTimeout: 30_000 });

const INSTALL = fileURLToPath(
  new URL('./install-health-watch', import.meta.url)
);
const LAUNCHCTL = `#!/usr/bin/env python3
import json, os, pathlib, plistlib, subprocess, sys

home = pathlib.Path.home()
log = home / "launchctl.jsonl"
job_path = home / "job.json"
args = sys.argv[1:]
with log.open("a") as file:
    file.write(json.dumps(args) + "\\n")
cmd = args[0]
job = json.loads(job_path.read_text()) if job_path.exists() else None
mode = os.environ.get("LAUNCHCTL_MODE")

def run_job(job):
    plist = job["plist"]
    process = subprocess.Popen(plist["ProgramArguments"], env={
        **os.environ, **plist["EnvironmentVariables"],
    }, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    job["runs"] += 1
    job["code"] = process.wait()
    job_path.write_text(json.dumps(job))
    return process.pid

if cmd == "print":
    if job is None:
        print("Could not find service in domain for user", file=sys.stderr)
        sys.exit(113)
    if job.pop("scheduled", False):
        run_job(job)
    plist = job["plist"]
    program_args = plist["ProgramArguments"]
    print(args[-1] + " = {")
    print("\\tstate = not running")
    print("\\tprogram = " + program_args[0])
    print("\\targuments = {")
    for arg in program_args:
        print("\\t\\t" + arg)
    print("\\t}")
    print("\\truns = " + str(job["runs"]))
    if "code" in job:
        print("\\tlast exit code = " + str(job["code"]))
    print("\\trun interval = " + str(plist["StartInterval"]) + " seconds")
    print("\\tresource coalition = {\\n\\t\\tstate = active\\n\\t}")
    print("}")
    if mode == "scheduled-before-kickstart" and job["runs"] == 0:
        run_job(job)
elif cmd == "bootstrap":
    if mode == "bootstrap-failed":
        sys.exit("bootstrap refused")
    if job is not None:
        sys.exit("job already loaded")
    with open(args[-1], "rb") as file:
        job_path.write_text(json.dumps({"plist": plistlib.load(file), "runs": 0}))
elif cmd == "bootout":
    job_path.unlink()
elif cmd == "kickstart":
    assert "-p" in args or "-kp" in args
    if mode in ("never-runs", "scheduled-before-kickstart"):
        print(200)
        sys.exit()
    plist = job["plist"]
    if mode == "delayed-start":
        import time
        time.sleep(10.2)
    pid = run_job(job)
    if mode == "exit-failed":
        job["code"] = 9
    if mode == "old-completion":
        evidence = pathlib.Path(plist["ProgramArguments"][3]) / "check-complete.json"
        proof = json.loads(evidence.read_text())
        proof["version"] = "old"
        evidence.write_text(json.dumps(proof))
    if mode == "scheduled-after-kickstart":
        job["scheduled"] = True
    job_path.write_text(json.dumps(job))
    print(pid)
else:
    sys.exit("invalid launchctl command")
`;

/** @type {Array<() => Promise<void>>} */
const cleanup = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) {
    await dispose();
  }
});

/** @param {number[]} [health_statuses] */
async function fixture(health_statuses = []) {
  const home = fs.mkdtempSync(
    path.join(os.tmpdir(), 'repo-ops-health-install-')
  );
  const bin = path.join(home, 'bin');
  const state = path.join(home, '.local', 'state', 'beads-ui', 'health-watch');
  const marker_dir = path.join(home, 'worktrees');
  fs.mkdirSync(bin);
  fs.mkdirSync(marker_dir);
  fs.writeFileSync(path.join(bin, 'launchctl'), LAUNCHCTL, { mode: 0o700 });
  fs.writeFileSync(
    path.join(bin, 'discord'),
    '#!/bin/sh\ntouch "$HOME/discord-called"\n',
    { mode: 0o700 }
  );
  const health = http.createServer((_request, response) => {
    response.statusCode = health_statuses.shift() ?? 200;
    response.end('{"ok":true}');
  });
  health.listen(0, '127.0.0.1');
  await once(health, 'listening');
  const address = health.address();
  if (!address || typeof address === 'string') {
    throw new Error('health fixture did not bind');
  }
  cleanup.push(async () => {
    health.close();
    await once(health, 'close');
    removeTempDir(home);
  });
  const url = `http://127.0.0.1:${address.port}/healthz`;

  return {
    home,
    state,
    url,
    /**
     * @param {{ url?: string, mode?: string, shorten_wait?: boolean }} [options]
     * @returns {Promise<{ status: number, stdout: string, stderr: string }>}
     */
    install(options = {}) {
      const entry = options.shorten_wait
        ? [
            '-c',
            `import runpy, sys
mod = runpy.run_path(sys.argv[1])
sys.exit(mod["main"](sys.argv[2:], verification_seconds=3))
`,
            INSTALL
          ]
        : [INSTALL];
      return new Promise((resolve, reject) => {
        execFile(
          'python3',
          ['-I', ...entry, options.url ?? url, marker_dir],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${bin}${path.delimiter}${process.env.PATH}`,
              LAUNCHCTL_MODE: options.mode ?? ''
            }
          },
          (error, stdout, stderr) => {
            if (error && typeof error.code !== 'number') {
              reject(error);
              return;
            }
            resolve({ status: error ? Number(error.code) : 0, stdout, stderr });
          }
        );
      });
    },
    calls() {
      return fs
        .readFileSync(path.join(home, 'launchctl.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
    job() {
      return JSON.parse(fs.readFileSync(path.join(home, 'job.json'), 'utf8'));
    }
  };
}

test('runs the versioned health watch in the shared server’s user domain', async () => {
  const env = await fixture();

  const result = await env.install();

  expect(result.status, result.stderr).toBe(0);
  const plist = env.job().plist;
  const domain = `gui/${process.getuid?.()}`;
  expect(env.calls()).toContainEqual([
    'bootstrap',
    domain,
    path.join(
      env.home,
      'Library',
      'LaunchAgents',
      'com.beads-ui.health-watch.plist'
    )
  ]);
  expect(plist).toMatchObject({
    Label: 'com.beads-ui.health-watch',
    StartInterval: 15
  });
  const executable = plist.ProgramArguments[2];
  expect(executable).toMatch(
    /health-watch\/releases\/[a-f0-9]{64}\/health-watch$/
  );
  expect(fs.statSync(executable).mode & 0o100).toBeTruthy();
  const evidence = JSON.parse(
    fs.readFileSync(path.join(env.state, 'check-complete.json'), 'utf8')
  );
  expect(evidence).toMatchObject({
    ok: true,
    nonce: expect.any(String),
    version: plist.ProgramArguments.at(-1)
  });
  expect(fs.existsSync(path.join(env.state, 'check-request.json'))).toBe(false);
});

test('keeps an existing outage intact and silent while rechecking an unchanged registration', async () => {
  const env = await fixture();
  expect((await env.install()).status).toBe(0);
  const file = path.join(env.state, 'incident.json');
  const incident = JSON.stringify({
    schema: 1,
    failures: 3,
    incident: { opened_at: 1, notification_attempted_at: 1 }
  });
  fs.writeFileSync(file, incident);

  const result = await env.install();

  expect(result.status, result.stderr).toBe(0);
  expect(fs.readFileSync(file, 'utf8')).toBe(incident);
  expect(fs.existsSync(path.join(env.home, 'discord-called'))).toBe(false);
  expect(
    env.calls().filter(([command]) => command === 'bootstrap')
  ).toHaveLength(1);
});

test('replaces the single registration for a new address on retry after bootstrap failure', async () => {
  const env = await fixture();
  expect((await env.install()).status).toBe(0);
  const previous = env.job().plist.ProgramArguments[2];
  const new_url = `${env.url}?new=1`;
  const failed = await env.install({ url: new_url, mode: 'bootstrap-failed' });
  expect(failed.status).toBe(1);

  const result = await env.install({ url: new_url });

  expect(result.status, result.stderr).toBe(0);
  expect(env.calls().filter(([command]) => command === 'bootout')).toHaveLength(
    1
  );
  expect(env.job().plist.ProgramArguments).toContain(new_url);
  expect(env.job().plist.ProgramArguments[2]).not.toBe(previous);
  expect(fs.existsSync(previous)).toBe(true);
});

test.each(['never-runs', 'old-completion'])(
  'rejects a registered task in state %s',
  async (mode) => {
    const env = await fixture();
    expect((await env.install()).status).toBe(0);

    const result = await env.install({ mode, shorten_wait: true });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'did not confirm the current health watch check'
    );
  }
);

test('verifies a launch delayed beyond ten seconds within the current check window', async () => {
  const f = await fixture();

  const result = await f.install({ mode: 'delayed-start' });

  expect(result.status, result.stderr).toBe(0);
}, 35000);

test('checks the exit code of the task that produced the new record', async () => {
  const env = await fixture();

  const result = await env.install({ mode: 'exit-failed' });

  expect(result.status).toBe(1);
  expect(result.stderr).toContain('health watch exited with code 9');
});

test('accepts a fresh scheduled completion during kickstart verification', async () => {
  const env = await fixture();

  const result = await env.install({
    mode: 'scheduled-after-kickstart',
    shorten_wait: true
  });

  expect(result.status, result.stderr).toBe(0);
  expect(env.job().runs).toBe(2);
  expect(fs.existsSync(path.join(env.home, 'discord-called'))).toBe(false);
});

test('rejects a scheduled failure that supersedes the kickstart completion', async () => {
  const env = await fixture([200, 503]);

  const result = await env.install({
    mode: 'scheduled-after-kickstart',
    shorten_wait: true
  });

  expect(result.status).toBe(1);
  expect(result.stderr).toContain('health watch exited with code 1: HTTP 503');
});

test('rejects a scheduled completion from before kickstart', async () => {
  const env = await fixture();

  const result = await env.install({
    mode: 'scheduled-before-kickstart',
    shorten_wait: true
  });

  expect(result.status).toBe(1);
  expect(env.job().runs).toBe(1);
  expect(result.stderr).toContain(
    'did not confirm the current health watch check'
  );
});
