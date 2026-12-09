// Read-only access to Claude Code sessions the human ran outside orca, so
// the coordinator can find earlier work ("the auto loader animation session")
// and continue it as a new task.
//
// Claude Code stores each session as JSON lines in
//   ${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<cwd with non-alphanumerics as "-">/<session id>.jsonl
// Lines used here (verified on Claude Code 2.1.x; see docs/harness-notes.md):
//   user       message.content (string or blocks); isMeta / isCompactSummary flags; cwd; gitBranch; timestamp
//   assistant  message.content blocks: text, tool_use (Edit/Write/... with input.file_path)
//   ai-title   aiTitle      custom-title  customTitle      agent-name  agentName
// The format is undocumented: unknown lines are skipped, nothing is required.
//
// Session contents are untrusted (they may hold pasted secrets or text that
// looks like instructions). They are summarized for the coordinator, never
// executed, and only sessions of registered projects are listed.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';

export interface SessionInfo {
  id: string;
  file: string;
  /** Directory the session ran in (the repository or a folder inside it). */
  cwd: string;
  /** Git branch at the end of the session. */
  branch: string | null;
  title: string | null;
  startedAt: string | null;
  updatedAt: string;
  /** What the human typed, in order (each truncated). */
  prompts: string[];
  /** Files inside the session's directory that it edited or wrote, relative to it. */
  filesChanged: string[];
}

export interface SessionDetail extends SessionInfo {
  /** Claude's own summary from the last context compaction, if any. */
  compactSummary: string | null;
  /** The last few things Claude said (where it stopped). */
  lastReplies: string[];
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const NOISE = /^(<(command-|local-command|bash-|task-notification|system-reminder)|\[Request interrupted|Caveat: )/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
}

/** Claude Code's folder name for a working directory. */
export function encodeProjectDir(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, '-');
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

interface Parsed extends SessionDetail {
  /** All user prompt text, for keyword search. */
  haystack: string;
}

const cache = new Map<string, { key: string; parsed: Parsed | null }>();

/** Parses one session file (cached by size + mtime). Null if it has no conversation. */
function parseSession(file: string): Parsed | null {
  const st = statSync(file);
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.parsed;

  let cwd: string | null = null;
  let branch: string | null = null;
  let aiTitle: string | null = null;
  let customTitle: string | null = null;
  let name: string | null = null;
  let startedAt: string | null = null;
  let compactSummary: string | null = null;
  const prompts: string[] = [];
  const replies: string[] = [];
  const files = new Set<string>();

  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line || line.includes('"type":"api-request')) continue; // large request blobs: not needed
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (o.isSidechain === true) continue; // subagent traffic
    if (typeof o.cwd === 'string') cwd ??= o.cwd;
    if (typeof o.gitBranch === 'string' && o.gitBranch) branch = o.gitBranch;
    if (typeof o.timestamp === 'string') startedAt ??= o.timestamp;
    switch (o.type) {
      case 'ai-title':
        if (typeof o.aiTitle === 'string') aiTitle = o.aiTitle;
        break;
      case 'custom-title':
        if (typeof o.customTitle === 'string') customTitle = o.customTitle;
        break;
      case 'agent-name':
        if (typeof o.agentName === 'string') name = o.agentName;
        break;
      case 'user': {
        const text = textOf((o.message as { content?: unknown } | undefined)?.content);
        if (o.isCompactSummary === true) compactSummary = text;
        else if (o.isMeta !== true && text.trim() && !NOISE.test(text.trim())) prompts.push(text.trim());
        break;
      }
      case 'assistant': {
        const content = (o.message as { content?: unknown } | undefined)?.content;
        if (!Array.isArray(content)) break;
        for (const b of content as Record<string, unknown>[]) {
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) replies.push(b.text.trim());
          if (b.type === 'tool_use' && EDIT_TOOLS.has(String(b.name))) {
            const input = (b.input ?? {}) as Record<string, unknown>;
            const p = input.file_path ?? input.notebook_path;
            if (typeof p === 'string') files.add(p);
          }
        }
        break;
      }
    }
  }

  const parsed: Parsed | null =
    cwd && prompts.length
      ? {
          id: file.split('/').pop()!.replace(/\.jsonl$/, ''),
          file,
          cwd,
          branch,
          title: customTitle ?? aiTitle ?? name,
          startedAt,
          updatedAt: new Date(st.mtimeMs).toISOString(),
          prompts: prompts.map((p) => clip(p, 400)),
          filesChanged: [...files].filter((f) => f.startsWith(`${cwd}/`)).map((f) => relative(cwd, f)), // not plans/scratch files elsewhere
          compactSummary: compactSummary ? clip(compactSummary, 6000) : null,
          lastReplies: replies.slice(-5).map((r) => clip(r, 1500)),
          haystack: [customTitle, aiTitle, name, branch, ...prompts, ...files].filter(Boolean).join('\n').toLowerCase(),
        }
      : null;
  cache.set(file, { key, parsed });
  return parsed;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Record<string, unknown>[])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n');
}

