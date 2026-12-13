import { spawn, execFile, type ChildProcess } from 'node:child_process';

export interface JsonlOptions {
  cwd: string;
  shell?: boolean;
  windowsVerbatimArguments?: boolean;
  onSpawnError?: (err: Error) => void;
  env?: NodeJS.ProcessEnv;
  onMessage: (msg: any) => void;
  onText?: (line: string) => void;
  onStderr?: (text: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface JsonlProcess {
  child: ChildProcess;
  write(obj: unknown): void;
  kill(requireExit?: boolean): Promise<void>;
}

/**
 * Spawn a child process that speaks newline-delimited JSON on stdout.
 * Calls onMessage for every parsed line and onText for non-JSON lines.
 */
export function spawnJsonl(
  command: string,
  args: string[],
  {
    cwd,
    shell = false,
    windowsVerbatimArguments = false,
    env = process.env,
    onSpawnError,
    onMessage,
    onText,
    onStderr,
    onExit,
  }: JsonlOptions,
): JsonlProcess {
  const child = spawn(command, args, {
    cwd,
    shell,
    windowsHide: true,
    windowsVerbatimArguments,
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const onLine = (text: string) => {
    const line = text.replace(/\r$/, '');
    if (!line.trim()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      onText?.(line);
      return;
    }
    try {
      onMessage(msg);
    } catch (err) {
      onStderr?.(`handler error: ${err instanceof Error ? err.stack : String(err)}`);
    }
  };
  // Not readline: it also breaks lines at U+2028 and U+2029, which are valid inside JSON strings.
  let parts: string[] = [];
  child.stdout.on('data', (chunk: string) => {
    const lines = chunk.split('\n');
    parts.push(lines[0]);
    for (const next of lines.slice(1)) {
      onLine(parts.join(''));
      parts = [next];
    }
  });
  child.stdout.on('end', () => {
    onLine(parts.join(''));
    parts = [];
  });
  child.stderr.on('data', (d: string) => onStderr?.(d));
  child.stdin.on('error', (err) => onStderr?.(`stdin error: ${err.message}`));
  let spawned = false;
  child.once('spawn', () => {
    spawned = true;
  });
  child.on('error', (err) => {
    if (!spawned && onSpawnError) onSpawnError(err);
    else onStderr?.(`process error: ${err.message}`);
  });
  child.on('exit', (code, signal) => onExit?.(code, signal));
  return {
    child,
    write(obj: unknown) {
      if (child.exitCode === null && child.stdin.writable) child.stdin.write(JSON.stringify(obj) + '\n');
    },
    kill(requireExit = false) {
      return killTree(child, requireExit);
    },
  };
}

/** Kill a process and its children (needed on Windows when a .cmd shim is used). */
export function killTree(child: ChildProcess | null | undefined, requireExit = false): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => (requireExit ? reject(new Error('The previous provider process has not exited.')) : resolve()), 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {});
    else child.kill('SIGTERM');
  });
}
