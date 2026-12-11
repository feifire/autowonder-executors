import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';

const sessionId = 'c6315bc1-76b3-4cf4-af55-5db831b3ff90';
const openCodeSession = 'ses_c6315bc176b34cf4af555db831b3ff90';
const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('hex');

const fixture = `#!/usr/bin/env node
const fs = require('node:fs');
const engine = process.env.FIXTURE_ENGINE;
const path = require('node:path');
const emit = event => console.log(JSON.stringify(event));
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', data => prompt += data);
process.stdin.on('end', () => {
  if (process.env.AWCE_DISPATCH_MCP_TOKEN !== 'fixture-mcp' || process.env.AWCE_EXECUTOR_TOKEN) {
    process.exit(2);
  }
  const resuming = process.argv.includes(engine === 'pi' ? '--fork' : engine === 'qwencode' ? '--resume' : engine === 'opencode' ? '--session' : 'resume');
  if (resuming && !prompt.includes('previous checkpoint state')) process.exit(3);
  if (resuming && prompt.includes('missing session')) {
    console.error("No session found matching '${sessionId}'");
    process.exit(4);
  }
  if (engine === 'pi') {
    const { mcpServers } = JSON.parse(fs.readFileSync('.pi/mcp.json'));
    if (!mcpServers.autowonder.headers.Authorization.includes('AWCE_DISPATCH_MCP_TOKEN')) process.exit(5);
    emit({ type: 'session', id: '${sessionId}' });
  } else if (engine === 'qwencode') {
    const configPath = process.argv[process.argv.indexOf('--mcp-config') + 1];
    const { mcpServers } = JSON.parse(fs.readFileSync(configPath));
    if (!mcpServers.autowonder.httpUrl.endsWith('/api/mcp') || mcpServers.autowonder.headers.Authorization !== 'Bearer fixture-mcp') process.exit(6);
    emit({ type: 'system', subtype: 'session_start', session_id: '${sessionId}' });
  } else if (engine === 'opencode') {
    const { mcp, permissions } = JSON.parse(fs.readFileSync('opencode.json', 'utf8'));
    if (!process.argv.includes('--standalone') || !process.argv.includes('json') ||
        !mcp.servers.autowonder.url.endsWith('/api/mcp') ||
        mcp.servers.autowonder.headers.Authorization !== 'Bearer {env:AWCE_DISPATCH_MCP_TOKEN}' ||
        !permissions.some(rule => rule.action === 'shell' && rule.effect === 'deny')) process.exit(8);
    emit({ type: 'step_start', sessionID: '${openCodeSession}', part: {type:'step-start'} });
  } else {
    emit({ type: 'thread.started', thread_id: '${sessionId}' });
  }
  if (prompt.includes('first task')) {
    if (!prompt.includes('Assigned AutoWonder skills') || !prompt.includes('dispatch-test-skill')) process.exit(9);
    const settings = engine === 'opencode' ? JSON.parse(fs.readFileSync('opencode.json')) : {};
    const skill = {
      codex: '.agents/skills/dispatch-test-skill/SKILL.md',
      pi: process.argv[process.argv.indexOf('--skill') + 1],
      qwencode: '.qwen/skills/dispatch-test-skill/SKILL.md',
      opencode: settings.skills?.[0] && path.join(settings.skills[0], 'dispatch-test-skill', 'SKILL.md'),
    }[engine];
    if (!skill || fs.readFileSync(skill, 'utf8') !== 'Skill fixture') process.exit(10);
  } else if (engine === 'qwencode' && fs.existsSync('.qwen/skills')) {
    process.exit(11);
  }
  if (prompt.includes('pause this task')) {
    setInterval(() => {}, 1000);
    return;
  }
  const dir = prompt.split(String.fromCharCode(96)).find(part => part.endsWith('/artifacts/deliverables'));
  fs.writeFileSync(dir + '/result.txt', 'generated');
  fs.writeFileSync(dir + '/../handoff-proposal.json', JSON.stringify({nextOwner: 'reviewer', summary: 'review it'}));
  if (prompt.includes('fail this task')) fs.writeFileSync(dir + '/../FAILURE', 'test failure');
  const text = resuming ? 'resumed successfully' : 'done successfully';
  if (engine === 'pi') {
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
    emit({ type: 'agent_end', willRetry: false });
    emit({ type: 'agent_settled', aborted: false });
  } else if (engine === 'qwencode') {
    emit({ type: 'result', subtype: 'success', is_error: false, session_id: '${sessionId}', result: text });
  } else if (engine === 'opencode') {
    emit({ type: 'text', sessionID: '${openCodeSession}', part: { type: 'text', text } });
  } else {
    emit({ type: 'item.completed', item: { type: 'agent_message', text } });
    emit({ type: 'turn.completed' });
  }
});
`;

