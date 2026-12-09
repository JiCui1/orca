// Builds the environment for agent and verification processes.
// Secrets in orca's own environment are not passed through; the harnesses
// use their own stored logins (opencode auth, claude keychain).

const SECRET_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)/i;

/** Variables always kept even if they look secret-ish. */
const KEEP = new Set(['SSH_AUTH_SOCK']);

export function sanitizedEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (SECRET_RE.test(k) && !KEEP.has(k)) continue;
    if (k.startsWith('ORCA_')) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Environment for anything running in a task worktree: sanitized base plus
 * the project's verification env (e.g. DB_DATABASE pointing at the test DB),
 * so tests started by the agent or by orca hit the confirmed test database.
 */
export function workspaceEnv(projectEnv: Record<string, string>, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...sanitizedEnv(), ...projectEnv, ...extra, ORCA: '1' };
}
