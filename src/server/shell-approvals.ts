import { spawnSync } from 'node:child_process';
import { inspectShell, type ShellCommand, type TestRun } from '../core/read-only-shell.ts';
import { gitProgram } from '../workspace/git-program.ts';
import type { Agent, AgentEvent, Conversation, Decision } from '../core/types.ts';
import { setting } from '../config/settings.ts';

const ready = new WeakMap<Agent, Set<string>>();
export function markApprovalReady(agent: Agent, id: string) {
  let ids = ready.get(agent);
  if (!ids) ready.set(agent, (ids = new Set()));
  for (const old of ids) if (!agent.approvals.has(old)) ids.delete(old);
  ids.add(id);
}
export function approvalReady(agent: Agent, id: string) {
  return ready.get(agent)?.has(id);
}
type Pending = { agent: string; sessionKey?: string; guardedText?: string };
type ShellApprovals = { pending: Map<string, Pending>; permitted: Map<string, Set<string>> };
const sessions = new WeakMap<Conversation, ShellApprovals>();

function approvals(owner: Conversation): ShellApprovals {
  let session = sessions.get(owner);
  if (!session) {
    session = { pending: new Map(), permitted: new Map() };
    sessions.set(owner, session);
  }
  return session;
}

function approveCurrentShell(agent: Agent, requestId: string, guardedText?: string): boolean {
  return guardedText ? Boolean(agent.approveShellCommand?.(requestId, guardedText)) : agent.respondApproval(requestId, 'accept');
}

export function mayBypassApproval(event: AgentEvent, readOnly: boolean, blocked: boolean): boolean {
  const commandProvided = event.commandProvided === true || Boolean(event.shellCommand?.text?.trim());
  if (readOnly && event.fileChange) return false;
  return !blocked && (!event.commandApproval || (!readOnly && commandProvided));
}

export const READ_ONLY_BYPASS_NOTE =
  "Read-only role: bypass covers reads and the project's test command, not scripts or commands that may write.";

function git(cwd: string, args: string[]): string | null {
  const result = spawnSync(gitProgram(), args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

/**
 * The test code must already be in the repository: a read-only role cannot change tracked files, but an earlier
 * approved command could have created an untracked one.
 */
function testCodeTracked({ cwd, words }: TestRun): boolean {
  if (git(cwd, ['rev-parse', '--is-inside-work-tree'])?.trim() !== 'true') return false;
  const untracked = (paths: string[]) => git(cwd, ['ls-files', '--others', '--exclude-standard', '--', ...paths]);
  const [program, action] = words;
  if (program === 'npm') return git(cwd, ['ls-files', '--error-unmatch', '--', 'package.json']) !== null;
  if (program !== 'node' || action !== '--test') return false;
  const targets = words.slice(2).filter((word) => !word.startsWith('-'));
  if (!targets.length)
    return (
      untracked(['.'])
        ?.split('\n')
        .some((file) => /\.[cm]?[jt]sx?$/i.test(file)) === false
    );
  return targets.every((target) => Boolean(git(cwd, ['ls-files', '--', target])?.trim()) && untracked([target]) === '');
}

/** With bypass on, a read-only role may still run the project's own test command, filtered or timed. */
export function bypassReadOnlyTest(owner: Conversation, agent: Agent, event: AgentEvent): boolean {
  if (!event.commandApproval || !event.shellCommand) return false;
  const inspected = inspectShell(event.shellCommand as ShellCommand, agent.cwd || owner.workDir, event.cwd);
  if (!inspected.sessionKey || !inspected.testRun || (inspected.guardedText && !agent.approveShellCommand)) return false;
  if (!testCodeTracked(inspected.testRun)) return false;
  return approveCurrentShell(agent, event.requestId, inspected.guardedText);
}

export function processShellApproval(owner: Conversation, agent: Agent, event: AgentEvent, blocked: boolean): string | undefined {
  if (!event.commandApproval) return;
  const session = approvals(owner);
  const inspected =
    !blocked && event.shellCommand
      ? inspectShell(event.shellCommand as ShellCommand, agent.cwd || owner.workDir, event.cwd)
      : { readOnly: false };
  const guardedText = inspected.guardedText;
  const supported = !guardedText || Boolean(agent.approveShellCommand);
  const key = supported ? inspected.sessionKey : undefined;
  if (supported && setting('autoApproveReadOnly') && inspected.readOnly && approveCurrentShell(agent, event.requestId, guardedText))
    return 'Read-only command';
  if (key && session.permitted.get(agent.id)?.has(key) && approveCurrentShell(agent, event.requestId, guardedText))
    return 'Approved earlier in this conversation';
  session.pending.set(event.requestId, { agent: agent.id, sessionKey: key, guardedText });
  event.decisions = key ? ['accept', 'acceptForSession', 'decline'] : ['accept', 'decline'];
}

export function revokeShellApprovals(owner: Conversation, agentId: string): void {
  const session = sessions.get(owner);
  if (!session) return;
  session.permitted.delete(agentId);
  for (const [requestId, pending] of session.pending) {
    if (pending.agent === agentId) session.pending.delete(requestId);
  }
}

export function closeShellApproval(owner: Conversation, requestId: string): void {
  sessions.get(owner)?.pending.delete(requestId);
}

export function answerApproval(owner: Conversation, agent: Agent, requestId: string, decision: Decision): boolean {
  const session = sessions.get(owner);
  const command = session?.pending.get(requestId);
  if (!command || command.agent !== agent.id) return agent.respondApproval(requestId, decision);
  if (decision === 'acceptForSession' && !command.sessionKey) throw new Error('This command can only be approved once.');
  // Keep the permission here so the provider asks again and Bridge can revalidate it.
  const result =
    decision === 'acceptForSession'
      ? approveCurrentShell(agent, requestId, command.guardedText)
      : agent.respondApproval(requestId, decision);
  if (result && decision === 'acceptForSession' && command.sessionKey && session) {
    let permitted = session.permitted.get(agent.id);
    if (!permitted) session.permitted.set(agent.id, (permitted = new Set()));
    permitted.add(command.sessionKey);
  }
  closeShellApproval(owner, requestId);
  return result;
}
