// The tools brain's MCP server offers, so a harness that can't allow-list
// (OpenCode: a "brain_*": false can't be re-enabled per tool) gets every tool
// that isn't one of brain's read lookups switched off by name. Read once per
// process; a server that doesn't answer means no brain for that run.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expandHome } from '../config/paths.ts';
import { sanitizedEnv } from '../runners/env.ts';

/** brain's read-only lookups: the only ones any orca agent may use. */
export const BRAIN_READ_TOOLS = ['search', 'get', 'related', 'recent', 'projects'];

export interface BrainServer {
  command: string;
  args: string[];
}

const cache = new Map<string, Promise<string[] | null>>();

/** Every tool name the server lists, or null when it can't be read. */
export function brainToolNames(server: BrainServer, timeoutMs = 30_000): Promise<string[] | null> {
  const key = JSON.stringify(server);
  if (!cache.has(key)) {
    const read = (async () => {
      const client = new Client({ name: 'orca', version: '0.1.0' });
      const env = Object.fromEntries(Object.entries(sanitizedEnv()).filter((e): e is [string, string] => typeof e[1] === 'string'));
      const transport = new StdioClientTransport({ command: server.command, args: server.args.map(expandHome), env, stderr: 'ignore' });
      let timer: NodeJS.Timeout | undefined;
      try {
        const listed = await Promise.race([
          client.connect(transport).then(() => client.listTools()),
          new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), timeoutMs))),
        ]);
        return listed.tools.map((t) => t.name);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        await client.close().catch(() => undefined);
      }
    })();
    cache.set(key, read);
    void read.then((r) => r ?? cache.delete(key)); // a failure is retried next time
  }
  return cache.get(key)!;
}
