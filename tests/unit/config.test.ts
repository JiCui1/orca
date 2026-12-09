import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadProjectConfig } from '../../src/config/project-config.ts';
import { defaultSettings } from '../../src/config/settings.ts';

describe('config', () => {
  it('examples/project.yaml is a valid project config', () => {
    const cfg = loadProjectConfig(join(import.meta.dirname, '..', '..', 'examples', 'project.yaml'));
    expect(cfg.name).toBe('my-app');
    expect(cfg.verification.commands).toHaveLength(2);
    expect(cfg.repository.startsWith('/')).toBe(true); // ~ expanded
  });

  it('defaults are conservative', () => {
    const s = defaultSettings();
    expect(s.scheduler.max_concurrent_agents).toBe(1);
    expect(s.scheduler.max_repair_attempts).toBe(2);
    expect(s.scheduler.agent_timeout_minutes).toBe(30);
  });
});
