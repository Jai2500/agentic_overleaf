import { describe, expect, it } from 'vitest';
import {
  formatPresenceTooltip,
  resolvePresenceJumpTarget,
} from '../src/stores/yjsManager';

describe('Collaborator presence jump helpers', () => {
  const files = [
    { id: 'fil_main', path: 'main.tex', deleted_at: null },
    { id: 'fil_sec2', path: 'sections/methods.tex', deleted_at: null },
    { id: 'fil_old', path: 'sections/deleted.tex', deleted_at: '2026-12-01T00:00:00Z' },
  ];

  it('resolves jump target by activeFileId with cursor line and column', () => {
    const target = resolvePresenceJumpTarget(
      {
        activeFileId: 'fil_sec2',
        activeFilePath: 'sections/methods.tex',
        cursorLine: 42,
        cursorCol: 9,
      },
      files,
    );
    expect(target).toEqual({
      fileId: 'fil_sec2',
      filePath: 'sections/methods.tex',
      line: 42,
      col: 9,
    });
  });

  it('falls back to matching activeFilePath and defaults missing cursor to 1:1', () => {
    const target = resolvePresenceJumpTarget(
      {
        activeFileId: 'fil_missing',
        activeFilePath: 'main.tex',
        cursorLine: null,
        cursorCol: undefined,
      },
      files,
    );
    expect(target).toEqual({
      fileId: 'fil_main',
      filePath: 'main.tex',
      line: 1,
      col: 1,
    });
  });

  it('returns null when collaborator file is deleted or unknown', () => {
    expect(
      resolvePresenceJumpTarget(
        { activeFileId: 'fil_old', activeFilePath: 'sections/deleted.tex', cursorLine: 5, cursorCol: 1 },
        files,
      ),
    ).toBeNull();

    expect(
      resolvePresenceJumpTarget(
        { activeFileId: null, activeFilePath: null, cursorLine: null, cursorCol: null },
        files,
      ),
    ).toBeNull();

    // Binary assets must not queue text editor line jumps
    expect(
      resolvePresenceJumpTarget(
        {
          activeFileId: 'fil_fig',
          activeFilePath: 'figures/plot.png',
          cursorLine: 1,
          cursorCol: 1,
        },
        [...files, { id: 'fil_fig', path: 'figures/plot.png', kind: 'binary', deleted_at: null }],
      ),
    ).toBeNull();
  });

  it('formats helpful tooltips with file path, optional line, and online fallback', () => {
    expect(
      formatPresenceTooltip({
        displayName: 'Alice',
        activeFilePath: 'sections/methods.tex',
        cursorLine: 42,
      }),
    ).toBe('Alice — sections/methods.tex:42 (click to jump)');

    expect(
      formatPresenceTooltip({
        displayName: 'Bob',
        activeFilePath: 'main.tex',
        cursorLine: null,
      }),
    ).toBe('Bob — main.tex (click to jump)');

    expect(
      formatPresenceTooltip({
        displayName: 'Carol',
        activeFilePath: null,
        cursorLine: null,
      }),
    ).toBe('Carol (online)');
  });
});
