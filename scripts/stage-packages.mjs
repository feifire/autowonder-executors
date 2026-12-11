import { cp, readdir } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
for (const entry of await readdir(new URL('packages/', root), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const name = entry.name;
  await cp(new URL(`.build/packages/${name}/src/`, root), new URL(`packages/${name}/dist/`, root), { recursive: true });
  await cp(new URL('.build/src/', root), new URL(`packages/${name}/dist/shared/`, root), { recursive: true });
}
