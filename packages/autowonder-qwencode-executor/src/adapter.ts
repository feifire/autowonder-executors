import { mkdir, mkdtemp, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { modelArgs, record, text, type EngineAdapter } from '#executor/runner.js';

function skillLink(path: string): Promise<string | undefined> {
  return readlink(path).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'EINVAL') return undefined;
    throw error;
  });
}

async function mountSkills(cwd: string, directory?: string): Promise<(() => Promise<void>) | undefined> {
  const project = join(cwd, '.qwen');
  const mount = join(project, 'skills');
  const previous = await skillLink(mount);
  const workitemDir = resolve(cwd, '../..');
  if (previous && /^\d+[\\/]attempt-[^\\/]+[\\/]dispatch-skills$/.test(relative(workitemDir, previous))) {
    // A stopped executor can leave its link in the stable session directory.
    await unlink(mount);
  }
  if (!directory) return undefined;
  await mkdir(project, { recursive: true });
  // Never replace a user-provided directory or a link outside this work item.
  await symlink(directory, mount, 'dir');
  return async () => { if (await skillLink(mount) === directory) await unlink(mount); };
}

export const adapter: EngineAdapter = {
  engine: 'qwencode',
  defaultBin: 'qwen',
  serialPerStep: true,
  failOnReportedError: true,
  async prepare(capsuleRoot, options) {
    // Qwen Code searches for --resume in the current project's session store.
    const cwd = options.sessionDir ?? capsuleRoot;
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    // Qwen Code loads --mcp-config as literal JSON, without expanding environment variables.
    const configDir = await mkdtemp(join(tmpdir(), 'autowonder-qwen-mcp-'));
    let unmount: (() => Promise<void>) | undefined;
    const cleanup = async () => {
      try { await unmount?.(); } finally { await rm(configDir, { recursive: true, force: true }); }
    };
    const config = join(configDir, 'mcp.json');
    try {
      await writeFile(config, JSON.stringify({
        mcpServers: {
          autowonder: {
            httpUrl: options.mcpUrl,
            headers: { Authorization: `Bearer ${options.mcpToken}` },
            trust: true,
          },
        },
      }), { mode: 0o600 });
      unmount = await mountSkills(cwd, options.skills?.directory);
    } catch (error) {
      await cleanup();
      throw error;
    }
    const args = [
      '--output-format', 'stream-json', '--approval-mode', 'auto-edit',
      '--mcp-config', config, '--allowed-mcp-server-names', 'autowonder',
      '--include-directories', capsuleRoot,
      ...modelArgs(options),
    ];
    if (!options.allowNetwork) args.push('--exclude-tools', 'run_shell_command', 'web_fetch', 'web_search');
    else args.push('--allowed-tools', 'run_shell_command');
    if (options.resumeSessionId) args.push('--resume', options.resumeSessionId);
    return { args, cwd, cleanup, env: { QWEN_CODE_LEGACY_MCP_BLOCKING: '1' } };
  },
  update(event) {
    const id = event.session_id;
    if (event.type === 'result') {
      const summary = text(event.result);
      if (event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success')) {
        const error = text(event.error) ?? text(record(event.error)?.message) ?? summary ?? 'Qwen Code turn failed';
        return { id, error };
      }
      return { id, summary, completed: true };
    }
    if (event.type === 'assistant') {
      const content = record(event.message)?.content;
      if (Array.isArray(content)) {
        const summary = content.map(record).filter(part => part?.type === 'text').map(part => text(part?.text)).join('\n');
        return { id, summary: text(summary) };
      }
    }
    return { id };
  },
};
