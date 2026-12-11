import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

export interface SkillCatalog {
  readonly directory: string;
  readonly names: readonly string[];
}

interface SkillOptions {
  readonly capsule: string;
  readonly packageDir: string;
  readonly mcpUrl: string;
  readonly mcpToken: string;
  readonly onProgress?: (message: string) => void;
}

interface SkillDescriptor {
  readonly id?: string | number;
  readonly name: string;
  readonly path?: string;
  readonly sha256?: string;
  readonly required?: boolean;
  readonly type?: string;
}

const SKILL_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const MAX_ARCHIVE = 1024 * 1024; // AutoWonder MCP download limit.
const extract = promisify(execFile);
const unpackScript = `import shutil, stat, sys, tarfile, zipfile
from pathlib import Path, PurePosixPath

archive, target, kind = sys.argv[1:]
directory = Path(target)
total = 0
def put(name, size, is_dir, open_file):
    global total
    while name.startswith("./"):
        name = name[2:]
    if is_dir and name in ("", "."):
        return
    parts = name.rstrip("/").split("/")
    if any(part in ("", ".", "..") for part in parts) or "\\\\" in name or ":" in name:
        raise ValueError("unsafe skill archive path")
    path = directory.joinpath(*PurePosixPath(name).parts)
    total += size
    if total > 64 * 1024 * 1024:
        raise ValueError("skill archive expansion limit exceeded")
    if is_dir:
        path.mkdir(parents=True, exist_ok=True)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open_file() as src, path.open("xb") as dest:
            shutil.copyfileobj(src, dest)

if kind == "zip":
    with zipfile.ZipFile(archive) as container:
        for entry in container.infolist():
            mode = stat.S_IFMT(entry.external_attr >> 16)
            if mode not in (0, stat.S_IFDIR, stat.S_IFREG):
                raise ValueError("invalid skill archive entry")
            put(entry.filename, entry.file_size, entry.is_dir(), lambda: container.open(entry))
else:
    with tarfile.open(archive, "r:gz") as container:
        for entry in container:
            if not entry.isfile() and not entry.isdir():
                raise ValueError("invalid skill archive entry")
            put(entry.name, entry.size, entry.isdir(), lambda: container.extractfile(entry))
`;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function sha256(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const digest = value.toLowerCase().replace(/^sha256:/, '');
  return /^[a-f0-9]{64}$/.test(digest) ? digest : undefined;
}

async function downloadSkill(
  skill: SkillDescriptor, destination: string, options: SkillOptions, fetcher: typeof fetch,
): Promise<void> {
  const id = Number(skill.id);
  const expected = sha256(skill.sha256);
  if (!Number.isSafeInteger(id) || id <= 0 || !expected) {
    throw new Error('embedded skill missing and no pinned package download is available');
  }
  const response = await fetcher(options.mcpUrl, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${options.mcpToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'autowonder.download_skill_package', arguments: { id } } }),
  });
  if (!response.ok) throw new Error(`skill download failed (HTTP ${response.status})`);
  const reply = await response.json() as {error?: unknown; result?: { isError?: boolean; structuredContent?: {
    format?: string; contentBase64?: string; sizeBytes?: number; sha256?: string;
  } }};
  const result = reply.result?.structuredContent;
  if (reply.error || reply.result?.isError || !result || typeof result.contentBase64 !== 'string' ||
      (result.format !== 'zip' && result.format !== 'tar.gz') ||
      result.contentBase64.length > Math.ceil(MAX_ARCHIVE / 3) * 4) {
    throw new Error('invalid skill download response');
  }
  const bytes = Buffer.from(result.contentBase64, 'base64');
  if (!bytes.length || bytes.length > MAX_ARCHIVE || bytes.length !== result.sizeBytes ||
      sha256(result.sha256) !== expected || createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('skill download digest or size mismatch');
  }

  const archive = `${destination}.archive`;
  await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 });
  try {
    await mkdir(destination);
    await extract('python3', ['-c', unpackScript, archive, destination, result.format], { timeout: 30_000 });
  } finally {
    await rm(archive, { force: true });
  }
}

async function embeddedSkill(options: SkillOptions, skill: SkillDescriptor): Promise<string | undefined> {
  const candidates = skill.path === undefined
    ? [`capabilities/skills/${skill.name}`, `skills/${skill.name}`] : [skill.path];
  for (const path of candidates) {
    if (typeof path !== 'string' || path.split('/').some(part => !part || part === '..' || part === '.') ||
        path.includes('\\') || path.includes(':')) {
      throw new Error('invalid skill path');
    }
    const folder = resolve(options.packageDir, path);
    try {
      if (!(await realpath(folder)).startsWith(resolve(await realpath(options.packageDir)) + sep)) {
        throw new Error('invalid skill path outside the package');
      }
      if (!(await lstat(join(folder, 'SKILL.md'))).isFile()) throw new Error('invalid SKILL.md');
      return folder;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return undefined;
}

export async function prepareSkills(options: SkillOptions, fetcher = fetch): Promise<SkillCatalog | undefined> {
  const raw = await readFile(join(options.packageDir, 'skills.json'), 'utf8').catch(error => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  const manifest = JSON.parse(raw);
  const skills: unknown = Array.isArray(manifest) ? manifest.filter(item => !item?.type || item.type === 'SKILL') : manifest?.skills;
  if (!Array.isArray(skills)) throw new Error('invalid skills.json manifest');
  if (!skills.length) return undefined;
  const directory = join(options.capsule, 'dispatch-skills');
  await mkdir(directory, { mode: 0o700 });
  const seen = new Set<string>();
  const names: string[] = [];
  for (const skill of skills as SkillDescriptor[]) {
    if (typeof skill?.name !== 'string' || !SKILL_NAME.test(skill.name)) throw new Error('invalid skill name in skills.json');
    const key = skill.name.toLowerCase();
    if (seen.has(key)) throw new Error(`duplicate skill name: ${skill.name}`);
    seen.add(key);
    const destination = join(directory, skill.name);
    try {
      const source = await embeddedSkill(options, skill);
      if (source) await cp(source, destination, { recursive: true, force: false, errorOnExist: true });
      else await downloadSkill(skill, destination, options, fetcher);
      if (!(await lstat(join(destination, 'SKILL.md'))).isFile()) throw new Error('invalid SKILL.md');
      names.push(skill.name);
      options.onProgress?.(`skill ready: ${skill.name} (${source ? 'task package' : 'MCP download'})`);
    } catch (error) {
      if (skill.required !== false) throw new Error(`skill ${skill.name}: ${(error as Error).message}`, { cause: error });
      await rm(destination, { recursive: true, force: true });
      options.onProgress?.(`optional skill unavailable: ${skill.name}`);
    }
  }
  return names.length ? { directory, names } : undefined;
}
