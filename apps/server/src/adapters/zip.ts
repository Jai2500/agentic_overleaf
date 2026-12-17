import path from 'node:path';
import zlib from 'node:zlib';
import { AppError } from '../errors.js';

export interface ZipEntry {
  path: string;
  data: Buffer;
}

export interface ExtractZipOptions {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
}

export interface ExtractZipResult {
  entries: ZipEntry[];
  skippedCount: number;
}

const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MB
const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB

const SIG_LFH = 0x04034b50;
const SIG_CDH = 0x02014b50;
const SIG_EOCD = 0x06054b50;

// Precomputed IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Build a standard ZIP archive buffer using Deflate (method 8), IEEE CRC-32, and UTF-8 bit 11.
 * Zero external dependencies (pure Node `node:zlib`).
 */
export function buildZipBuffer(entries: ZipEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  const { dosTime, dosDate } = toDosDateTime(new Date());
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = zlib.deflateRawSync(data);
    const checksum = crc32(data);
    const utf8Flag = 0x0800; // Bit 11: UTF-8 filename encoding
    const method = 8; // Deflate

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(SIG_LFH, 0);
    lfh.writeUInt16LE(20, 4); // version needed to extract (2.0)
    lfh.writeUInt16LE(utf8Flag, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra field length

    localChunks.push(lfh, nameBuf, compressed);

    // Central Directory File Header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(SIG_CDH, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3), spec 2.0
    cdh.writeUInt16LE(20, 6); // version needed to extract
    cdh.writeUInt16LE(utf8Flag, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra length
    cdh.writeUInt16LE(0, 32); // comment length
    cdh.writeUInt16LE(0, 34); // disk number start
    cdh.writeUInt16LE(0, 36); // internal file attributes
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); // Unix regular file rw-r--r--
    cdh.writeUInt32LE(offset, 42); // relative offset of local header

    centralChunks.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const cdStartOffset = offset;
  const cdBuffer = Buffer.concat(centralChunks);

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central directory
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(cdStartOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localChunks, cdBuffer, eocd]);
}

function findEocdOffset(buf: Buffer): number {
  if (buf.length < 22) return -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        return pos;
      }
    }
  }
  return -1;
}

function isJunkEntry(normalizedPath: string): boolean {
  const segments = normalizedPath.split('/');
  if (segments.some((seg) => seg === '__MACOSX' || seg.toLowerCase() === '.git')) {
    return true;
  }
  const base = segments[segments.length - 1] ?? '';
  if (base === '.DS_Store' || base.startsWith('._') || base.toLowerCase() === 'thumbs.db') {
    return true;
  }
  return false;
}

const ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;
const BLOCKED_RESERVED_DIR_SEGMENTS = new Set([
  '.colatex',
  '.claude',
  '.cursor',
  '.codex',
  '.vscode',
]);
const BLOCKED_TEX_CONFIG_BASENAMES = new Set([
  '.latexmkrc',
  'latexmkrc',
  'texmf.cnf',
  '.colatex-manifest.json',
  '.colatex-materialized.json',
  '_colatex_draft_entry.tex',
  '.mcp.json',
  'claude.md',
  '.envrc',
  '.aider.conf.yml',
]);

function validateAndNormalizeZipPath(rawName: string): {
  cleanPath: string;
  isDirectoryPath: boolean;
} {
  if (ASCII_CONTROL_RE.test(rawName)) {
    throw new AppError(400, 'unsafe_zip_path', 'ZIP archive contains a path with control characters');
  }
  const slashNormalized = rawName.replace(/\\/g, '/');
  if (slashNormalized.startsWith('/') || /^[a-zA-Z]:/.test(slashNormalized)) {
    throw new AppError(400, 'unsafe_zip_path', `ZIP archive contains absolute path '${rawName}'`);
  }

  const isDirectoryPath = slashNormalized.endsWith('/');
  const rawSegments = slashNormalized.split('/');
  const cleanSegments: string[] = [];

  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      throw new AppError(
        400,
        'unsafe_zip_path',
        `ZIP archive contains path traversal entry '${rawName}'`,
      );
    }
    if (seg.startsWith('-')) {
      throw new AppError(
        400,
        'unsafe_zip_path',
        `ZIP archive contains unsafe leading-hyphen path segment '${rawName}'`,
      );
    }
    if (/[. ]$/.test(seg)) {
      throw new AppError(
        400,
        'unsafe_zip_path',
        `ZIP archive contains unsafe trailing dot/space path segment '${rawName}'`,
      );
    }
    if (BLOCKED_RESERVED_DIR_SEGMENTS.has(seg.toLowerCase())) {
      throw new AppError(
        400,
        'unsafe_zip_path',
        `ZIP archive contains blocked reserved directory '${rawName}'`,
      );
    }
    cleanSegments.push(seg);
  }

  const cleanPath = cleanSegments.join('/');
  if (!isDirectoryPath && cleanSegments.length > 0) {
    const baseLower = cleanSegments[cleanSegments.length - 1].toLowerCase();
    if (BLOCKED_TEX_CONFIG_BASENAMES.has(baseLower)) {
      throw new AppError(
        400,
        'unsafe_zip_path',
        `ZIP archive contains blocked configuration file '${rawName}'`,
      );
    }
  }

  return {
    cleanPath,
    isDirectoryPath,
  };
}

