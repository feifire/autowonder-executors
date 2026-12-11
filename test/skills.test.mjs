import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareSkills } from '../.build/src/skills.js';

const body = '---\nname: sample\ndescription: Use for the test.\n---\nRead references/proof.txt.\n';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function setup(t) {
  const capsule = await mkdtemp(join(tmpdir(), 'aw-skills-'));
  t.after(() => rm(capsule, {recursive:true,force:true}));
  const packageDir = join(capsule, 'package');
  await mkdir(packageDir);
  return { capsule, packageDir, mcpUrl:'http://127.0.0.1/api/mcp', mcpToken:'fixture-dispatch' };
}

test('materializes a platform skill and keeps supporting files', async t => {
  const options = await setup(t);
  const source = join(options.packageDir,'capabilities/skills/sample');
  await mkdir(join(source,'references'), {recursive:true});
  await writeFile(join(source,'SKILL.md'),body);
  await writeFile(join(source,'references/proof.txt'),'proof');
  await writeFile(join(options.packageDir,'skills.json'),JSON.stringify({
    schemaVersion:'autowonder.capabilities.v1',
    skills:[{id:'42',name:'sample',path:'capabilities/skills/sample',required:true}],
    plugins:[{name:'skip'}], mcpServers:[],
  }));
  const catalog = await prepareSkills(options);
  assert.deepEqual(catalog.names,['sample']);
  assert.equal(await readFile(join(catalog.directory,'sample/references/proof.txt'),'utf8'),'proof');
});

test('accepts legacy skill lists and empty manifests without network calls', async t => {
  const options = await setup(t);
  const path = join(options.packageDir,'skills.json');
  await writeFile(path,'{"skills":[]}');
  assert.equal(await prepareSkills(options),undefined);
  const source = join(options.packageDir,'skills/sample');
  await mkdir(source,{recursive:true});
  await writeFile(join(source,'SKILL.md'),body);
  await writeFile(path,'[{"type":"SKILL","name":"sample"}]');
  assert.deepEqual((await prepareSkills(options)).names,['sample']);
});

test('rejects a skill path escaping the package', async t => {
  const options = await setup(t);
  await writeFile(join(options.packageDir,'skills.json'),JSON.stringify({skills:[{
    name:'sample',path:'../outside',required:true,
  }]}));
  await assert.rejects(prepareSkills(options),/skill path/i);
});

test('downloads a missing pinned skill via dispatch MCP and verifies its digest', async t => {
  const options = await setup(t);
  const file = join(options.capsule,'SKILL.md');
  await writeFile(file,body);
  const zip = join(options.capsule,'fixture.zip');
  execFileSync('python3',['-m','zipfile','-c',zip,'SKILL.md'],{cwd:options.capsule});
  const bytes = await readFile(zip);
  const manifest = sha256 => ({skills:[{id:'421',name:'sample',sha256,required:true}]});
  await writeFile(join(options.packageDir,'skills.json'),JSON.stringify(manifest(digest(bytes))));
  const fetcher = async (url,init) => {
    assert.equal(url,options.mcpUrl);
    assert.equal(init.headers.Authorization,'Bearer fixture-dispatch');
    const payload = JSON.parse(init.body);
    assert.equal(payload.method,'tools/call');
    assert.deepEqual(payload.params,{name:'autowonder.download_skill_package',arguments:{id:421}});
    return Response.json({jsonrpc:'2.0',id:payload.id,result:{structuredContent:{
      format:'zip',sizeBytes:bytes.length,sha256:digest(bytes),contentBase64:bytes.toString('base64'),
    }}});
  };
  const catalog = await prepareSkills(options,fetcher);
  assert.equal(await readFile(join(catalog.directory,'sample/SKILL.md'),'utf8'),body);
  await rm(catalog.directory,{recursive:true});
  await writeFile(join(options.packageDir,'skills.json'),JSON.stringify(manifest('0'.repeat(64))));
  await assert.rejects(prepareSkills(options,fetcher),/digest/i);
});
