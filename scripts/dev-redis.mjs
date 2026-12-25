// Run a private Redis for this project on Windows, without Docker or WSL.
//
//   node scripts/dev-redis.mjs install   download it once and check it
//   node scripts/dev-redis.mjs start | stop | status
//
// It listens on 127.0.0.1:6391 only and keeps nothing on disk. Files live in
// ~/.retrybell, away from synced folders such as OneDrive. This is a community
// build for local development. Use a normal Redis on Linux anywhere else.

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const VERSION = '8.12.2';
const NAME = `Redis-${VERSION}-Windows-x64-msys2`;
const URL = `https://github.com/redis-windows/redis-windows/releases/download/${VERSION}/${NAME}.zip`;
const SHA256 = '885bbe7c561448d65b7330a74b173a215a9003ef6299eaf765d6e0f9f775c16a';
const PORT = '6391';
const HOME = path.join(homedir(), '.retrybell');
const FOLDER = path.join(HOME, NAME);
const SERVER = path.join(FOLDER, 'redis-server.exe');

function cli(...args) {
  try {
    return execFileSync(
      path.join(FOLDER, 'redis-cli.exe'),
      ['-h', '127.0.0.1', '-p', PORT, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
    ).trim();
  } catch {
    return '';
  }
}

const running = () => existsSync(SERVER) && cli('ping') === 'PONG';

async function install() {
  if (existsSync(SERVER)) return console.log('Redis is already installed');
  const reply = await fetch(URL);
  if (!reply.ok) throw new Error(`Download failed: ${reply.status}`);
  const file = Buffer.from(await reply.arrayBuffer());
  if (createHash('sha256').update(file).digest('hex') !== SHA256) {
    throw new Error('The file does not match its fingerprint. Nothing was installed.');
  }
  mkdirSync(HOME, { recursive: true });
  const zip = path.join(HOME, `${NAME}.zip`);
  writeFileSync(zip, file);
  // Windows has its own tar, which also opens zip files.
  const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  execFileSync(tar, ['-xf', zip, '-C', HOME]);
  rmSync(zip);
  console.log(`Installed Redis ${VERSION} in ${FOLDER}`);
}

async function start() {
  if (!existsSync(SERVER)) {
    throw new Error('Run this first: node scripts/dev-redis.mjs install');
  }
  if (!running()) {
    spawn(
      SERVER,
      [
        '--port',
        PORT,
        '--bind',
        '127.0.0.1',
        '--save',
        '',
        '--appendonly',
        'no',
        '--maxmemory-policy',
        'noeviction',
      ],
      { cwd: FOLDER, detached: true, stdio: 'ignore', windowsHide: true },
    ).unref();
    for (let i = 0; i < 50 && !running(); i += 1) await sleep(100);
    if (!running()) throw new Error('Redis did not start');
  }
  console.log(`Redis is running on redis://127.0.0.1:${PORT}`);
}

function stop() {
  if (running()) cli('shutdown', 'nosave');
  console.log('Redis is stopped');
}

const status = () => console.log(running() ? 'running' : 'stopped');

const action = { install, start, stop, status }[process.argv[2] ?? 'status'];
try {
  if (!action) throw new Error('Use install, start, stop or status');
  await action();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
