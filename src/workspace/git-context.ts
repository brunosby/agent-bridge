import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { GitSnapshot, TaskPlan } from '../core/types.ts';
import { globMatch } from '../core/roles.ts';

export const sensitiveNames = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  'id_dsa*',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '*.pfx',
  '*.p12',
  '*.keystore',
  '*.jks',
  '.git-credentials',
  '*.tfvars',
  'credentials*.json',
];

function git(cwd: string, args: string[]): string | null {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

export function isReviewExcluded(file: string, configured: unknown = []): boolean {
  const normalized = file.replaceAll('\\', '/');
  const name = normalized.split('/').at(-1) || '';
  const patterns = Array.isArray(configured) ? configured : [];
  return [...sensitiveNames, ...patterns].some((pattern) => {
    if (typeof pattern !== 'string' || !pattern.trim()) return false;
    const normalizedPattern = pattern.trim().replaceAll('\\', '/');
    return globMatch(normalizedPattern, normalizedPattern.includes('/') ? normalized : name);
  });
}

function gitAsync(cwd: string, args: string[], patchExit = false): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 20 * 1024 * 1024 }, (error, stdout) =>
      resolve(!error || (patchExit && error.code === 1) ? stdout : null),
    );
  });
}

export async function reviewChanges(cwd: string, excluded: unknown, options?: { onlyPath?: string; metadataOnly?: boolean }) {
  const onlyPath = options?.onlyPath;
  // Git resolves junctions and alternate path spellings before reporting its root and prefix.
  const [rootOutput, prefixOutput] = await Promise.all([
    gitAsync(cwd, ['rev-parse', '--show-toplevel']),
    gitAsync(cwd, ['rev-parse', '--show-prefix']),
  ]);
  const root = rootOutput?.replace(/\r?\n$/, '');
  if (!root || prefixOutput === null) return null;
  const prefix = prefixOutput.replace(/\r?\n$/, '');
  const relative = prefix.replace(/\/$/, '');
  const withinScope = (name: string) => name.startsWith(prefix);
  const excludedPath = (name: string) =>
    isReviewExcluded(name, excluded) || (prefix && withinScope(name) && isReviewExcluded(name.slice(prefix.length), excluded));
  const [tracked, untracked] = await Promise.all([
    gitAsync(root, ['diff', 'HEAD', '--find-renames', '--name-status', '--no-ext-diff', '--no-textconv', '-z', '--']),
    gitAsync(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  if (tracked === null || untracked === null) return null;
  const records = tracked.split('\0').filter(Boolean);
  const files: { status: string; names: string[] }[] = [];
  const denied = new Set<string>();
  let unresolvedSensitiveRemoval = false;
  for (let index = 0; index < records.length;) {
    const status = records[index++];
    const names = records.slice(index, index + (/^[RC]/.test(status) ? 2 : 1));
    index += names.length;
    if (!names.length) break;
    const sensitive = names.some(excludedPath);
    if (status.startsWith('D') && sensitive) unresolvedSensitiveRemoval = true;
    if (!names.some(withinScope)) continue;
    if (sensitive) for (const name of names) denied.add(name);
    files.push({ status, names });
  }
  for (const name of untracked.split('\0').filter(Boolean)) {
    if (!withinScope(name)) continue;
    // Git cannot classify a rename to an untracked destination. Withhold those files while a sensitive deletion is unresolved.
    if (unresolvedSensitiveRemoval || excludedPath(name)) denied.add(name);
    files.push({ status: '??', names: [name] });
  }
  const visible = files
    .filter((file) => file.names.every((name) => !denied.has(name)))
    .map((file) => ({
      status: file.status,
      names: file.names.filter(withinScope).map((name) => name.slice(prefix.length)),
    }));
  const omittedPaths = [...denied].filter(withinScope).map((name) => name.slice(prefix.length));
  if (options?.metadataOnly) return { patch: null, files: visible, omitted: denied.size > 0, omittedPaths };
  const configured = Array.isArray(excluded) ? excluded.filter((item): item is string => typeof item === 'string') : [];
  const safeBasenames = configured.map((name) => name.trim()).filter((name) => /^[\w.*-]+$/.test(name));
  const common = [...sensitiveNames, ...safeBasenames].map((name) => ':(exclude,icase,glob)**/' + name);
  const exact = [...denied].map((name) => ':(exclude,icase,literal)' + name);
  const selected = onlyPath === undefined ? undefined : visible.find((file) => file.names.includes(onlyPath));
  if (onlyPath !== undefined && !selected) return { patch: null, files: [], omitted: denied.size > 0, omittedPaths };
  if (selected?.status === '??') {
    const patch = await gitAsync(
      cwd,
      ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', '/dev/null', './' + onlyPath],
      true,
    );
    return { patch, files: [selected], omitted: denied.size > 0, omittedPaths };
  }
  const args = [
    'diff',
    'HEAD',
    ...(relative ? ['--relative=' + relative] : []),
    '--no-renames',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--submodule=short',
    '--',
    ...(selected ? selected.names.map((name) => ':(literal)' + prefix + name) : relative ? [':(literal)' + relative] : []),
    ...common,
    ...exact,
  ];
  // Large allow-lists never go on the command line. If exclusions alone are too large, use metadata only.
  const fits = process.platform !== 'win32' || args.reduce((sum, arg) => sum + 2 * arg.length + 3, 0) < 28000;
  const patch = visible.some((file) => file.status !== '??') ? (fits ? await gitAsync(root, args) : null) : '';
  return { patch, files: selected ? [selected] : visible, omitted: denied.size > 0, omittedPaths };
}

function pathSnapshot(head: string | null, status: string) {
  return {
    head: head?.trim() || null,
    paths: status
      .split('\0')
      .filter(Boolean)
      .map((line) => line.slice(3)),
  };
}

export async function workingPaths(cwd: string) {
  const [head, status] = await Promise.all([
    gitAsync(cwd, ['rev-parse', '--verify', 'HEAD']),
    gitAsync(cwd, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']),
  ]);
  return status === null ? null : pathSnapshot(head, status);
}

export function projectSnapshot(cwd: string): GitSnapshot | null {
  const status = git(cwd, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
  if (status === null) return null;
  return {
    head: git(cwd, ['rev-parse', '--verify', 'HEAD'])?.trim() || null,
    branch: git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])?.trim() || null,
    files: status
      .split('\0')
      .filter(Boolean)
      .map((entry) => ({ status: entry.slice(0, 2), path: entry.slice(3) })),
  };
}

function commitRange(previous: string | null, current: string | null) {
  if (!previous || !current || previous === current) return [];
  // Object IDs originate from Git snapshots. Reject invalid persisted IDs before invoking Git.
  if (![previous, current].every((id) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id))) return null;
  return ['diff', '--no-renames', '--name-only', '-z', previous, current, '--'];
}

export function committedPaths(cwd: string, previous: string | null, current: string | null) {
  const args = commitRange(previous, current);
  if (!args?.length) return args;
  const names = git(cwd, args);
  return names?.split('\0').filter(Boolean) ?? null;
}

export async function changedCommitPaths(cwd: string, previous: string | null, current: string | null) {
  const args = commitRange(previous, current);
  if (!args?.length) return args;
  const names = await gitAsync(cwd, args);
  return names?.split('\0').filter(Boolean) ?? null;
}

/**
 * Fingerprint of the working tree: HEAD, the diff against HEAD and the untracked files (size and time).
 * For activity detection, status is a fallback. Milestone approvals require a readable diff.
 */
export async function changeFingerprint(cwd: string, requireDiff = false, baseline?: TaskPlan['baseline']): Promise<string | null> {
  const status = await gitAsync(cwd, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
  if (status === null) return null;
  const [head, diff, root] = await Promise.all([
    gitAsync(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    gitAsync(cwd, ['diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--binary']),
    gitAsync(cwd, ['rev-parse', '--show-toplevel']),
  ]);
  if (baseline) baseline[cwd] = pathSnapshot(head, status);
  if (requireDiff && diff === null) return null;
  const hash = createHash('sha256')
    .update(head || '')
    .update('\0')
    .update(diff ?? status)
    .update('\0')
    .update(status);
  const base = root?.trim() || cwd;
  const untracked = status
    .split('\0')
    .filter((entry) => entry.startsWith('?? '))
    .map((entry) => entry.slice(3))
    .slice(0, 5000);
  await Promise.all(
    untracked.map((file) =>
      stat(path.join(base, file)).then(
        (info) => `${file}:${info.size}:${info.mtimeMs}`,
        () => `${file}:missing`,
      ),
    ),
  ).then((marks) => hash.update(marks.join('\n')));
  return hash.digest('hex');
}