async function startFixture(t, engine) {
  const root = await mkdtemp(join(tmpdir(), 'aw-dispatch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'fixture.cjs');
  await writeFile(bin, fixture, { mode: 0o700 });
  const files = new Map();
  for (const content of ['first task', 'pause this task', 'resume this task', 'missing session', 'fail this task']) {
    const dir = join(root, content);
    await mkdir(dir);
    await writeFile(join(dir, 'workitem.md'), content);
    const fileDigests = { 'workitem.md': 'sha256:' + hash('sha256', content) };
    const entries = ['manifest.json', 'workitem.md'];
    if (content === 'first task') {
      const skillPath = 'capabilities/skills/dispatch-test-skill';
      const skills = JSON.stringify({ skills: [{ name: 'dispatch-test-skill', path: skillPath, required: true }] });
      await mkdir(join(dir, skillPath), { recursive: true });
      await writeFile(join(dir, skillPath, 'SKILL.md'), 'Skill fixture');
      await writeFile(join(dir, 'skills.json'), skills);
      fileDigests['skills.json'] = 'sha256:' + hash('sha256', skills);
      fileDigests[skillPath + '/SKILL.md'] = 'sha256:' + hash('sha256', 'Skill fixture');
      entries.push('skills.json', 'capabilities');
    }
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ schemaVersion: 'autoWonder.taskPackage.v1', fileDigests }));
    execFileSync('python3', ['-m', 'zipfile', '-c', 'package.zip', ...entries], { cwd: dir });
    files.set(content, await readFile(join(dir, 'package.zip')));
  }

  const seen = [];
  const checkpoints = [];
  const previous = 'previous checkpoint state';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (files.has(url.searchParams.get('name'))) return res.end(files.get(url.searchParams.get('name')));
    if (url.pathname === '/previous') return res.end(previous);
    if (url.searchParams.get('token') !== 'fixture-executor') return res.writeHead(401).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname.endsWith('/checkpoint')) {
      const checkpointSeq = Number(url.searchParams.get('checkpointSeq'));
      const sha256 = 'sha256:' + hash('sha256', body);
      checkpoints.push({ path: url.pathname, checkpointSeq, sha256, body, params: url.searchParams });
      return res.end(JSON.stringify({ checkpointSeq, sha256, sizeBytes: body.length }));
    }
    if (url.pathname.endsWith('/artifacts')) {
      const paths = [...body.matchAll(/name="files"; filename="([^"]+)"/g)].map(match => match[1]);
      const receipts = paths.map((path, index) => ({ index, path, status: 'ACCEPTED' }));
      return res.end(JSON.stringify({ files: receipts }));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const wss = new WebSocketServer({ server });
  const port = server.address().port;
  let log = '';
  const child = spawn(process.execPath, [`packages/autowonder-${engine}-executor/dist/index.js`], { env: {
    ...process.env, FIXTURE_ENGINE: engine, AWCE_WS_URL: `ws://127.0.0.1:${port}/ws/executor`,
    AWCE_EXECUTOR_ID: '23', AWCE_EXECUTOR_TOKEN: 'fixture-executor', AWCE_AGENT_BIN: bin,
    AWCE_WORKSPACE_ROOT: join(root, 'capsules'), AWCE_AGENT_TIMEOUT_MS: '5000',
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => log += chunk);
  child.stderr.on('data', chunk => log += chunk);
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
    await exit;
  });
  const [ws, req] = await once(wss, 'connection');
  assert.equal(req.url, '/ws/executor?executorId=23&token=fixture-executor');
  ws.on('message', bytes => {
    const frame = JSON.parse(bytes);
    seen.push(frame);
    if (frame.type === 'TASK_RESULT' || frame.type === 'TASK_PAUSED') {
      ws.send(JSON.stringify({ type: 'TASK_RESULT_ACK', dispatchId: frame.dispatchId,
        resultId: frame.resultId, accepted: true }));
    }
  });
  const waitFor = async (find, label) => {
    for (let i = 0; i < 500; i++) {
      const value = find();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`Missing ${label}. Logs: ${log}`);
  };
  const waitFrame = (type, dispatchId) => waitFor(
    () => seen.find(f => f.type === type && (dispatchId === undefined || f.dispatchId === dispatchId)),
    `${type} d${dispatchId}`,
  );
  const send = frame => ws.send(JSON.stringify(frame));
  const dispatch = (dispatchId, name, extra) => {
    const zip = files.get(name);
    send({
      type: 'TASK_DISPATCH', dispatchId, tenantId: 1, workitemId: 72, sdlcStepId: 5, attempt: 1,
      downloadUrl: `http://127.0.0.1:${port}/package?name=${encodeURIComponent(name)}`,
      md5: hash('md5', zip), checksum: 'sha256:' + hash('sha256', zip), size: zip.length,
      packageId: `pkg-${dispatchId}`, dispatchMcpToken: 'fixture-mcp',
      checkpointUploadPath: `/${dispatchId}/checkpoint`, artifactUploadPath: `/${dispatchId}/artifacts`,
      allowNetwork: false, ...extra,
    });
  };
  return { checkpoints, dispatch, previous, seen, send, waitFor, waitFrame };
}

