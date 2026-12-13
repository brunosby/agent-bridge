import { CompactTurn } from './compact-turn.ts';
import { wrappedShellCommand } from '../core/read-only-shell.ts';
import { randomUUID } from 'node:crypto';
import { cancelQueuedTasks, inputTaskIds } from './task-queue.ts';
import type { ProviderEventArgs } from '../core/types.ts';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { spawnJsonl, type JsonlProcess } from './process.ts';
import type { Agent, AgentInput, AgentOptions, DriverConfig, ModelInfo, ReconfigureOptions } from '../core/types.ts';
import { clip } from './claude.ts';
import { readOnlySandboxConfig } from './codex-sandbox.ts';

class CodexResponseError extends Error {
  code?: number;

  constructor(error: { message?: string; code?: number }) {
    super(error.message || JSON.stringify(error));
    this.code = error.code;
  }
}

/**
 * Drives Codex through `codex app-server` (JSON-RPC 2.0 without the "jsonrpc" field, JSONL over stdio).
 * Flow: initialize -> initialized -> thread/start (or thread/resume) -> turn/start per message.
 * Approval requests arrive as server->client requests and are forwarded to the UI.
 */
export class CodexAgent extends EventEmitter implements Agent {
  id: string;
  name: string;
  label: string;
  readOnly: boolean;
  sandboxOverride: boolean;
  tokens: number;
  cachedTokens: number;
  available: boolean;
  unavailableReason: string | null;
  cwd: string;
  config: DriverConfig;
  instructions?: string;
  nextId: number;
  waiting: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>;
  threadId: string | null;
  activeTurnId: string | null;
  turnMessages: { text: string; phase?: string | null }[];
  queue: AgentInput[];
  activeBatch: AgentInput[] | null = null;
  steering: { batch: AgentInput[]; turnId: string; completion?: unknown; cancelled?: boolean } | null = null;
  blockedSteerTurn: string | null = null;
  ready: Promise<void> | null;
  approvals: Map<string, { rpcId: number | string; method: string }>;
  fileChanges: Map<string, { path: string; kind: unknown }[]>;
  models: ModelInfo[] = [];
  resolvedModel: string | null = null;
  proc: JsonlProcess | null = null;
  stopping = false;
  /** Windows enforces the read-only role for this thread, so its commands do not ask. */
  private sandboxed = false;
  private reload = false;
  private reloading = false;
  private approvalGeneration = randomUUID();
  private threadNamePending = false;
  private threadNameUpdate = Promise.resolve();

  get sessionId(): string | null {
    return this.threadId;
  }

  constructor({ id = 'codex', name = 'Codex', cwd, config, instructions, readOnly = false, tokens = 0, cachedTokens = 0 }: AgentOptions) {
    super();
    this.id = id;
    this.name = name;
    this.label = name;
    this.readOnly = readOnly;
    this.sandboxOverride = false;
    this.tokens = tokens;
    this.cachedTokens = cachedTokens;
    this.available = true;
    this.unavailableReason = null;
    this.cwd = cwd;
    this.config = config || {};
    this.instructions = instructions;
    this.nextId = 1;
    this.waiting = new Map();
    this.threadId = null;
    this.activeTurnId = null;
    this.turnMessages = [];
    this.queue = [];
    this.ready = null;
    this.approvals = new Map();
    this.fileChanges = new Map();
  }

  private compactTurn?: CompactTurn;
  contextTokens?: number;

