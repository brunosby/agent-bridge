import { isCompacting } from './compaction-state.ts';
import { canCompact } from './compaction.ts';
import { hopBudget } from '../core/relay-limit.ts';
import { activityPublisher } from './task-activity.ts';
import { signInState } from './login-watch.ts';
import { requestContext, register, observeProgress, pendingWork, progressView } from './request-progress.ts';
import { loggingPrefixes } from '../workspace/secret-patterns.ts';
import { redact, redactRecord } from '../core/secret-detection.ts';
import { successorChoices, watchCoordinator } from './task-workflow.ts';
import { mapMentions } from '../../public/js/core/mentions.js';
import { milestoneCommitAvailable, milestoneViews } from './milestones.ts';
// Event bus: everything the page shows goes through publish() and the state snapshot.
import type { Agent, AgentSpec, BridgeEvent, Conversation, ModelInfo } from '../core/types.ts';
import type { ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { S, clients, relay } from './state.ts';
import { LOGS_DIR, safeRegex, setting } from '../config/settings.ts';
import { providerBlocked, statusFor } from './team.ts';
import { canReceiveWork } from '../core/agent-status.ts';
import { isRecommended } from '../core/roles.ts';
import { projectLabel } from './project.ts';
import { DRIVERS } from '../providers/registry.ts';

const notifyActivity = activityPublisher((owner, event) => {
  if (S.conv === owner) publish(event, { transient: true });
});
const savedTeams = new WeakMap<Conversation, string>();

function stateCheckpoint(owner: Conversation, state: BridgeEvent, final = false) {
  const { lastAgentId, workDir, routingMode, knownAgents } = state;
  const team = state.team.map(
    ({
      id,
      name,
      driver,
      role,
      model,
      effort,
      bypass,
      sessionId,
      cwd,
      worktree,
      providerChangeId,
      baseTokens,
      baseCachedTokens,
    }: AgentSpec) => ({
      id,
      name,
      driver,
      role,
      model,
      effort,
      bypass,
      sessionId,
      cwd,
      worktree,
      providerChangeId,
      baseTokens,
      baseCachedTokens,
    }),
  );
  const restore = { lastAgentId, workDir, routingMode, knownAgents, team };
  // Usage totals are captured at the next checkpoint and on graceful close.
  const key = JSON.stringify(restore);
  if (!final && savedTeams.get(owner) === key) return null;
  savedTeams.set(owner, key);
  return {
    kind: 'state',
    seq: state.seq,
    at: state.at,
    ...restore,
    team: team.map((member: AgentSpec, i: number) => ({
      ...member,
      tokens: state.team[i].tokens,
      cachedTokens: state.team[i].cachedTokens,
    })),
  };
}

export function publish(ev: BridgeEvent, options: { finalState?: boolean; transient?: boolean } = {}): BridgeEvent {
  const seq = S.conv && requestContext(S.conv);
  const full: BridgeEvent = {
    seq: ++S.seq,
    at: Date.now(),
    ...(seq && ev.kind !== 'state' && { requestSeq: seq }),
    ...redactRecord(ev, loggingPrefixes()),
  };
  const activityAgent =
    !options.transient && S.conv && !['text', 'state', 'stderr'].includes(full.kind) ? observeProgress(S.conv, full) : undefined;
  // State is delivered as a fresh snapshot on reconnect, never replayed.
  if (!options.transient && full.kind !== 'state') S.history.push(full);
  if (S.history.length > 20000) S.history.splice(0, S.history.length - 20000);
  if (!options.transient && S.conv && !S.conv.transcript.destroyed) {
    const saved =
      full.kind === 'state'
        ? stateCheckpoint(S.conv, full, options.finalState)
        : full.kind === 'milestonePlanProposed'
          ? { ...full, command: '', commandSaved: false }
          : full;
    if (saved) S.conv.transcript.write(JSON.stringify(saved) + '\n');
  }
  if (full.kind === 'error')
    logError(
      full.agent ? agentName(full.agent) : 'bridge',
      mapMentions(String(full.text), (id: string) => {
        const name = agentName(id);
        return name === id ? undefined : '@' + name;
      }),
    );
  const line = `data: ${JSON.stringify(full)}\n\n`;
  if (!isPrivateEvent(full)) for (const res of clients) res.write(line);
  if (activityAgent) notifyActivity(S.conv, activityAgent);
  return full;
}

/** errors.log next to the transcript: one line per problem, for finding causes later. */
export function logError(source: string, text: unknown): void {
  try {
    fs.appendFileSync(
      path.join(S.conv?.runDir ?? LOGS_DIR, 'errors.log'),
      `${new Date().toISOString()} [${redact(source, loggingPrefixes())}] ${redact(String(text), loggingPrefixes()).replace(/\s+$/g, '')}\n`,
    );
  } catch {
    // logging must never break the app
  }
}

export const agentName = (id: string): string => S.conv?.team.find((a) => a.id === id)?.name || S.conv?.retiredAgents.get(id)?.name || id;

export function decorateModels(spec: AgentSpec, agent: Agent): ModelInfo[] {
  const role = S.roles[spec.role];
  const sensitive = (setting('sensitiveModelPatterns') as string[]).map((p) => safeRegex(p)).filter((r): r is RegExp => r !== null);
  const blocked = providerBlocked(spec.driver);
  return (agent.models || []).map((m) => ({
    ...m,
    recommended: isRecommended(role, m),
    sensitive: sensitive.some((r) => r.test(`${m.value} ${m.label || ''}`)),
    disabled: Boolean(m.disabled) || !agent.available || Boolean(blocked),
    disabledReason: m.disabledReason || (!agent.available ? agent.unavailableReason : blocked ? blocked.detail || blocked.state : null),
  }));
}

export function teamState(waits?: ReturnType<typeof pendingWork>) {
  return S.conv.team.map((spec) => {
    const a = S.conv.agents[spec.id];
    const status = statusFor(S.conv, spec.id);
    return {
      id: spec.id,
      name: spec.name,
      driver: spec.driver,
      driverLabel: DRIVERS[spec.driver]?.label || spec.driver,
      role: spec.role,
      cwd: a?.cwd || S.conv.workDir,
      worktree: spec.worktree || null,
      busy: Boolean(a?.busy),
      changingFolder: Boolean(S.conv.folderChanges?.has(spec.id)),
      compacting: isCompacting(a),
      supportsCompaction: Boolean(a?.compact),
      canCompact: Boolean(waits && a && canCompact(S.conv, a, waits)),
      contextTokens: a?.contextTokens,
      waitingApproval: a?.approvals?.size || 0,
      bypass: Boolean(spec.bypass),
      sessionId: a?.sessionId || a?.threadId || spec.sessionId || null,
      model: a?.model || 'default',
      effort: a?.effort || 'default',
      resolvedModel: a?.resolvedModel || null,
      models: a ? decorateModels(spec, a) : [],
      tokens: (spec.baseTokens || 0) + (a?.tokens || 0),
      cachedTokens: (spec.baseCachedTokens || 0) + (a?.cachedTokens || 0),
      baseTokens: spec.baseTokens,
      baseCachedTokens: spec.baseCachedTokens,
      providerChangeId: spec.providerChangeId,
      status,
      available: canReceiveWork(status),
      unavailableReason: status.reason,
      account: providerBlocked(spec.driver),
    };
  });
}

export function recordWorkflow(owner: Conversation, plan = owner.plan) {
  if (owner !== S.conv) return;
  publish({
    kind: 'workflowChanged',
    plan: plan ? structuredClone(plan) : null,
    current: plan === owner.plan,
    succession: owner.succession ? { ...owner.succession } : null,
  });
  const row = plan && register(owner).get(plan.seq);
  if (row) row.plan = plan;
  publishState();
}

export function stateEvent() {
  const waits = pendingWork(S.conv);
  const team = teamState(waits);
  return {
    kind: 'state',
    progressLayout: setting('progressLayout'),
    signIn: signInState(),
    progress: progressView(S.conv, waits, !relay.auto),
    pendingWork: waits,
    earlierDecisions: [...register(S.conv).values()]
      .filter((row) => row.seq !== S.conv.plan?.seq && row.plan?.pending)
      .map((row) => ({ seq: row.seq, pending: row.plan!.pending })),
    taskPlan: S.conv.plan
      ? {
          seq: S.conv.plan.seq,
          size: S.conv.plan.size,
          reason: S.conv.plan.reason,
          pending: S.conv.plan.pending,
          specNeedsRetry: S.conv.plan.specNeedsRetry,
          finished: S.conv.plan.finished,
        }
      : null,
    succession: S.conv.succession ? { ...S.conv.succession, choices: successorChoices(S.conv) } : null,
    tasks: [...S.conv.tasks.values()],
    staleUpdates: [...(S.conv.staleUpdates || [])].map(([key, item]) => ({ key, agent: item.targets[0] })),
    project: projectLabel(S.conv),
    milestones: milestoneViews(S.conv),
    milestoneCommitAvailable: milestoneCommitAvailable(S.conv),
    conversationId: S.conv.id,
    workDir: S.conv.workDir,
    routingMode: S.conv.routingMode,
    lastAgentId: S.conv.nextAgent,
    knownAgents: [
      ...[...S.conv.retiredAgents.values()].map((member) => ({ ...member, removed: true })),
      ...team.map(({ id, name, driver, role }) => ({ id, name, driver, role, removed: false })),
    ],
    relay: {
      ...relay,
      ...S.conv.relay,
      effectiveMaxHops: hopBudget(S.conv.routingMode, relay.maxHops, S.conv.plan).limit,
      held: S.conv.heldRelays.length,
    },
    tokenLimit: Number(setting('tokenLimit')),
    totalTokens: team.reduce((s, a) => s + a.tokens, 0),
    totalCachedTokens: team.reduce((s, a) => s + a.cachedTokens, 0),
    team,
  };
}

export function publishState() {
  if (!S.conv) {
    publish(emptyState());
    return;
  }
  publish(stateEvent());
  watchCoordinator(S.conv);
}

/** A state snapshot sent before replaying S.history, so names and S.roles are known while it renders. */
function emptyState() {
  return { kind: 'state', conversationId: null, team: [], pendingWork: [], signIn: signInState(), startupNotice: S.startupNotice };
}
export function snapshotLine() {
  const state = S.conv ? stateEvent() : emptyState();
  return `data: ${JSON.stringify({ seq: 0, at: Date.now(), ...redactRecord(state, loggingPrefixes()) })}\n\n`;
}

export function resetClients() {
  for (const res of clients) {
    res.write(`data: ${JSON.stringify({ kind: 'reset' })}\n\n`);
    res.write(snapshotLine());
    replayHistory(res);
  }
}

function isPrivateEvent(event: BridgeEvent): boolean {
  return ['delegationBlocked', 'projectBaseline', 'providerHandoff', 'providerHandoffDelivered'].includes(event.kind);
}

export function replayHistory(res: ServerResponse): void {
  for (const ev of S.history) {
    if (ev.kind === 'state' || isPrivateEvent(ev)) continue;
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
  }
  res.write('data: {"kind":"replayComplete"}\n\n');
}
