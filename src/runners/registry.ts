// Maps agent types to runner implementations. Register new harnesses here.

import type { AgentType } from '../domain/types.ts';
import type { AgentRunner } from './agent-runner.ts';
import { ClaudeRunner } from './claude.ts';
import { FakeRunner } from './fake.ts';
import { OpenCodeRunner } from './opencode.ts';

export function getRunner(type: AgentType): AgentRunner {
  switch (type) {
    case 'opencode':
      return new OpenCodeRunner();
    case 'fake':
      return new FakeRunner();
    case 'claude':
      return new ClaudeRunner();
  }
}
