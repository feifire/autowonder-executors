import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { SkillCatalog } from './skills.js';

export type Engine = 'codex' | 'pi' | 'qwencode' | 'opencode';
export const TOKEN_ENV = 'AWCE_DISPATCH_MCP_TOKEN';
const PAUSED_RESULT = { success: false, paused: true, summary: 'paused by scheduler' };
const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export interface RunnerOptions {
  readonly adapter: EngineAdapter;
  readonly bin: string;
  readonly model?: string;
  readonly mcpUrl: string;
  readonly mcpToken: string;
  readonly allowNetwork: boolean;
  readonly sessionDir?: string;
  readonly skills?: SkillCatalog;
  readonly resumeSessionId?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onProgress: (summary: string) => void;
  readonly onSessionId?: (id: string) => void;
}

export interface RunnerResult {
  readonly success: boolean;
  readonly paused: boolean;
  readonly summary: string;
  readonly error?: string;
  readonly sessionId?: string;
}

export function isSessionId(value: unknown, adapter: EngineAdapter): value is string {
  return typeof value === 'string' && (adapter.isSessionId?.(value) ?? SESSION_ID.test(value));
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

interface EventUpdate {
  readonly id?: unknown;
  readonly summary?: string | undefined;
  readonly error?: string | undefined;
  readonly completed?: boolean;
}

export interface EngineAdapter {
  readonly engine: Engine;
  readonly defaultBin: string;
  readonly failOnReportedError?: boolean;
  readonly serialPerStep?: boolean;
  readonly isSessionId?: (value: string) => boolean;
  prepare(capsuleRoot: string, options: RunnerOptions): EngineCommand | Promise<EngineCommand>;
  update(event: Record<string, unknown>): EventUpdate;
}

interface EngineCommand {
  readonly args: string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cleanup?: () => Promise<void>;
}

export function modelArgs(options: RunnerOptions): string[] {
  return options.model ? ['--model', options.model] : [];
}

export async function runAgent(cwd: string, prompt: string, options: RunnerOptions): Promise<RunnerResult> {
  if (options.signal?.aborted) return PAUSED_RESULT;
  const command = await options.adapter.prepare(cwd, options);
  try {
    if (options.signal?.aborted) return PAUSED_RESULT;
    return await runEngineProcess(command.cwd ?? cwd, prompt, options, command);
  } finally {
    await command.cleanup?.();
  }
}

async function runEngineProcess(cwd: string, prompt: string, options: RunnerOptions, command: EngineCommand): Promise<RunnerResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...command.env, NO_COLOR: '1', [TOKEN_ENV]: options.mcpToken };
  delete env.AWCE_EXECUTOR_TOKEN;
  const scrub = (value: string) => options.mcpToken ? value.split(options.mcpToken).join('[redacted]') : value;
  options.onProgress(`agent started: ${options.adapter.engine}${options.resumeSessionId ? ' (resume)' : ''}`);

  return await new Promise<RunnerResult>((resolve) => {
    const group = process.platform !== 'win32';
    const child = spawn(options.bin, command.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: group });
    const decoder = new StringDecoder('utf8');
    let tail = '';
    let lineOverflow = false;
    let stderr = '';
    let summary = '';
    let reportedError: string | undefined;
    let spawnError: string | undefined;
    let sessionId: string | undefined;
    let completed = false;
    let timeout = false;
    let lastProgress = 0;
    let killTimer: NodeJS.Timeout | undefined;

    function consume(line: string): void {
      let event: Record<string, unknown> | undefined;
      try { event = record(JSON.parse(line)); } catch { return; }
      if (!event) return;
      const result = options.adapter.update(event);
      if (!sessionId && isSessionId(result.id, options.adapter)) {
        sessionId = result.id;
        options.onSessionId?.(sessionId);
      }
      if ('error' in result) reportedError = result.error;
      if (result.completed) completed = true;
      if (result.summary) {
        summary = scrub(result.summary).slice(0, 2_000);
        if (Date.now() - lastProgress >= 5_000) {
          lastProgress = Date.now();
          options.onProgress(`agent turn: ${summary.slice(0, 120).replace(/\s+/g, ' ')}`);
        }
      }
    }

    function kill(signal: NodeJS.Signals): void {
      try {
        if (group && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }

    function stop(): void {
      if (killTimer) return;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 5_000);
      killTimer.unref();
    }

    const timer = setTimeout(() => {
      timeout = true;
      stop();
    }, options.timeoutMs);
    options.signal?.addEventListener('abort', stop, { once: true });

    child.stdin.on('error', () => { /* Early exit is diagnosed through stderr and the exit status. */ });
    child.stdout.on('data', (chunk: Buffer) => {
      const lines = (tail + decoder.write(chunk)).split('\n');
      tail = lines.pop() ?? '';
      for (const line of lines) {
        if (!lineOverflow) consume(line);
        lineOverflow = false;
      }
      if (tail.length > 4 * 1024 * 1024) {
        lineOverflow = true;
        tail = '';
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4_000); });
    child.on('error', error => { spawnError = `agent spawn failed: ${error.message}`; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', stop);
      if (!lineOverflow) consume(tail + decoder.end());
      const session = sessionId ? { sessionId } : {};
      if (options.signal?.aborted) {
        resolve({ ...PAUSED_RESULT, ...session });
        return;
      }
      const error = timeout ? 'agent execution timed out'
        : spawnError ?? (code === 0 && completed
          ? (options.adapter.failOnReportedError ? reportedError : undefined)
          : reportedError ?? (stderr.trim() || `agent exited ${signal ?? code} without a successful turn`));
      resolve({
        success: !error,
        paused: false,
        summary: summary || (error ? 'agent execution failed' : 'agent completed'),
        ...(error ? { error: scrub(error).slice(0, 500) } : {}),
        ...session,
      });
    });
    child.stdin.end(prompt);
  });
}
