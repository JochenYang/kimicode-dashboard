#!/usr/bin/env node
// Repeatable smoke for kimicode-dashboard: temp KIMI_CODE_HOME -> real server -> API assertions.
// Run from the repo root after `npm ci`: `node .kimi-code/skills/verify/smoke.mjs`
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const home = mkdtempSync(path.join(tmpdir(), 'kcd-verify-'));
const port = 3899;
const sessionId = 'session_01234567-89ab-cdef-0123-456789abcdef';
const wireDir = path.join(home, 'sessions', 'wd_verify', sessionId, 'agents', 'main');
mkdirSync(wireDir, { recursive: true });

const now = Date.now();
const usage = (inputOther, output, inputCacheRead, inputCacheCreation) => ({
  inputOther,
  output,
  inputCacheRead,
  inputCacheCreation,
});
const lines = [
  JSON.stringify({
    type: 'context.append_message',
    message: { role: 'user', content: [{ type: 'text', text: 'VERIFY_SECRET_PROMPT' }] },
    time: now,
  }),
  JSON.stringify({
    type: 'usage.record',
    model: 'kimi-k2.6',
    usage: usage(100, 20, 50, 10),
    usageScope: 'turn',
    time: now,
  }),
  JSON.stringify({
    type: 'usage.record',
    model: 'kimi-k2.6',
    usage: usage(999, 999, 999, 999),
    usageScope: 'session',
    time: now,
  }),
];
writeFileSync(path.join(wireDir, 'wire.jsonl'), `${lines.join('\n')}\n`);

const server = spawn(
  process.execPath,
  ['src/server.js', '--no-open', '--home', home, '--port', String(port)],
  { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
);
let logs = '';
server.stdout.on('data', (chunk) => {
  logs += chunk;
});
server.stderr.on('data', (chunk) => {
  logs += chunk;
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForHealth() {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {
      // server not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`server did not become ready:\n${logs}`);
}

try {
  await waitForHealth();

  const summary = await (await fetch(`http://127.0.0.1:${port}/api/summary?range=all`)).json();
  assert(summary.valid === true, 'summary.valid should be true');
  assert(summary.rangeTotals.all.requests === 1, `expected 1 turn record, got ${summary.rangeTotals.all.requests}`);
  assert(summary.rangeTotals.all.totalTokens === 180, `expected 180 tokens, got ${summary.rangeTotals.all.totalTokens}`);
  assert(!JSON.stringify(summary).includes('VERIFY_SECRET_PROMPT'), 'prompt text leaked into summary');

  const sessions = await (await fetch(`http://127.0.0.1:${port}/api/sessions`)).json();
  assert(JSON.stringify(sessions).includes(sessionId), 'fixture session not listed');

  const badHome = await fetch(
    `http://127.0.0.1:${port}/api/summary?home=${encodeURIComponent(path.join(home, 'nope'))}`,
  );
  assert(badHome.status === 400, `invalid home should return 400, got ${badHome.status}`);

  const noConfirm = await fetch(`http://127.0.0.1:${port}/api/sessions/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'wd_verify', sessionId }),
  });
  assert(noConfirm.status === 400, `delete without confirm should return 400, got ${noConfirm.status}`);

  console.log('verify smoke: PASS (1 turn record, 180 tokens, prompt not leaked, invalid home 400, delete without confirm 400)');
} finally {
  server.kill();
  rmSync(home, { recursive: true, force: true });
}
