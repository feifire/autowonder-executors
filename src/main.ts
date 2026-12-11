import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { uploadArtifacts } from './artifacts.js';
import { buildCapsule } from './capsule.js';
import { downloadCheckpoint, uploadCheckpoint, type RecoveryState } from './checkpoint.js';
import { authenticatedWsUrl, httpBase, loadConfig, type ExecutorConfig } from './config.js';
import type { ServerFrame, TaskDispatchFrame, TaskHandoffFrame, TaskPausedFrame, TaskResultFrame } from './frames.js';
import { buildPrompt } from './prompt.js';
import { isSessionId, runAgent, type EngineAdapter } from './runner.js';
import { prepareSkills } from './skills.js';
import { WsClient } from './ws.js';

const VERSION = '0.1.0';
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
type Log = (level: keyof typeof LEVELS, message: string) => void;
type TerminalFrame = TaskResultFrame | TaskPausedFrame;
interface PendingResult {
  readonly frame: TerminalFrame;
  readonly handoff?: TaskHandoffFrame;
}

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function handoffFor(frame: TaskDispatchFrame, artifactsDir: string): Promise<TaskHandoffFrame | undefined> {
  try {
    const proposal = JSON.parse(await readFile(join(artifactsDir, 'handoff-proposal.json'), 'utf8'));
    if (typeof proposal?.nextOwner !== 'string' || !proposal.nextOwner.trim()) return undefined;
    return {
      type: 'TASK_HANDOFF', dispatchId: frame.dispatchId, workitemId: frame.workitemId,
      to: proposal.nextOwner, toType: proposal.toType === 'HUMAN' ? 'HUMAN' : 'AGENT',
      nextRole: typeof proposal.nextRole === 'string' ? proposal.nextRole : proposal.nextOwner,
      reason: typeof proposal.summary === 'string' ? proposal.summary : '',
    };
  } catch {
    return undefined;
  }
}

