import { isCompacting, needsCompactRetry } from './compaction-state.ts';
import { compactAfterResult, startCompaction, stopCompaction, recoverCompaction } from './compaction.ts';
import { savedTeams, manageTeam, applyTeam } from './saved-teams.ts';
import { discardQuestionDelegations } from './question-delegations.ts';
import { clearRoleDecisions } from './routing.ts';
import { chooseFolder, projectFolder, recentFolders, takeFolderRequest } from './project-folders.ts';
import { setup } from './setup.ts';
import { withRequest, decisionOrigin, register } from './request-progress.ts';
import { discardMilestones } from './milestones.ts';
import { buildProviderHandoff } from './provider-handoff.ts';
import { recordWorkflow, closeDecision, offerSuccession, resolveSuccession, resolveTask } from './task-workflow.ts';
import { hookStatus, setHook } from '../workspace/publication-hook.ts';
import { verifyDecision, confirmException } from './publication-approval.ts';
import { answerApproval, approvalReady } from './shell-approvals.ts';
import { validateMentionChecks } from '../core/recipients.ts';
import { cancelMilestoneDecision, resolveMilestoneCommit, resolveMilestonePlan } from './milestones.ts';
// API actions called by the page.
import type { Agent, RoutingMode } from '../core/types.ts';
import { currentTurn } from './interrupt-send.ts';
import { S, orchestratorId } from './state.ts';
import { agentName, logError, publish, publishState } from './events.ts';
import { DRIVERS } from '../providers/registry.ts';
import { LOGS_DIR, ROLES_DIR, SETTINGS, config, safeRegex, saveLocalConfig, setting } from '../config/settings.ts';
import { ROUTING_MODES } from '../core/prompts.ts';
import { canQueueWork } from '../core/agent-status.ts';
import { agentOperationPending, runAgentOperation } from './agent-lifecycle.ts';
import { changeWorktree } from './worktree-change.ts';
import { changeProvider } from './provider-change.ts';
import { finishProviderDeliveries } from './delivery.ts';
import { newConversation, restoreConversation, saveSettings, settingsView } from './conversation.ts';
import {
  cancelBatchPart,
  resolveStaleUpdate,
  discardHeldRelays,
  resumeRelay,
  dismissRoleDecision,
  resolveMissingRole,
  resolveRecommendedRoles,
  userSend,
  userTargets,
} from './routing.ts';
import { approvalTimers, cliCache, providerRuntime, relay } from './state.ts';
import {
  addAgent,
  installedSkills,
  listDriverModels,
  providerBlocked,
  removeAgent,
  renameAgent,
  roleProfile,
  setRole,
  startAgent,
  statusFor,
  validateAgentChoice,
} from './team.ts';
import { loadRoles } from '../core/roles.ts';
import { PROVIDERS, cliStatus, mergeStatus, nextStep, openLoginTerminal } from '../providers/accounts.ts';
import { watchLogin } from './login-watch.ts';
import { listConversations, removeConversation } from '../core/history.ts';
import { searchSavedTranscript } from '../core/transcript-search.ts';
import { restartServer, shutdown } from '../cli/main.ts';
import { codeChanged } from './http.ts';
function textField(value: unknown, field: string, optional = false): string | undefined {
  if (value === undefined && optional) return;
  if (typeof value !== 'string' || !value.trim()) throw new Error('invalid ' + field);
  return value;
}

function optionalBoolean(value: unknown, field: string) {
  if (value !== undefined && typeof value !== 'boolean') throw new Error('invalid ' + field);
}

const withoutConversation = new Set([
  'new',
  'restore',
  'conversations',
  'remove',
  'catalog',
  'settings',
  'skills',
  'roleProfile',
  'setup',
  'teams',
  'accounts',
  'login',
  'chooseFolder',
  'dismissFolder',
  'quit',
  'restart',
]);

const agentMutations = new Set(['model', 'effort', 'role', 'bypass', 'rename', 'removeAgent', 'retry', 'interrupt']);

