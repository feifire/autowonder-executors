// Capsule: download the task package, verify integrity, extract for the runner.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { platformRequest } from './http.js';
import type { TaskDispatchFrame } from './frames.js';
import { verifyDispatchSignature } from './signature.js';

export interface CapsuleManifest {
  readonly schemaVersion: string; // autoWonder.taskPackage.v1
  readonly packageId: string;
  readonly tenantId: string;
  readonly workitemId: string;
  readonly dispatchId: string;
  readonly attempt: number;
  readonly fileDigests?: Readonly<Record<string, string>>;
  readonly [key: string]: unknown;
}

export interface Capsule {
  readonly root: string;
  /** Stable engine session directory per tenant, workitem and step. */
  readonly sessionDir: string;
  readonly packageDir: string;
  readonly workspaceDir: string;
  readonly artifactsDir: string;
  readonly manifest: CapsuleManifest;
}

async function unzipInto(zipBytes: Buffer, targetDir: string): Promise<void> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const tmpZip = join(targetDir, '..', 'task.zip');
  await writeFile(tmpZip, zipBytes, { mode: 0o600, flag: 'wx' });
  try {
    // Python handles UTF-8 ZIP entry names and extracts symlink entries as regular files.
    await run('python3', ['-m', 'zipfile', '-e', tmpZip, targetDir], { timeout: 60_000 });
  } finally {
    await rm(tmpZip, { force: true });
  }
}

export async function buildCapsule(
  frame: TaskDispatchFrame,
  workspaceRoot: string,
  log: (message: string) => void,
  httpBase: string,
  executorToken: string,
): Promise<Capsule> {
  const workitem = join(workspaceRoot, String(frame.tenantId), String(frame.workitemId));
  const dispatchRoot = join(workitem, String(frame.dispatchId));
  await mkdir(dispatchRoot, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(dispatchRoot, `attempt-${frame.attempt}-`));
  const sessionDir = join(workitem, 'engine-sessions', String(frame.sdlcStepId));
  const packageDir = join(root, 'package');
  const workspaceDir = join(root, 'workspace');
  const artifactsDir = join(root, 'artifacts');

  await mkdir(packageDir);
  await mkdir(workspaceDir);
  await mkdir(join(artifactsDir, 'deliverables'), { recursive: true });

  // 1. Download. Presigned URLs expire (10 min TTL) — on failure refresh once
  //    via the frame-provided packageRefreshPath (same executor-token auth).
  log(`downloading ${frame.size}B package ${frame.packageId}`);
  let downloadUrl = frame.downloadUrl;
  const download = (url: string) => fetch(new URL(url, httpBase + '/'), { signal: AbortSignal.timeout(60_000) });
  let response = await download(downloadUrl);
  if (!response.ok && frame.packageRefreshPath) {
    log(`download failed (HTTP ${response.status}); refreshing package URL`);
    const refreshed = await platformRequest(httpBase, frame.packageRefreshPath, executorToken, { method: 'POST' });
    if (refreshed.ok) {
      const body = await refreshed.json().catch(() => undefined) as { downloadUrl?: string } | undefined;
      if (typeof body?.downloadUrl === 'string' && body.downloadUrl.length > 0) {
        downloadUrl = body.downloadUrl;
        log(`package URL refreshed, retrying`);
        response = await download(downloadUrl);
      }
    } else {
      log(`package URL refresh failed: HTTP ${refreshed.status}`);
    }
  }
  if (!response.ok) throw new Error(`package download failed: HTTP ${response.status}`);
  const zipBytes = Buffer.from(await response.arrayBuffer());
  if (zipBytes.length !== frame.size) {
    throw new Error(`package size mismatch: expected ${frame.size}, got ${zipBytes.length}`);
  }

  // 2. Whole-archive md5 (the only hard verification in Phase 1).
  const md5 = createHash('md5').update(zipBytes).digest('hex');
  if (md5 !== frame.md5.toLowerCase()) {
    throw new Error(`package md5 mismatch: expected ${frame.md5}, got ${md5}`);
  }

  // 2b. TASK_PACKAGE_SIGNATURE_V1: sha256 checksum + Ed25519 envelope verification.
  const signature = verifyDispatchSignature(frame, zipBytes);
  if (!signature.ok) {
    throw new Error(`package signature rejected: ${signature.reason}`);
  }
  const signatureNote = signature.reason ?? 'verified (sha256:' + signature.archiveSha256.slice(0, 12) + '…)';
  log(`signature check: ${signatureNote}`);

  // 3. Extract.
  await unzipInto(zipBytes, packageDir);
  log(`extracted package to ${packageDir}`);

  // 4. Manifest + per-file sha256 digests (best-effort hardening beyond Phase 1).
  const manifestPath = join(packageDir, 'manifest.json');
  let manifest: CapsuleManifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as CapsuleManifest;
  } catch {
    throw new Error('manifest.json missing or invalid');
  }
  if (manifest.schemaVersion !== 'autoWonder.taskPackage.v1') {
    log(`warning: unexpected schemaVersion ${manifest.schemaVersion}`);
  }
  const digests = manifest.fileDigests ?? {};
  let verified = 0;
  for (const [relPath, expected] of Object.entries(digests)) {
    const filePath = resolve(packageDir, relPath);
    if (!filePath.startsWith(packageDir + sep)) throw new Error(`invalid manifest digest path: ${relPath}`);
    try {
      const sha256 = createHash('sha256').update(await readFile(filePath)).digest('hex');
      const expectedHex = String(expected).replace(/^sha256:/, '');
      if (sha256 !== expectedHex) throw new Error(`sha256 mismatch for ${relPath}`);
      verified += 1;
    } catch (error) {
      throw new Error(`digest verification failed for ${relPath}: ${(error as Error).message}`);
    }
  }
  log(`capsule ready: ${verified}/${Object.keys(digests).length} file digests verified`);

  return { root, sessionDir, packageDir, workspaceDir, artifactsDir, manifest };
}
