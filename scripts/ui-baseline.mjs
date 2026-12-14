#!/usr/bin/env node
/** Isolated T1 measurements. See docs/ui-baseline.md. */
/* global process */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

/** @param {string[]} args */
function parseOptions(args) {
  const options = {
    'request-ms': 5000,
    'run-ms': 60000,
    'delay-ms': 12,
    samples: 1
  };
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].slice(2);
    const value = Number(args[i + 1]);
    if (
      !args[i].startsWith('--') ||
      !Object.hasOwn(options, key) ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > (key === 'samples' ? 100 : 3600000)
    ) {
      throw new Error('invalid option');
    }
    options[key] = value;
  }
  return options;
}

/** @param {number[]} values */
function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return {
    n,
    median_ms:
      (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
    ...(n >= 20 ? { p95_ms: sorted[Math.ceil(0.95 * n) - 1] } : {})
  };
}

/** @param {any[]} samples */
function summarize(samples) {
  /** @type {Map<string, Record<string, number[]>>} */
  const groups = new Map();
  for (const { repos, load, visit, events, milestones } of samples) {
    const key = [repos, load, visit].join('/');
    const group = groups.get(key) || {};
    groups.set(key, group);
    for (const [name, value] of Object.entries(milestones)) {
      (group[name] ??= []).push(value);
    }
    for (const { kind, phase, duration_ms, result } of events) {
      if (result === 'ok') {
        (group[kind + '/' + phase] ??= []).push(duration_ms);
      }
    }
  }
  return Object.fromEntries(
    [...groups].map(([key, group]) => [
      key,
      Object.fromEntries(
        Object.entries(group).map(([phase, values]) => [
          phase,
          distribution(values)
        ])
      )
    ])
  );
}

/**
 * The parent owns the deadline even when the child event loop stalls. Only
 * complete records from the private descriptor survive a killed child.
 *
 * @param {ReturnType<typeof parseOptions>} options
 * @param {string} home
 */
function run(options, home) {
  const permission = process.allowedNodeEnvironmentFlags.has('--permission')
    ? '--permission'
    : '--experimental-permission';
  const paths = [
    'app',
    'server',
    'generated/contracts',
    'node_modules',
    'scripts/lib',
    'package.json'
  ];
  const result = spawnSync(
    process.execPath,
    [
      permission,
      '--allow-fs-write=' + home,
      '--allow-fs-read=' + home,
      ...paths.map((name) => '--allow-fs-read=' + path.join(ROOT, name)),
      path.join(ROOT, 'scripts/lib/ui-baseline-session.mjs'),
      JSON.stringify(options)
    ],
    {
      cwd: home,
      env: {
        HOME: home,
        XDG_STATE_HOME: path.join(home, 'state'),
        BDUI_CONFIG_PATH: path.join(home, 'config.toml'),
        BDUI_BD_CONCURRENCY: '1',
        PATH: '',
        TZ: 'UTC'
      },
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
      timeout: options['run-ms'],
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024 * 1024
    }
  );
  const records = (result.output?.[3] || '')
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
  const samples = records.filter((row) => row.events);
  const attempts = records.filter((row) => row.started).length;
  const unfinished = records.findLast((row) => row.started);
  let status = records.at(-1)?.status || 'isolation-failed';
  if (result.error?.code === 'ETIMEDOUT') {
    status = 'run-timeout';
  } else if (
    status === 'ok' &&
    (result.status !== 0 || samples.length !== 8 * options.samples)
  ) {
    status = 'incomplete';
  }
  return {
    status,
    options,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    attempts,
    successes: samples.length,
    timeouts: status.endsWith('timeout') ? attempts - samples.length : 0,
    ...(attempts > samples.length ? { unfinished } : {}),
    summary: summarize(samples),
    samples
  };
}

function main() {
  const options = parseOptions(process.argv.slice(2));
  const home = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'bdui-baseline-'))
  );
  try {
    return run(options, home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

try {
  const report = main();
  process.stdout.write(JSON.stringify(report) + '\n');
  process.exitCode = report.status === 'ok' ? 0 : 1;
} catch {
  process.stdout.write('{"status":"setup-failed","attempts":0}\n');
  process.exitCode = 1;
}
