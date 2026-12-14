import type { DocumentFile } from '@colatex/shared';

export interface FileTreeFolderNode {
  type: 'folder';
  name: string;
  path: string;
  children: FileTreeNode[];
  fileCount: number;
  proposalCount: number;
}

export interface FileTreeFileNode {
  type: 'file';
  name: string;
  path: string;
  file: DocumentFile;
  proposalCount: number;
}

export type FileTreeNode = FileTreeFolderNode | FileTreeFileNode;

function normalizeSegments(filePath: string): string[] {
  return filePath
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * Returns the cumulative ancestor folder paths for a file path from outermost to innermost.
 * Example: `'figures/ablation/plot.pdf'` -> `['figures', 'figures/ablation']`.
 * Example: `'main.tex'` -> `[]`.
 */
export function getAncestorFolderPaths(filePath: string): string[] {
  const segments = normalizeSegments(filePath);
  if (segments.length <= 1) return [];
  const ancestors: string[] = [];
  for (let i = 0; i < segments.length - 1; i += 1) {
    ancestors.push(segments.slice(0, i + 1).join('/'));
  }
  return ancestors;
}

interface MutableFolder {
  name: string;
  path: string;
  folders: Map<string, MutableFolder>;
  files: FileTreeFileNode[];
}

function compareNames(a: string, b: string): number {
  const ci = a.localeCompare(b, undefined, { sensitivity: 'base' });
  if (ci !== 0) return ci;
  return a.localeCompare(b);
}

function finalizeLevel(
  folders: Map<string, MutableFolder>,
  files: FileTreeFileNode[],
  depth: number,
): FileTreeNode[] {
  const folderNodes: FileTreeFolderNode[] = Array.from(folders.values())
    .sort((a, b) => compareNames(a.name, b.name))
    .map((folder) => {
      const children = finalizeLevel(folder.folders, folder.files, depth + 1);
      let fileCount = 0;
      let proposalCount = 0;
      for (const child of children) {
        if (child.type === 'folder') {
          fileCount += child.fileCount;
          proposalCount += child.proposalCount;
        } else {
          fileCount += 1;
          proposalCount += child.proposalCount;
        }
      }
      return {
        type: 'folder',
        name: folder.name,
        path: folder.path,
        children,
        fileCount,
        proposalCount,
      };
    });

  const sortedFiles = [...files].sort((a, b) => {
    if (depth === 0) {
      const aIsMain = a.name.toLowerCase() === 'main.tex';
      const bIsMain = b.name.toLowerCase() === 'main.tex';
      if (aIsMain !== bIsMain) return aIsMain ? -1 : 1;
    }
    return compareNames(a.name, b.name);
  });

  return [...folderNodes, ...sortedFiles];
}

/**
 * Builds a sorted hierarchical folder/file tree from a flat list of `DocumentFile`s.
 * - Filters out soft-deleted files (`deleted_at`).
 * - Sorts each directory level with folders first (case-insensitive A–Z),
 *   then files (`main.tex` first at root, then case-insensitive A–Z).
 * - Aggregates `fileCount` and `proposalCount` onto every parent folder.
 */
export function buildFileTree(
  files: DocumentFile[],
  openProposalCountByPath?: ReadonlyMap<string, number>,
): FileTreeNode[] {
  const rootFolders = new Map<string, MutableFolder>();
  const rootFiles: FileTreeFileNode[] = [];

  for (const file of files) {
    if (file.deleted_at) continue;
    const segments = normalizeSegments(file.path);
    if (segments.length === 0) continue;

    const normalizedPath = segments.join('/');
    const fileName = segments[segments.length - 1]!;
    const proposalCount =
      openProposalCountByPath?.get(file.path) ??
      openProposalCountByPath?.get(normalizedPath) ??
      0;

    const fileNode: FileTreeFileNode = {
      type: 'file',
      name: fileName,
      path: normalizedPath,
      file,
      proposalCount,
    };

    if (segments.length === 1) {
      rootFiles.push(fileNode);
      continue;
    }

    let currentFolders = rootFolders;
    let currentFolder: MutableFolder | null = null;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      const folderPath = segments.slice(0, i + 1).join('/');
      let existing = currentFolders.get(seg);
      if (!existing) {
        existing = {
          name: seg,
          path: folderPath,
          folders: new Map(),
          files: [],
        };
        currentFolders.set(seg, existing);
      }
      currentFolder = existing;
      currentFolders = existing.folders;
    }
    currentFolder!.files.push(fileNode);
  }

  return finalizeLevel(rootFolders, rootFiles, 0);
}

/**
 * Collects all folder paths present in a built file tree (pre-order).
 */
export function collectFolderPaths(nodes: readonly FileTreeNode[]): string[] {
  const result: string[] = [];
  const visit = (items: readonly FileTreeNode[]) => {
    for (const node of items) {
      if (node.type === 'folder') {
        result.push(node.path);
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return result;
}