async function runDispatch(
  adapter: EngineAdapter,
  config: ExecutorConfig,
  frame: TaskDispatchFrame,
  signal: AbortSignal,
  progress: (message: string) => void,
  log: Log,
): Promise<PendingResult> {
  const base = httpBase(config);
  const mcpToken = frame.dispatchMcpToken;
  const scrub = (value: string) => [mcpToken, config.executorToken].reduce(
    (message, token) => token ? message.split(token).join('[redacted]') : message, value);
  let checkpointSeq = 0;
  let sessionId: string | undefined;
  const checkpoint = (state: RecoveryState, resultId?: string) => uploadCheckpoint(frame, base, config.executorToken, {
    seq: ++checkpointSeq,
    provider: config.engine,
    providerSessionId: sessionId ?? `dispatch-${frame.dispatchId}-attempt-${frame.attempt}`,
    runtimeId: 'autowonder-executors',
    activeStepId: String(frame.sdlcStepId),
    state,
    ...(resultId ? { purpose: 'COMPLETION' as const, resultId } : {}),
  });

  const capsule = await buildCapsule(frame, config.workspaceRoot, progress, base, config.executorToken);
  const mcpUrl = `${base}/api/mcp`;
  const skills = await prepareSkills({
    capsule: capsule.root, packageDir: capsule.packageDir, mcpUrl, mcpToken, onProgress: progress,
  });
  let prompt = await buildPrompt(capsule);
  if (skills) {
    const entries = skills.names.map(name => adapter.engine === 'pi'
      ? `- ${name} — use the read tool on ${join(skills.directory, name, 'SKILL.md')}`
      : `- ${name}`);
    prompt += `\n\n## Assigned AutoWonder skills\nUse the CLI's skill discovery to load the applicable assigned skill before proceeding. Resolve any relative references from the directory containing its SKILL.md.\n${entries.join('\n')}`;
  }
  prompt += `\n\n## Dispatch policy\nAttempt: ${frame.attempt}\nGit commit: ${frame.allowCommit ? 'allowed' : 'prohibited'}\nGit push: ${frame.allowPush ? 'allowed' : 'prohibited'}\nNetwork access from shell commands: ${frame.allowNetwork ? 'allowed' : 'prohibited'}\n`;
  if (frame.resumeCheckpointUrl) {
    try {
      const previous = await downloadCheckpoint(new URL(frame.resumeCheckpointUrl, base + '/').href, frame.resumeCheckpointSha256);
      prompt += `\n## Previous attempt checkpoint\n${previous.toString('utf8').slice(0, 4_000)}`;
    } catch (error) {
      log('warn', `[d${frame.dispatchId}] resume checkpoint unavailable: ${scrub(diagnostic(error))}`);
    }
  }
  const resumeId = frame.resumeProvider === config.engine && isSessionId(frame.resumeSessionId, adapter)
    ? frame.resumeSessionId : undefined;
  sessionId = resumeId;
  await checkpoint({ phase: 'context-ready', attempt: frame.attempt });

  let sessionCheckpoint: Promise<unknown> | undefined;
  const run = (resumeSessionId?: string) => runAgent(capsule.root, prompt, {
    adapter, bin: config.agentBin,
    ...(config.agentModel ? { model: config.agentModel } : {}),
    mcpUrl, mcpToken, allowNetwork: frame.allowNetwork === true,
    sessionDir: capsule.sessionDir,
    ...(skills ? { skills } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    timeoutMs: config.timeoutMs, signal, onProgress: progress,
    onSessionId: (id) => {
      sessionId = id;
      sessionCheckpoint = checkpoint({ phase: 'agent-started', attempt: frame.attempt }).catch(error => {
        log('warn', `[d${frame.dispatchId}] session checkpoint failed: ${scrub(diagnostic(error))}`);
      });
    },
  });

  const pausedResult = async (summary: string): Promise<PendingResult> => {
    const receipt = await checkpoint({ phase: 'paused', attempt: frame.attempt, summary: summary.slice(0, 400) });
    return { frame: { type: 'TASK_PAUSED', dispatchId: frame.dispatchId,
      checkpointSeq: receipt.checkpointSeq, checkpointSha256: receipt.sha256 } };
  };
  let result = await run(resumeId);
  await sessionCheckpoint;
  if (resumeId && !result.success && !result.paused && !result.sessionId &&
      /session|conversation|thread/i.test(result.error ?? '') &&
      /not found|no (?:matching|saved|rollout|session found)|unknown|does not exist|could not find|cannot find/i.test(result.error ?? '')) {
    progress('native session unavailable, continuing from checkpoint context');
    sessionId = undefined;
    result = await run();
    await sessionCheckpoint;
  }

  if (signal.aborted) return pausedResult(result.summary);

  const failure = await readFile(join(capsule.artifactsDir, 'FAILURE'), 'utf8')
    .then(reason => scrub(reason.trim()).slice(0, 300) || 'agent signaled FAILURE', error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
  const upload = await uploadArtifacts(frame, base, config.executorToken, capsule.artifactsDir, progress);
  if (signal.aborted) return pausedResult(result.summary);
  const error = failure ?? result.error ?? (upload.ok ? undefined : `artifact upload failed (HTTP ${upload.httpStatus})`);
  const success = result.success && !error;
  const handoff = success ? await handoffFor(frame, capsule.artifactsDir) : undefined;
  const resultId = randomUUID();
  const completion = await checkpoint({ phase: 'completed', attempt: frame.attempt, success,
    summary: result.summary.slice(0, 400) }, resultId);
  if (signal.aborted) return pausedResult(result.summary);
  return {
    frame: {
      type: 'TASK_RESULT', dispatchId: frame.dispatchId, resultId, resultProtocolVersion: 2,
      checkpointSeq: completion.checkpointSeq, checkpointSha256: completion.sha256,
      success, resultSummary: result.summary,
      ...(!success ? { error: error ?? 'agent step failed' } : {}),
    },
    ...(handoff ? { handoff } : {}),
  };
}

export function startExecutor(adapter: EngineAdapter): void {
  const { engine } = adapter;
  let config: ExecutorConfig;
  try {
    config = loadConfig(adapter);
  } catch (error) {
    console.error(`[${engine}] startup failed: ${diagnostic(error)}`);
    process.exitCode = 1;
    return;
  }
  const log: Log = (level, message) => {
    if (LEVELS[level] >= LEVELS[config.logLevel]) {
      (level === 'error' ? console.error : console.log)(`[${engine}] ${level} ${message}`);
    }
  };

  const active = new Map<number, AbortController>();
  const activeSteps = new Set<string>();
  const outbox = new Map<number, PendingResult>();
  const completed = new Set<number>();
  let stopping = false;
  const flushResults = () => {
    for (const { frame } of outbox.values()) client.send(frame, false);
  };

  function onFrame(frame: ServerFrame): void {
    if (frame.type === 'TASK_PAUSE') {
      const abort = active.get(frame.dispatchId);
      if (abort) abort.abort();
      else if (outbox.has(frame.dispatchId)) client.send(outbox.get(frame.dispatchId)!.frame, false);
      else client.send({ type: 'TASK_PAUSE_FAILED', dispatchId: frame.dispatchId, error: 'dispatch is not running here' });
    } else if (frame.type === 'TASK_RESULT_ACK' && frame.retryable !== true) {
      const pending = outbox.get(frame.dispatchId);
      if (!pending) return;
      if (frame.resultId && pending.frame.type === 'TASK_RESULT' && frame.resultId !== pending.frame.resultId) return;
      outbox.delete(frame.dispatchId);
      completed.add(frame.dispatchId);
      if (completed.size > 1000) completed.delete(completed.values().next().value!);
      if (frame.accepted && pending.handoff) client.send(pending.handoff);
      if (!frame.accepted) log('warn', `[d${frame.dispatchId}] scheduler rejected the terminal frame`);
    } else if (frame.type === 'TASK_HANDOFF_RESULT') {
      log('info', `[d${frame.dispatchId}] handoff ${frame.status ?? 'unknown'}`);
    }
  }

  async function onDispatch(frame: TaskDispatchFrame): Promise<void> {
    const id = frame.dispatchId;
    if (stopping || active.has(id) || completed.has(id)) return;
    const pending = outbox.get(id);
    if (pending) {
      client.send(pending.frame, false);
      return;
    }
    const step = adapter.serialPerStep ? `${frame.tenantId}/${frame.workitemId}/${frame.sdlcStepId}` : undefined;
    if (active.size >= config.maxConcurrent || active.size + outbox.size >= 1000 || (step && activeSteps.has(step))) {
      client.send({ type: 'TASK_BUSY', dispatchId: id, reason: 'capacity exhausted' });
      return;
    }
    const abort = new AbortController();
    active.set(id, abort);
    if (step) activeSteps.add(step);
    const progress = (message: string) => client.send({ type: 'TASK_PROGRESS', dispatchId: id, resultSummary: message });
    client.send({ type: 'TASK_ACK', dispatchId: id });
    progress('preparing task package');
    let terminal: PendingResult;
    try {
      terminal = await runDispatch(adapter, config, frame, abort.signal, progress, log);
    } catch (error) {
      const message = [config.executorToken, frame.dispatchMcpToken].reduce(
        (detail, token) => token ? detail.split(token).join('[redacted]') : detail, diagnostic(error)).slice(0, 500);
      log('error', `[d${id}] ${message}`);
      terminal = { frame: { type: 'TASK_RESULT', dispatchId: id, resultId: randomUUID(), resultProtocolVersion: 2,
        success: false, resultSummary: 'Executor pipeline failed', error: message } };
    } finally {
      active.delete(id);
      if (step) activeSteps.delete(step);
    }
    if (!stopping) {
      outbox.set(id, terminal);
      client.send(terminal.frame, false);
    }
  }

  const client = new WsClient(authenticatedWsUrl(config), {
    onDispatch: frame => { void onDispatch(frame); },
    onFrame,
    onStateChange: state => {
      log('info', `executor ${state}`);
      if (state === 'online') flushResults();
    },
    getInventory: () => ({
      maxConcurrentDispatches: config.maxConcurrent,
      dispatchInventoryReady: true,
      runningDispatchIds: [...active.keys()],
      ownedDispatchIds: [...active.keys(), ...outbox.keys()],
      runningConversationTurnIds: [],
    }),
    getVersion: () => VERSION,
    getModel: () => config.agentModel ?? engine,
  }, log);
  const resend = setInterval(flushResults, 15_000);
  const shutdown = () => {
    stopping = true;
    clearInterval(resend);
    client.stop();
    for (const controller of active.values()) controller.abort();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  client.start();
}
