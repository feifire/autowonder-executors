import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { Engine, EngineAdapter } from './runner.js';

export interface ExecutorConfig {
  readonly engine: Engine;
  readonly wsUrl: string;
  readonly executorId: string;
  readonly executorToken: string;
  readonly agentBin: string;
  readonly agentModel?: string;
  readonly workspaceRoot: string;
  readonly maxConcurrent: number;
  readonly timeoutMs: number;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export function loadConfig(adapter: EngineAdapter, env: NodeJS.ProcessEnv = process.env): ExecutorConfig {
  const { engine, defaultBin } = adapter;
  const optional = (key: string) => env[key]?.trim() || undefined;
  const required = (key: string) => {
    const value = optional(key);
    if (!value) throw new Error(`Missing required environment variable: ${key}`);
    return value;
  };
  const ws = new URL(required('AWCE_WS_URL'));
  if (!['ws:', 'wss:'].includes(ws.protocol) || ws.username || ws.password || ws.search || ws.hash) {
    throw new Error('AWCE_WS_URL must be a WebSocket endpoint without credentials or query parameters');
  }
  ws.pathname = ws.pathname.replace(/\/+$/, '');
  if (!ws.pathname.endsWith('/ws/executor')) throw new Error('AWCE_WS_URL must end with /ws/executor');
  const executorId = required('AWCE_EXECUTOR_ID');
  if (!/^\d+$/.test(executorId)) throw new Error('AWCE_EXECUTOR_ID must be a numeric platform executor ID');
  const maxConcurrent = Number(optional('AWCE_MAX_CONCURRENT') ?? '1');
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 50) {
    throw new Error('AWCE_MAX_CONCURRENT must be an integer between 1 and 50');
  }
  const timeoutMs = Number(optional('AWCE_AGENT_TIMEOUT_MS') ?? '1800000');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('AWCE_AGENT_TIMEOUT_MS must be a positive integer no greater than 2147483647');
  }
  const model = optional('AWCE_AGENT_MODEL');
  const level = optional('AWCE_LOG_LEVEL');
  const agentBin = optional('AWCE_AGENT_BIN') ?? defaultBin;
  return {
    engine, wsUrl: ws.href, executorId, executorToken: required('AWCE_EXECUTOR_TOKEN'),
    agentBin: agentBin.includes('/') ? resolve(agentBin) : agentBin,
    ...(model ? { agentModel: model } : {}),
    workspaceRoot: resolve(optional('AWCE_WORKSPACE_ROOT') ?? resolve(homedir(), '.autowonder-executors', engine, executorId)),
    maxConcurrent, timeoutMs,
    logLevel: level === 'debug' || level === 'warn' || level === 'error' ? level : 'info',
  };
}

export function authenticatedWsUrl(config: ExecutorConfig): string {
  const url = new URL(config.wsUrl);
  url.searchParams.set('executorId', config.executorId);
  url.searchParams.set('token', config.executorToken);
  return url.href;
}

export function httpBase(config: ExecutorConfig): string {
  return config.wsUrl.replace(/^ws/, 'http').replace(/\/ws\/executor$/, '');
}
