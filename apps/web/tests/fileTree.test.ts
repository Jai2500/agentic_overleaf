import { describe, expect, it } from 'vitest';
import type { DocumentFile } from '@colatex/shared';
import {
  buildFileTree,
  collectFolderPaths,
  getAncestorFolderPaths,
  type FileTreeFolderNode,
} from '../src/components/fileTree';

function makeFile(
  id: string,
  path: string,
  overrides: Partial<DocumentFile> = {},
): DocumentFile {
  const isBinary = /\.(png|jpg|jpeg|pdf|eps)$/i.test(path);
  return {
    id,
    project_id: 'prj_tree',
    path,
    kind: isBinary ? 'binary' : 'text',
    mime_type: isBinary ? 'application/pdf' : 'text/x-tex',
    yjs_doc_key: isBinary ? null : `prj_tree:file:${id}`,
    blob_sha256: isBinary ? 'a'.repeat(64) : null,
    size_bytes: 128,
    deleted_at: null,
    updated_at: '2026-05-01T12:00:00.000Z',
    ...overrides,
  };
}

describe('Hierarchical File Explorer Tree Builder', () => {
  it('builds nested folders with folders-first and main.tex-first sorting at root', () => {
    const files: DocumentFile[] = [
      makeFile('f1', 'refs.bib'),
      makeFile('f2', 'sections/method.tex'),
      makeFile('f3', 'appendix.tex'),
      makeFile('f4', 'main.tex'),
      makeFile('f5', 'sections/intro.tex'),
      makeFile('f6', 'figures/ablation/plot.pdf'),
      makeFile('f7', 'Figures/overview.png'),
      makeFile('f8', 'deleted.tex', { deleted_at: '2026-05-02T00:00:00.000Z' }),
    ];

    const tree = buildFileTree(files);

    // Top level: folders first (case-insensitive A–Z), then files with main.tex first
    expect(tree.map((n) => `${n.type}:${n.name}`)).toEqual([
      'folder:figures',
      'folder:Figures',
      'folder:sections',
      'file:main.tex',
      'file:appendix.tex',
      'file:refs.bib',
    ]);

    const figuresLower = tree[0] as FileTreeFolderNode;
    expect(figuresLower.path).toBe('figures');
    expect(figuresLower.fileCount).toBe(1);
    expect(figuresLower.children.map((n) => `${n.type}:${n.name}`)).toEqual(['folder:ablation']);

    const ablation = figuresLower.children[0] as FileTreeFolderNode;
    expect(ablation.path).toBe('figures/ablation');
    expect(ablation.fileCount).toBe(1);
    expect(ablation.children.map((n) => `${n.type}:${n.name}`)).toEqual(['file:plot.pdf']);

    const sections = tree[2] as FileTreeFolderNode;
    expect(sections.path).toBe('sections');
    expect(sections.fileCount).toBe(2);
    expect(sections.children.map((n) => `${n.type}:${n.name}`)).toEqual([
      'file:intro.tex',
      'file:method.tex',
    ]);
  });

  it('aggregates fileCount and proposalCount recursively onto ancestor folders', () => {
    const files: DocumentFile[] = [
      makeFile('f1', 'main.tex'),
      makeFile('f2', 'sections/intro.tex'),
      makeFile('f3', 'sections/method.tex'),
      makeFile('f4', 'figures/ablation/plot.pdf'),
      makeFile('f5', 'figures/ablation/curve.pdf'),
      makeFile('f6', 'figures/hero.png'),
    ];

    const proposalsByPath = new Map<string, number>([
      ['main.tex', 1],
      ['sections/intro.tex', 2],
      ['sections/method.tex', 1],
      ['figures/ablation/plot.pdf', 3],
      ['figures/hero.png', 1],
    ]);

    const tree = buildFileTree(files, proposalsByPath);

    const figures = tree.find((n) => n.type === 'folder' && n.name === 'figures') as FileTreeFolderNode;
    const sections = tree.find((n) => n.type === 'folder' && n.name === 'sections') as FileTreeFolderNode;
    const mainFile = tree.find((n) => n.type === 'file' && n.name === 'main.tex');

    expect(figures.fileCount).toBe(3);
    expect(figures.proposalCount).toBe(4); // 3 in ablation/plot.pdf + 1 in hero.png

    const ablation = figures.children[0] as FileTreeFolderNode;
    expect(ablation.fileCount).toBe(2);
    expect(ablation.proposalCount).toBe(3);

    expect(sections.fileCount).toBe(2);
    expect(sections.proposalCount).toBe(3); // 2 in intro + 1 in method

    expect(mainFile?.proposalCount).toBe(1);

    expect(collectFolderPaths(tree)).toEqual(['figures', 'figures/ablation', 'sections']);
  });

  it('computes ancestor folder paths accurately for auto-expanding active files', () => {
    expect(getAncestorFolderPaths('main.tex')).toEqual([]);
    expect(getAncestorFolderPaths('sections/intro.tex')).toEqual(['sections']);
    expect(getAncestorFolderPaths('figures/ablation/plot.pdf')).toEqual([
      'figures',
      'figures/ablation',
    ]);
    expect(getAncestorFolderPaths('/a/b//c/d.tex')).toEqual(['a', 'a/b', 'a/b/c']);
    expect(getAncestorFolderPaths('figures\\nested\\chart.png')).toEqual([
      'figures',
      'figures/nested',
    ]);
  });
});
