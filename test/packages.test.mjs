import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import test from 'node:test';

for (const name of ['autowonder-codex-executor', 'autowonder-pi-executor', 'autowonder-qwencode-executor', 'autowonder-opencode-executor']) {
  test(`${name} has an independent npm entry point and runtime`, async () => {
    const root = new URL(`../packages/${name}/`, import.meta.url);
    const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
    assert.equal(pkg.name, name);
    assert.equal(pkg.bin[name], 'dist/index.js');
    assert.deepEqual(Object.keys(pkg.dependencies), ['ws']);
    await access(new URL('dist/index.js', root));
    await access(new URL('dist/shared/main.js', root));
    await access(new URL('LICENSE', root));
  });
}
