import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TOKEN_ENV, modelArgs, record, text, type EngineAdapter } from '#executor/runner.js';

export const adapter: EngineAdapter = {
  engine: 'pi',
  defaultBin: 'pi',
  async prepare(cwd, options) {
    const model = modelArgs(options);
    const configDir = join(cwd, '.pi');
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await writeFile(join(configDir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        autowonder: {
          url: options.mcpUrl,
          headers: { Authorization: 'Bearer ${' + TOKEN_ENV + '}' },
          // Load matching tool schemas on demand to keep large catalogs out of the initial request.
          exposure: 'deferred',
        },
      },
    }), { mode: 0o600 });
    const sessionDir = options.sessionDir ?? join(cwd, '.pi', 'sessions');
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    const args = [
      '--print', '--mode', 'json', '--approve', '--no-extensions',
      '-e', 'builtin:mcp', '-e', 'builtin:tool-search', '--tools', '+tool_search',
      '--session-dir', sessionDir, ...model,
    ];
    const skills = options.skills;
    if (skills) {
      for (const name of skills.names) args.push('--skill', join(skills.directory, name, 'SKILL.md'));
    }
    if (!options.allowNetwork) args.push('--exclude-tools', 'bash');
    if (options.resumeSessionId) args.push('--fork', options.resumeSessionId);
    return { args };
  },
  update(event) {
    if (event.type === 'session') return { id: event.id };
    if (event.type === 'agent_end' && event.willRetry !== true) return { completed: true };
    if (event.type === 'agent_settled' && event.aborted === true) return { error: 'Pi run aborted' };
    if (event.type !== 'message_end') return {};
    const message = record(event.message);
    if (message?.role !== 'assistant') return {};
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      return { error: text(message.errorMessage) ?? `Pi stopped: ${message.stopReason}` };
    }
    const parts = Array.isArray(message.content) ? message.content : [];
    const summary = parts.map(record).filter(part => part?.type === 'text').map(part => text(part?.text)).join('\n');
    // A successful assistant response supersedes a transient provider error.
    return { summary: text(summary), error: undefined };
  },
  failOnReportedError: true,
};
