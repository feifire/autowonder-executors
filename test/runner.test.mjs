import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAgent } from '../.build/src/runner.js';

const session = '1c87e937-4566-43a2-8b1c-928de8927256';
const openCodeSession = 'ses_65b3acf58ffeLSa4dfj1RVoPpW';
const responses = {
  opencode: [
    { type: 'step_start', sessionID: openCodeSession, part: { type: 'step-start' } },
    { type: 'text', sessionID: openCodeSession, part: { type: 'text', text: '完成交付' } },
  ],
  codex: [
    { type: 'thread.started', thread_id: session },
    { type: 'item.completed', item: { type: 'agent_message', text: '完成交付' } },
    { type: 'turn.completed' },
  ],
  qwencode: [
    { type: 'system', subtype: 'session_start', session_id: session },
    { type: 'result', subtype: 'success', is_error: false, session_id: session, result: '完成交付' },
  ],
  pi: [
    { type: 'session', id: session },
    { type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '完成交付' }] } },
    { type: 'agent_end', willRetry: false },
    { type: 'agent_settled', aborted: false },
  ],
};

const adapters = Object.fromEntries(await Promise.all(['codex', 'pi', 'qwencode', 'opencode'].map(async engine => {
  const { adapter } = await import(`../packages/autowonder-${engine}-executor/dist/adapter.js`);
  return [engine, adapter];
})));

for (const engine of Object.keys(adapters)) {
  test(`${engine} captures native session and Unicode summary`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'aw-runner-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const events = JSON.stringify(responses[engine]);
    const expectedSession = engine === 'opencode' ? openCodeSession : session;
    const bin = join(root, 'fixture executable.cjs');
    await writeFile(bin, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  if (${JSON.stringify(engine)} === 'pi') {
  const config = JSON.parse(require('node:fs').readFileSync('.pi/mcp.json', 'utf8'));
  if (config.mcpServers.autowonder.exposure !== 'deferred'
      || !process.argv.includes('builtin:tool-search')
      || !process.argv.includes('+tool_search')) process.exit(7);
}
const events = ${events};
  for (const event of events) process.stdout.write(JSON.stringify(event) + '\\n');
});
`, { mode: 0o700 });
    const sessions = [];
    const result = await runAgent(root, 'prompt', {
      adapter: adapters[engine], bin, mcpUrl: 'http://localhost/api/mcp', mcpToken: 'dispatch-secret',
      allowNetwork: false, timeoutMs: 5000, onProgress() {}, onSessionId: id => sessions.push(id),
    });
    assert.equal(result.success, true);
    assert.equal(result.summary, '完成交付');
    assert.equal(result.sessionId, expectedSession);
    assert.deepEqual(sessions, [expectedSession]);
  });
}

test('Pi reports provider errors even when its process exits zero', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aw-runner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'pi-fixture');
  await writeFile(bin, `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Provider refused' } }));
console.log(JSON.stringify({ type: 'agent_end', willRetry: false }));
`, { mode: 0o700 });
  const result = await runAgent(root, 'prompt', {
    adapter: adapters.pi, bin, mcpUrl: 'http://localhost/api/mcp', mcpToken: 'dispatch-secret',
    allowNetwork: false, timeoutMs: 5000, onProgress() {},
  });
  assert.equal(result.success, false);
  assert.match(result.error, /Provider refused/);
});

test('OpenCode reports its terminal error even if it emitted text and exited zero', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aw-runner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'opencode-fixture.cjs');
  await writeFile(bin, `#!/usr/bin/env node
console.log(JSON.stringify({type:'text', sessionID:'${openCodeSession}', part:{text:'Working'}}));
console.log(JSON.stringify({type:'error', sessionID:'${openCodeSession}', error:{message:'Provider stopped'}}));
`, { mode: 0o700 });
  const result = await runAgent(root, 'prompt', {
    adapter: adapters.opencode, bin, mcpUrl: 'http://localhost/api/mcp', mcpToken: 'dispatch-secret',
    allowNetwork: false, timeoutMs: 5000, onProgress() {},
  });
  assert.equal(result.success, false);
  assert.equal(result.error, 'Provider stopped');
});
