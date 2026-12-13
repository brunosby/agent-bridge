import os from 'node:os';
import path from 'node:path';
import { sensitiveNames } from '../workspace/git-context.ts';

const PROFILE = 'agent-bridge-read-only';

/**
 * Thread settings that make Windows enforce a read-only role. Commands that stay inside the sandbox run without
 * approval, so files that may hold credentials are closed to them as well: those reads used to ask first.
 */
export function readOnlySandboxConfig(
  platform = process.platform,
  home = os.homedir(),
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> | undefined {
  // Without a configured Windows sandbox, Codex asks before every command. Other systems already enforce `read-only`.
  if (platform !== 'win32') return undefined;
  const join = path.win32.join;
  const closed = [
    join(env.CODEX_HOME || join(home, '.codex'), 'auth.json'),
    join(home, '.claude', '.credentials.json'),
    join(home, '.local', 'share', 'opencode', 'auth.json'),
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.npmrc'),
    join(home, '.netrc'),
    join(home, '.git-credentials'),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'agent-bridge')] : []),
  ];
  return {
    features: { prefer_mxc: true },
    default_permissions: PROFILE,
    permissions: {
      [PROFILE]: {
        extends: ':read-only',
        filesystem: {
          glob_scan_max_depth: 8,
          ...Object.fromEntries(closed.map((file) => [file, 'deny'])),
          ':workspace_roots': Object.fromEntries(sensitiveNames.map((name) => ['**/' + name, 'deny'])),
        },
      },
    },
  };
}
