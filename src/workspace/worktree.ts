import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

export class WorktreeUnavailable extends Error {}

export async function committedRepository(repoDir: string) {
  let top: string;
  try {
    top = await git(repoDir, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new WorktreeUnavailable('The project folder is not a git repository, so a separate worktree cannot be created.');
  }
  try {
    await git(top, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    throw new WorktreeUnavailable('The project needs at least one Git commit to create a worktree.');
  }
  return top;
}

export async function worktreeDirty(folder: string) {
  return Boolean(await git(folder, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']));
}

/**
 * Give an agent its own git worktree so coders do not edit the same files at the same time.
 * Created next to the repository: <repo>-agent-worktrees/<conversation-id>/<agent-id>, on a new branch
 * agent-bridge/<conversation-id>/<agent-id>. Nothing is deleted automatically; merge or remove it with git.
 */
export interface Worktree {
  path: string;
  root: string;
  branch: string;
  reused?: boolean;
}

export async function createWorktree({
  repoDir,
  conversationId,
  agentId,
  newActivation = false,
}: {
  repoDir: string;
  conversationId: string;
  agentId: string;
  newActivation?: boolean;
}): Promise<Worktree> {
  if (!/^[\w-]+$/.test(conversationId) || !/^a[1-9]\d*$/.test(agentId)) throw new Error('Invalid worktree identity.');
  const top = await committedRepository(repoDir);
  const conv = conversationId;
  const base = path.join(path.dirname(top), `${path.basename(top)}-agent-worktrees`, conv);
  let suffix = '';
  if (newActivation) {
    const branches = new Set(
      (await git(top, ['for-each-ref', '--format=%(refname)', 'refs/heads/agent-bridge/' + conv + '/*'])).split(/\r?\n/),
    );
    for (
      let n = 2;
      fs.existsSync(path.join(base, agentId + suffix)) || branches.has(`refs/heads/agent-bridge/${conv}/${agentId}${suffix}`);
      n++
    )
      suffix = '-' + n;
  }
  const dir = path.join(base, agentId + suffix);
  const branch = `agent-bridge/${conv}/${agentId}${suffix}`;
  // Keep the agent in the same sub-folder of the repository as the conversation.
  const sub = path.relative(fs.realpathSync.native(top), fs.realpathSync.native(repoDir));
  if (path.isAbsolute(sub) || sub === '..' || sub.startsWith('..' + path.sep))
    throw new Error('The project folder is outside the Git worktree.');
  const agentDir = path.join(dir, sub);
  if (fs.existsSync(dir)) throw new Error('A worktree already exists for this agent identity.');
  fs.mkdirSync(base, { recursive: true });
  await git(top, ['worktree', 'add', '-b', branch, dir]);
  return { path: agentDir, root: dir, branch };
}