/** Handle one API call from the page. Returns the JSON answer; throws to send an error. */
export async function api(action: string, body: Record<string, any>): Promise<unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('expected a JSON object');
  if (!S.conv && !withoutConversation.has(action)) throw new Error('Open or start a conversation first.');
  if (agentMutations.has(action) && (action !== 'interrupt' || body.agent !== undefined)) {
    const id = textField(body.agent, 'agent ID')!;
    const owner = S.conv;
    if (owner?.folderChanges?.has(id)) throw new Error('This agent is changing folder. Try again when it finishes.');
    if (owner?.providerChanges.has(id)) throw new Error('This agent is switching provider. Try again when it finishes.');
    const agent = owner && Object.hasOwn(owner.agents, id) ? owner.agents[id] : undefined;
    if (
      agent &&
      isCompacting(agent) &&
      !['interrupt', 'rename', 'bypass'].includes(action) &&
      !(action === 'retry' && needsCompactRetry(agent))
    )
      throw new Error('Wait for context compaction to finish.');
    if (agent) {
      try {
        return await runAgentOperation(agent, () => dispatch(action, body));
      } finally {
        if (agent.compact && S.conv === owner && owner.agents[id] === agent && !agent.busy) publishState();
      }
    }
  }
  const owner = S.conv;
  if (
    owner &&
    [
      'resolveRole',
      'resolveRecommendedRoles',
      'resolveMilestonePlan',
      'resolveMilestoneCommit',
      'finalReview',
      'coordinatorDecision',
    ].includes(action)
  )
    return withRequest(owner, decisionOrigin(owner, body.requestId), () => dispatch(action, body));
  return dispatch(action, body);
}

