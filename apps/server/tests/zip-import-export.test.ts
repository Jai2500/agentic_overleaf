import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildZipBuffer,
  classifyImportedFile,
  crc32,
  detectRootTexPath,
  extractZipEntries,
} from '../src/adapters/zip.js';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

/** Build a custom raw ZIP entry (supporting symlinks, traversal paths, or method=0 Stored). */
function buildRawZipWithAttrs(
  entries: Array<{
    name: string;
    data: Buffer;
    unixMode?: number;
    corruptCrc?: boolean;
    declaredUncompressedSize?: number;
  }>,
): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const checksum = e.corruptCrc ? (crc32(e.data) ^ 0xff) >>> 0 : crc32(e.data);
    const uncompSize = e.declaredUncompressedSize ?? e.data.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8); // Stored (method 0)
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(e.data.length, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(lfh, nameBuf, e.data);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(e.data.length, 20);
    cdh.writeUInt32LE(uncompSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(((e.unixMode ?? 0o100644) << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralChunks.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + e.data.length;
  }

  const cdBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

describe('ZIP Import & Export (Pure Node zlib)', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await startTestServer();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it('round-trips buildZipBuffer / extractZipEntries, strips __MACOSX/.DS_Store/.git/symlinks, and unwraps a single wrapper folder', () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const zip = buildZipBuffer([
      { path: 'my-paper/main.tex', data: Buffer.from('\\documentclass{article}\n\\begin{document}Hi\\end{document}\n', 'utf8') },
      { path: 'my-paper/figures/fig1.png', data: pngBytes },
      { path: 'my-paper/.DS_Store', data: Buffer.from('junk') },
      { path: 'my-paper/Thumbs.db', data: Buffer.from('junk') },
      { path: 'my-paper/.git/HEAD', data: Buffer.from('ref: refs/heads/main\n') },
      { path: '__MACOSX/my-paper/._main.tex', data: Buffer.from('appledouble') },
    ]);

    const res = extractZipEntries(zip);
    expect(res.skippedCount).toBe(4);
    expect(res.entries.map((e) => e.path)).toEqual(['main.tex', 'figures/fig1.png']);
    expect(res.entries[1].data.equals(pngBytes)).toBe(true);

    // Also verify Stored (method 0) + Unix symlink skipping
    const rawZip = buildRawZipWithAttrs([
      { name: 'paper.tex', data: Buffer.from('hello', 'utf8') },
      { name: 'link.tex', data: Buffer.from('/etc/passwd', 'utf8'), unixMode: 0o120777 },
    ]);
    const rawRes = extractZipEntries(rawZip);
    expect(rawRes.skippedCount).toBe(1);
    expect(rawRes.entries.map((e) => e.path)).toEqual(['paper.tex']);
  });

  it('rejects Zip Slip path traversal, corrupt CRC-32, and zip-bomb size/count limits', () => {
    const traversalZip = buildRawZipWithAttrs([
      { name: '../evil.tex', data: Buffer.from('pwned', 'utf8') },
    ]);
    expect(() => extractZipEntries(traversalZip)).toThrow(/path traversal/i);

    const absZip = buildRawZipWithAttrs([
      { name: '/etc/passwd', data: Buffer.from('root:x:0:0', 'utf8') },
    ]);
    expect(() => extractZipEntries(absZip)).toThrow(/absolute path/i);

    const corruptZip = buildRawZipWithAttrs([
      { name: 'main.tex', data: Buffer.from('hello', 'utf8'), corruptCrc: true },
    ]);
    expect(() => extractZipEntries(corruptZip)).toThrow(/CRC-32/i);

    // Highly compressible payload triggering maxFileBytes bomb check
    const bombPayload = Buffer.alloc(4096, 0x41);
    const bombZip = buildZipBuffer([{ path: 'huge.tex', data: bombPayload }]);
    expect(() => extractZipEntries(bombZip, { maxFileBytes: 1024 })).toThrow(/maximum allowed size/i);

    // Total size limit across multiple files
    const multiZip = buildZipBuffer([
      { path: 'a.tex', data: Buffer.alloc(600, 0x61) },
      { path: 'b.tex', data: Buffer.alloc(600, 0x62) },
    ]);
    expect(() => extractZipEntries(multiZip, { maxTotalBytes: 1000 })).toThrow(/total uncompressed size/i);

    // Max file count limit
    expect(() => extractZipEntries(multiZip, { maxFiles: 1 })).toThrow(/maximum allowed file count/i);
  });

  it('classifies text vs binary files accurately and detects root TeX entrypoint by priority', () => {
    expect(classifyImportedFile('main.tex', Buffer.from('\\documentclass{article}'))).toEqual({
      kind: 'text',
      mimeType: 'text/x-tex',
    });
    expect(classifyImportedFile('custom.sty', Buffer.from('\\ProvidesPackage{custom}'))).toEqual({
      kind: 'text',
      mimeType: 'text/x-tex',
    });
    expect(classifyImportedFile('refs.bib', Buffer.from('@article{a,title={T}}'))).toEqual({
      kind: 'text',
      mimeType: 'text/x-bibtex',
    });
    expect(classifyImportedFile('figures/plot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toEqual({
      kind: 'binary',
      mimeType: 'image/png',
    });
    expect(classifyImportedFile('weird.tex', Buffer.from([0x00, 0x01, 0x02]))).toEqual({
      kind: 'binary',
      mimeType: 'application/octet-stream',
    });

    // Priority 1: top-level main.tex with \documentclass
    const contents1 = new Map([
      ['sections/intro.tex', '\\section{Intro}'],
      ['paper.tex', '\\documentclass{article}'],
      ['main.tex', '\\documentclass[11pt]{article}'],
    ]);
    expect(detectRootTexPath(Array.from(contents1.keys()), contents1)).toBe('main.tex');

    // Priority 2: preferred top-level name with \documentclass when main.tex has none
    const contents2 = new Map([
      ['main.tex', '% \\documentclass{article}\n\\input{body}'],
      ['zzz.tex', '\\documentclass{article}'],
      ['paper.tex', '\\documentclass{article}'],
    ]);
    expect(detectRootTexPath(Array.from(contents2.keys()), contents2)).toBe('paper.tex');

    // Priority 3: shallowest nested .tex with \documentclass
    const contents3 = new Map([
      ['sections/deep/sub.tex', '\\documentclass{article}'],
      ['src/root.tex', '\\documentclass{article}'],
      ['notes.tex', 'just notes'],
    ]);
    expect(detectRootTexPath(Array.from(contents3.keys()), contents3)).toBe('src/root.tex');
  });

  it('imports a multi-file LaTeX ZIP via POST /projects/import-zip and exports live state via GET /projects/:id/export.zip', async () => {
    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice', display_name: 'Alice Chen' },
    });
    const token = alice.data.token;

    const mainTex =
      '\\documentclass{article}\n\\usepackage{neurips_2025}\n\\begin{document}\nHello Overleaf ZIP!\n\\end{document}\n';
    const refsBib = '@article{smith2025,\n  title={CoLaTeX},\n  author={Smith, Alice}\n}\n';
    const styFile = '\\ProvidesPackage{neurips_2025}\n';
    const figPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42, 43, 44, 45]);

    const uploadZip = buildZipBuffer([
      { path: 'neurips-submission/paper.tex', data: Buffer.from(mainTex, 'utf8') },
      { path: 'neurips-submission/refs.bib', data: Buffer.from(refsBib, 'utf8') },
      { path: 'neurips-submission/neurips_2025.sty', data: Buffer.from(styFile, 'utf8') },
      { path: 'neurips-submission/figures/arch.png', data: figPng },
      { path: '__MACOSX/neurips-submission/._paper.tex', data: Buffer.from('junk') },
    ]);

    const importRes = await apiJson<{
      project: { id: string; name: string; root_tex_file_id: string | null };
      import_summary: {
        imported_files_count: number;
        text_files_count: number;
        binary_files_count: number;
        root_tex_path: string | null;
        skipped_count: number;
      };
    }>(harness.baseUrl, '/api/v1/projects/import-zip', {
      method: 'POST',
      token,
      headers: {
        'Content-Type': 'application/zip',
        'X-Project-Name': encodeURIComponent('NeurIPS 2025 Submission'),
      },
      body: uploadZip,
    });

    expect(importRes.status).toBe(201);
    expect(importRes.data.project.name).toBe('NeurIPS 2025 Submission');
    expect(importRes.data.import_summary).toEqual({
      imported_files_count: 4,
      text_files_count: 3,
      binary_files_count: 1,
      root_tex_path: 'paper.tex',
      skipped_count: 1,
    });

    const pid = importRes.data.project.id;

    // Verify manifest, root_tex_file_id, and initial Git import revision
    const manifest = await apiJson<{
      project: { root_tex_file_id: string | null };
      files: Array<{ id: string; path: string; kind: string; mime_type: string }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/manifest`, { token });
    expect(manifest.status).toBe(200);
    const paperFile = manifest.data.files.find((f) => f.path === 'paper.tex');
    expect(paperFile).toBeDefined();
    expect(manifest.data.project.root_tex_file_id).toBe(paperFile!.id);
    expect(manifest.data.files.map((f) => `${f.path}:${f.kind}`).sort()).toEqual([
      'figures/arch.png:binary',
      'neurips_2025.sty:text',
      'paper.tex:text',
      'refs.bib:text',
    ]);

    const revisions = await apiJson<{ revisions: Array<{ kind: string; label: string | null }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      { token },
    );
    expect(revisions.data.revisions).toHaveLength(1);
    expect(revisions.data.revisions[0].kind).toBe('import');
    expect(revisions.data.revisions[0].label).toBe('Initial import from ZIP');

    // Apply a live CRDT edit to paper.tex and verify export.zip includes the live edit + exact PNG bytes
    const updatedPaperTex = mainTex.replace('Hello Overleaf ZIP!', 'Hello Live CoLaTeX!');
    harness.server.crdt.applyMinimalDeltaMerge(pid, paperFile!.id, updatedPaperTex, {
      kind: 'test_edit',
    });

    const exportRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/export.zip?token=${encodeURIComponent(token)}`,
    );
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get('content-type')).toBe('application/zip');
    expect(exportRes.headers.get('content-disposition')).toBe(
      'attachment; filename="neurips-2025-submission.zip"',
    );

    const exportedBuf = Buffer.from(await exportRes.arrayBuffer());
    const extracted = extractZipEntries(exportedBuf);
    const mapByPath = new Map(extracted.entries.map((e) => [e.path, e.data]));
    expect(Array.from(mapByPath.keys()).sort()).toEqual([
      'figures/arch.png',
      'neurips_2025.sty',
      'paper.tex',
      'refs.bib',
    ]);
    expect(mapByPath.get('paper.tex')!.toString('utf8')).toBe(updatedPaperTex);
    expect(mapByPath.get('refs.bib')!.toString('utf8')).toBe(refsBib);
    expect(mapByPath.get('neurips_2025.sty')!.toString('utf8')).toBe(styFile);
    expect(mapByPath.get('figures/arch.png')!.equals(figPng)).toBe(true);

    // Importing an archive with only junk entries fails cleanly with 400 empty_zip
    const junkOnlyZip = buildZipBuffer([{ path: '.DS_Store', data: Buffer.from('x') }]);
    const emptyRes = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      '/api/v1/projects/import-zip',
      {
        method: 'POST',
        token,
        headers: { 'Content-Type': 'application/zip' },
        body: junkOnlyZip,
      },
    );
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.data.error.code).toBe('empty_zip');
  });
});