  async compact(_instructions: string, signal: AbortSignal) {
    if (!this.threadId || this.busy) throw new Error('Codex is not idle.');
    const run = (this.compactTurn = new CompactTurn());
    const interrupt = () => {
      if (run.turnId) void this.request('turn/interrupt', { threadId: this.threadId, turnId: run.turnId }).catch(() => {});
    };
    this.compactSignal = signal;
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      void this.request('thread/compact/start', { threadId: this.threadId }, 0).catch((error) => run.fail(error));
      return await run.done;
    } finally {
      signal.removeEventListener('abort', interrupt);
      if (this.compactTurn === run) {
        this.compactTurn = undefined;
        this.compactSignal = undefined;
      }
    }
  }
  private compactSignal?: AbortSignal;

  get busy() {
    return Boolean(this.compactTurn || this.activeBatch || this.activeTurnId || this.steering || this.reloading) || this.queue.length > 0;
  }

  emitEvent<const K extends string>(kind: K, ...[data]: ProviderEventArgs<NoInfer<K>>): void {
    this.emit('event', { agent: this.id, kind, ...data });
  }

  request(method: string, params: unknown, timeoutMs = method === 'turn/start' ? 0 : 30000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (!this.proc) return reject(new Error('Codex transport unavailable'));
      const timer = timeoutMs
        ? setTimeout(() => {
            this.waiting.delete(id);
            reject(new Error(method + ' timed out'));
          }, timeoutMs)
        : undefined;
      this.waiting.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.proc.write({ method, id, params });
    });
  }

  notify(method: string, params: unknown = {}): void {
    this.proc?.write({ method, params });
  }

  start() {
    if (this.ready) return this.ready;
    const command = this.config.command || 'codex';
    const args = ['app-server', ...(this.config.extraArgs || [])];
    this.emitEvent('info', { text: `Starting: ${command} ${args.join(' ')}` });
    // codex is usually an npm .cmd shim on Windows, so it runs through cmd.exe. Args come from config, not from the UI.
    const isWin = process.platform === 'win32';
    const review = this.config.reviewMcp?.();
    this.approvalGeneration = randomUUID();
    this.proc = spawnJsonl(isWin ? 'cmd.exe' : command, isWin ? ['/d', '/s', '/c', command, ...args] : args, {
      cwd: this.cwd,
      env: review ? { ...process.env, AGENT_BRIDGE_REVIEW_TOKEN: review.token } : process.env,
      onMessage: (m) => this.handle(m),
      onText: (t) => this.emitEvent('info', { text: t }),
      onStderr: (t) => this.emitEvent('stderr', { text: String(t) }),
      onExit: (code) => {
        this.compactTurn?.fail(new Error('Codex process exited.'));
        const expected = this.stopping;
        this.stopping = false;
        this.proc = null;
        this.ready = null;
        this.activeTurnId = null;
        const taskIds = [...inputTaskIds(this.activeBatch), ...inputTaskIds(this.steering?.batch)];
        this.activeBatch = null;
        this.steering = null;
        this.blockedSteerTurn = null;
        if (taskIds.length) this.emitEvent('tasksCancelled', { taskIds });
        if (!this.reloading) this.cancelQueued();
        for (const key of this.approvals.keys()) this.emitEvent('approvalClosed', { requestId: key, decision: 'cancelled' });
        this.approvals.clear();
        for (const w of this.waiting.values()) w.reject(new Error('codex app-server exited'));
        this.waiting.clear();
        this.emitEvent('status', { busy: false });
        if (!expected && this.available) this.markUnavailable('Codex app-server exited (code ' + code + ').');
      },
    });
    this.ready = this.handshake(review?.url).catch((err) => {
      this.emitEvent('error', { text: `Codex start failed: ${errorText(err)}` });
      this.ready = null;
      // The handshake is the protocol contract; if it fails, treat Codex as unavailable instead of retrying forever.
      if (this.available) this.markUnavailable('Codex app-server did not start: ' + errorText(err));
      throw err;
    });
    return this.ready;
  }

  async handshake(reviewUrl?: string) {
    const reviewConfig = reviewUrl
      ? {
          mcp_servers: {
            bridge_review: { url: reviewUrl, bearer_token_env_var: 'AGENT_BRIDGE_REVIEW_TOKEN', default_tools_approval_mode: 'approve' },
          },
        }
      : undefined;
    await this.request('initialize', {
      clientInfo: { name: 'agent_bridge', title: 'Agent Bridge', version: '0.1.0' },
    });
    this.notify('initialized');
    const c = this.config;
    const sandbox = this.readOnly ? readOnlySandboxConfig() : undefined;
    /** Older Codex versions may refuse the profile. They keep the plain read-only mode, which asks before each command. */
    const open = async (method: string, params: Record<string, unknown>, plain: Record<string, unknown> = {}) => {
      if (sandbox) {
        try {
          const result = await this.request(method, { ...params, config: { ...reviewConfig, ...sandbox } });
          this.sandboxed = result.sandbox?.type === 'readOnly';
          if (!this.sandboxed) this.sandboxOverride = true;
          return result;
        } catch (err) {
          if (!(err instanceof CodexResponseError) || missingThread(err)) throw err;
          this.emitEvent('info', { text: `Codex refused the read-only sandbox (${errorText(err)}); commands will ask for approval.` });
          this.sandboxOverride = true;
        }
      }
      this.sandboxed = false;
      try {
        return await this.request(method, { ...params, ...plain, config: reviewConfig });
      } catch (err) {
        // The thread remembers the sandbox profile by name, and only a read-only role defines it.
        if (!(err instanceof CodexResponseError) || !/permission profile/i.test(err.message)) throw err;
        this.sandboxOverride = true;
        return this.request(method, {
          ...params,
          config: { ...reviewConfig, default_permissions: this.readOnly ? ':read-only' : ':workspace' },
        });
      }
    };
    let res;
    if (this.threadId || c.resumeThreadId) {
      // Threads are archived when a conversation closes (see shutdown); bring it back before resuming.
      await this.request('thread/unarchive', { threadId: this.threadId || c.resumeThreadId }).catch(() => {});
      try {
        res = await open('thread/resume', { threadId: this.threadId || c.resumeThreadId, cwd: this.cwd });
      } catch (err) {
        if (!missingThread(err)) throw err;
        this.emitEvent('info', { text: `Could not resume the earlier Codex thread (${errorText(err)}); starting a new one.` });
        this.threadId = null;
        c.resumeThreadId = null;
      }
    }
    if (!res) {
      const params: Record<string, unknown> = {
        cwd: this.cwd,
        approvalPolicy: c.approvalPolicy || 'on-request',
        serviceName: 'agent_bridge',
        developerInstructions: this.instructions,
      };
      if (c.model) params.model = c.model;
      res = await open('thread/start', params, { sandbox: this.readOnly ? 'read-only' : c.sandbox || 'workspace-write' });
    }
    this.threadId = res.thread.id;
    if (reviewUrl) await this.request('mcpServerStatus/list', { threadId: this.threadId }).catch(() => {});
    this.resolvedModel = res.model || null;
    if (!res.thread.name || this.threadNamePending) void this.syncThreadName().catch(() => {});
    this.emitEvent('session', { sessionId: this.threadId, model: res.model });
    this.loadModels().catch((err) => this.emitEvent('info', { text: `model/list failed: ${errorText(err)}` }));
    this.emitEvent('status', { busy: this.busy });
  }

  setInstructions(text: string): void {
    this.instructions = text;
  }

  syncThreadName(): Promise<void> {
    this.threadNamePending = true;
    const update = this.threadNameUpdate
      .catch(() => {})
      .then(async () => {
        const threadId = this.threadId;
        if (!threadId || !this.proc || this.stopping || !this.threadNamePending) return;
        const name = this.name;
        await this.request('thread/name/set', { threadId, name: 'Agent Bridge \u00b7 ' + path.basename(this.cwd) + ' \u00b7 ' + name });
        if (this.threadId === threadId && this.name === name) this.threadNamePending = false;
      });
    this.threadNameUpdate = update;
    return update;
  }

  /** Models available to this account, from the app-server `model/list` method. */
  async loadModels() {
    const all = [];
    let cursor = null;
    do {
      const res = await this.request('model/list', cursor ? { cursor } : {});
      all.push(...(res.data || []));
      cursor = res.nextCursor;
    } while (cursor);
    this.models = all
      .filter((m) => !m.hidden)
      .map((m) => ({
        value: m.model,
        label: m.displayName || m.model,
        isDefault: Boolean(m.isDefault),
        description: m.description || '',
        efforts: (m.supportedReasoningEfforts || [])
          .map((e: string | { reasoningEffort: string }) => (typeof e === 'string' ? e : e.reasoningEffort))
          .filter(Boolean),
        defaultEffort: m.defaultReasoningEffort || null,
      }));
    // thread/start reports the model in the user's Codex config, which may differ from the one each turn sends.
    if (this.turnModel) this.resolvedModel = this.turnModel;
    this.emitEvent('models', {});
  }

  /** Sent explicitly with every turn (the catalog default when none is chosen), so switching back to default is unambiguous. */
  private get turnModel(): string | undefined {
    return this.config.model || this.models?.find((m) => m.isDefault)?.value;
  }

  get model() {
    return this.config.model || null;
  }

  /** Change the model. It is sent with every following turn/start, so it applies from the next turn. */
  async setModel(model: string): Promise<void> {
    const value = model && model !== 'default' ? model : null;
    this.config.model = value;
    if (this.turnModel) this.resolvedModel = this.turnModel;
    this.emitEvent('info', {
      text: `Model set to ${value || 'default'}${this.activeTurnId ? ' (applies from the next turn)' : ''}.`,
    });
  }

  async send(text: string, taskId?: string): Promise<void> {
    this.queue.push({ text, taskId });
    this.emitEvent('status', { busy: true });
    try {
      await this.start();
    } catch {
      this.cancelQueued();
      this.emitEvent('status', { busy: this.busy });
      return;
    }
    this.flush();
  }

  /** Send to a known active turn or start one when the thread is idle. */
  async flush(): Promise<void> {
    if (this.reloading || this.steering || !this.queue.length || !this.threadId || !this.available) return;
    if (this.reload && !this.activeTurnId && !this.activeBatch && !this.compactTurn) return this.reloadThread();
    if (this.activeTurnId) {
      if (this.blockedSteerTurn !== this.activeTurnId) await this.steer(this.threadId, this.activeTurnId);
      return;
    }
    if (this.activeBatch) return;
    const batch = this.queue.splice(0);
    this.activeBatch = batch;
    const taskIds = inputTaskIds(batch);
    const text = batch.map((input) => input.text).join('\n\n');
    try {
      const params: Record<string, unknown> = {
        threadId: this.threadId,
        cwd: this.cwd,
        input: [{ type: 'text', text, text_elements: [] }],
      };
      const model = this.turnModel;
      if (model) params.model = model;
      if (this.config.effort) params.effort = this.config.effort;
      if (this.sandboxOverride && !this.sandboxed) {
        params.sandboxPolicy = this.readOnly
          ? { type: 'readOnly', networkAccess: false }
          : { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
      }
      const res = await this.request('turn/start', params);
      if (model) this.resolvedModel = model;
      if (this.activeBatch !== batch) return;
      if (res?.turn?.id && !this.activeTurnId) this.activeTurnId = res.turn.id;
      if (taskIds.length) {
        this.emitEvent('inputAccepted', { taskIds });
        this.emitEvent('taskStarted', { taskIds, turnId: this.activeTurnId });
      }
    } catch (err) {
      if (this.activeBatch !== batch) return;
      this.activeBatch = null;
      if (taskIds.length) this.emitEvent('tasksCancelled', { taskIds });
      this.emitEvent('error', { text: `turn/start failed: ${errorText(err)}` });
      if (/method not found|unknown (method|variant|field)|invalid params|missing field/i.test(errorText(err))) {
        this.markUnavailable(`Codex protocol changed: ${errorText(err)}`);
      }
    }
    this.emitEvent('status', { busy: this.busy });
    if (this.queue.length) void this.flush();
  }

  async steer(threadId: string, expectedTurnId: string): Promise<void> {
    const pending: NonNullable<CodexAgent['steering']> = { batch: this.queue.splice(0), turnId: expectedTurnId };
    this.steering = pending;
    const taskIds = inputTaskIds(pending.batch);
    const text = pending.batch.map((input) => input.text).join('\n\n');
    try {
      const result = await this.request(
        'turn/steer',
        { threadId, expectedTurnId, input: [{ type: 'text', text, text_elements: [] }] },
        12000,
      );
      if (this.steering !== pending) return;
      if (result?.turnId !== expectedTurnId) throw new Error('Unexpected turn ID in the steering response');
      (this.activeBatch ??= []).push(...pending.batch);
      if (taskIds.length) {
        this.emitEvent('inputAccepted', { taskIds });
        this.emitEvent('taskStarted', { taskIds, turnId: expectedTurnId });
      }
    } catch (err) {
      if (this.steering !== pending) return;
      const refused =
        err instanceof CodexResponseError &&
        ([-32600, -32601, -32602].includes(err.code ?? 0) ||
          /no active turn|turn.*(?:not found|not steerable|does not support|mismatch)|expected.*turn/i.test(err.message));
      if (refused && !pending.cancelled) {
        this.blockedSteerTurn = expectedTurnId;
        this.queue.unshift(...pending.batch);
        this.emitEvent('inputDeferred', { taskIds });
      } else {
        this.emitEvent('inputUnconfirmed', { taskIds });
        if (taskIds.length) this.emitEvent('tasksCancelled', { taskIds });
        this.emitEvent('error', { text: 'Codex could not confirm the steering input. It was not resent: ' + errorText(err) });
      }
    } finally {
      if (this.steering === pending) {
        this.steering = null;
        if (pending.completion) this.handleNotification('turn/completed', pending.completion);
        this.emitEvent('status', { busy: this.busy });
        if (this.queue.length) void this.flush();
      }
    }
  }

  get effort() {
    return this.config.effort || null;
  }

  /** Reasoning effort is sent with every turn/start, so it applies from the next turn. */
  async setEffort(effort: string | null): Promise<void> {
    this.config.effort = effort && effort !== 'default' ? effort : null;
  }

  markUnavailable(reason: string): void {
    this.available = false;
    this.unavailableReason = reason;
    this.emitEvent('unavailable', { reason });
  }

  /** Role changed: switch between read-only and workspace-write from the next turn. */
  async reconfigure({ readOnly }: ReconfigureOptions): Promise<void> {
    if (Boolean(readOnly) === this.readOnly) return;
    this.sandboxOverride = true;
    this.readOnly = Boolean(readOnly);
    // The Windows sandbox belongs to the loaded thread, so entering or leaving it needs the thread loaded again.
    this.reload = Boolean(this.proc) && (this.sandboxed || Boolean(this.readOnly && readOnlySandboxConfig()));
    if (this.reload && !this.busy) await this.reloadThread();
  }

  /** Restart on the same thread, keeping the messages that are waiting. */
  private async reloadThread(): Promise<void> {
    this.reload = false;
    this.reloading = true;
    try {
      await this.restart();
    } finally {
      this.reloading = false;
      if (!this.available) this.cancelQueued();
      this.emitEvent('status', { busy: this.busy });
    }
    if (this.queue.length) void this.flush();
  }

  async restart(requireExit = false) {
    this.available = true;
    this.unavailableReason = null;
    if (this.proc) {
      this.stopping = true;
      await this.proc.kill(requireExit);
    }
    await this.start().catch(() => {});
  }

  cancelQueued(): void {
    cancelQueuedTasks(this.queue, (taskIds) => this.emitEvent('tasksCancelled', { taskIds }));
  }

  async interruptTurn(turnId: string) {
    if (!this.threadId || this.activeTurnId !== turnId) throw new Error('Codex already finished that task.');
    await this.request('turn/interrupt', { threadId: this.threadId, turnId });
  }

  async interrupt() {
    if (this.steering) this.steering.cancelled = true;
    if (this.activeTurnId) this.blockedSteerTurn = this.activeTurnId;
    this.cancelQueued();
    this.emitEvent('status', { busy: this.busy });
    if (!this.activeTurnId || !this.threadId) return;
    try {
      await this.request('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurnId });
    } catch (err) {
      this.emitEvent('error', { text: `turn/interrupt failed: ${errorText(err)}` });
    }
  }

  /** Answer an approval request that the UI showed to the user. */
  respondApproval(requestId: string, decision: string): boolean {
    const a = this.approvals.get(requestId);
    if (!a) return false;
    this.approvals.delete(requestId);
    const reply = a.method === 'item/commandExecution/requestApproval' && decision === 'acceptForSession' ? 'accept' : decision;
    this.proc?.write({ id: a.rpcId, result: { decision: reply } });
    this.emitEvent('status', { busy: this.busy });
    return true;
  }

  /**
   * Conversation closed: archive the thread so it leaves Codex's thread list (and the ChatGPT app's
   * history). Agent Bridge keeps its own history, and restoring unarchives the thread before resuming it.
   * Set codex.archiveOnClose to false in config.json to keep the threads listed.
   */
  async shutdown() {
    if (this.threadId && this.proc && this.config.archiveOnClose !== false) {
      const archive = this.request('thread/archive', { threadId: this.threadId }).catch((err) =>
        this.emitEvent('info', { text: `Could not archive the Codex thread: ${errorText(err)}` }),
      );
      await Promise.race([archive, new Promise((r) => setTimeout(r, 3000))]);
    }
    this.stopping = true;
    await this.proc?.kill();
  }

  handle(m: any): void {
    // Response to one of our requests.
    if (m.id !== undefined && m.method === undefined) {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.error) w.reject(new CodexResponseError(m.error));
      else w.resolve(m.result);
      return;
    }
    // Request from the server.
    if (m.id !== undefined && m.method) {
      this.handleServerRequest(m);
      return;
    }
    this.handleNotification(m.method, m.params || {});
  }

  private approvalKey(id: string | number): string {
    return `codex-${this.id}-${this.approvalGeneration}-${JSON.stringify(id)}`;
  }

  handleServerRequest(m: any): void {
    const p = m.params || {};
    if (m.method === 'item/commandExecution/requestApproval' || m.method === 'item/fileChange/requestApproval') {
      const key = this.approvalKey(m.id);
      this.approvals.set(key, { rpcId: m.id, method: m.method });
      const isCommand = m.method.startsWith('item/commandExecution');
      this.emitEvent('approval', {
        requestId: key,
        title: isCommand ? 'Codex wants to run a command' : 'Codex wants to change files',
        matchText: isCommand ? String(p.command || '') : '',
        commandApproval: isCommand,
        fileChange: !isCommand,
        commandProvided: isCommand && typeof p.command === 'string' && Boolean(p.command.trim()),
        shellCommand: isCommand ? wrappedShellCommand(p.command) : null,
        cwd: p.cwd || undefined,
        // Files this patch deletes (fileChange items are announced before their approval request).
        deletePaths: isCommand
          ? []
          : (this.fileChanges.get(p.itemId) || []).filter((c) => /delete/i.test(JSON.stringify(c.kind))).map((c) => c.path),
        detail: [p.command && `$ ${p.command}`, p.cwd && `in ${p.cwd}`, p.reason, p.grantRoot && `write access to ${p.grantRoot}`]
          .filter(Boolean)
          .join('\n'),
        decisions: ['accept', 'acceptForSession', 'decline'],
      });
      this.emitEvent('status', { busy: this.busy });
      return;
    }
    if (m.method === 'mcpServer/elicitation/request') {
      this.proc?.write({ id: m.id, result: { action: 'decline', content: null, _meta: null } });
      this.emitEvent('info', { text: 'Declined an MCP elicitation request (not supported by the bridge).' });
      return;
    }
    this.proc?.write({ id: m.id, error: { code: -32601, message: `agent-bridge does not handle ${m.method}` } });
    this.emitEvent('info', { text: `Rejected unsupported server request: ${m.method}` });
  }

  handleNotification(method: string, p: any): void {
    const run = this.compactTurn;
    if (run && (method.startsWith('turn/') || method.startsWith('item/'))) {
      if (p.threadId !== this.threadId) return;
      if (method === 'turn/started' && !run.turnId) {
        run.turnId = p.turn?.id;
        if (this.compactSignal?.aborted && run.turnId)
          void this.request('turn/interrupt', { threadId: this.threadId, turnId: run.turnId }).catch(() => {});
      }
      if (method === 'item/completed' && p.turnId === run.turnId && p.item?.type === 'contextCompaction') run.boundary = true;
      if (method === 'turn/completed' && run.turnId && p.turn?.id === run.turnId) {
        if (p.turn.status === 'completed' && run.boundary) run.finish();
        else run.fail(new Error(p.turn.error?.message || 'Codex compaction did not complete.'));
      }
      return;
    }
    switch (method) {
      case 'turn/started':
        this.activeTurnId = p.turn?.id || this.activeTurnId;
        this.turnMessages = [];
        this.emitEvent('status', { busy: true });
        break;

      case 'item/agentMessage/delta':
        this.emitEvent('delta', { key: p.itemId, text: p.delta });
        break;

      case 'item/started': {
        const it = p.item || {};
        if (it.type === 'commandExecution') {
          this.emitEvent('tool', { key: it.id, title: 'shell', detail: clip(it.command, 300) });
        } else if (it.type === 'fileChange') {
          this.fileChanges.set(it.id, it.changes || []);
          this.emitEvent('tool', {
            key: it.id,
            title: 'edit',
            detail: (it.changes || []).map((c: any) => `${c.kind?.type || c.kind || ''} ${c.path}`).join('\n'),
          });
        } else if (it.type === 'mcpToolCall') {
          this.emitEvent('tool', { key: it.id, title: `${it.server}.${it.tool}`, detail: clip(JSON.stringify(it.arguments), 200) });
        } else if (it.type === 'webSearch') {
          this.emitEvent('tool', { key: it.id, title: 'web search', detail: clip(it.query || '', 200) });
        }
        break;
      }

      case 'item/completed': {
        const it = p.item || {};
        if (it.type === 'agentMessage') {
          this.turnMessages.push({ text: it.text || '', phase: it.phase });
          this.emitEvent('text', { key: it.id, text: it.text || '', final: true });
        } else if (it.type === 'commandExecution') {
          const ok = it.exitCode === 0 || it.exitCode === null;
          this.emitEvent('toolResult', {
            key: it.id,
            ok,
            detail: ok ? undefined : `exit ${it.exitCode}\n${clip(it.aggregatedOutput || '', 400)}`,
          });
        } else if (it.type === 'fileChange' || it.type === 'mcpToolCall' || it.type === 'webSearch') {
          this.emitEvent('toolResult', { key: it.id, ok: !/fail|declin/i.test(String(it.status)) });
        }
        break;
      }

      case 'turn/completed': {
        const turn = p.turn || {};
        if (this.activeTurnId && turn.id && this.activeTurnId !== turn.id) break;
        if (this.steering && (!turn.id || turn.id === this.steering.turnId)) {
          this.steering.completion = p;
          break;
        }
        this.blockedSteerTurn = null;
        const taskIds = inputTaskIds(this.activeBatch);
        this.activeBatch = null;
        this.activeTurnId = null;
        if (turn.status === 'completed') this.emitEvent('account', { state: 'ok' });
        const finals = this.turnMessages.filter((x) => x.phase === 'final_answer');
        const chosen = finals.length ? finals : this.turnMessages.slice(-1);
        const text = chosen.map((x) => x.text).join('\n\n');
        this.turnMessages = [];
        this.emitEvent('turnEnd', {
          taskIds,
          turnId: turn.id,
          text,
          ok: turn.status === 'completed',
          detail:
            turn.status !== 'completed'
              ? `${turn.status}${turn.error ? `: ${turn.error.message || JSON.stringify(turn.error)}` : ''}`
              : undefined,
        });
        this.emitEvent('status', { busy: this.busy });
        if (this.reload) void this.reloadThread();
        else if (this.queue.length) this.flush();
        break;
      }

      case 'account/rateLimits/updated': {
        const rl = p.rateLimits || {};
        const windows = [rl.primary, rl.secondary].filter(Boolean);
        const full = windows.find((w) => w.usedPercent >= 100);
        if (rl.rateLimitReachedType || full) {
          const resets = (full || windows[0])?.resetsAt;
          this.emitEvent('account', {
            state: 'rate_limited',
            resetsAt: resets ? resets * 1000 : null,
            detail: 'Codex usage limit reached.',
          });
        }
        break;
      }

      case 'thread/tokenUsage/updated': {
        // Thread totals (cumulative, also across resume): new tokens = total - cached input.
        if (p.threadId && p.threadId !== this.threadId) break;
        if (!run && typeof p.tokenUsage?.last?.inputTokens === 'number') {
          this.contextTokens = p.tokenUsage.last.inputTokens;
          this.emitEvent('contextUsage', {});
        }
        const t = p.tokenUsage?.total;
        if (t && typeof t.totalTokens === 'number') {
          const cached = t.cachedInputTokens || 0;
          this.tokens = Math.max(this.tokens, t.totalTokens - cached);
          this.cachedTokens = Math.max(this.cachedTokens, cached);
          this.emitEvent('usage', { tokens: this.tokens });
        }
        break;
      }

      case 'error':
        {
          const info = p.error?.codexErrorInfo;
          if (info === 'unauthorized')
            this.emitEvent('account', { state: 'no_access', detail: p.error?.message || 'Codex is not authorized: sign in again.' });
          else if (!p.willRetry && (info === 'rateLimitExceeded' || info === 'usageLimitExceeded'))
            this.emitEvent('account', { state: 'rate_limited', detail: p.error?.message || 'Codex usage limit reached.' });
        }
        this.emitEvent('error', { text: `Codex error${p.willRetry ? ' (retrying)' : ''}: ${p.error?.message || JSON.stringify(p.error)}` });
        break;

      case 'serverRequest/resolved': {
        const key = this.approvalKey(p.requestId);
        this.approvals.delete(key);
        this.emitEvent('approvalClosed', { requestId: key });
        this.emitEvent('status', { busy: this.busy });
        break;
      }

      default:
        break;
    }
  }
}

function missingThread(err: unknown): boolean {
  return err instanceof CodexResponseError && /(?:thread|rollout)[^\n]*(?:not found|does not exist)|no rollout found/i.test(err.message);
}

/** Message of an unknown thrown value. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