async function dispatch(action: string, body: Record<string, any>): Promise<unknown> {
  const agents = S.conv?.agents || {};
  const agentOf = (id: string): Agent => {
    const a = typeof id === 'string' && Object.hasOwn(agents, id) ? agents[id] : null;
    if (!a) throw new Error(`unknown agent ${id}`);
    return a;
  };
  switch (action) {
    case 'compactContext':
      if (body.conversationId !== S.conv.id) throw new Error('Conversation changed.');
      startCompaction(S.conv, agentOf(body.agent));
      return { ok: true };
    case 'taskDecision':
      resolveTask(S.conv, body);
      return { ok: true };
    case 'coordinatorDecision':
      await resolveSuccession(S.conv, body);
      return { ok: true };
    case 'teams':
      return savedTeams();
    case 'manageTeam':
      return manageTeam(body);
    case 'resolveUpdate':
      if (body.conversationId !== S.conv.id) throw new Error('Conversation changed.');
      resolveStaleUpdate(body.key, body.action);
      return { ok: true };
    case 'reorder': {
      const owner = S.conv;
      if (body.conversationId !== owner.id) throw new Error('Conversation changed before reordering.');
      const members = new Map(owner.team.map((member) => [member.id, member]));
      const order: unknown = body.order;
      if (
        !Array.isArray(order) ||
        order.length !== members.size ||
        new Set(order).size !== members.size ||
        order.some((id) => !members.has(id))
      )
        throw new Error('Team membership changed. Reorder the current team.');
      const team = order.map((id) => members.get(id)!);
      if (
        orchestratorId(team) !== orchestratorId() &&
        (owner.batch?.pending.size ||
          owner.heldRelays.length ||
          [...register(owner).values()].some((r) => r.plan?.pending || r.plan?.queuedDecisions?.length) ||
          owner.staleUpdates.size ||
          (owner.routingMode === 'orchestrator' && owner.tasks.size) ||
          owner.pendingRoleRequest ||
          owner.pendingRecommendation ||
          owner.pendingFinal)
      )
        throw new Error('Finish or stop the current work before changing who coordinates it.');
      owner.team = team;
      owner.rosterVersion++;
      publishState();
      return { ok: true };
    }
    case 'applyTeam':
      return applyTeam(body);
    case 'setup':
      return setup(body);
    case 'catalog':
      return {
        canBrowseFolders: process.platform === 'win32',
        setupCompleted: config.setupCompleted === true,
        roles: Object.values(S.roles).map(({ instructions: _instructions, ...r }) => r),
        drivers: Object.entries(DRIVERS).map(([id, d]) => ({
          id,
          label: d.label,
          ...(d.probe ? d.probe(config[id]) : { available: true }),
        })),
        routingModes: Object.entries(ROUTING_MODES).map(([id, m]) => ({ id, label: m.label, rule: m.rule })),
        settings: settingsView(),
        settingsSchema: SETTINGS,
      };
    case 'previewTarget': {
      if (body.conversationId && body.conversationId !== S.conv.id) throw new Error('conversation changed before previewing');
      validateMentionChecks(S.conv.team, body.mentionChecks);
      const prefix = typeof body.prefix === 'string' ? body.prefix : '';
      const ids = userTargets(body.target, prefix);
      const selection = prefix ? userTargets(body.target) : ids;
      return {
        changedByMention: ids.length !== selection.length || ids.some((id, index) => id !== selection[index]),
        targets: ids.map((id) => ({
          id,
          name: agentName(id),
          available: canQueueWork(statusFor(S.conv, id)),
          turnId: currentTurn(S.conv, id),
        })),
      };
    }
    case 'send':
      textField(body.target, 'destination', true);
      textField(body.conversationId, 'conversation ID', true);
      if (body.conversationId && body.conversationId !== S.conv.id) throw new Error('conversation changed before sending');
      if (typeof body.text !== 'string' || !body.text.trim()) throw new Error('empty message');
      if ('interrupt' in body && (body.conversationId !== S.conv.id || !body.interrupt || typeof body.interrupt !== 'object'))
        throw new Error('Invalid interrupt confirmation.');
      await userSend(
        body.text,
        body.target,
        body.mentionChecks,
        body.interrupt && (Array.isArray(body.interrupt) ? body.interrupt : [body.interrupt]),
      );
      return { ok: true };
    case 'relay':
      for (const key of ['auto', 'resume', 'pause']) optionalBoolean(body[key], key);
      if (body.resume && body.pause) throw new Error('choose pause or resume');
      if (body.maxHops !== undefined && (!Number.isFinite(body.maxHops) || body.maxHops < 0)) throw new Error('invalid maxHops');
      if (typeof body.auto === 'boolean') relay.auto = body.auto;
      if (Number.isFinite(body.maxHops) && body.maxHops >= 0) relay.maxHops = body.maxHops;
      if (body.resume) {
        if (S.conv.plan?.pending?.kind === 'question' && !S.conv.plan.pending.delegation)
          resolveTask(S.conv, { conversationId: S.conv.id, seq: S.conv.plan.seq, requestId: S.conv.plan.pending.id, action: 'dismiss' });
        resumeRelay(S.conv);
      }
      if (body.pause) S.conv.relay.halted = S.conv.relay.userPaused = true;
      publishState();
      return { ok: true };
    case 'routing': {
      if (typeof body.mode !== 'string' || !Object.hasOwn(ROUTING_MODES, body.mode)) throw new Error('unknown routing mode');
      const mode = ROUTING_MODES[body.mode as RoutingMode];
      if (S.conv.routingMode !== body.mode) {
        cancelMilestoneDecision(S.conv, 'routing changed');
        closeDecision(S.conv, 'routing changed');
        if (S.conv.succession) publish({ kind: 'workflowClosed', requestId: S.conv.succession.id, action: 'routing changed' });
        delete S.conv.plan;
        delete S.conv.succession;
        recordWorkflow(S.conv);
      }
      S.conv.routingMode = body.mode as RoutingMode;
      S.conv.rosterVersion++;
      publish({ kind: 'system', text: `Routing: ${mode.label}. ${mode.rule}` });
      publishState();
      return { ok: true };
    }
    case 'finalReview': {
      if (body.action !== 'approve' && body.action !== 'changes') throw new Error('unknown final review decision');
      textField(body.requestId, 'review request ID');
      if (S.conv.pendingFinal !== body.requestId) throw new Error('this confirmation is no longer pending');
      const request = decisionOrigin(S.conv, body.requestId);
      S.conv.pendingFinal = null;
      publish({ kind: 'finalReviewClosed', requestId: body.requestId, action: body.action });
      if (body.action === 'approve') {
        publish({ kind: 'system', text: `${setting('userName')} approved the result.` });
        logError('bridge', 'final result approved by the user');
        compactAfterResult(S.conv, orchestratorId(), request);
      } else {
        publish({ kind: 'system', text: `${setting('userName')} asked for changes: write what to change in the message box.` });
      }
      // The progress panel lists pending work from the state, so it must drop the confirmation now.
      publishState();
      return { ok: true };
    }
    case 'skills':
      return {
        installed: installedSkills(),
        roles: Object.fromEntries(
          Object.keys(S.roles).map((id) => [id, { ...roleProfile(id), overridden: Boolean(config.roleOverrides?.[id]) }]),
        ),
      };
    case 'roleProfile': {
      optionalBoolean(body.reset, 'reset');
      if (!body.reset && body.profile !== 'lean' && body.profile !== 'full') throw new Error('unknown role profile');
      for (const key of ['skillsOff', 'skillsOn']) {
        if (body[key] !== undefined && (!Array.isArray(body[key]) || body[key].some((item: unknown) => typeof item !== 'string')))
          throw new Error('invalid ' + key);
      }
      if (typeof body.role !== 'string' || !Object.hasOwn(S.roles, body.role)) throw new Error('unknown role');
      const owner = S.conv;
      const members = owner?.team.filter((spec) => spec.role === body.role) ?? [];
      if (
        members.some(
          (spec) =>
            owner.providerChanges.has(spec.id) || isCompacting(owner.agents[spec.id]) || agentOperationPending(owner.agents[spec.id]),
        )
      )
        throw new Error('An agent with this role is being updated. Try again when it finishes.');
      const roleOverrides = { ...(config.roleOverrides || {}) };
      if (body.reset) delete roleOverrides[body.role];
      else
        roleOverrides[body.role] = {
          profile: body.profile === 'lean' ? 'lean' : 'full',
          skillsOff: (body.skillsOff || []).map(String),
          skillsOn: (body.skillsOn || []).map(String),
        };
      saveLocalConfig({ roleOverrides });
      // Apply to the agents that have this role (Claude restarts on the same session when idle).
      const profile = {
        readOnly: S.roles[body.role].canEdit === 'none',
        maxTurns: S.roles[body.role].maxTurns || null,
        ...roleProfile(body.role),
      };
      await Promise.all(
        members.map(({ id }) => {
          const agent = owner.agents[id];
          return agent && runAgentOperation(agent, () => agent.reconfigure(profile));
        }),
      );
      if (S.conv !== owner) return { ok: true };
      publish({
        kind: 'system',
        text: (() => {
          const rp = roleProfile(body.role);
          const skills = rp.skillsOnly
            ? `${rp.skillsOnly.length} skill(s) allowed, the rest blocked`
            : `${rp.skillsOff.length} skill(s) off`;
          return `Profile for ${S.roles[body.role].name} saved: ${rp.profile}, ${skills}.`;
        })(),
      });
      return { ok: true };
    }
    case 'resolveRole': {
      const { action: decision, requestId: requestedId } = body;
      if (decision !== 'add' && decision !== 'closest' && decision !== 'dismiss') throw new Error('unknown role decision');
      if (typeof requestedId !== 'string' || !requestedId) throw new Error('missing role request id');
      if (!S.conv.pendingRoleRequest || S.conv.pendingRoleRequest.requestId !== requestedId)
        throw new Error('this request is no longer pending');
      const { roleId, resolving } = S.conv.pendingRoleRequest;
      if (resolving) throw new Error('this request is already being resolved');
      if (decision === 'dismiss') dismissRoleDecision(S.conv);
      else {
        if (body.role !== undefined && body.role !== roleId) throw new Error('invalid role for this request');
        const result = await resolveMissingRole(roleId, decision, body);
        if (result?.invalid) return result;
      }
      return { ok: true };
    }
    case 'resolveRecommendedRoles': {
      const { requestId, selected } = body;
      if (typeof requestId !== 'string' || !Array.isArray(selected) || selected.length > 3)
        throw new Error('invalid recommendation decision');
      const choices = selected.map((item: unknown) => {
        if (typeof item === 'string') return { role: item };
        if (!item || typeof item !== 'object' || !('role' in item) || typeof item.role !== 'string')
          throw new Error('invalid recommendation decision');
        return item as Record<string, unknown>;
      });
      return resolveRecommendedRoles(requestId, choices);
    }
    case 'resolveMilestonePlan':
    case 'resolveMilestoneCommit': {
      const { requestId, action: decision } = body;
      if (typeof requestId !== 'string' || (decision !== 'approve' && decision !== 'dismiss'))
        throw new Error('Invalid milestone decision.');
      if (action === 'resolveMilestonePlan') await resolveMilestonePlan(S.conv, requestId, decision, body.milestones, body.command);
      else await resolveMilestoneCommit(S.conv, requestId, decision);
      return { ok: true };
    }
    case 'interrupt': {
      textField(body.agent, 'agent ID', true);
      const owner = S.conv;
      const ids = body.agent ? [agentOf(body.agent).id] : Object.keys(agents);
      if (body.cancelPending && (body.agent || body.conversationId !== owner.id)) throw new Error('The conversation changed.');
      if (!body.agent) {
        discardQuestionDelegations(owner, 'The conversation was stopped.');
        if (body.cancelPending === true) {
          for (const row of register(owner).values()) {
            if (row.plan) {
              closeDecision(owner, 'stop', false, row.plan);
              row.plan.finished = true;
              delete row.plan.specNeedsRetry;
              delete row.plan.queuedDecisions;
              recordWorkflow(owner, row.plan);
            }
            row.blocked = [];
          }
          if (owner.pendingFinal) publish({ kind: 'finalReviewClosed', requestId: owner.pendingFinal, action: 'cancelled' });
          owner.pendingFinal = null;
          owner.succession = undefined;
          clearRoleDecisions(owner, 'stop');
          discardMilestones(owner);
        }
        for (const task of owner.tasks.keys()) owner.stoppedTasks.add(task);
        closeDecision(owner, 'stop');
        if (owner.plan) {
          owner.plan.finished = true;
          recordWorkflow(owner);
        }
        owner.batch = null;
        owner.staleUpdates.clear();
        for (const id of owner.providerChanges) finishProviderDeliveries(owner, id, 'the conversation was stopped');
        discardHeldRelays(owner, 'The conversation was stopped.');
        owner.relay.halted = owner.relay.userPaused = true;
        cancelMilestoneDecision(owner, 'stop');
      } else if (!isCompacting(agents[body.agent])) {
        for (const task of owner.tasks.values()) if (task.agent === body.agent) owner.stoppedTasks.add(task.id);
        cancelBatchPart(owner, body.agent, 'cancelled: stopped by the user');
      }
      await Promise.all(
        ids
          .filter((id) => !owner.providerChanges.has(id))
          .map((id) => stopCompaction(owner, agents[id], !body.agent) || agents[id]?.interrupt()),
      );
      if (S.conv === owner) {
        publish({ kind: 'system', text: 'Stopped ' + ids.map((id) => '@' + id).join(', ') + (body.agent ? '.' : '. Relay paused.') });
        publishState();
      }
      return { ok: true };
    }
    case 'model': {
      const agent = agentOf(body.agent);
      const model = textField(body.model ?? undefined, 'model', true) || 'default';
      const entry = (agent.models || []).find((m) => m.value === model);
      if (model !== 'default' && !entry) throw new Error(`model ${model} is not in ${agentName(body.agent)}'s list`);
      if (entry?.disabled) throw new Error(`model ${model} is not available: ${entry.disabledReason || 'not enabled for this account'}`);
      await agent.setModel(model);
      const spec = S.conv.team.find((a) => a.id === body.agent);
      if (!spec) throw new Error(`unknown agent ${body.agent}`);
      spec.model = model === 'default' ? null : model;
      // Keep the effort only if the new model supports it.
      const efforts = (entry || (agent.models || []).find((m) => m.isDefault || m.value === 'default'))?.efforts || [];
      if (spec.effort && !efforts.includes(spec.effort)) {
        spec.effort = null;
        await agent.setEffort(null).catch(() => {});
      }
      S.conv.rosterVersion++;
      publishState();
      return { ok: true };
    }
    case 'effort': {
      const agent = agentOf(body.agent);
      const spec = S.conv.team.find((a) => a.id === body.agent);
      if (!spec) throw new Error(`unknown agent ${body.agent}`);
      const effort = textField(body.effort ?? undefined, 'effort', true) || 'default';
      if (effort !== 'default') {
        const current =
          (agent.models || []).find((m) => m.value === (agent.model || 'default')) || (agent.models || []).find((m) => m.isDefault);
        if (!current?.efforts?.includes(effort)) throw new Error(`the model does not support effort "${effort}"`);
      }
      await agent.setEffort(effort);
      spec.effort = effort === 'default' ? null : effort;
      publish({ kind: 'system', text: `@${spec.id}: effort ${effort}.` });
      publishState();
      return { ok: true };
    }
    case 'role':
      await setRole(body.agent, body.role);
      return { ok: true };
    case 'bypass': {
      if (typeof body.on !== 'boolean') throw new Error('invalid bypass choice');
      const spec = S.conv.team.find((a) => a.id === body.agent);
      if (!spec) throw new Error(`unknown agent ${body.agent}`);
      spec.bypass = Boolean(body.on);
      const readOnly = (S.roles[spec.role]?.canEdit ?? 'none') === 'none';
      publish({
        kind: 'system',
        text: !spec.bypass
          ? `Bypass off for @${spec.id}.`
          : readOnly
            ? `Bypass on for @${spec.id}. This role is read-only, so shell commands that may write files still ask, except the project's own test command.`
            : `Bypass on for @${spec.id}: approvals are accepted automatically, except destructive actions and deletions outside the project folder.`,
      });
      publishState();
      return { ok: true };
    }
    case 'publicationHook': {
      if (body.enabled === undefined) return hookStatus(S.conv.workDir);
      if (body.conversationId !== S.conv.id || typeof body.enabled !== 'boolean' || typeof body.signature !== 'string')
        throw new Error('Reopen settings for this conversation.');
      return setHook(S.conv.workDir, body.enabled, body.signature);
    }
    case 'publicationException': {
      const agent = Object.values(agents).find((a) => a.approvals.has(body.requestId));
      if (!agent || !approvalReady(agent, body.requestId)) throw new Error('Request closed.');
      const finding = await confirmException(agent, body.requestId, body.finding, body.reason, (ev) => publish({ ...ev, agent: agent.id }));
      publish({
        kind: 'info',
        text: 'Publication exception: ' + finding.rule + ' · ' + finding.file + ' · ' + finding.commit + ' · ' + body.reason,
      });
      return { ok: true };
    }
    case 'approval': {
      if (body.decision !== 'accept' && body.decision !== 'acceptForSession' && body.decision !== 'decline')
        throw new Error('unknown approval decision');
      textField(body.requestId, 'approval request ID');
      const owner = Object.keys(agents).find((id) => agents[id].approvals?.has(body.requestId));
      if (!owner) throw new Error('this request is no longer pending');
      const conversation = S.conv;
      const agent = agents[owner];
      if (!approvalReady(agent, body.requestId)) throw new Error('Approval review is still pending.');
      await verifyDecision(agent, body.requestId, body.decision, (ev) => publish({ ...ev, agent: owner }));
      if (S.conv !== conversation || conversation.agents[owner] !== agent || !agent.approvals.has(body.requestId))
        throw new Error('Request closed.');
      if (!answerApproval(S.conv, agents[owner], body.requestId, body.decision)) throw new Error('this request is no longer pending');
      clearTimeout(approvalTimers.get(body.requestId));
      approvalTimers.delete(body.requestId);
      publish({ kind: 'approvalClosed', requestId: body.requestId, decision: body.decision });
      return { ok: true };
    }
    case 'driverModels': {
      if (typeof body.driver !== 'string' || !Object.hasOwn(DRIVERS, body.driver)) throw new Error('unknown provider');
      const sensitive = (setting('sensitiveModelPatterns') as string[]).map((p) => safeRegex(p)).filter((x): x is RegExp => x !== null);
      const blocked = providerBlocked(body.driver);
      const models = (await listDriverModels(body.driver)).map((m) => ({
        ...m,
        sensitive: sensitive.some((r) => r.test(`${m.value} ${m.label || ''}`)),
        disabled: Boolean(m.disabled) || Boolean(blocked),
        disabledReason: m.disabledReason || (blocked ? blocked.detail || blocked.state : null),
      }));
      return { models };
    }
    case 'worktree':
      return changeWorktree(textField(body.agent, 'agent ID')!, body.on, body.conversationId, body.confirmBranch);
    case 'changeProvider': {
      const conversationId = textField(body.conversationId, 'conversation ID', true);
      if (conversationId && conversationId !== S.conv.id) throw new Error('conversation changed before switching provider');
      const id = textField(body.agent, 'agent ID')!;
      return changeProvider(id, { driver: body.driver, model: body.model, effort: body.effort });
    }
    case 'addAgent': {
      const choice = await validateAgentChoice(S.conv, body);
      return { ok: true, agent: await addAgent(choice) };
    }
    case 'rename': {
      renameAgent(textField(body.agent, 'agent ID') || '', textField(body.name, 'agent name') || '');
      return { ok: true };
    }
    case 'removeAgent': {
      const owner = S.conv;
      const old = owner.team.find((m) => m.id === body.agent);
      const summary = old?.role === 'orchestrator' ? buildProviderHandoff(owner, old, S.roles.orchestrator, S.history) : undefined;
      await removeAgent(body.agent, () => {
        if (old) offerSuccession(owner, old, true, summary);
      });
      cancelBatchPart(owner, body.agent, 'cancelled: agent removed');
      return { ok: true };
    }
    case 'retry': {
      const agent = agentOf(body.agent);
      publish({ kind: 'system', text: `Retrying @${body.agent}...` });
      const owner = S.conv;
      if (await startAgent(agent, () => agent.restart(needsCompactRetry(agent)))) recoverCompaction(owner, agent);
      return { ok: true };
    }
    case 'settings':
      saveSettings(body || {});
      S.roles = loadRoles(ROLES_DIR);
      if (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'progressLayout')) publish({ kind: 'system', text: 'Settings saved.' });
      publishState();
      return { ok: true, settings: settingsView() };
    case 'accounts': {
      optionalBoolean(body.refresh, 'refresh');
      const selected = textField(body.driver, 'provider', true);
      if (selected && !Object.hasOwn(PROVIDERS, selected)) throw new Error('unknown provider');
      const out = [];
      for (const driver of selected ? [selected] : Object.keys(PROVIDERS)) {
        if (body.refresh || !cliCache[driver] || Date.now() - cliCache[driver].at > 30000) {
          cliCache[driver] = { at: Date.now(), status: await cliStatus(driver, config[driver]) };
        }
        const status = mergeStatus(cliCache[driver].status, providerBlocked(driver));
        out.push({ driver, label: PROVIDERS[driver].label, ...status, next: nextStep(driver, status) });
      }
      return { accounts: out };
    }
    case 'login': {
      if (typeof body.driver !== 'string' || !Object.hasOwn(PROVIDERS, body.driver)) throw new Error('unknown provider');
      const blocked = Boolean(providerBlocked(body.driver));
      const { command, finished } = await openLoginTerminal(body.driver, config[body.driver]);
      delete providerRuntime[body.driver];
      delete cliCache[body.driver];
      watchLogin(body.driver, finished, blocked);
      publish({
        kind: 'system',
        text: `Opened a terminal running "${command}". Finish the sign-in there; Agent Bridge detects it and updates Settings > Accounts.`,
      });
      publishState();
      return { ok: true };
    }
    case 'searchTranscript': {
      const owner = S.conv;
      if (!owner) throw new Error('no conversation is open');
      const result = await searchSavedTranscript(LOGS_DIR, owner, body);
      if (S.conv !== owner) throw new Error('conversation changed during search');
      return result;
    }
    case 'chooseFolder':
      return chooseFolder();
    case 'dismissFolder':
      takeFolderRequest(body.requestId);
      return { ok: true };
    case 'conversations': {
      const conversations = listConversations(LOGS_DIR);
      return { current: S.conv?.id || null, conversations, recentFolders: recentFolders(conversations) };
    }
    case 'restore':
      await restoreConversation(textField(body.id, 'conversation ID') || '');
      return { ok: true };
    case 'remove': {
      const id = textField(body.id, 'conversation ID') || '';
      if (id === S.conv?.id) throw new Error('this conversation is open now');
      removeConversation(LOGS_DIR, id);
      return { ok: true };
    }
    case 'restart':
      publish({ kind: 'system', text: 'Restarting Agent Bridge... the page reloads by itself.' });
      setTimeout(() => restartServer().catch((err) => logError('bridge', `restart failed: ${err.stack || err}`)), 100);
      return { ok: true };
    case 'quit':
      publish({ kind: 'system', text: 'Agent Bridge is closing. Start it again from Agent Bridge.vbs (or agent-bridge.cmd).' });
      setTimeout(() => shutdown(), 100);
      return { ok: true };
    case 'new':
      if (body.folderRequestId !== undefined) {
        if ((S.conv?.id ?? null) !== body.conversationId) throw new Error('The current conversation changed.');
        const folder = takeFolderRequest(body.folderRequestId);
        if (folder !== body.workDir || projectFolder(folder) !== folder) throw new Error('The requested folder changed. Choose it again.');
        await newConversation(folder);
        return { ok: true };
      }
      if (body.workDir !== undefined && typeof body.workDir !== 'string') throw new Error('invalid workspace');
      if (!S.conv && !body.workDir?.trim()) throw new Error('Choose a project folder.');
      await newConversation(body.workDir, body.teamName);
      return { ok: true };
    default:
      throw new Error(
        `unknown action ${action}${codeChanged() ? '. The app was updated after it started: press Restart at the top of the page.' : ''}`,
      );
  }
}
