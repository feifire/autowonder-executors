import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TOKEN_ENV, modelArgs, record, text, type EngineAdapter } from '#executor/runner.js';

const deny = (action: string) => ({ action, resource: '*', effect: 'deny' });

export const adapter: EngineAdapter = {
  engine: 'opencode',
  defaultBin: 'opencode',
  serialPerStep: true,
  failOnReportedError: true,
  isSessionId: value => /^ses_[a-zA-Z0-9_-]{6,128}$/.test(value),
  async prepare(capsuleRoot, options) {
    // OpenCode binds resumed sessions to their original directory.
    const sessionDir = options.sessionDir ?? capsuleRoot;
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    const cwd = await realpath(sessionDir);
    const capsule = await realpath(capsuleRoot);
    await writeFile(join(cwd, 'opencode.json'), JSON.stringify({
      mcp: {
        servers: {
          autowonder: {
            type: 'remote',
            url: options.mcpUrl,
            oauth: false,
            protocol: 'legacy',
            headers: { Authorization: `Bearer {env:${TOKEN_ENV}}` },
          },
        },
      },
      ...(options.skills ? { skills: [options.skills.directory] } : {}),
      permissions: [
        deny('external_directory'),
        { action: 'external_directory', resource: capsule, effect: 'allow' },
        { action: 'external_directory', resource: `${capsule}/*`, effect: 'allow' },
        deny('question'),
        ...(!options.allowNetwork ? [deny('shell'), deny('webfetch'), deny('websearch')] : []),
      ],
    }), { mode: 0o600 });

    const args = ['run', '--standalone', '--format', 'json', ...modelArgs(options)];
    if (options.resumeSessionId) args.push('--session', options.resumeSessionId, '--fork');
    return { args, cwd, env: { PWD: cwd } };
  },
  update(event) {
    const id = event.sessionID;
    const part = record(event.part);
    if (event.type === 'text') {
      const summary = text(part?.text);
      // Some OpenCode releases exit after printing the response, before step_finish reaches stdout.
      return { id, summary, completed: Boolean(summary?.trim()) };
    }
    if (event.type === 'step_finish') return { id, completed: part?.reason === 'stop' };
    if (event.type === 'error') {
      const error = record(event.error);
      return { id, error: text(error?.message) ?? text(record(error?.data)?.message) ?? text(event.error) ?? 'OpenCode turn failed' };
    }
    return { id };
  },
};
