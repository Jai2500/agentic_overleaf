import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  buildAnchoredOverlayHunks,
  buildSideBySideRows,
  classifyProposalFileChanges,
  collapseDiffContext,
  computeLineDiff,
  computeWordDiffTokens,
  extractExpectedMergedHashes,
  extractMinimalOverlayHunks,
  isProposalAllNoOp,
  normalizeLineEndings,
  resolveProposalFileDiffView,
} from '../src/features/lineDiff';

describe('LCS Line-Level Proposal Diff & Minimal Overlay Spans', () => {
  it('normalizes CRLF vs LF so identical content produces zero changes', () => {
    const lf = '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}';
    const crlf = lf.replace(/\n/g, '\r\n');

    expect(normalizeLineEndings(crlf)).toBe(lf);
    const diff = computeLineDiff(lf, crlf, 1);
    expect(diff.every((l) => l.kind === 'context')).toBe(true);
    expect(diff.filter((l) => l.kind !== 'context')).toHaveLength(0);
    expect(extractMinimalOverlayHunks(lf, crlf, 1)).toEqual([]);
  });

  it('produces minimal changed lines and collapses unchanged middle lines when lines 3 and 25 change in a 30-line file', () => {
    const baseLines = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} content`);
    const nextLines = [...baseLines];
    nextLines[2] = '\\usepackage{graphicx}'; // line 3
    nextLines[24] = '\\section{Results and Ablations}'; // line 25

    const baseText = baseLines.join('\n');
    const proposedText = nextLines.join('\n');

    const diff = computeLineDiff(baseText, proposedText, 1);
    const dels = diff.filter((l) => l.kind === 'del');
    const adds = diff.filter((l) => l.kind === 'add');
    const contexts = diff.filter((l) => l.kind === 'context');

    expect(dels).toEqual([{ kind: 'del', oldLine: 3, text: 'Line 3 content' }, { kind: 'del', oldLine: 25, text: 'Line 25 content' }]);
    expect(adds).toEqual([
      { kind: 'add', newLine: 3, text: '\\usepackage{graphicx}' },
      { kind: 'add', newLine: 25, text: '\\section{Results and Ablations}' },
    ]);
    expect(contexts).toHaveLength(28);

    // Smart context collapsing keeps unchanged middle collapsed instead of marking it deleted+added
    const collapsed = collapseDiffContext(diff, 2);
    const collapsedMarkers = collapsed.filter((r) => r.kind === 'collapsed');
    expect(collapsedMarkers.length).toBeGreaterThanOrEqual(1);
    // Between line 5 (3+2) and line 23 (25-2), lines 6..22 = 17 unchanged lines collapsed
    expect(collapsedMarkers[0]).toEqual({ kind: 'collapsed', hiddenCount: 17 });

    // Side-by-side keeps context neutral and aligns del/add horizontally
    const sbs = buildSideBySideRows(collapsed);
    const changeRows = sbs.filter((r) => r.kind === 'change');
    expect(changeRows).toHaveLength(2);
    expect(changeRows[0]).toEqual({
      kind: 'change',
      left: { line: 3, text: 'Line 3 content' },
      right: { line: 3, text: '\\usepackage{graphicx}' },
    });
    expect(changeRows[1]).toEqual({
      kind: 'change',
      left: { line: 25, text: 'Line 25 content' },
      right: { line: 25, text: '\\section{Results and Ablations}' },
    });

    // Inline editor overlay splits coarse hunk into 2 minimal spans (never striking out lines 4..24!)
    const overlays = extractMinimalOverlayHunks(baseText, proposedText, 1);
    expect(overlays).toEqual([
      {
        startLine: 3,
        endLine: 3,
        baseText: 'Line 3 content',
        proposedText: '\\usepackage{graphicx}',
      },
      {
        startLine: 25,
        endLine: 25,
        baseText: 'Line 25 content',
        proposedText: '\\section{Results and Ablations}',
      },
    ]);
  });

  it('handles pure insertions cleanly without marking existing lines as deleted', () => {
    const base = '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}';
    const proposed =
      '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nHello.\n\\end{document}';

    const diff = computeLineDiff(base, proposed, 1);
    expect(diff.filter((l) => l.kind === 'del')).toHaveLength(0);
    expect(diff.filter((l) => l.kind === 'add')).toEqual([
      { kind: 'add', newLine: 2, text: '\\usepackage{graphicx}' },
    ]);

    const overlays = extractMinimalOverlayHunks(base, proposed, 1);
    expect(overlays).toHaveLength(1);
    expect(overlays[0].baseText).toBe('');
    expect(overlays[0].proposedText).toBe('\\usepackage{graphicx}');
  });

  it('classifies added (NEW), modified (MOD), and deleted (DEL) proposal files accurately', () => {
    const existing = new Set(['main.tex', 'old.tex']);
    const changes = classifyProposalFileChanges(
      {
        status: 'open',
        files_touched: ['main.tex', 'method.tex', 'old.tex'],
        hunks: [
          {
            id: 'h1',
            proposal_id: 'prp_1',
            file_id: 'f1',
            file_path: 'main.tex',
            section_path: null,
            unit_kind: 'line',
            base_start_relpos: null,
            base_end_relpos: null,
            start_line: 10,
            end_line: 10,
            base_text: '% placeholder',
            proposed_text: '\\input{method}',
            canonical_text_at_eval: null,
            status: 'clean',
            syntax_risk: 'none',
          },
          {
            id: 'h2',
            proposal_id: 'prp_1',
            file_id: 'f_new',
            file_path: 'method.tex',
            section_path: null,
            unit_kind: 'line',
            base_start_relpos: null,
            base_end_relpos: null,
            start_line: 1,
            end_line: 3,
            base_text: '',
            proposed_text: '\\section{Method}\nWe propose X.\n\\label{sec:method}',
            canonical_text_at_eval: null,
            status: 'clean',
            syntax_risk: 'none',
          },
          {
            id: 'h3',
            proposal_id: 'prp_1',
            file_id: 'f_old',
            file_path: 'old.tex',
            section_path: null,
            unit_kind: 'line',
            base_start_relpos: null,
            base_end_relpos: null,
            start_line: 1,
            end_line: 2,
            base_text: '% deprecated\nOld text.',
            proposed_text: '',
            canonical_text_at_eval: null,
            status: 'clean',
            syntax_risk: 'none',
          },
        ],
      },
      existing,
    );

    expect(changes).toEqual([
      { path: 'main.tex', kind: 'text', changeKind: 'modified', addedLines: 1, deletedLines: 1 },
      { path: 'method.tex', kind: 'text', changeKind: 'added', addedLines: 3, deletedLines: 0 },
      { path: 'old.tex', kind: 'text', changeKind: 'deleted', addedLines: 0, deletedLines: 2 },
    ]);
  });

  it('classifies isolated proposed_assets (NEW FIG, UPD FIG, DEL FIG) alongside text hunks', () => {
    const existing = new Set(['main.tex', 'figures/arch.png', 'figures/legacy.pdf']);
    const changes = classifyProposalFileChanges(
      {
        status: 'open',
        files_touched: ['main.tex', 'results.tex', 'figures/new_plot.png', 'figures/arch.png', 'figures/legacy.pdf'],
        hunks: [
          {
            id: 'h1',
            proposal_id: 'prp_2',
            file_id: 'f1',
            file_path: 'main.tex',
            section_path: null,
            unit_kind: 'line',
            base_start_relpos: null,
            base_end_relpos: null,
            start_line: 12,
            end_line: 12,
            base_text: '% figure todo',
            proposed_text: '\\includegraphics{figures/new_plot.png}',
            canonical_text_at_eval: null,
            status: 'clean',
            syntax_risk: 'none',
          },
          {
            id: 'h2',
            proposal_id: 'prp_2',
            file_id: 'f_results',
            file_path: 'results.tex',
            section_path: null,
            unit_kind: 'line',
            base_start_relpos: null,
            base_end_relpos: null,
            start_line: 1,
            end_line: 2,
            base_text: '',
            proposed_text: '\\section{Results}\nSee Figure~\\ref{fig:plot}.',
            canonical_text_at_eval: null,
            status: 'clean',
            syntax_risk: 'none',
          },
        ],
        proposed_assets: [
          {
            path: 'figures/new_plot.png',
            blob_sha256: 'a'.repeat(64),
            mime_type: 'image/png',
            size_bytes: 12345,
            action: 'upsert',
          },
          {
            path: 'figures/arch.png',
            blob_sha256: 'b'.repeat(64),
            mime_type: 'image/png',
            size_bytes: 23456,
            action: 'upsert',
          },
          {
            path: 'figures/legacy.pdf',
            blob_sha256: 'c'.repeat(64),
            mime_type: 'application/pdf',
            size_bytes: 4096,
            action: 'delete',
          },
        ],
      },
      existing,
    );

    expect(changes).toEqual([
      { path: 'main.tex', kind: 'text', changeKind: 'modified', addedLines: 1, deletedLines: 1 },
      { path: 'results.tex', kind: 'text', changeKind: 'added', addedLines: 2, deletedLines: 0 },
      {
        path: 'figures/new_plot.png',
        kind: 'asset',
        changeKind: 'added',
        addedLines: 0,
        deletedLines: 0,
        asset: {
          path: 'figures/new_plot.png',
          blob_sha256: 'a'.repeat(64),
          mime_type: 'image/png',
          size_bytes: 12345,
          action: 'upsert',
        },
      },
      {
        path: 'figures/arch.png',
        kind: 'asset',
        changeKind: 'modified',
        addedLines: 0,
        deletedLines: 0,
        asset: {
          path: 'figures/arch.png',
          blob_sha256: 'b'.repeat(64),
          mime_type: 'image/png',
          size_bytes: 23456,
          action: 'upsert',
        },
      },
      {
        path: 'figures/legacy.pdf',
        kind: 'asset',
        changeKind: 'deleted',
        addedLines: 0,
        deletedLines: 0,
        asset: {
          path: 'figures/legacy.pdf',
          blob_sha256: 'c'.repeat(64),
          mime_type: 'application/pdf',
          size_bytes: 4096,
          action: 'delete',
        },
      },
    ]);
  });

  it('defaults drifted proposals to Merge Preview (live -> merged) and supports Author Diff toggle & no-op detection', () => {
    const fileDetail = {
      base: 'Para 1.\n\nPara 2 original.',
      proposed: 'Para 1 revised by agent.\n\nPara 2 original.',
      current: 'Para 1.\n\nPara 2 original. \\textcolor{blue}{Human edit!}',
      merged: 'Para 1 revised by agent.\n\nPara 2 original. \\textcolor{blue}{Human edit!}',
      merged_hash: 'hash_123',
      has_drift: true,
      no_op_merge: false,
    };

    const defaultView = resolveProposalFileDiffView(fileDetail);
    expect(defaultView.lens).toBe('merge_preview');
    expect(defaultView.canToggleLens).toBe(true);
    expect(defaultView.oldText).toBe(fileDetail.current);
    expect(defaultView.newText).toBe(fileDetail.merged);
    // Diff under Merge Preview preserves human edit as context (never a red deletion!)
    const mergeDiff = computeLineDiff(defaultView.oldText, defaultView.newText, 1);
    expect(mergeDiff.some((l) => l.kind === 'del' && l.text.includes('\\textcolor{blue}'))).toBe(false);
    expect(mergeDiff.some((l) => l.kind === 'context' && l.text.includes('\\textcolor{blue}'))).toBe(true);

    // Secondary toggle shows original base -> proposed
    const authorView = resolveProposalFileDiffView(fileDetail, 'author_diff');
    expect(authorView.lens).toBe('author_diff');
    expect(authorView.oldText).toBe(fileDetail.base);
    expect(authorView.newText).toBe(fileDetail.proposed);

    expect(extractExpectedMergedHashes({ files: { 'intro.tex': fileDetail } })).toEqual({
      'intro.tex': 'hash_123',
    });
    expect(isProposalAllNoOp({ files: { 'intro.tex': fileDetail }, proposed_assets: [] })).toBe(false);
    expect(
      isProposalAllNoOp({
        files: { 'intro.tex': { ...fileDetail, no_op_merge: true } },
        proposed_assets: [],
      }),
    ).toBe(true);
  });

  it('never reports conflicted or blocking proposals as Already on main and defaults conflicted diff view to author_diff', () => {
    const conflictedFile = {
      base: 'Original conclusion.',
      proposed: 'Agent conclusion with ablations.',
      current: 'Human conclusion with limitations.',
      merged: 'Human conclusion with limitations.', // conflict fallback places ours in merged
      has_drift: true,
      no_op_merge: true, // stale/naive server flag must be overridden
    };

    expect(
      isProposalAllNoOp({
        files: { 'sections/conclusion.tex': conflictedFile },
        proposed_assets: [],
        mergeability: 'conflicted',
      }),
    ).toBe(false);

    expect(
      isProposalAllNoOp({
        files: { 'sections/conclusion.tex': conflictedFile },
        proposed_assets: [],
        mergeability: 'auto_rebased',
        conflicts: [
          {
            id: 'h1',
            file_id: 'f1',
            file_path: 'sections/conclusion.tex',
            section_path: null,
            unit_kind: 'paragraph',
            start_line: 1,
            end_line: 1,
            base_text: conflictedFile.base,
            ours_text: conflictedFile.current,
            theirs_text: conflictedFile.proposed,
            syntax_risk: 'none',
          },
        ],
      }),
    ).toBe(false);

    expect(
      isProposalAllNoOp({
        files: { 'sections/conclusion.tex': conflictedFile },
        proposed_assets: [],
        merge_warnings: [
          {
            file_path: 'sections/conclusion.tex',
            kind: 'post_merge_syntax_error',
            severity: 'blocking',
            message: 'Unbalanced environment',
            start_line: 1,
            end_line: 1,
          },
        ],
      }),
    ).toBe(false);

    const conflictedView = resolveProposalFileDiffView(conflictedFile, undefined, true);
    expect(conflictedView.lens).toBe('author_diff');
    expect(conflictedView.oldText).toBe(conflictedFile.base);
    expect(conflictedView.newText).toBe(conflictedFile.proposed);
    expect(conflictedView.noOpMerge).toBe(false);

    // User can still explicitly switch to merge_preview if desired
    const explicitMergeView = resolveProposalFileDiffView(conflictedFile, 'merge_preview', true);
    expect(explicitMergeView.lens).toBe('merge_preview');
    expect(explicitMergeView.noOpMerge).toBe(false);
  });

  it('computes word-level diff tokens for 3-Way Clash Resolver highlighting', () => {
    const tokens = computeWordDiffTokens(
      'We define the loss using a surrogate model \\cite{kaplan20}.',
      'We define the loss using a coupled surrogate model \\cite{kaplan20, hoffmann22}.',
    );
    expect(tokens.some((t) => t.kind === 'add' && t.text.includes('coupled'))).toBe(true);
    expect(tokens.some((t) => t.kind === 'add' && t.text.includes('hoffmann22'))).toBe(true);
    expect(tokens.some((t) => t.kind === 'same' && t.text.includes('We define the loss'))).toBe(true);
  });

  it('anchors inline editor proposal overlays using live -> merged or Y.RelativePosition', () => {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('content');
    ytext.insert(0, 'Header 1\nHeader 2\nTarget line.\nFooter.');

    const overlays = buildAnchoredOverlayHunks({
      proposal: {
        id: 'prp_1',
        project_id: 'prj_1',
        revision_number: 1,
        title: 'Edit target',
        rationale: 'Clarity',
        description_md: '',
        author_principal_id: 'agt_1',
        owner_user_id: 'usr_1',
        visibility: 'team_visible',
        status: 'open',
        mergeability: 'auto_rebased',
        base_revision_id: 'rev_1',
        base_commit_oid: 'abc',
        head_commit_oid: 'def',
        git_ref: 'refs/proposals/prp_1',
        evaluated_against_head_oid: 'ghi',
        superseded_by_proposal_id: null,
        merged_revision_id: null,
        merged_by_principal_id: null,
        files_touched: ['main.tex'],
        verification_badges: {
          compile_status: 'pass',
          ref_integrity: 'ok',
          novel_claim_flags: [],
          page_delta: 0,
        },
        linked_discussion_id: null,
        supersedes_proposal_ids: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        hunks: [],
      },
      detail: {
        id: 'prp_1',
        project_id: 'prj_1',
        revision_number: 1,
        title: 'Edit target',
        rationale: 'Clarity',
        description_md: '',
        author_principal_id: 'agt_1',
        owner_user_id: 'usr_1',
        visibility: 'team_visible',
        status: 'open',
        mergeability: 'auto_rebased',
        base_revision_id: 'rev_1',
        base_commit_oid: 'abc',
        head_commit_oid: 'def',
        git_ref: 'refs/proposals/prp_1',
        evaluated_against_head_oid: 'ghi',
        superseded_by_proposal_id: null,
        merged_revision_id: null,
        merged_by_principal_id: null,
        files_touched: ['main.tex'],
        verification_badges: {
          compile_status: 'pass',
          ref_integrity: 'ok',
          novel_claim_flags: [],
          page_delta: 0,
        },
        linked_discussion_id: null,
        supersedes_proposal_ids: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        files: {
          'main.tex': {
            base: 'Target line.\nFooter.',
            proposed: 'Improved target line.\nFooter.',
            current: 'Header 1\nHeader 2\nTarget line.\nFooter.',
            merged: 'Header 1\nHeader 2\nImproved target line.\nFooter.',
            has_drift: true,
          },
        },
      },
      activeFileId: 'fil_1',
      activeFilePath: 'main.tex',
      ydoc,
      liveDocText: ytext.toString(),
    });

    // Anchored to live line 3 (not stale base line 1!)
    expect(overlays).toEqual([
      {
        startLine: 3,
        endLine: 3,
        baseText: 'Target line.',
        proposedText: 'Improved target line.',
      },
    ]);

    // Conflicted proposals must NOT vanish into empty `current -> merged` overlay
    const conflictedOverlays = buildAnchoredOverlayHunks({
      proposal: {
        id: 'prp_conflict',
        project_id: 'prj_1',
        revision_number: 1,
        title: 'Conflicted edit',
        rationale: 'Update',
        description_md: '',
        author_principal_id: 'agt_1',
        owner_user_id: 'usr_1',
        visibility: 'team_visible',
        status: 'open',
        mergeability: 'conflicted',
        base_revision_id: 'rev_1',
        base_commit_oid: 'abc',
        head_commit_oid: 'def',
        git_ref: 'refs/proposals/prp_conflict',
        evaluated_against_head_oid: 'ghi',
        superseded_by_proposal_id: null,
        merged_revision_id: null,
        merged_by_principal_id: null,
        files_touched: ['main.tex'],
        verification_badges: {
          compile_status: 'unchecked',
          ref_integrity: 'ok',
          novel_claim_flags: [],
          page_delta: null,
        },
        linked_discussion_id: null,
        supersedes_proposal_ids: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        hunks: [
          {
            id: 'h_c1',
            proposal_id: 'prp_conflict',
            file_id: 'fil_1',
            file_path: 'main.tex',
            section_path: null,
            unit_kind: 'line',
            base_start_relpos: null,
            base_end_relpos: null,
            start_line: 3,
            end_line: 3,
            base_text: 'Target line.',
            proposed_text: 'Agent conflicting line.',
            canonical_text_at_eval: null,
            status: 'conflicted',
            syntax_risk: 'none',
          },
        ],
      },
      detail: {
        id: 'prp_conflict',
        project_id: 'prj_1',
        revision_number: 1,
        title: 'Conflicted edit',
        rationale: 'Update',
        description_md: '',
        author_principal_id: 'agt_1',
        owner_user_id: 'usr_1',
        visibility: 'team_visible',
        status: 'open',
        mergeability: 'conflicted',
        base_revision_id: 'rev_1',
        base_commit_oid: 'abc',
        head_commit_oid: 'def',
        git_ref: 'refs/proposals/prp_conflict',
        evaluated_against_head_oid: 'ghi',
        superseded_by_proposal_id: null,
        merged_revision_id: null,
        merged_by_principal_id: null,
        files_touched: ['main.tex'],
        verification_badges: {
          compile_status: 'unchecked',
          ref_integrity: 'ok',
          novel_claim_flags: [],
          page_delta: null,
        },
        linked_discussion_id: null,
        supersedes_proposal_ids: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        files: {
          'main.tex': {
            base: 'Target line.',
            proposed: 'Agent conflicting line.',
            current: 'Human conflicting line.',
            merged: 'Human conflicting line.', // conflict fallback places ours into merged
            has_drift: true,
          },
        },
      },
      activeFileId: 'fil_1',
      activeFilePath: 'main.tex',
      ydoc,
      liveDocText: ytext.toString(),
    });
    expect(conflictedOverlays).toEqual([
      {
        startLine: 3,
        endLine: 3,
        baseText: 'Target line.',
        proposedText: 'Agent conflicting line.',
      },
    ]);
  });
});