/**
 * Safely extract entries from a ZIP archive buffer (Stored method 0 & Deflate method 8):
 * - Verifies CRC-32
 * - Rejects Zip Slip traversal / absolute paths / null bytes
 * - Skips directories, symlinks, and OS/VCS junk (`__MACOSX`, `.DS_Store`, `Thumbs.db`, `.git`)
 * - Enforces file count, per-file, and total byte limits both pre- and post-inflation (zip-bomb defense)
 * - Strips a single shared top-level wrapper directory if all extracted files live inside it
 */
export function extractZipEntries(
  zipBuffer: Buffer,
  options: ExtractZipOptions = {},
): ExtractZipResult {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  const eocdPos = findEocdOffset(zipBuffer);
  if (eocdPos === -1) {
    throw new AppError(400, 'invalid_zip', 'Uploaded file is not a valid ZIP archive');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdPos + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdPos + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdPos + 16);

  if (cdOffset + cdSize > eocdPos || cdOffset + cdSize > zipBuffer.length) {
    throw new AppError(400, 'invalid_zip', 'ZIP central directory is truncated or out of bounds');
  }

  const byPath = new Map<string, Buffer>();
  let skippedCount = 0;
  let declaredTotalBytes = 0;
  let actualTotalBytes = 0;

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries && cursor < cdEnd; i++) {
    if (cursor + 46 > cdEnd || zipBuffer.readUInt32LE(cursor) !== SIG_CDH) {
      throw new AppError(400, 'invalid_zip', 'Corrupt ZIP central directory entry');
    }

    const versionMadeBy = zipBuffer.readUInt16LE(cursor + 4);
    const flags = zipBuffer.readUInt16LE(cursor + 8);
    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuffer.readUInt32LE(cursor + 16);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const externalAttr = zipBuffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nextCursor = nameStart + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      throw new AppError(400, 'invalid_zip', 'Truncated ZIP entry metadata');
    }

    const rawName = zipBuffer.subarray(nameStart, nameStart + nameLen).toString('utf8');
    cursor = nextCursor;

    // Validate path safety on every entry first (reject Zip Slip immediately)
    const { cleanPath, isDirectoryPath } = validateAndNormalizeZipPath(rawName);

    // Skip directories (trailing `/` or Unix directory mode `0o040000`)
    const hostOs = versionMadeBy >> 8;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (isDirectoryPath || !cleanPath || (hostOs === 3 && unixMode === 0o040000)) {
      continue;
    }

    // Skip symlinks (Unix symlink mode `0o120000`)
    if (hostOs === 3 && unixMode === 0o120000) {
      skippedCount += 1;
      continue;
    }

    // Skip OS & VCS junk
    if (isJunkEntry(cleanPath)) {
      skippedCount += 1;
      continue;
    }

    if ((flags & 0x01) !== 0) {
      throw new AppError(400, 'encrypted_zip_unsupported', 'Encrypted ZIP archives are not supported');
    }

    // Pre-inflation zip-bomb guards
    if (byPath.size >= maxFiles && !byPath.has(cleanPath)) {
      throw new AppError(
        413,
        'zip_too_many_files',
        `ZIP archive exceeds maximum allowed file count (${maxFiles})`,
      );
    }
    if (uncompressedSize > maxFileBytes) {
      throw new AppError(
        413,
        'zip_file_too_large',
        `File '${cleanPath}' exceeds maximum allowed size (${maxFileBytes} bytes)`,
      );
    }
    declaredTotalBytes += uncompressedSize;
    if (declaredTotalBytes > maxTotalBytes) {
      throw new AppError(
        413,
        'zip_too_large',
        `ZIP archive exceeds maximum total uncompressed size (${maxTotalBytes} bytes)`,
      );
    }

    // Read Local File Header
    if (
      localHeaderOffset + 30 > zipBuffer.length ||
      zipBuffer.readUInt32LE(localHeaderOffset) !== SIG_LFH
    ) {
      throw new AppError(400, 'invalid_zip', `Missing or corrupt local header for '${cleanPath}'`);
    }
    const lfhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new AppError(400, 'invalid_zip', `Truncated file data for '${cleanPath}'`);
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let data: Buffer;

    if (compressionMethod === 0) {
      if (compressedSlice.length > maxFileBytes) {
        throw new AppError(
          413,
          'zip_file_too_large',
          `File '${cleanPath}' exceeds maximum allowed size (${maxFileBytes} bytes)`,
        );
      }
      data = Buffer.from(compressedSlice);
    } else if (compressionMethod === 8) {
      try {
        data = zlib.inflateRawSync(compressedSlice, {
          maxOutputLength: maxFileBytes,
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new AppError(
            413,
            'zip_file_too_large',
            `Inflated file '${cleanPath}' exceeds maximum allowed size (${maxFileBytes} bytes)`,
          );
        }
        throw new AppError(
          400,
          'invalid_zip',
          `Failed to decompress '${cleanPath}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      throw new AppError(
        400,
        'unsupported_zip_compression',
        `Unsupported ZIP compression method (${compressionMethod}) for '${cleanPath}'`,
      );
    }

    // Post-inflation zip-bomb guards
    if (data.length > maxFileBytes) {
      throw new AppError(
        413,
        'zip_file_too_large',
        `Inflated file '${cleanPath}' exceeds maximum allowed size (${maxFileBytes} bytes)`,
      );
    }
    actualTotalBytes += data.length;
    if (actualTotalBytes > maxTotalBytes) {
      throw new AppError(
        413,
        'zip_too_large',
        `Inflated ZIP archive exceeds maximum total uncompressed size (${maxTotalBytes} bytes)`,
      );
    }

    // Verify CRC-32 integrity
    if (crc32(data) !== expectedCrc) {
      throw new AppError(400, 'corrupt_zip_crc', `CRC-32 mismatch for '${cleanPath}'`);
    }

    byPath.set(cleanPath, data);
  }

  let entries: ZipEntry[] = Array.from(byPath.entries()).map(([entryPath, data]) => ({
    path: entryPath,
    data,
  }));

  // Strip a single shared top-level wrapper folder (e.g., `my-paper/main.tex` -> `main.tex`)
  if (entries.length > 0 && entries.every((e) => e.path.includes('/'))) {
    const firstPrefix = entries[0].path.slice(0, entries[0].path.indexOf('/') + 1);
    if (entries.every((e) => e.path.startsWith(firstPrefix) && e.path.length > firstPrefix.length)) {
      entries = entries.map((e) => ({
        path: e.path.slice(firstPrefix.length),
        data: e.data,
      }));
    }
  }

  return { entries, skippedCount };
}

const BINARY_MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.eps': 'application/postscript',
  '.ps': 'application/postscript',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.ico': 'image/x-icon',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
};

const TEXT_MIME_BY_EXT: Record<string, string> = {
  '.tex': 'text/x-tex',
  '.ltx': 'text/x-tex',
  '.sty': 'text/x-tex',
  '.cls': 'text/x-tex',
  '.bst': 'text/plain',
  '.bbx': 'text/x-tex',
  '.cbx': 'text/x-tex',
  '.cfg': 'text/plain',
  '.def': 'text/x-tex',
  '.dtx': 'text/x-tex',
  '.ins': 'text/x-tex',
  '.tikz': 'text/x-tex',
  '.pgf': 'text/x-tex',
  '.bib': 'text/x-bibtex',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.yaml': 'application/x-yaml',
  '.yml': 'application/x-yaml',
  '.py': 'text/x-python',
  '.sh': 'text/x-shellscript',
  '.r': 'text/plain',
  '.m': 'text/plain',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
};

const TEXT_BASENAMES = new Set(['makefile', 'readme', 'license']);

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function isValidNonNulUtf8(data: Buffer): boolean {
  if (data.includes(0x00)) return false;
  try {
    utf8FatalDecoder.decode(data);
    return true;
  } catch {
    return false;
  }
}

export function classifyImportedFile(
  filePath: string,
  data: Buffer,
): { kind: 'text' | 'binary'; mimeType: string } {
  const baseLower = path.posix.basename(filePath).toLowerCase();
  const extLower = path.posix.extname(baseLower);

  if (BINARY_MIME_BY_EXT[extLower]) {
    return { kind: 'binary', mimeType: BINARY_MIME_BY_EXT[extLower] };
  }

  const knownTextMime =
    TEXT_MIME_BY_EXT[extLower] ?? (TEXT_BASENAMES.has(baseLower) ? 'text/plain' : null);

  if (knownTextMime) {
    if (isValidNonNulUtf8(data)) {
      return { kind: 'text', mimeType: knownTextMime };
    }
    return { kind: 'binary', mimeType: 'application/octet-stream' };
  }

  if (isValidNonNulUtf8(data)) {
    return { kind: 'text', mimeType: 'text/plain' };
  }
  return { kind: 'binary', mimeType: 'application/octet-stream' };
}

const PREFERRED_ROOT_NAMES = [
  'main.tex',
  'paper.tex',
  'manuscript.tex',
  'root.tex',
  'article.tex',
  'index.tex',
];

function texHasDocumentClass(content: string | undefined): boolean {
  if (!content) return false;
  for (const rawLine of content.split(/\r?\n/)) {
    // Strip unescaped TeX comments
    const withoutComment = rawLine.replace(/(^|[^\\])%.*$/, '$1');
    if (/\\documentclass(?:\s*\[[^\]]*\])?\s*\{/.test(withoutComment)) {
      return true;
    }
  }
  return false;
}

function preferredNameRank(filePath: string): number {
  const base = path.posix.basename(filePath).toLowerCase();
  const idx = PREFERRED_ROOT_NAMES.indexOf(base);
  return idx === -1 ? PREFERRED_ROOT_NAMES.length : idx;
}

function pathDepth(filePath: string): number {
  return filePath.split('/').length - 1;
}

/**
 * Detect the primary LaTeX root entrypoint from imported text files:
 * 1. Top-level `main.tex` containing `\documentclass`
 * 2. Any top-level `.tex` containing `\documentclass` (preferring common names)
 * 3. Any nested `.tex` containing `\documentclass` (shallowest path first)
 * 4. Fallback: top-level `main.tex`, or first `.tex` file (shallowest first)
 */
export function detectRootTexPath(
  textPaths: string[],
  textContents: Map<string, string>,
): string | null {
  const texPaths = textPaths.filter((p) => p.toLowerCase().endsWith('.tex'));
  if (texPaths.length === 0) return null;

  const topLevel = texPaths.filter((p) => pathDepth(p) === 0);

  // 1. Top-level main.tex containing \documentclass
  const topMain = topLevel.find((p) => p.toLowerCase() === 'main.tex');
  if (topMain && texHasDocumentClass(textContents.get(topMain))) {
    return topMain;
  }

  // 2. Any top-level .tex containing \documentclass
  const topWithDocClass = topLevel
    .filter((p) => texHasDocumentClass(textContents.get(p)))
    .sort((a, b) => preferredNameRank(a) - preferredNameRank(b) || a.localeCompare(b));
  if (topWithDocClass.length > 0) {
    return topWithDocClass[0];
  }

  // 3. Any nested .tex containing \documentclass (shallowest first)
  const nestedWithDocClass = texPaths
    .filter((p) => pathDepth(p) > 0 && texHasDocumentClass(textContents.get(p)))
    .sort(
      (a, b) =>
        pathDepth(a) - pathDepth(b) ||
        preferredNameRank(a) - preferredNameRank(b) ||
        a.localeCompare(b),
    );
  if (nestedWithDocClass.length > 0) {
    return nestedWithDocClass[0];
  }

  // 4. Fallback: top-level main.tex, else shallowest .tex
  if (topMain) return topMain;
  const sorted = [...texPaths].sort(
    (a, b) =>
      pathDepth(a) - pathDepth(b) ||
      preferredNameRank(a) - preferredNameRank(b) ||
      a.localeCompare(b),
  );
  return sorted[0];
}
