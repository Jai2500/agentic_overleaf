import { describe, expect, it } from 'vitest';
import {
  buildIncludeGraphicsSnippet,
  classifyBinaryAsset,
  formatFileSize,
  resolveSafeBlobMimeType,
} from '../src/components/BinaryAssetViewer';
import { daemonProposalPdfUrl } from '../src/api/daemon';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

describe('Binary Asset Previewer & Proposal PDF Cache-Busting', () => {
  it('classifies image, PDF, and other binary assets by extension and MIME type (blocking SVG and spoofed MIME XSS)', () => {
    expect(classifyBinaryAsset('figures/test_curve.png', 'image/png')).toBe('image');
    expect(classifyBinaryAsset('figures/photo.JPG')).toBe('image');
    expect(classifyBinaryAsset('figures/diagram.svg')).toBe('other');
    expect(classifyBinaryAsset('figures/diagram.svgz')).toBe('other');
    expect(classifyBinaryAsset('figures/diagram.svg', 'image/svg+xml')).toBe('other');
    expect(classifyBinaryAsset('figures/vector', 'image/svg+xml; charset=utf-8')).toBe('other');
    expect(classifyBinaryAsset('figures/evil.png', 'text/html')).toBe('other');
    expect(classifyBinaryAsset('figures/evil.pdf', 'text/html')).toBe('other');
    expect(classifyBinaryAsset('figures/plot.webp')).toBe('image');
    expect(classifyBinaryAsset('figures/ablation.pdf', 'application/pdf')).toBe('pdf');
    expect(classifyBinaryAsset('figures/vector_chart.PDF')).toBe('pdf');
    expect(classifyBinaryAsset('data/weights.bin', 'application/octet-stream')).toBe('other');

    // resolveSafeBlobMimeType NEVER returns text/html or image/svg+xml
    expect(resolveSafeBlobMimeType('other', 'figures/evil.png', 'text/html')).toBe(
      'application/octet-stream',
    );
    expect(resolveSafeBlobMimeType('image', 'figures/evil.png', 'text/html')).toBe('image/png');
    expect(resolveSafeBlobMimeType('image', 'figures/x.svg', 'image/svg+xml')).toBe(
      'application/octet-stream',
    );
    expect(resolveSafeBlobMimeType('pdf', 'figures/plot.pdf', 'text/html')).toBe(
      'application/pdf',
    );
  });

  it('builds valid LaTeX \\includegraphics snippets and readable file sizes', () => {
    expect(buildIncludeGraphicsSnippet('figures/test_curve.png')).toBe(
      '\\includegraphics[width=0.8\\linewidth]{figures/test_curve.png}',
    );
    expect(buildIncludeGraphicsSnippet('figures/ablation.pdf')).toBe(
      '\\includegraphics[width=0.8\\linewidth]{figures/ablation.pdf}',
    );
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(4096)).toBe('4.0 KB');
    expect(formatFileSize(2.5 * 1024 * 1024)).toBe('2.50 MB');
  });

  it('appends cache-busting buildId query param to daemonProposalPdfUrl and updates store state', () => {
    expect(daemonProposalPdfUrl('http://127.0.0.1:47821', 'prp_01')).toBe(
      'http://127.0.0.1:47821/builds/proposal/prp_01/output.pdf',
    );
    expect(daemonProposalPdfUrl('http://127.0.0.1:47821', 'prp_01', 'bld_42')).toBe(
      'http://127.0.0.1:47821/builds/proposal/prp_01/output.pdf?v=bld_42',
    );

    const store = useWorkspaceStore.getState();
    store.setProposalPreview('prp_01', 0.5, 'bld_101');
    expect(useWorkspaceStore.getState().daemon.pdfViewMode).toBe('proposal_preview');
    expect(useWorkspaceStore.getState().daemon.previewingProposalId).toBe('prp_01');
    expect(useWorkspaceStore.getState().daemon.proposalPreviewBuildId).toBe('bld_101');
    expect(useWorkspaceStore.getState().daemon.proposalPreviewPageDelta).toBe(0.5);

    store.setProposalPreview(null);
    expect(useWorkspaceStore.getState().daemon.pdfViewMode).toBe('live');
    expect(useWorkspaceStore.getState().daemon.proposalPreviewBuildId).toBeNull();
  });
});
