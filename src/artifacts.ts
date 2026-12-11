import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { TaskDispatchFrame } from './frames.js';
import { platformRequest } from './http.js';

interface UploadReceipt {
  readonly index: number;
  readonly path: string;
  readonly status: string;
}

interface UploadOutcome {
  readonly ok: boolean;
  readonly httpStatus: number;
}

async function walkFiles(dir: string, base: string, out: string[]): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walkFiles(full, base, out);
    else if (entry.isFile()) out.push(relative(base, full));
    if (out.length > 200) throw new Error('too many artifacts (limit 200)');
  }
}

export async function uploadArtifacts(
  frame: TaskDispatchFrame,
  httpBase: string,
  executorToken: string,
  artifactsDir: string,
  log: (message: string) => void,
): Promise<UploadOutcome> {
  const relPaths: string[] = [];
  if (!(await lstat(artifactsDir)).isDirectory()) throw new Error('invalid artifacts directory');
  await walkFiles(artifactsDir, artifactsDir, relPaths);
  if (relPaths.length === 0) return { ok: true, httpStatus: 0 };
  relPaths.sort();

  // Preserve the relative filename as required by the relay controller.
  const boundary = `awce-${randomUUID()}`;
  const parts: Buffer[] = [];
  const metadata = [];
  for (const path of relPaths) {
    if (/["\r\n\\]/.test(path)) throw new Error('unsupported character in artifact filename');
    const file = join(artifactsDir, path);
    if ((await lstat(file)).size > 50 * 1024 * 1024) throw new Error(`artifact too large: ${path}`);
    const bytes = await readFile(file);
    metadata.push({ path, sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length });
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${path}"\r\n`
      + 'Content-Type: application/octet-stream\r\n\r\n',
    ), bytes, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="filesMetadata"\r\n\r\n${JSON.stringify(metadata)}\r\n`
    + `--${boundary}\r\nContent-Disposition: form-data; name="idempotencyKey"\r\n\r\nawce-${frame.dispatchId}\r\n`
    + `--${boundary}--\r\n`,
  ));

  const response = await platformRequest(httpBase, frame.artifactUploadPath, executorToken, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: new Blob(parts.map(part => new Uint8Array(part))),
  });
  const parsed = await response.json().catch(() => undefined) as { receipts?: UploadReceipt[]; files?: UploadReceipt[] } | UploadReceipt[] | undefined;
  const receipts = Array.isArray(parsed) ? parsed : parsed?.receipts ?? parsed?.files;
  const accepted = new Set(Array.isArray(receipts) ? receipts
    .filter(receipt => receipt?.status === 'ACCEPTED' && relPaths[receipt.index] === receipt.path)
    .map(receipt => receipt.index) : []);
  log(`artifacts accepted: ${accepted.size}/${relPaths.length} (HTTP ${response.status})`);
  return { ok: response.ok && accepted.size === relPaths.length, httpStatus: response.status };
}
