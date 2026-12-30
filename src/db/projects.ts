// Project rows. The project's settings live in its YAML file; the row only
// links the name to that file and stores the human's test-setup confirmation.

import type { ProjectRow } from '../domain/types.ts';
import { camelRow, type Db, now } from './database.ts';

export function insertProject(db: Db, name: string, configPath: string): ProjectRow {
  const r = db
    .prepare('INSERT INTO projects (name, config_path, created_at) VALUES (?, ?, ?) RETURNING *')
    .get(name, configPath, now());
  return camelRow<ProjectRow>(r);
}

export function getProjectByName(db: Db, name: string): ProjectRow | undefined {
  const r = db.prepare('SELECT * FROM projects WHERE name = ? AND removed_at IS NULL').get(name);
  return r ? camelRow<ProjectRow>(r) : undefined;
}

/** A removed (archived) project with this name, so adding it again brings its history back. */
export function getRemovedProjectByName(db: Db, name: string): ProjectRow | undefined {
  const r = db.prepare('SELECT * FROM projects WHERE name = ? AND removed_at IS NOT NULL').get(name);
  return r ? camelRow<ProjectRow>(r) : undefined;
}

/** Hides a project that has task history; its config moved to configPath (the archive). */
export function archiveProject(db: Db, id: number, configPath: string): void {
  db.prepare('UPDATE projects SET removed_at = ?, config_path = ?, verify_confirmed_fingerprint = NULL, verify_confirmed_at = NULL, verify_confirmed_by = NULL WHERE id = ?').run(now(), configPath, id);
}

/** Brings an archived project back with its new config. */
export function restoreProject(db: Db, id: number, configPath: string): ProjectRow {
  return camelRow<ProjectRow>(db.prepare('UPDATE projects SET removed_at = NULL, config_path = ? WHERE id = ? RETURNING *').get(configPath, id));
}

/** Deletes a project that never had a task, with its approved-command rules, lessons and preview. */
export function deleteProject(db: Db, id: number): void {
  db.exec('BEGIN');
  try {
    for (const table of ['project_command_rules', 'lessons', 'previews']) db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function getProject(db: Db, id: number): ProjectRow {
  const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!r) throw new Error(`project ${id} not found`);
  return camelRow<ProjectRow>(r);
}

export function listProjects(db: Db): ProjectRow[] {
  return db.prepare('SELECT * FROM projects WHERE removed_at IS NULL ORDER BY name').all().map((r) => camelRow<ProjectRow>(r));
}

export function setVerifyConfirmation(db: Db, projectId: number, fingerprint: string | null, by: 'you' | 'orca' = 'you'): void {
  db.prepare('UPDATE projects SET verify_confirmed_fingerprint = ?, verify_confirmed_at = ?, verify_confirmed_by = ? WHERE id = ?').run(
    fingerprint,
    fingerprint ? now() : null,
    fingerprint ? by : null,
    projectId,
  );
}

export function addCommandRule(db: Db, projectId: number, pattern: string): void {
  db.prepare('INSERT OR IGNORE INTO project_command_rules (project_id, pattern, created_at) VALUES (?, ?, ?)').run(
    projectId,
    pattern,
    now(),
  );
}

export function listCommandRules(db: Db, projectId: number): string[] {
  const rows = db.prepare('SELECT pattern FROM project_command_rules WHERE project_id = ? ORDER BY id').all(projectId);
  return rows.map((r) => (r as { pattern: string }).pattern);
}
