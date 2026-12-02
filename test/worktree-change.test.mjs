import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startBridge } from './helpers/bridge.mjs';

const team = [{ name: 'Dev', driver: 'fake', role: 'coder' }];
const ready = (e) => e.kind === 'state' && e.team[0]?.status.availability === 'ready';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
const commit = (cwd) =>
  git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'baseline');

test('worktree toggles keep identity, files, branches and saved team preferences across restores', async (t) => {
  const b = await startBridge({ team, rules: [], settings: { autoRelay: false } });
  t.after(() => b.stop());
  const initial = await b.waitFor(ready);
  const { conversationId } = initial;
  const toggle = (on, extra = {}) => b.api('worktree', { agent: 'a1', on, conversationId, ...extra });
  await assert.rejects(toggle(true, { conversationId: 'stale' }), /conversation changed/i);
  await assert.rejects(toggle(true), /not a git repository/i);
  git(b.work, 'init');
  await assert.rejects(toggle(true), /commit/i);
  commit(b.work);
  await toggle(true);
  const first = (await b.waitFor((e) => ready(e) && e.team[0].worktree)).team[0];
  for (const key of ['name', 'id', 'sessionId']) assert.equal(first[key], initial.team[0][key]);
  assert.equal(git(first.cwd, 'branch', '--show-current'), first.worktree.branch);
  const filename = path.join(first.cwd, 'draft.txt');
  writeFileSync(filename, 'keep this');
  const confirm = await toggle(false);
  assert.equal(confirm.confirmBranch, first.worktree.branch);
  assert.match(confirm.message, /uncommitted changes/);
  await toggle(false, { confirmBranch: confirm.confirmBranch });
  assert.equal(readFileSync(filename, 'utf8'), 'keep this');
  assert.equal(existsSync(path.join(b.work, 'draft.txt')), false);
  await toggle(true);
  const second = (await b.waitFor((e) => ready(e) && e.team[0].worktree?.branch.endsWith('/a1-2'))).team[0];
  assert.equal(second.cwd, first.cwd + '-2');
  assert.equal(git(first.cwd, 'branch', '--show-current'), first.worktree.branch);
  await b.api('send', { target: 'a1', text: 'Keep this conversation in history.' });
  await b.waitFor((e) => e.kind === 'turnEnd');
  const { teams } = await b.api('manageTeam', { operation: 'save', name: 'Isolated' });
  assert.equal(teams[0].members[0].worktree, true);
  assert.equal(teams[0].members[0].cwd, undefined);
  await b.api('manageTeam', { operation: 'default', name: 'Isolated' });
  await b.api('relay', { pause: true });
  await b.api('applyTeam', { name: 'Isolated', conversationId });
  const applied = (await b.waitFor((e) => ready(e) && e.team[0].id === 'a2')).team[0];
  assert.notEqual(applied.cwd, b.work);
  assert.equal(git(applied.cwd, 'branch', '--show-current'), applied.worktree.branch);
  await b.api('new', { workDir: b.work });
  const fresh = await b.waitFor((e) => ready(e) && e.conversationId !== conversationId);
  assert.equal(git(fresh.team[0].cwd, 'branch', '--show-current'), fresh.team[0].worktree.branch);
  const plain = path.join(b.root, 'plain');
  mkdirSync(plain);
  await b.api('new', { workDir: plain });
  await b.waitFor((e) => e.kind === 'system' && /Dev will use the project folder/.test(e.text));
  await b.api('restore', { id: conversationId });
  const restored = await b.waitFor((e) => ready(e) && e.seq > fresh.seq && e.conversationId === conversationId);
  assert.deepEqual(restored.team[0].worktree, applied.worktree);
  assert.equal(restored.team[0].cwd, applied.cwd);
});

test('inputs received during startup are delivered once in the new folder', async (t) => {
  const rules = [{ match: 'queued input', reply: 'received', writeFile: ['result.txt', 'done'] }];
  const b = await startBridge({ team, rules, settings: { autoRelay: false, fake: { rules, startDelayMs: 300 } } });
  t.after(() => b.stop());
  const { conversationId } = await b.waitFor(ready);
  git(b.work, 'init');
  commit(b.work);
  const change = b.api('worktree', { agent: 'a1', on: true, conversationId });
  await b.waitFor((e) => e.kind === 'state' && e.team[0]?.changingFolder);
  await b.api('send', { target: 'a1', text: 'queued input' });
  await change;
  await b.waitFor((e) => e.kind === 'turnEnd' && e.text === 'received');
  const tree = b.state().team[0].worktree;
  assert.equal(readFileSync(path.join(tree.path, 'result.txt'), 'utf8'), 'done');
  assert.equal(existsSync(path.join(b.work, 'result.txt')), false);
  assert.equal(b.events.filter((e) => e.kind === 'turnEnd' && e.text === 'received').length, 1);
});

