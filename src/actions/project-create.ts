// `orca project create` / `orca_create_project`: set up a brand-new project
// in one of the folders the human listed in settings (projects.roots):
// make the folder, then either clone the remote (when it already has
// branches) or `git init -b main` + `git remote add origin <url>` + one
// empty "Initial commit" (tasks need a base commit). Then register it like
// `orca project add` (tests in manual mode). Nothing is ever pushed.
//
// Names and URLs can come from the chat agent, so they are validated
// strictly; the folder must not exist yet, and a failed setup removes only
// the folder this call created.

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ProjectConfig } from '../config/project-config.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { git, gitNetwork } from '../workspace/git.ts';
import { addProjectFromChat, type ChatProjectOptions } from './project-scan.ts';

const FOLDER_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

/**
 * Git remote URLs orca accepts: https://, ssh:// and scp-like git@host:path.
 * No local paths, file://, ext:: or other transports, nothing starting with "-".
 */
export function validRemoteUrl(url: string): boolean {
  if (/\s/.test(url) || url.startsWith('-') || url.includes('::')) return false;
  if (/^git@[a-z0-9.-]+:[\w./~-]+$/i.test(url)) return !url.includes('..');
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'ssh:') && Boolean(u.hostname) && u.pathname.length > 1;
  } catch {
    return false;
  }
}

/** The configured root `where` names: its folder name (work) or its full path. */
export function resolveRoot(roots: readonly string[], where: string): string {
  if (!roots.length) throw new Error('no folders allowed for new projects: add projects.roots to ~/.orca/settings.yaml (e.g. roots: [~/Code])');
  const want = where.trim();
  const hit = roots.find((r) => resolve(r) === resolve(want) || basename(r).toLowerCase() === want.toLowerCase());
  if (!hit) throw new Error(`"${where}" is not one of the folders for new projects: ${roots.map((r) => basename(r)).join(', ')} (projects.roots in ~/.orca/settings.yaml)`);
  return resolve(hit);
}

export interface CreateProjectOptions extends ChatProjectOptions {
  /** One of settings.projects.roots, by folder name or path. */
  in: string;
  /** Folder name; also the project name unless `name` is given. */
  folder: string;
  remote?: string;
}

export interface CreatedProject {
  cfg: ProjectConfig;
  configPath: string;
  verify: string[];
  path: string;
  how: 'cloned' | 'initialized';
  /** What the human still has to do. */
  next: string[];
}

export function createProject(ctx: OrcaContext, opts: CreateProjectOptions): CreatedProject {
  const root = resolveRoot(ctx.settings.projects.roots, opts.in);
  if (!FOLDER_NAME.test(opts.folder)) throw new Error(`invalid folder name "${opts.folder}": letters, digits, . _ - only`);
  if (opts.remote !== undefined && !validRemoteUrl(opts.remote)) throw new Error(`not a git remote URL orca accepts: ${opts.remote} (use https://…, ssh://… or git@host:owner/repo.git)`);
  if (!existsSync(root)) throw new Error(`${root} does not exist`);
  const path = join(root, opts.folder);
  if (existsSync(path)) throw new Error(`${path} already exists (to register an existing repository, add it instead)`);

  // A remote with branches is cloned; an empty (new) one gets a fresh repo.
  const remoteHasBranches = opts.remote ? gitNetwork(root, ['ls-remote', '--heads', '--', opts.remote]) !== '' : false;
  const next: string[] = [];
  let added: ReturnType<typeof addProjectFromChat>;
  try {
    if (remoteHasBranches && opts.remote) {
      gitNetwork(root, ['clone', '--', opts.remote, path], 10 * 60_000);
    } else {
      mkdirSync(path);
      git(path, ['init', '-q', '-b', 'main']);
      if (opts.remote) git(path, ['remote', 'add', 'origin', opts.remote]);
      git(path, ['commit', '-q', '--allow-empty', '-m', 'Initial commit']);
      next.push(opts.remote ? `push main to the remote yourself when ready: git -C ${path} push -u origin main` : `no remote yet: git -C ${path} remote add origin <url>`);
    }
    // Registering checks the name and aliases; if it refuses, nothing is left behind.
    added = addProjectFromChat(ctx, path, { ...opts, name: opts.name ?? opts.folder.toLowerCase() });
  } catch (err) {
    rmSync(path, { recursive: true, force: true }); // only the folder this call created
    throw err;
  }
  next.push(`tests are manual: per task, orca verify T<id> or orca skip-verify T<id>; review ${added.configPath}`);
  return { ...added, path, how: remoteHasBranches ? 'cloned' : 'initialized', next };
}
