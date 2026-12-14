import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pako from 'pako';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadSyncTeXFile,
  parseSyncTeX,
  parseSyncTeXBuffer,
} from '../src/compiler/synctex.js';

// Scale factor for unit=1, magnification=1000: 72 / (72.27 * 65536) ≈ 1 / 65781.76
const SP_PER_PT = (72.27 * 65536) / 72;
const ptToSp = (pt: number) => Math.round(pt * SP_PER_PT);

function buildSampleSyncTeX(rootDir: string): string {
  const mainAbs = path.join(rootDir, 'main.tex');
  const introAbs = path.join(rootDir, './sections/intro.tex');
  return [
    'SyncTeX Version:1',
    `Input:1:${mainAbs}`,
    `Input:2:${introAbs}`,
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '!100',
    '{1',
    // Outer page vbox on page 1 covering whole page
    `[1,10:${ptToSp(72)},${ptToSp(720)}:${ptToSp(468)},${ptToSp(648)},0`,
    // Title hbox on main.tex line 12 at x=72..372, baseline y=112, H=16, D=4 -> top y=96, h=20
    `(1,12:${ptToSp(72)},${ptToSp(112)}:${ptToSp(300)},${ptToSp(16)},${ptToSp(4)}`,
    `h1,12:${ptToSp(72)},${ptToSp(112)}:${ptToSp(220)},${ptToSp(14)},${ptToSp(2)}`,
    `x1,12:${ptToSp(292)},${ptToSp(112)}`,
    ')',
    // Intro paragraph in sections/intro.tex line 24 at x=72..480, baseline y=200, H=10, D=2 -> top y=190, h=12
    `h2,24:${ptToSp(72)},${ptToSp(200)}:${ptToSp(408)},${ptToSp(10)},${ptToSp(2)}`,
    // Same-line kern using '=' coordinate shorthand for v
    `k2,24:${ptToSp(120)},=:${ptToSp(8)}`,
    // Intro line 25 at y=214
    `h2,25:${ptToSp(72)},${ptToSp(214)}:${ptToSp(350)},${ptToSp(10)},${ptToSp(2)}`,
    ']',
    '}1',
    '{2',
    // Page 2: sections/intro.tex line 42 inside an hbox at x=72..420, baseline y=150, H=11, D=3 -> top y=139, h=14
    `(2,42:${ptToSp(72)},${ptToSp(150)}:${ptToSp(348)},${ptToSp(11)},${ptToSp(3)}`,
    `h2,42:${ptToSp(72)},${ptToSp(150)}:${ptToSp(80)},${ptToSp(11)},${ptToSp(3)}`,
    `g2,42:${ptToSp(150)},${ptToSp(150)}`,
    ')',
    '}2',
    'Postamble:',
    'Count:12',
    'SyncTeX Version:1',
  ].join('\n');
}

