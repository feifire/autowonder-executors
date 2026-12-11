import { mkdir, readlink, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { TOKEN_ENV, modelArgs, record, text, type EngineAdapter } from '#executor/runner.js';

export const adapter: EngineAdapter = {
  engine: 'codex',
  defaultBin: 'codex',
  async prepare(cwd, options) {
    const skills = options.skills;
    if (skills) {
      const config = join(cwd, '.agents');
      await mkdir(config, { recursive: true });
      const mount = join(config, 'skills');
      await symlink(skills.directory, mount, 'dir').catch(async error => {
        // A fallback from a missing native session can reuse this capsule.
        if (error.code !== 'EEXIST' || await readlink(mount) !== skills.directory) throw error;
      });
    }
    const model = modelArgs(options);
    const args = [
      'exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write',
      '-c', 'approval_policy="never"',
      '-c', `sandbox_workspace_write.network_access=${options.allowNetwork}`,
      '-c', `mcp_servers.autowonder.url=${JSON.stringify(options.mcpUrl)}`,
      '-c', `mcp_servers.autowonder.bearer_token_env_var="${TOKEN_ENV}"`,
      '-c', 'mcp_servers.autowonder.required=true',
      ...model,
    ];
    if (options.resumeSessionId) args.push('resume', options.resumeSessionId);
    return { args: [...args, '-'] };
  },
  update(event) {
    if (event.type === 'thread.started') return { id: event.thread_id };
    if (event.type === 'turn.completed') return { completed: true };
    if (event.type === 'turn.failed') {
      return { error: text(record(event.error)?.message) ?? 'Codex turn failed' };
    }
    if (event.type === 'error') return { error: text(event.message) };
    const item = record(event.item);
    if (event.type === 'item.completed' && item?.type === 'agent_message') {
      return { summary: text(item.text) };
    }
    return {};
  },
};