test('a delegation and its result survive folder changes, including final review of the new worktree', async (t) => {
  const lead = { driver: 'fake', role: 'orchestrator', name: 'Lead' };
  const rules = [
    { agent: 'Lead', match: 'implemented', reply: 'Finished.\n[[DONE]]' },
    { agent: 'Lead', match: 'exercise routing', reply: '@Dev implement the change', waitForFile: 'lead.gate' },
    { agent: 'Dev', reply: 'implemented', writeFile: ['feature.txt', 'new behavior'], waitForFile: 'dev.gate' },
  ];
  const b = await startBridge({ team: [lead, ...team], rules, settings: { fake: { rules, startDelayMs: 500 } } });
  t.after(() => b.stop());
  const { conversationId } = await b.waitFor((e) => ready(e) && e.team.every((a) => a.status.availability === 'ready'));
  git(b.work, 'init');
  commit(b.work);
  writeFileSync(path.join(b.work, '.git', 'info', 'exclude'), '*.gate\n');
  const change = (agent, on = true) => b.api('worktree', { agent, on, conversationId });
  await b.api('send', { target: 'a1', text: 'exercise routing' });
  await b.waitFor((e) => e.kind === 'state' && e.team[0].busy);
  await assert.rejects(change('a1'), /wait for the agent/i);
  const switchDev = change('a2');
  await b.waitFor((e) => e.kind === 'state' && e.team[1].changingFolder);
  writeFileSync(path.join(b.work, 'lead.gate'), '');
  await switchDev;
  const busyDev = await b.waitFor((e) => e.kind === 'state' && e.team[1].busy);
  await assert.rejects(change('a2', false), /wait for the agent|queued work/i);
  const switchLead = change('a1');
  await b.waitFor((e) => e.kind === 'state' && e.team[0].changingFolder);
  writeFileSync(path.join(busyDev.team[1].cwd, 'dev.gate'), '');
  await switchLead;
  await b.waitFor((e) => e.kind === 'finalReview');
  assert.equal(readFileSync(path.join(busyDev.team[1].cwd, 'feature.txt'), 'utf8'), 'new behavior');
  assert.equal(git(b.work, 'status', '--porcelain'), '');
  assert.equal(b.events.filter((e) => e.kind === 'batchCompleted').length, 1);
  for (const reply of ['implemented', 'Finished.'])
    assert.equal(b.events.filter((e) => e.kind === 'turnEnd' && e.text.startsWith(reply)).length, 1);
});

test('Claude resumes the same session and uses a handoff when the session cannot be found', async (t) => {
  const driver = new URL('../src/providers/claude.ts', import.meta.url);
  const preload = new URL(
    'data:text/javascript,' +
      encodeURIComponent(`
    import {ClaudeAgent} from '${driver.href}';
    import {existsSync} from 'node:fs';
    import path from 'node:path';
    ClaudeAgent.prototype.start=function(){
      const args=this.buildArgs();
      const resume=args.indexOf('--resume');
      if(resume>=0 && existsSync(path.join(this.cwd,'forget-session'))){
        this.stderrTail='No conversation found with session ID '+args[resume+1];
        this.markUnavailable('Session not found'); return;
      }
      this.sessionId=resume>=0 ? args[resume+1] : this.cwd.includes('-agent-worktrees') ? 'unexpected fresh session' : existsSync(path.join(this.cwd,'forget-session')) ? 'replacement' : 'original';
      this.handle({type:'system',subtype:'init',session_id:this.sessionId});
      this.handle({type:'control_response',response:{response:{models:[{value:'fixture'}]}}});
    };`),
  );
  const b = await startBridge({ team: [{ ...team[0], driver: 'claude' }], rules: [], preload });
  t.after(() => b.stop());
  const { conversationId } = await b.waitFor(ready);
  git(b.work, 'init');
  commit(b.work);
  const toggle = (on) => b.api('worktree', { agent: 'a1', on, conversationId });
  await toggle(true);
  const moved = await b.waitFor((e) => ready(e) && e.team[0].worktree);
  assert.equal(moved.team[0].sessionId, 'original');
  const handoffs = () =>
    readFileSync(path.join(b.logs, conversationId, 'transcript.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((e) => e.kind === 'providerHandoff');
  assert.equal(handoffs().length, 0);
  writeFileSync(path.join(b.work, 'forget-session'), '');
  await toggle(false);
  await b.waitFor((e) => ready(e) && e.team[0].sessionId === 'replacement');
  const [handoff] = handoffs();
  assert.equal(handoff.previous.sessionId, 'original');
  assert.match(handoff.summary, /Role: Coder/);
});

test('failed startup resumes in the previous folder and retains the new worktree', async (t) => {
  const driver = new URL('../src/providers/fake.ts', import.meta.url);
  const preload = new URL(
    'data:text/javascript,' +
      encodeURIComponent(
        `import {FakeAgent} from '${driver.href}';const start=FakeAgent.prototype.start;FakeAgent.prototype.start=function(){if(this.cwd.includes('-agent-worktrees'))throw Error('fixture startup failure');return start.call(this)}`,
      ),
  );
  const b = await startBridge({ team, rules: [], preload });
  t.after(() => b.stop());
  const { conversationId } = await b.waitFor(ready);
  git(b.work, 'init');
  commit(b.work);
  await assert.rejects(b.api('worktree', { agent: 'a1', on: true, conversationId }), /It resumed in/);
  const failure = await b.waitFor((e) => e.kind === 'error' && /It resumed in/.test(e.text));
  const recovered = await b.waitFor((e) => ready(e) && e.seq > failure.seq);
  assert.equal(recovered.team[0].cwd, b.work);
  assert.equal(recovered.team[0].worktree, null);
  assert.ok(git(b.work, 'worktree', 'list').includes('agent-bridge/' + conversationId + '/a1'));
});