describe('SyncTeX parser & forward/inverse lookup', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
  });

  it('decompresses .synctex.gz with pako and maps Input paths + fileIds', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-synctex-'));
    tempDirs.push(rootDir);

    const raw = buildSampleSyncTeX(rootDir);
    const gz = pako.gzip(raw);
    const gzPath = path.join(rootDir, 'main.synctex.gz');
    await fs.writeFile(gzPath, gz);

    const index = await loadSyncTeXFile(gzPath, {
      rootDir,
      fileIdByPath: {
        'main.tex': 'fil_main',
        'sections/intro.tex': 'fil_intro',
      },
    });

    expect(index.version).toBe(1);
    expect(index.inputsByTag.get(1)).toBe('main.tex');
    expect(index.inputsByTag.get(2)).toBe('sections/intro.tex');
    expect(index.records.length).toBeGreaterThanOrEqual(8);
  });

  it('performs accurate forward lookup across multiple files and pages', () => {
    const rootDir = '/tmp/paper-project';
    const raw = buildSampleSyncTeX(rootDir);
    const index = parseSyncTeXBuffer(pako.gzip(raw), {
      rootDir,
      fileIdByPath: { 'sections/intro.tex': 'fil_intro' },
    });

    const fwdPage1 = index.forward('sections/intro.tex', 24);
    expect(fwdPage1).not.toBeNull();
    expect(fwdPage1?.page).toBe(1);
    expect(fwdPage1?.rects.length).toBeGreaterThanOrEqual(1);
    expect(fwdPage1!.rects[0].x).toBeCloseTo(72, 0);
    expect(fwdPage1!.rects[0].y).toBeCloseTo(190, 0);
    expect(fwdPage1!.rects[0].width).toBeCloseTo(408, 0);
    expect(fwdPage1!.rects[0].height).toBeCloseTo(12, 0);

    // Page 2 lookup with leading `./` path normalization
    const fwdPage2 = index.forward('./sections/intro.tex', 42);
    expect(fwdPage2).not.toBeNull();
    expect(fwdPage2?.page).toBe(2);
    expect(fwdPage2!.rects[0].x).toBeCloseTo(72, 0);
    expect(fwdPage2!.rects[0].y).toBeCloseTo(139, 0);

    // Nearest-line fallback when exact line has no boxes (line 26 -> nearest is 25)
    const fallback = index.forward('sections/intro.tex', 26);
    expect(fallback?.page).toBe(1);
    expect(fallback!.rects[0].y).toBeCloseTo(204, 0);
  });

  it('performs accurate inverse lookup preferring tightest leaf box over outer page vbox', () => {
    const rootDir = '/tmp/paper-project';
    const index = parseSyncTeX(buildSampleSyncTeX(rootDir), {
      rootDir,
      fileIdByPath: {
        'main.tex': 'fil_main',
        'sections/intro.tex': 'fil_intro',
      },
    });

    // Click inside title box on page 1 (x=150, y=104) -> main.tex line 12 (not outer page vbox line 10)
    const hit1 = index.inverse(1, 150, 104);
    expect(hit1).toEqual({
      file_id: 'fil_main',
      path: 'main.tex',
      line: 12,
      column: 1,
    });

    // Click inside intro line 24 on page 1 (x=250, y=195)
    const hit2 = index.inverse(1, 250, 195);
    expect(hit2).toEqual({
      file_id: 'fil_intro',
      path: 'sections/intro.tex',
      line: 24,
      column: 1,
    });

    // Click on page 2 (x=200, y=145) -> sections/intro.tex line 42
    const hit3 = index.inverse(2, 200, 145);
    expect(hit3).toEqual({
      file_id: 'fil_intro',
      path: 'sections/intro.tex',
      line: 42,
      column: 1,
    });

    // Non-existent page returns null
    expect(index.inverse(99, 100, 100)).toBeNull();
  });

  it('excludes giant vbox containers from forward() and merges leaf nodes inside an hbox into one tight line rect', () => {
    const raw = [
      'SyncTeX Version:1',
      'Input:1:paper.tex',
      'Magnification:1000',
      'Unit:1',
      'X Offset:0',
      'Y Offset:0',
      'Content:',
      '{1',
      // Giant page-sized vbox also tagged with line 30
      `[1,30:${ptToSp(50)},${ptToSp(740)}:${ptToSp(512)},${ptToSp(690)},0`,
      // Enclosing hbox for rendered line 1 of paragraph (line 30): x=72..472, baseline y=200, H=10, D=2 -> y=190, h=12
      `(1,30:${ptToSp(72)},${ptToSp(200)}:${ptToSp(400)},${ptToSp(10)},${ptToSp(2)}`,
      `x1,30:${ptToSp(90)},${ptToSp(200)}`,
      `g1,30:${ptToSp(180)},${ptToSp(200)}`,
      `k1,30:${ptToSp(250)},${ptToSp(200)}:${ptToSp(20)}`,
      ')',
      // Second rendered hbox line for wrapped paragraph (line 30): x=72..472, baseline y=214, H=10, D=2 -> y=204, h=12
      `(1,30:${ptToSp(72)},${ptToSp(214)}:${ptToSp(400)},${ptToSp(10)},${ptToSp(2)}`,
      `h1,30:${ptToSp(72)},${ptToSp(214)}:${ptToSp(140)},${ptToSp(9)},${ptToSp(2)}`,
      `x1,30:${ptToSp(260)},${ptToSp(214)}`,
      ')',
      // Giant page vbox on line 28 (should be skipped on nearest-line fallback from line 29)
      `[1,28:${ptToSp(50)},${ptToSp(740)}:${ptToSp(512)},${ptToSp(690)},0`,
      ']',
      ']',
      '}1',
      'Postamble:',
    ].join('\n');

    const index = parseSyncTeX(raw);
    const fwd = index.forward('paper.tex', 30);
    expect(fwd).not.toBeNull();
    expect(fwd?.page).toBe(1);
    // Exactly 2 tight line rects (one per rendered hbox line), NEVER the 690pt-tall vbox
    expect(fwd?.rects).toHaveLength(2);
    expect(fwd!.rects.every((r) => r.height < 25)).toBe(true);

    // First line rect uses parent hbox's y=190 & height=12, spanning x=90..(250+20)=270 -> width=180
    expect(fwd!.rects[0].x).toBeCloseTo(90, 0);
    expect(fwd!.rects[0].y).toBeCloseTo(190, 0);
    expect(fwd!.rects[0].width).toBeCloseTo(180, 0);
    expect(fwd!.rects[0].height).toBeCloseTo(12, 0);

    // Second line rect uses parent hbox's y=204 & height=12, spanning x=72..(260+6)=266 -> width=194
    expect(fwd!.rects[1].x).toBeCloseTo(72, 0);
    expect(fwd!.rects[1].y).toBeCloseTo(204, 0);
    expect(fwd!.rects[1].width).toBeCloseTo(194, 0);
    expect(fwd!.rects[1].height).toBeCloseTo(12, 0);

    // Nearest-line fallback from line 29 snaps to non-vbox line 30 instead of giant vbox line 28
    const nearest = index.forward('paper.tex', 29);
    expect(nearest?.rects).toHaveLength(2);
    expect(nearest!.rects[0].y).toBeCloseTo(190, 0);
  });
});
