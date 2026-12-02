import { randomUUID } from 'node:crypto';
import type { Agent, AgentSpec, TaskPlan } from '../core/types.ts';
import { canReceiveWork } from '../core/agent-status.ts';
import { committedRepository, createWorktree, worktreeDirty } from '../workspace/worktree.ts';
import { changeFingerprint } from '../workspace/git-context.ts';
import { S } from './state.ts';
import { buildAgent, installAgent, startAgent, providerBlocked } from './team.ts';
import { statusOf } from './agent-lifecycle.ts';
import { checkIdle } from './provider-change.ts';
import { finishProviderDeliveries } from './delivery.ts';
import { changingMilestones, hasActiveMilestones } from './milestones.ts';
import { publish, publishState } from './events.ts';
import { pendingUserSend } from './routing.ts';
import { captureProject } from './project.ts';
import { flushMentionStreams } from './mention-stream.ts';
import { revokeReviewClient } from './review-mcp.ts';
import { revokeShellApprovals } from './shell-approvals.ts';
import { buildProviderHandoff, saveProviderHandoff } from './provider-handoff.ts';

export async function changeWorktree(id: string, on: unknown, conversationId: unknown, confirmBranch?: unknown) {
  const owner = S.conv;
  if (conversationId !== owner.id) throw new Error('The conversation changed.');
  if (typeof on !== 'boolean') throw new Error('Invalid worktree choice.');
  const spec = owner.team.find((member) => member.id === id);
  const current = owner.agents[id];
  if (!spec || !current || !S.roles[spec.role]) throw new Error('Choose an agent with an available role.');
  if (owner.providerChanges.has(id)) throw new Error('Wait for the current agent update to finish.');
  const previous = spec.worktree;
  if (on === Boolean(previous)) return { ok: true };
  const checkMilestones = () => {
    if (hasActiveMilestones(owner) || changingMilestones(owner))
      throw new Error(`Finish or close the milestones before changing @${id}'s folder.`);
  };
  checkIdle(owner, current, 'changing folder');
  checkMilestones();
  if (
    owner.batch?.pending.has(id) ||
    [...owner.tasks.values()].some((task) => task.agent === id) ||
    owner.heldRelays.some((relay) => relay.targets.includes(id))
  )
    throw new Error(`Wait for @${id}'s queued work to finish before changing folder.`);

  let active: Agent = current;
  const assertCurrent = () => {
    if (S.conv !== owner || owner.agents[id] !== active) throw new Error('The conversation or agent changed. Try again.');
  };
  async function launch(next: AgentSpec) {
    assertCurrent();
    const agent = buildAgent(owner, next);
    owner.team[owner.team.findIndex((member) => member.id === id)] = next;
    active = installAgent(owner, agent);
    const started = await startAgent(agent);
    assertCurrent();
    return started && canReceiveWork(statusOf(agent, providerBlocked(next.driver)));
  }
  async function stop() {
    await active.shutdown();
    assertCurrent();
    revokeReviewClient(owner, id);
    revokeShellApprovals(owner, id);
  }

  owner.providerChanges.add(id);
  (owner.folderChanges ??= new Set()).add(id);
  let deliveryFailure: string | undefined;
  try {
    publishState();
    if (!on) await committedRepository(owner.workDir);
    if (previous && (await worktreeDirty(previous.root || previous.path)) && confirmBranch !== previous.branch) {
      assertCurrent();
      return {
        confirmBranch: previous.branch,
        message: `@${id}'s worktree has uncommitted changes. They stay in ${previous.path}, but the agent will no longer see them.`,
      };
    }
    const tree = on
      ? await createWorktree({ repoDir: owner.workDir, conversationId: owner.id, agentId: id, newActivation: true })
      : undefined;
    const folder = tree?.path || owner.workDir;
    const baseline: TaskPlan['baseline'] = {};
    const fingerprint = tree ? await changeFingerprint(folder, false, baseline) : null;
    checkIdle(owner, current, 'changing folder');
    checkMilestones();
    const sessionId = current.sessionId || current.threadId || spec.sessionId || null;
    const original = { ...spec, sessionId, tokens: current.tokens, cachedTokens: current.cachedTokens };
    // OpenCode 1.19.6 returns the original session directory even when queried from a sibling worktree.
    const next = { ...original, cwd: tree?.path, worktree: tree, sessionId: spec.driver === 'opencode' ? null : sessionId };
    const earlier = owner.providerHandoffs.get(id);
    const summary =
      buildProviderHandoff(owner, spec, S.roles[spec.role], S.history) +
      (earlier ? '\n\nEarlier pending handoff:\n' + earlier.summary.slice(0, 2500) : '');
    flushMentionStreams(owner, id);
    await stop();
    try {
      let ready = await launch(next);
      if (!ready && next.driver === 'claude' && next.sessionId && active.resumeFailed) {
        await stop();
        next.sessionId = null;
        ready = await launch(next);
      }
      if (!ready) throw new Error(statusOf(active).reason || 'Provider startup failed.');
      if (sessionId && (active.sessionId || active.threadId) !== sessionId) {
        if (next.driver === 'codex') {
          // A replacement thread reports cumulative totals starting from zero.
          next.baseTokens = (original.baseTokens || 0) + original.tokens;
          next.baseCachedTokens = (original.baseCachedTokens || 0) + original.cachedTokens;
          active.tokens = active.cachedTokens = 0;
        }
        next.providerChangeId = randomUUID();
        saveProviderHandoff(owner, id, next.providerChangeId, summary, { driver: spec.driver, sessionId });
        publish({ kind: 'info', agent: id, text: `@${id} started a fresh session. Its next delivery will include a handoff summary.` });
      }
      if (tree) {
        // A user send may still be capturing a mark that started before this folder joined the team.
        await pendingUserSend(owner)?.catch(() => {});
        assertCurrent();
        captureProject(owner, folder, true);
        if (owner.changeMark && !owner.changeMark.before.has(folder)) owner.changeMark.before.set(folder, fingerprint);
        if (owner.plan && baseline[folder]) owner.plan.baseline[folder] ??= baseline[folder];
        publish({ kind: 'projectBaseline', project: owner.project });
      }
    } catch (error) {
      assertCurrent();
      if (active !== current) await stop();
      const restored = await launch(original);
      const oldFolder = original.cwd || owner.workDir;
      const reason = restored ? `It resumed in ${oldFolder}.` : `@${id} is unavailable. Retry starts it in ${oldFolder}.`;
      if (!restored) deliveryFailure = reason;
      const message = `Could not start @${id} in ${folder}. ${reason}`;
      publish({ kind: 'error', agent: id, text: message });
      throw new Error(message, { cause: error });
    }
    publish({
      kind: 'system',
      agent: id,
      text: tree
        ? `@${id} now works in its own git worktree: ${folder} (branch ${tree.branch}).`
        : `@${id} is back in the project folder. Its work stays on branch ${previous!.branch} in ${previous!.path}. Merge it when you want.`,
    });
    return { ok: true };
  } finally {
    owner.folderChanges.delete(id);
    owner.providerChanges.delete(id);
    if (owner === S.conv) {
      owner.rosterVersion++;
      publishState();
      finishProviderDeliveries(owner, id, deliveryFailure);
    }
  }
}