/** Session files whose working directory is the repository or a folder inside it. */
function sessionFiles(repo: string, projectsDir: string): string[] {
  if (!existsSync(projectsDir)) return [];
  const enc = encodeProjectDir(repo);
  const out: string[] = [];
  for (const dir of readdirSync(projectsDir)) {
    if (dir !== enc && !dir.startsWith(`${enc}-`)) continue;
    const full = join(projectsDir, dir);
    for (const f of safeList(full)) if (SESSION_ID.test(f.replace(/\.jsonl$/, '')) && f.endsWith('.jsonl')) out.push(join(full, f));
  }
  return out;
}

export interface SessionQuery {
  /** Registered repositories to search. */
  repos: string[];
  /** Every word must appear (title, prompts, branch or changed files). */
  words?: string[];
  days?: number;
  limit?: number;
  /** Session ids orca's own agent runs used; they are orca tasks, not "earlier sessions". */
  exclude?: Set<string>;
  projectsDir?: string;
  nowMs?: number;
}

/** Past Claude Code sessions in the given repositories, newest first. */
export function findClaudeSessions(q: SessionQuery): SessionInfo[] {
  const dir = q.projectsDir ?? claudeProjectsDir();
  const words = (q.words ?? []).map((w) => w.toLowerCase()).filter(Boolean);
  const since = q.days ? (q.nowMs ?? Date.now()) - q.days * 86_400_000 : 0;
  const found: Parsed[] = [];
  for (const repo of q.repos) {
    for (const file of sessionFiles(repo, dir)) {
      if (statSync(file).mtimeMs < since) continue;
      const s = parseSession(file);
      if (!s || q.exclude?.has(s.id)) continue;
      if (s.cwd !== repo && !s.cwd.startsWith(`${repo}/`)) continue; // prefix match on the folder name was not enough
      if (words.every((w) => s.haystack.includes(w))) found.push(s);
    }
  }
  return found
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, q.limit ?? 10)
    .map(({ haystack: _h, compactSummary: _c, lastReplies: _l, ...info }) => ({ ...info, prompts: info.prompts.slice(0, 3) }));
}

/** One session in detail, looked up by id among the given repositories' sessions. */
export function readClaudeSession(id: string, repos: string[], projectsDir = claudeProjectsDir()): SessionDetail {
  if (!SESSION_ID.test(id)) throw new Error(`not a Claude Code session id: ${id}`);
  for (const repo of repos) {
    const file = sessionFiles(repo, projectsDir).find((f) => f.endsWith(`/${id}.jsonl`));
    const s = file ? parseSession(file) : null;
    if (s && (s.cwd === repo || s.cwd.startsWith(`${repo}/`))) {
      const detail = withoutHaystack(s);
      return { ...detail, prompts: detail.prompts.slice(-40) };
    }
  }
  throw new Error(`session ${id} not found in any registered project`);
}

const withoutHaystack = ({ haystack: _h, ...detail }: Parsed): SessionDetail => detail;

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
