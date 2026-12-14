import { describe, expect, it } from 'vitest';
import {
  computeCanvasPixelDiff,
  createBlankWhiteRgba,
} from '../src/pdf/visualPdfDiff';
import { isTerminalToggleShortcut } from '../src/components/LocalTerminalDrawer';
import {
  buildDaemonTerminalLaunchCommand,
  buildDaemonTerminalWsUrl,
  healthResponseToDaemonPatch,
} from '../src/api/daemon';
import {
  TERMINAL_FONT_DEFAULT,
  TERMINAL_FONT_MAX,
  TERMINAL_FONT_MIN,
  TERMINAL_HEIGHT_DEFAULT,
  TERMINAL_HEIGHT_MAX,
  TERMINAL_HEIGHT_MIN,
  clampTerminalDrawerHeight,
  clampTerminalFontSize,
  useWorkspaceStore,
} from '../src/stores/workspaceStore';

function setPixel(
  buf: Uint8ClampedArray,
  idx: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): void {
  const off = idx * 4;
  buf[off] = r;
  buf[off + 1] = g;
  buf[off + 2] = b;
  buf[off + 3] = a;
}

describe('Rendered Visual PDF Diff & Opt-In Local Terminal State', () => {
  it('returns hasVisualChange=false and changedPixels=0 for identical RGBA buffers', () => {
    const base = createBlankWhiteRgba(4, 4);
    setPixel(base, 5, 20, 20, 20);
    const prop = new Uint8ClampedArray(base);

    const res = computeCanvasPixelDiff(base, prop, 4, 4);
    expect(res.hasVisualChange).toBe(false);
    expect(res.changedPixels).toBe(0);
    expect(res.totalPixels).toBe(16);
    expect(res.changedRatio).toBe(0);
    // Unchanged dark ink is softly dimmed grayscale (R === G === B > 20)
    expect(res.diffData[5 * 4]).toBe(res.diffData[5 * 4 + 1]);
    expect(res.diffData[5 * 4]).toBeGreaterThan(20);
  });

  it('tints added ink (white -> black) vivid green and reports hasVisualChange=true', () => {
    const base = createBlankWhiteRgba(2, 2);
    const prop = createBlankWhiteRgba(2, 2);
    setPixel(prop, 1, 10, 10, 10); // Added black ink on pixel 1

    const res = computeCanvasPixelDiff(base, prop, 2, 2);
    expect(res.hasVisualChange).toBe(true);
    expect(res.changedPixels).toBe(1);
    expect(res.changedRatio).toBe(0.25);

    const r = res.diffData[1 * 4];
    const g = res.diffData[1 * 4 + 1];
    const b = res.diffData[1 * 4 + 2];
    expect(g).toBeGreaterThan(r + 80);
    expect(g).toBeGreaterThan(b);
  });

  it('tints removed ink (black -> white) vivid red and reports hasVisualChange=true', () => {
    const base = createBlankWhiteRgba(2, 2);
    const prop = createBlankWhiteRgba(2, 2);
    setPixel(base, 2, 10, 10, 10); // Removed black ink on pixel 2

    const res = computeCanvasPixelDiff(base, prop, 2, 2);
    expect(res.hasVisualChange).toBe(true);
    expect(res.changedPixels).toBe(1);

    const r = res.diffData[2 * 4];
    const g = res.diffData[2 * 4 + 1];
    const b = res.diffData[2 * 4 + 2];
    expect(r).toBeGreaterThan(g + 100);
    expect(r).toBeGreaterThan(b + 100);
  });

  it('hydrates terminal_enabled & terminal_cwd and clamps terminalDrawerHeight cleanly', () => {
    const patch = healthResponseToDaemonPatch(
      {
        status: 'ok',
        engine: 'tectonic',
        terminal_enabled: true,
        terminal_cwd: '/tmp/claude-work',
      },
      {
        activeBuildId: null,
        lastCompileStatus: 'idle',
        lastCompileMs: null,
        pageCount: null,
        diagnostics: [],
        autoCompile: false,
        terminalEnabled: false,
        terminalCwd: null,
      },
    );
    expect(patch.terminalEnabled).toBe(true);
    expect(patch.terminalCwd).toBe('/tmp/claude-work');

    expect(buildDaemonTerminalWsUrl('http://127.0.0.1:47821', 120, 32, 'tok1')).toBe(
      'ws://127.0.0.1:47821/ws/terminal?cols=120&rows=32&pairing=tok1',
    );
    expect(buildDaemonTerminalLaunchCommand('prj_1', 'http://localhost:8443', '')).toContain(
      '--enable-terminal --terminal-cwd ./claude-work',
    );

    expect(clampTerminalDrawerHeight(50)).toBe(TERMINAL_HEIGHT_MIN);
    expect(clampTerminalDrawerHeight(900)).toBe(TERMINAL_HEIGHT_MAX);
    expect(clampTerminalDrawerHeight(Number.NaN)).toBe(TERMINAL_HEIGHT_DEFAULT);

    const store = useWorkspaceStore.getState();
    store.setTerminalDrawerHeight(400);
    expect(useWorkspaceStore.getState().terminalDrawerHeight).toBe(400);
    store.setTerminalDrawerHeight(10);
    expect(useWorkspaceStore.getState().terminalDrawerHeight).toBe(TERMINAL_HEIGHT_MIN);

    // 3-way PDF view mode switching
    store.setProposalPreview('prp_9', 1, 'bld_9', 'visual_diff');
    expect(useWorkspaceStore.getState().daemon.pdfViewMode).toBe('visual_diff');
    store.setPdfViewMode('live');
    expect(useWorkspaceStore.getState().daemon.pdfViewMode).toBe('live');
    store.setPdfViewMode('proposal_preview');
    expect(useWorkspaceStore.getState().daemon.pdfViewMode).toBe('proposal_preview');
    store.setProposalPreview(null);
  });

  it('matches VS Code Ctrl+` / Ctrl+~ terminal toggle shortcut and rejects plain backtick or Cmd+`', () => {
    expect(
      isTerminalToggleShortcut({ ctrlKey: true, altKey: false, metaKey: false, code: 'Backquote', key: '`' }),
    ).toBe(true);
    expect(
      isTerminalToggleShortcut({ ctrlKey: true, altKey: false, metaKey: false, key: '`' }),
    ).toBe(true);
    expect(
      isTerminalToggleShortcut({ ctrlKey: true, altKey: false, metaKey: false, key: '~' }),
    ).toBe(true);
    // Rejects plain backtick, Cmd+`, and Ctrl+Alt+`
    expect(
      isTerminalToggleShortcut({ ctrlKey: false, altKey: false, metaKey: false, code: 'Backquote', key: '`' }),
    ).toBe(false);
    expect(
      isTerminalToggleShortcut({ ctrlKey: false, altKey: false, metaKey: true, code: 'Backquote', key: '`' }),
    ).toBe(false);
    expect(
      isTerminalToggleShortcut({ ctrlKey: true, altKey: true, metaKey: false, code: 'Backquote', key: '`' }),
    ).toBe(false);
  });

  it('clamps, resets, and persists independent terminalFontSize in workspaceStore', () => {
    expect(clampTerminalFontSize(4)).toBe(TERMINAL_FONT_MIN);
    expect(clampTerminalFontSize(40)).toBe(TERMINAL_FONT_MAX);
    expect(clampTerminalFontSize(Number.NaN)).toBe(TERMINAL_FONT_DEFAULT);

    const store = useWorkspaceStore.getState();
    store.resetTerminalFontSize();
    expect(useWorkspaceStore.getState().terminalFontSize).toBe(TERMINAL_FONT_DEFAULT);

    store.setTerminalFontSize(17);
    expect(useWorkspaceStore.getState().terminalFontSize).toBe(17);

    store.setTerminalFontSize(2);
    expect(useWorkspaceStore.getState().terminalFontSize).toBe(TERMINAL_FONT_MIN);

    store.resetTerminalFontSize();
    expect(useWorkspaceStore.getState().terminalFontSize).toBe(TERMINAL_FONT_DEFAULT);
  });
});
