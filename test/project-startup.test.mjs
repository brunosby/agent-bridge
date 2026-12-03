import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Window } from 'happy-dom';
import { chooseFolder, recentFolders } from '../src/server/project-folders.ts';
import { startBridge, SERVER } from './helpers/bridge.mjs';

const team = [{ name: 'Tester', role: 'coder', driver: 'fake' }];
const fixture = new URL('./helpers/session-fixture.mjs', import.meta.url);
const startup = (opts = {}) => startBridge({ team, rules: [], defaultStartup: true, preload: fixture, ...opts });
function withHistory(t, missing = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-startup-'));
  const project = path.join(dir, 'earlier project');
  if (!missing) fs.mkdirSync(project);
  const logs = path.join(dir, 'logs', 'earlier');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(
    path.join(logs, 'transcript.jsonl'),
    [
      { kind: 'state', workDir: project, team: team.map((a) => ({ ...a, id: 'a1' })) },
      { kind: 'user', text: 'saved task' },
    ]
      .map((v) => JSON.stringify(v))
      .join('\n') + '\n',
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { dir, project };
}

async function shortcut(b, cwd) {
  const msg = once(b.child, 'message', { signal: AbortSignal.timeout(12000) });
  await promisify(execFile)(
    process.execPath,
    [SERVER, '--hidden', '--config', path.join(b.root, 'config.json'), '--logs', b.logs, ...(cwd ? ['--cwd', cwd] : ['--resume'])],
    { windowsHide: true, timeout: 12000 },
  );
  const [{ opening }] = await msg;
  const url = new URL(opening);
  assert.equal(Number(url.port), b.port);
  const exchange = await fetch(new URL('/session', url), { method: 'POST', body: JSON.stringify({ code: url.hash.slice(7) }) });
  assert.equal(exchange.status, 200);
  const { token } = await exchange.json();
  return {
    token,
    api: async (action, body = {}) => {
      const res = await fetch(new URL('/api/' + action, url), {
        method: 'POST',
        headers: { 'X-Bridge-Token': token },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error);
      return data;
    },
  };
}
async function pendingFolder(b, token) {
  const ctrl = new AbortController();
  const res = await fetch('http://127.0.0.1:' + b.port + '/events?token=' + token, {
    signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(5000)]),
  });
  let text = '';
  const decoder = new TextDecoder();
  try {
    for await (const part of res.body) {
      text += decoder.decode(part, { stream: true });
      const match = /event: folder-request\ndata: ([^\n]+)\n\n/.exec(text);
      if (match) return JSON.parse(match[1]);
    }
  } finally {
    ctrl.abort();
  }
  throw Error('No folder request');
}
test('empty startup serves the authenticated page, setup, project selection and first conversation', async (t) => {
  const b = await startup();
  t.after(() => b.stop());
  const state = await b.waitFor((e) => e.kind === 'state');
  assert.equal(state.conversationId, null);
  assert.deepEqual(state.team, []);
  await assert.rejects(b.api('send', { text: 'test' }), /Open or start a conversation first/);
  assert.equal((await fetch('http://127.0.0.1:' + b.port + '/api/chooseFolder', { method: 'POST' })).status, 403);
  const reopened = await shortcut(b);
  assert.equal((await reopened.api('conversations')).current, null);
  await reopened.api('setup', { action: 'finish' });
  assert.equal((await reopened.api('catalog')).setupCompleted, true);
  await assert.rejects(reopened.api('new'), /Choose a project folder/);
  await reopened.api('new', { workDir: b.work });
  assert.ok((await reopened.api('conversations')).current);
});
test('normal launch resumes the last project paused and a second shortcut preserves it', async (t) => {
  const { dir, project } = withHistory(t);
  const b = await startup({ dir });
  try {
    const s = await b.waitFor((e) => e.kind === 'state');
    assert.equal(s.conversationId, 'earlier');
    assert.equal(s.relay.halted, true);
    assert.deepEqual((await b.api('conversations')).recentFolders, [fs.realpathSync.native(project)]);
    const reopened = await shortcut(b);
    assert.equal((await reopened.api('conversations')).current, 'earlier');
  } finally {
    await b.stop();
  }
});
test('a missing last project and Show conversations both open the conversation list', async (t) => {
  for (const missing of [true, false]) {
    const { dir, project } = withHistory(t, missing);
    const b = await startup({ dir, resume: true, settings: missing ? {} : { startupView: 'conversations' } });
    try {
      const s = await b.waitFor((e) => e.kind === 'state');
      assert.equal(s.conversationId, null);
      if (missing) {
        assert.ok(s.startupNotice.includes(project));
        assert.deepEqual((await b.api('conversations')).recentFolders, []);
      } else assert.equal(s.startupNotice, undefined);
    } finally {
      await b.stop();
    }
  }
});
test('a project shortcut only proposes a folder; cancellation preserves the conversation and acceptance runs once', async (t) => {
  const b = await startup({ defaultStartup: false });
  t.after(() => b.stop());
  const original = (await b.api('conversations')).current;
  const target = path.join(b.root, 'project B');
  fs.mkdirSync(target);
  const key = createHash('sha256')
    .update(process.platform === 'win32' ? b.logs.toLowerCase() : b.logs)
    .digest('hex');
  for (const invalid of [path.join(b.root, 'missing'), path.join(b.root, 'config.json')]) {
    const res = await fetch('http://127.0.0.1:' + b.port + '/open', {
      method: 'POST',
      headers: { 'x-bridge-instance': key },
      body: JSON.stringify({ requestedWorkDir: invalid }),
    });
    assert.equal(res.status, 400);
  }
  assert.equal((await b.api('conversations')).current, original);
  const first = await shortcut(b, target);
  const one = await pendingFolder(b, first.token);
  assert.equal(one.folder, fs.realpathSync.native(target));
  assert.equal((await first.api('conversations')).current, original);
  await first.api('dismissFolder', { requestId: one.id });
  await assert.rejects(first.api('new', { folderRequestId: one.id, workDir: one.folder, conversationId: original }), /no longer current/);
  const second = await shortcut(b, target);
  const two = await pendingFolder(b, second.token);
  assert.notEqual(one.id, two.id);
  assert.equal((await second.api('conversations')).current, original);
  const body = { folderRequestId: two.id, workDir: two.folder, conversationId: original };
  await second.api('new', body);
  assert.notEqual((await second.api('conversations')).current, original);
  await assert.rejects(second.api('new', body), /conversation changed|no longer current/i);
});
test('the conversation dialog fills the input and requires a user decision for both idle and busy shortcuts', async (t) => {
  const win = new Window({ url: 'http://localhost' });
  t.after(() => win.happyDOM.close());
  const { document } = win;
  globalThis.document = document;
  document.write(fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/<script[^>]+><\/script>/g, ''));
  globalThis.Option = function (text, value) {
    const el = document.createElement('option');
    el.textContent = text;
    el.value = value;
    return el;
  };
  const { showConversations, showFolderRequest, onConversationState } = await import('../public/js/features/conversations.js');
  const { store } = await import('../public/js/core/store.js');
  const get = (id) => document.getElementById(id);
  const sent = [];
  let picked = null;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push({ url, body: JSON.parse(options.body) });
    const results = {
      teams: { teams: [] },
      conversations: { conversations: [], recentFolders: ['recent project'] },
      chooseFolder: { folder: picked },
    };
    return { ok: true, json: async () => results[url.split('/').at(-1)] || {} };
  });
  store.catalog.canBrowseFolders = true;
  store.state = { conversationId: 'active', team: [], workDir: 'current' };
  await showConversations();
  assert.equal(get('browseWorkDir').hidden, false);
  await get('browseWorkDir').onclick();
  assert.equal(get('newWorkDir').value, 'current');
  picked = 'chosen project';
  await get('browseWorkDir').onclick();
  assert.equal(get('newWorkDir').value, picked);
  get('recentFolders').value = 'recent project';
  get('recentFolders').onchange();
  assert.equal(get('newWorkDir').value, 'recent project');
  assert.equal(
    sent.some((x) => x.url === '/api/new'),
    false,
  );
  store.catalog.canBrowseFolders = false;
  await showConversations();
  assert.equal(get('browseWorkDir').hidden, true);
  const request = { id: 'one', folder: 'selected project' };
  showFolderRequest(request);
  assert.equal(get('folderRequestDialog').open, true);
  assert.equal(get('folderRequestWarning').hidden, true);
  await get('cancelFolderRequest').onclick();
  assert.equal(sent.at(-1).url, '/api/dismissFolder');
  store.state.pendingWork = [{ reason: 'Held reply' }];
  showFolderRequest({ ...request, id: 'two' });
  onConversationState(store.state);
  assert.equal(get('folderRequestWarning').hidden, false);
  assert.equal(get('requestedFolderPath').textContent, request.folder);
  assert.equal(
    sent.some((x) => x.url === '/api/new'),
    false,
  );
  await get('acceptFolderRequest').onclick();
  assert.deepEqual(sent.at(-1), { url: '/api/new', body: { folderRequestId: 'two', workDir: request.folder, conversationId: 'active' } });
});

test('folder selection serializes requests, handles cancellation and keeps existing recent folders once', async (t) => {
  const { dir, project } = withHistory(t);
  let finish;
  const pending = chooseFolder(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    'win32',
  );
  await assert.rejects(
    chooseFolder(async () => project, 'win32'),
    /already open/,
  );
  finish(null);
  assert.deepEqual(await pending, { folder: null });
  assert.deepEqual(await chooseFolder(async () => project, 'win32'), { folder: project });
  assert.deepEqual(
    recentFolders([project, path.join(project, '..', path.basename(project)), path.join(dir, 'missing')].map((workDir) => ({ workDir }))),
    [fs.realpathSync.native(project)],
  );
  const vbs = fs.readFileSync(new URL('../Agent Bridge.vbs', import.meta.url), 'utf8');
  assert.match(vbs, /If Not hasCwd And Not hasResume Then args = args & " --resume"/);
  assert.doesNotMatch(vbs, /BrowseForFolder/);
});