for (const engine of ['codex', 'pi', 'qwencode', 'opencode']) {
  test(`${engine} daemon dispatches, pauses, resumes and reports failure`, { timeout: 15000 }, async t => {
    const { checkpoints, dispatch, previous, seen, send, waitFor, waitFrame } = await startFixture(t, engine);
    const expectedSession = engine === 'opencode' ? openCodeSession : sessionId;
    const heartbeat = await waitFrame('HEARTBEAT');
    assert.ok(heartbeat.protocolFeatures.includes('dispatch_inventory_v1'));

    dispatch(1, 'first task');
    dispatch(1, 'first task');
    const result = await waitFrame('TASK_RESULT', 1);
    assert.equal(result.success, true, result.error);
    assert.equal(result.resultProtocolVersion, 2);
    assert.equal(seen.filter(frame => frame.type === 'TASK_ACK' && frame.dispatchId === 1).length, 1);
    const completion = checkpoints.find(ck => ck.params.get('resultId') === result.resultId);
    assert.equal(completion.sha256, result.checkpointSha256);
    assert.equal(completion.checkpointSeq, result.checkpointSeq);
    assert.equal(completion.params.get('provider'), engine);
    assert.equal(completion.params.get('providerSessionId'), expectedSession);
    assert.equal((await waitFrame('TASK_HANDOFF', 1)).to, 'reviewer');

    dispatch(2, 'pause this task');
    await waitFor(() => checkpoints.find(ck => ck.path === '/2/checkpoint' && ck.body.includes('agent-started')),
      'agent-started checkpoint for dispatch 2');
    send({ type: 'TASK_PAUSE', dispatchId: 2 });
    const paused = await waitFrame('TASK_PAUSED', 2);
    assert.ok(checkpoints.some(ck => ck.sha256 === paused.checkpointSha256 && ck.body.includes('"paused"')));

    const resume = { attempt: 2, resumeProvider: engine, resumeSessionId: expectedSession,
      resumeCheckpointUrl: '/previous', resumeCheckpointSha256: hash('sha256', previous) };
    dispatch(3, 'resume this task', resume);
    assert.equal((await waitFrame('TASK_RESULT', 3)).resultSummary, 'resumed successfully');

    dispatch(4, 'missing session', resume);
    assert.equal((await waitFrame('TASK_RESULT', 4)).resultSummary, 'done successfully');

    dispatch(5, 'fail this task');
    const failure = await waitFrame('TASK_RESULT', 5);
    assert.equal(failure.success, false);
    assert.equal(failure.error, 'test failure');
  });
}
