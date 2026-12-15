import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  diffWorkspace,
  openWorkspace,
  proposeWorkspace,
  readWorkspaceMetadata,
} from '../src/worktree/bridge.js';

describe('Adapter B: workspace open + sidecars + local edit + propose', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('syncs canonical files + read-only .colatex/ sidecars and publishes/updates isolated Proposals', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-ws-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const createdPayloads: Array<Record<string, unknown>> = [];
    const updatedPayloads: Array<{ id: string; body: Record<string, unknown> }> = [];
    const fileFetchRevs: Array<{ path: string; rev: string | null }> = [];
    let authHeaderSeen = '';

    const mockHub = http.createServer(async (req, res) => {
      authHeaderSeen = String(req.headers.authorization ?? '');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_neurips/manifest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            project: {
              id: 'prj_neurips',
              name: 'NeurIPS 2026 Draft',
              root_tex_file_id: 'fil_main',
              default_engine: 'pdflatex',
              git_repo_path: 'repos/prj_neurips.git',
              head_revision_id: 'rev_010',
              policy: {},
              created_at: '2026-12-14T00:00:00.000Z',
              updated_at: '2026-12-14T00:00:00.000Z',
            },
            files: [
              {
                id: 'fil_main',
                project_id: 'prj_neurips',
                path: 'main.tex',
                kind: 'text',
                mime_type: 'text/x-tex',
                yjs_doc_key: 'prj_neurips:file:fil_main',
                blob_sha256: null,
                size_bytes: 120,
                deleted_at: null,
                updated_at: '2026-12-14T00:00:00.000Z',
              },
              {
                id: 'fil_method',
                project_id: 'prj_neurips',
                path: 'sections/method.tex',
                kind: 'text',
                mime_type: 'text/x-tex',
                yjs_doc_key: 'prj_neurips:file:fil_method',
                blob_sha256: null,
                size_bytes: 90,
                deleted_at: null,
                updated_at: '2026-12-14T00:00:00.000Z',
              },
            ],
            principals: [],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_neurips/files/main.tex') {
        fileFetchRevs.push({ path: 'main.tex', rev: url.searchParams.get('rev') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            path: 'main.tex',
            content: '\\documentclass{article}\n\\begin{document}\n\\input{sections/method}\n\\end{document}\n',
          }),
        );
        return;
      }

      if (
        req.method === 'GET' &&
        url.pathname === '/api/v1/projects/prj_neurips/files/sections/method.tex'
      ) {
        fileFetchRevs.push({ path: 'sections/method.tex', rev: url.searchParams.get('rev') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            path: 'sections/method.tex',
            content: '\\section{Method}\nWe solve $\\theta^* = \\argmin L(\\theta)$.\n',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_neurips/diagnostics/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            build_id: 'bld_01',
            project_id: 'prj_neurips',
            target: { kind: 'canonical' },
            engine: 'pdflatex',
            status: 'failed',
            duration_ms: 420,
            page_count: null,
            diagnostics: [
              {
                id: 'dig_1',
                severity: 'error',
                source: 'tex',
                file_id: 'fil_method',
                path: 'sections/method.tex',
                line: 2,
                column: null,
                message: 'Undefined control sequence: \\argmin',
                raw_excerpt: 'l.2 \\argmin',
                anchor_relpos: null,
              },
            ],
            compiled_by_principal_id: 'usr_alice',
            created_at: '2026-12-14T00:01:00.000Z',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_neurips/comments') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              thread_id: 'thr_1',
              file_path: 'sections/method.tex',
              status: 'open',
              comments: [{ id: 'cmt_1', body_md: 'Please define \\argmin.' }],
            },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_neurips/discussions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'dsc_1',
              project_id: 'prj_neurips',
              scope_type: 'section',
              scope_ref: 'sec:method',
              title: 'Notation cleanup',
              topics: ['#methodology'],
              status: 'open',
              stage: 'awaiting_human',
              blind_round_deadline: null,
              synthesis_card: {
                generated_at: '2026-12-14T00:02:00.000Z',
                consensus: ['Use \\operatorname*{arg\\,min} consistently.'],
                unresolved_tradeoffs: [],
                options: [],
                open_human_questions: ['Keep custom macro in preamble?'],
                linked_proposal_ids: [],
              },
              promoted_from_comment_thread_id: null,
              max_agent_turns_without_human: 6,
              max_turns_per_agent_per_round: 2,
              agent_turns_since_human: 2,
              linked_proposal_ids: [],
              created_by_principal_id: 'usr_alice',
              created_at: '2026-12-14T00:00:00.000Z',
              updated_at: '2026-12-14T00:02:00.000Z',
            },
          ]),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/projects/prj_neurips/proposals') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        createdPayloads.push(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'prp_019a',
            project_id: 'prj_neurips',
            title: body.title,
            rationale: body.rationale,
            description_md: '',
            git_ref: 'refs/proposals/prp_019a',
            revision_number: 1,
            base_revision_id: 'rev_010',
            base_commit_oid: 'abcdef1234567',
            head_commit_oid: '1234567abcdef',
            author_principal_id: 'agt_fixer',
            owner_user_id: 'usr_alice',
            visibility: 'team_visible',
            status: 'open',
            mergeability: 'clean',
            verification_badges: {
              compile_status: 'unchecked',
              ref_integrity: 'unchecked',
              novel_claim_flags: [],
            },
            evaluated_against_head_oid: null,
            supersedes_proposal_ids: [],
            superseded_by_proposal_id: null,
            merged_revision_id: null,
            merged_by_principal_id: null,
            files_touched: ['sections/method.tex'],
            created_at: '2026-12-14T00:03:00.000Z',
            updated_at: '2026-12-14T00:03:00.000Z',
          }),
        );
        return;
      }

      if (
        req.method === 'PATCH' &&
        url.pathname === '/api/v1/projects/prj_neurips/proposals/prp_019a'
      ) {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        updatedPayloads.push({ id: 'prp_019a', body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'prp_019a',
            project_id: 'prj_neurips',
            title: body.title ?? 'Fix argmin macro',
            rationale: 'Updated rationale',
            description_md: '',
            git_ref: 'refs/proposals/prp_019a',
            revision_number: 2,
            base_revision_id: 'rev_010',
            base_commit_oid: 'abcdef1234567',
            head_commit_oid: '9999999abcdef',
            author_principal_id: 'agt_fixer',
            owner_user_id: 'usr_alice',
            visibility: 'team_visible',
            status: 'open',
            mergeability: 'conflicted',
            verification_badges: {
              compile_status: 'unchecked',
              ref_integrity: 'unchecked',
              novel_claim_flags: [],
            },
            evaluated_against_head_oid: 'fedcba7654321',
            supersedes_proposal_ids: [],
            superseded_by_proposal_id: null,
            merged_revision_id: null,
            merged_by_principal_id: null,
            files_touched: ['sections/method.tex'],
            hunks: [
              {
                id: 'hnk_1',
                proposal_id: 'prp_019a',
                file_id: 'fil_method',
                file_path: 'sections/method.tex',
                section_path: 'Method',
                unit_kind: 'sentence',
                base_start_relpos: null,
                base_end_relpos: null,
                start_line: 2,
                end_line: 2,
                base_text: 'We solve $\\theta^* = \\argmin L(\\theta)$.',
                canonical_text_at_eval: 'We solve $\\theta^* = \\min L(\\theta)$.',
                proposed_text: 'We solve $\\theta^* = \\operatorname*{arg\\,min} L(\\theta)$.',
                status: 'conflicted',
                syntax_risk: 'none',
              },
            ],
            created_at: '2026-12-14T00:03:00.000Z',
            updated_at: '2026-12-14T00:04:00.000Z',
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => mockHub.close(() => resolve())));
    const hubPort = (mockHub.address() as AddressInfo).port;
    const wsDir = path.join(tmp, 'agent-ws');

    // 1. Open workspace
    const opened = await openWorkspace({
      hubUrl: `http://127.0.0.1:${hubPort}`,
      projectId: 'prj_neurips',
      token: 'colatex_agt_test123',
      dir: wsDir,
    });

    expect(authHeaderSeen).toBe('Bearer colatex_agt_test123');
    expect(opened.syncedFiles).toEqual(['main.tex', 'sections/method.tex']);
    expect(opened.sidecarFiles).toEqual([
      '.colatex/status.json',
      '.colatex/proposals.json',
      '.colatex/diagnostics.json',
      '.colatex/comments.json',
      '.colatex/track-changes.json',
      '.colatex/discussions.md',
    ]);

    // Verify 404 on /track-changes degrades cleanly to an empty array sidecar
    const trackChangesSidecar = JSON.parse(
      await fs.readFile(path.join(wsDir, '.colatex/track-changes.json'), 'utf8'),
    );
    expect(trackChangesSidecar).toEqual([]);

    // Verify sidecars content & read-only mode
    const diagSidecar = JSON.parse(
      await fs.readFile(path.join(wsDir, '.colatex/diagnostics.json'), 'utf8'),
    );
    expect(diagSidecar.diagnostics[0].message).toContain('\\argmin');

    const discMd = await fs.readFile(path.join(wsDir, '.colatex/discussions.md'), 'utf8');
    expect(discMd).toContain('Notation cleanup');
    expect(discMd).toContain('Pinned Synthesis Card');

    // 2. Propose with no changes -> skipped
    const noOp = await proposeWorkspace({
      dir: wsDir,
      title: 'No-op',
      rationale: 'Nothing changed',
      token: 'colatex_agt_test123',
    });
    expect(noOp.skipped).toBe(true);

    // 3. Edit sections/method.tex & drop ignored TeX build artifacts
    await fs.writeFile(
      path.join(wsDir, 'sections/method.tex'),
      '\\section{Method}\nWe solve $\\theta^* = \\operatorname*{arg\\,min} L(\\theta)$.\n',
    );
    await fs.writeFile(path.join(wsDir, 'main.aux'), '% transient aux\n');
    await fs.writeFile(path.join(wsDir, 'main.log'), 'transient log\n');

    const diff = await diffWorkspace(wsDir);
    expect(diff.changedFiles.map((f) => f.path)).toEqual(['sections/method.tex']);
    // Hub API enforces mutual exclusion between new_content and hunks on each ProposalFileEditInput
    expect(diff.edits[0].new_content).toContain('\\operatorname*{arg\\,min}');
    expect(diff.edits[0].hunks).toBeUndefined();
    expect(diff.changedFiles[0].hunks?.[0].start_line).toBe(2);
    expect(diff.changedFiles[0].hunks?.[0].expected_text).toContain('\\argmin');
    expect(diff.changedFiles[0].hunks?.[0].replacement_text).toContain('\\operatorname*{arg\\,min}');
    expect(fileFetchRevs).toEqual([
      { path: 'main.tex', rev: 'rev_010' },
      { path: 'sections/method.tex', rev: 'rev_010' },
    ]);

    // 4. Publish new proposal
    const created = await proposeWorkspace({
      dir: wsDir,
      title: 'Fix argmin macro',
      rationale: 'Resolves undefined control sequence error reported in diagnostics.json.',
      token: 'colatex_agt_test123',
    });
    expect(created.skipped).toBe(false);
    expect(created.action).toBe('created');
    expect(created.proposal?.id).toBe('prp_019a');
    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0].base_revision_id).toBe('rev_010');
    expect(createdPayloads[0].conflict_policy).toBe('stage_with_conflicts');

    // Workspace metadata records active_proposal_id
    const metaAfterCreate = await readWorkspaceMetadata(wsDir);
    expect(metaAfterCreate.active_proposal_id).toBe('prp_019a');

    // 5. Subsequent propose updates existing proposal and writes CONFLICTS.md on conflict
    await fs.writeFile(
      path.join(wsDir, 'sections/method.tex'),
      '\\section{Method}\nWe solve $\\theta^* = \\operatorname*{arg\\,min}_{\\theta} L(\\theta)$.\n',
    );
    const updated = await proposeWorkspace({
      dir: wsDir,
      rationale: 'Specify minimization variable theta.',
      token: 'colatex_agt_test123',
    });
    expect(updated.action).toBe('updated');
    expect(updatedPayloads).toHaveLength(1);
    expect(updatedPayloads[0].id).toBe('prp_019a');
    expect(updatedPayloads[0].body.base_revision_id).toBe('rev_010');
    expect(updatedPayloads[0].body.conflict_policy).toBe('stage_with_conflicts');

    const conflictsMd = await fs.readFile(path.join(wsDir, '.colatex/CONFLICTS.md'), 'utf8');
    expect(conflictsMd).toContain('Merge Conflicts for Proposal `prp_019a`');
    expect(conflictsMd).toContain('sections/method.tex');
  });
});
