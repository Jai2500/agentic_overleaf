import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface BlobPutResult {
  sha256: string;
  sizeBytes: number;
  existed: boolean;
}

export interface BlobStore {
  put(data: Buffer): Promise<BlobPutResult>;
  get(sha256: string): Promise<Buffer | null>;
  statSize(sha256: string): Promise<number | null>;
  has(sha256: string): Promise<boolean>;
  getPath(sha256: string): string;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Content-addressed SHA-256 local disk BlobStore.
 * Layout: `<blobsRoot>/<aa>/<bb>/<sha256>`
 */
export class LocalBlobStore implements BlobStore {
  readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = path.join(dataDir, 'blobs');
  }

  private assertSha256(sha256: string): string {
    const normalized = sha256.toLowerCase();
    if (!SHA256_RE.test(normalized)) {
      throw new Error(`Invalid SHA-256 hash: ${sha256}`);
    }
    return normalized;
  }

  getPath(sha256: string): string {
    const normalized = this.assertSha256(sha256);
    return path.join(this.rootDir, normalized.slice(0, 2), normalized.slice(2, 4), normalized);
  }

  async has(sha256: string): Promise<boolean> {
    try {
      const p = this.getPath(sha256);
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  }

  async put(data: Buffer): Promise<BlobPutResult> {
    const sha256 = createHash('sha256').update(data).digest('hex');
    const targetPath = this.getPath(sha256);

    try {
      await fs.access(targetPath);
      return { sha256, sizeBytes: data.length, existed: true };
    } catch {
      // Does not exist yet; write atomically via temp file
    }

    const dir = path.dirname(targetPath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.tmp-${sha256}-${randomBytes(6).toString('hex')}`);
    await fs.writeFile(tmpPath, data);
    try {
      await fs.rename(tmpPath, targetPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      // Race condition: another writer may have persisted the exact same content-addressed blob
      try {
        await fs.access(targetPath);
        return { sha256, sizeBytes: data.length, existed: true };
      } catch {
        throw err;
      }
    }

    return { sha256, sizeBytes: data.length, existed: false };
  }

  async statSize(sha256: string): Promise<number | null> {
    try {
      const p = this.getPath(sha256);
      const st = await fs.stat(p);
      return st.isFile() ? st.size : null;
    } catch {
      return null;
    }
  }

  async get(sha256: string): Promise<Buffer | null> {
    try {
      const p = this.getPath(sha256);
      return await fs.readFile(p);
    } catch {
      return null;
    }
  }
}
