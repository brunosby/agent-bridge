import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { CodexAgent } from '../src/providers/codex.ts';
import { readOnlySandboxConfig } from '../src/providers/codex-sandbox.ts';
import { spawnJsonl } from '../src/providers/process.ts';
import { mayBypassApproval } from '../src/server/shell-approvals.ts';

const windows = { skip: process.platform !== 'win32' };

/** A Codex agent whose app-server is replaced by `answer`. */
function stub(options, answer) {
  const agent = new CodexAgent({ id: 'a1', cwd: process.cwd(), config: {}, ...options });
  const calls = [];
  agent.on('event', () => {});
  agent.start = () =>
    (agent.ready ??= (async () => {
      agent.proc = {
        write: (message) => {
          if (message.id === undefined) return;
          calls.push(message);
          queueMicrotask(() => agent.handle({ id: message.id, ...answer(message) }));
        },
        kill: async () => {
          agent.proc = null;
          agent.ready = null;
          if (!agent.reloading) agent.cancelQueued();
        },
      };
      await agent.handshake();
    })());
  const sent = (method) => calls.filter((call) => call.method === method).map((call) => call.params);
  return { agent, sent };
}
const opened = (type) => ({ result: { thread: { id: 't1', name: 'Saved' }, sandbox: { type }, data: [] } });

test('the Windows read-only profile closes credentials and other systems keep their own sandbox', () => {
  assert.equal(readOnlySandboxConfig('linux'), undefined);
  const config = readOnlySandboxConfig('win32', 'C:\\Users\\me', { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' });
  const profile = config.permissions[config.default_permissions];
  assert.equal(config.features.prefer_mxc, true);
  assert.equal(profile.extends, ':read-only');
  assert.equal(profile.filesystem['C:\\Users\\me\\.codex\\auth.json'], 'deny');
  assert.equal(profile.filesystem['C:\\Users\\me\\AppData\\Local\\agent-bridge'], 'deny');
  assert.equal(profile.filesystem[':workspace_roots']['**/.env'], 'deny');
});

test('only a read-only role starts in the sandbox', windows, async () => {
  const reviewer = stub({ readOnly: true }, () => opened('readOnly'));
  await reviewer.agent.start();
  const [params] = reviewer.sent('thread/start');
  assert.equal(params.config.features.prefer_mxc, true);
  assert.equal(params.sandbox, undefined);
  const coder = stub({ readOnly: false }, () => opened('workspaceWrite'));
  await coder.agent.start();
  assert.equal(coder.sent('thread/start')[0].config, undefined);
  assert.equal(coder.sent('thread/start')[0].sandbox, 'workspace-write');
});

test('a refused or ignored profile falls back to the read-only mode that asks', windows, async () => {
  const refused = stub({ readOnly: true }, ({ method, params }) =>
    method === 'thread/start' && params.config ? { error: { message: 'unknown permissions' } } : opened('readOnly'),
  );
  await refused.agent.start();
  assert.equal(refused.sent('thread/start').at(-1).sandbox, 'read-only');
  for (const { agent, sent } of [refused, stub({ readOnly: true }, () => opened('workspaceWrite'))]) {
    await agent.start();
    await agent.send('check', 'one');
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(sent('turn/start')[0].sandboxPolicy, { type: 'readOnly', networkAccess: false });
  }
});

test('a role change reloads the thread after the turn and keeps waiting messages', windows, async () => {
  const { agent, sent } = stub({ readOnly: true }, ({ method, params }) => {
    if (method === 'turn/start') return { result: { turn: { id: 'turn-' + params.input[0].text } } };
    if (method === 'thread/resume' && !params.config) return { error: { message: 'Could not load saved permission profile' } };
    if (method === 'turn/steer') return { error: { code: -32600, message: 'not steerable' } };
    return opened(params.config?.default_permissions === ':workspace' ? 'workspaceWrite' : 'readOnly');
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  await agent.send('first', 'one');
  await settle();
  assert.equal(sent('turn/start')[0].sandboxPolicy, undefined);
  await agent.reconfigure({ readOnly: false });
  await agent.send('second', 'two');
  await settle();
  assert.equal(sent('thread/resume').length, 0, 'the running turn is not interrupted');
  agent.handle({ method: 'turn/completed', params: { turn: { id: 'turn-first', status: 'completed' } } });
  await settle();
  assert.equal(sent('thread/resume').at(-1).config.default_permissions, ':workspace');
  const next = sent('turn/start').at(-1);
  assert.equal(next.input[0].text, 'second');
  assert.equal(next.sandboxPolicy.type, 'workspaceWrite');
});

test('bypass never accepts a file change for a read-only role', () => {
  const agent = new CodexAgent({ id: 'a1', cwd: process.cwd(), readOnly: true, config: {} });
  const events = [];
  agent.on('event', (event) => events.push(event));
  agent.handle({ id: 1, method: 'item/fileChange/requestApproval', params: { itemId: 'x' } });
  const request = events.find((event) => event.kind === 'approval');
  assert.equal(mayBypassApproval(request, true, false), false);
  assert.equal(mayBypassApproval(request, false, false), true);
});

test('provider output is split only at line feeds', async () => {
  const value = 'a\u2028b\u2029c\u0085d';
  const script = `const s = JSON.stringify({ v: ${JSON.stringify(value)} });
    process.stdout.write(s.slice(0, 5)); setTimeout(() => process.stdout.write(s.slice(5) + '\\r\\nplain\\r\\n' + s), 30);`;
  const messages = [];
  const text = [];
  const { child } = spawnJsonl(process.execPath, ['-e', script], {
    cwd: process.cwd(),
    onMessage: (message) => messages.push(message.v),
    onText: (line) => text.push(line),
  });
  await once(child, 'close');
  assert.deepEqual(messages, [value, value]);
  assert.deepEqual(text, ['plain']);
});
