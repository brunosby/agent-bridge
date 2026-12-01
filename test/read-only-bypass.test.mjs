import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bypassReadOnlyTest } from '../src/server/shell-approvals.ts';
import { startBridge } from './helpers/bridge.mjs';

function repository(t) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'bridge-bypass-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'tests'));
  writeFileSync(path.join(root, 'tests', 'a.test.mjs'), 'import test from "node:test"; test("a", () => {});\n');
  writeFileSync(path.join(root, 'package.json'), '{"scripts":{"test":"node --test"}}\n');
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'ignore' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'tests');
  return root;
}

function agentFor(root) {
  const answers = [];
  return {
    answers,
    agent: {
      cwd: root,
      respondApproval: (id, decision) => answers.push([id, decision]) > 0,
      approveShellCommand: (id, text) => answers.push([id, 'guarded', text]) > 0,
    },
  };
}

const request = (shell, text, cwd) => ({ commandApproval: true, requestId: 'r-' + text.length, shellCommand: { shell, text }, cwd });

test('a read-only role with bypass runs the tracked project test command, plain, filtered or timed', (t) => {
  const root = repository(t);
  const { agent, answers } = agentFor(root);
  const owner = { workDir: root };
  const allowed = [
    request('bash', `cd '${root}' && node --test tests/a.test.mjs 2>&1 | tail -n 30`),
    request('bash', "time node --test tests/a.test.mjs 2>&1 | grep -E '^(✔|✖|ℹ)' | head -40", root),
    request('powershell', 'node --test "tests/*.test.mjs" 2>&1 | Select-Object -Last 25', root),
    request('powershell', 'npm test', root),
  ];
  for (const event of allowed) assert.equal(bypassReadOnlyTest(owner, agent, event), true, event.shellCommand.text);
  assert.equal(answers.length, allowed.length);
});

test('scripts, loops, unknown folders and untracked test files still ask', (t) => {
  const root = repository(t);
  writeFileSync(path.join(root, 'tests', 'new.test.mjs'), 'process.exit(0)\n');
  const { agent, answers } = agentFor(root);
  const owner = { workDir: root };
  const asked = [
    request('bash', `node -e 'require("fs").writeFileSync("x", "")'`, root),
    request('bash', 'for i in 1 2; do node --test tests/a.test.mjs; done', root),
    request('powershell', 'foreach ($i in 1..2) { node --test tests/a.test.mjs }', root),
    request('powershell', '$t = Measure-Command { node --test tests/a.test.mjs }', root),
    request('bash', 'node --test tests/a.test.mjs'),
    request('bash', 'node --test tests/new.test.mjs', root),
    request('bash', "node --test 'tests/*.test.mjs'", root),
    request('bash', 'node --test', root),
    request('bash', "node --test tests/a.test.mjs | grep -E '^ok' ; ls", root),
    request('bash', 'node --test tests/a.test.mjs | grep -E "^(ok)"', root),
  ];
  for (const event of asked) assert.equal(bypassReadOnlyTest(owner, agent, event), false, event.shellCommand.text);
  assert.equal(answers.length, 0);
});

test('outside a Git repository the test command still asks', (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'bridge-bypass-nogit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'tests'));
  writeFileSync(path.join(root, 'tests', 'a.test.mjs'), '');
  const { agent } = agentFor(root);
  assert.equal(bypassReadOnlyTest({ workDir: root }, agent, request('bash', 'node --test tests/a.test.mjs', root)), false);
});

test('turning bypass on for a read-only role says what still asks', async (t) => {
  const b = await startBridge({
    team: [
      { driver: 'fake', role: 'orchestrator', name: 'Lead' },
      { driver: 'fake', role: 'coder', name: 'Dev' },
    ],
    rules: [],
  });
  t.after(() => b.stop());
  await b.waitFor((e) => e.kind === 'state' && e.team.length === 2);
  await b.api('bypass', { agent: 'a1', on: true });
  await b.api('bypass', { agent: 'a2', on: true });
  const lead = await b.waitFor((e) => e.kind === 'system' && e.text.startsWith('Bypass on for @a1'));
  const dev = await b.waitFor((e) => e.kind === 'system' && e.text.startsWith('Bypass on for @a2'));
  assert.match(lead.text, /read-only, so shell commands that may write files still ask, except the project's own test command/);
  assert.match(dev.text, /approvals are accepted automatically/);
});
