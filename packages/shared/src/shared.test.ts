import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN,
  DEFAULT_MAX_OPEN_PROPOSALS,
  DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND,
  DEFAULT_PROPOSAL_VISIBILITY,
  DEFAULT_SERVER_PORT,
  AddProjectMemberRequestSchema,
  CompileReportSchema,
  ConflictPolicySchema,
  CreateCommentRequestSchema,
  CreateFileRequestSchema,
  CreateProposalRequestSchema,
  DiscussionThreadSchema,
  LinkCommentRequestSchema,
  MarkDiscussionReadResponseSchema,
  MergeProposalRequestSchema,
  MergeWarningKindSchema,
  MergeWarningSchema,
  PostDiscussionMessageRequestSchema,
  PrincipalSchema,
  ProjectInviteRoleSchema,
  ProjectManifestSchema,
  ProjectMemberInfoSchema,
  ProjectMemberRoleSchema,
  ProjectPolicySchema,
  ProposalAssetSchema,
  ProposalEditHunkInputSchema,
  ProposalRevisionBinaryChangeSchema,
  ProposalRevisionCompareModeSchema,
  ProposalRevisionDiffResponseSchema,
  ProposalRevisionListResponseSchema,
  ProposalRevisionSummarySchema,
  ProposalSchema,
  PublishCompileReportRequestSchema,
  RegisterHumanRequestSchema,
  RoleInviteCodesSchema,
  RotateInviteLinkRequestSchema,
  SynthesisCardSchema,
  TrackChangeOverlapSchema,
  UpdateMemberRoleRequestSchema,
  UpdateProposalRequestSchema,
  capabilityAtLeast,
  createPrefixedId,
  fileDocKey,
  intersectCapability,
  isValidPrefixedId,
  manifestDocKey,
  parseProposalGitRef,
  proposalGitRef,
  safeRecordSchema,
  uuidv7,
} from './index.js';

describe('@colatex/shared constants & helpers', () => {
  it('exposes canonical ports and defaults from MASTER_PLAN.md', () => {
    expect(DEFAULT_SERVER_PORT).toBe(8443);
    expect(DEFAULT_DAEMON_PORT).toBe(47821);
    expect(DEFAULT_PROPOSAL_VISIBILITY).toBe('team_visible');
    expect(DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN).toBe(6);
    expect(DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND).toBe(2);
    expect(DEFAULT_MAX_OPEN_PROPOSALS).toBe(5);
  });

  it('generates canonical Git proposal refs and Yjs doc keys', () => {
    expect(proposalGitRef('prp_123')).toBe('refs/proposals/prp_123');
    expect(parseProposalGitRef('refs/proposals/prp_123')).toBe('prp_123');
    expect(parseProposalGitRef('refs/heads/main')).toBeNull();
    expect(() => proposalGitRef('   ')).toThrow();

    expect(manifestDocKey('prj_abc')).toBe('prj_abc:manifest');
    expect(manifestDocKey('abc')).toBe('prj_abc:manifest');
    expect(fileDocKey('prj_abc', 'fil_001')).toBe('prj_abc:file:fil_001');
  });

  it('generates strictly monotonic RFC 9562 UUIDv7 values and prefixed IDs', () => {
    const fixedTs = 1765670000000;
    const ids = Array.from({ length: 50 }, () => uuidv7(fixedTs));
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i] > ids[i - 1]).toBe(true);
    }

    const prpId = createPrefixedId('prp');
    expect(prpId.startsWith('prp_')).toBe(true);
    expect(isValidPrefixedId(prpId, 'prp')).toBe(true);
    expect(isValidPrefixedId(prpId, 'usr')).toBe(false);
    expect(isValidPrefixedId('bad_id')).toBe(false);
  });
});

describe('@colatex/shared schemas & permissions', () => {
  it('validates Principal and computes capability intersections', () => {
    const agent = PrincipalSchema.parse({
      id: createPrefixedId('agt'),
      kind: 'agent',
      handle: 'reviewer-alice',
      display_name: 'Methods Reviewer',
      owner_user_id: createPrefixedId('usr'),
      role_tag: 'reviewer',
      capability: 'proposer',
      harness_hint: 'claude-code',
      model_hint: 'claude-sonnet-4',
      avatar_color: '#4F46E5',
      created_at: new Date().toISOString(),
    });

    expect(agent.status).toBe('active');
    expect(capabilityAtLeast(agent.capability, 'reviewer')).toBe(true);
    expect(capabilityAtLeast(agent.capability, 'co-editor')).toBe(false);

    expect(intersectCapability('commenter', 'proposer')).toBe('reviewer');
    expect(intersectCapability('editor', 'proposer')).toBe('proposer');
    expect(intersectCapability('owner', 'co-editor', true)).toBe('observer');
  });

  it('enforces mandatory non-empty rationale on Proposal and CreateProposalRequest', () => {
    const emptyRationale = CreateProposalRequestSchema.safeParse({
      title: 'Fix typo',
      rationale: '   ',
      edits: [{ path: 'main.tex', new_content: 'hello' }],
    });
    expect(emptyRationale.success).toBe(false);

    const validProposal = ProposalSchema.parse({
      id: 'prp_019',
      project_id: 'prj_019',
      title: 'Clarify Lemma 1 proof',
      rationale: 'Makes the induction step explicit and fixes notation mismatch.',
      git_ref: proposalGitRef('prp_019'),
      base_revision_id: 'rev_019',
      base_commit_oid: '0123456789abcdef',
      head_commit_oid: 'fedcba9876543210',
      author_principal_id: 'agt_019',
      owner_user_id: 'usr_019',
      status: 'open',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    expect(validProposal.visibility).toBe('team_visible');
    expect(validProposal.mergeability).toBe('unknown');
    expect(validProposal.verification_badges.compile_status).toBe('unchecked');
  });

  it('applies canonical SOP defaults to DiscussionThread', () => {
    const thread = DiscussionThreadSchema.parse({
      id: createPrefixedId('dsc'),
      project_id: createPrefixedId('prj'),
      title: 'Should we move ablations to Appendix?',
      created_by_principal_id: createPrefixedId('usr'),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    expect(thread.stage).toBe('open_qa');
    expect(thread.max_agent_turns_without_human).toBe(6);
    expect(thread.max_turns_per_agent_per_round).toBe(2);
    expect(thread.unread_mention_count).toBeUndefined();

    const now = new Date().toISOString();
    const threadWithMentions = DiscussionThreadSchema.parse({
      id: createPrefixedId('dsc'),
      project_id: createPrefixedId('prj'),
      title: 'Please review Table 2',
      created_by_principal_id: createPrefixedId('usr'),
      created_at: now,
      updated_at: now,
      unread_mention_count: 3,
      last_mentioned_at: now,
      last_read_at: null,
    });
    expect(threadWithMentions.unread_mention_count).toBe(3);
    expect(threadWithMentions.last_mentioned_at).toBe(now);
    expect(threadWithMentions.last_read_at).toBeNull();

    const markRead = MarkDiscussionReadResponseSchema.parse({
      thread_id: threadWithMentions.id,
      last_read_at: now,
    });
    expect(markRead.thread_id).toBe(threadWithMentions.id);
    expect(markRead.last_read_at).toBe(now);
    expect(
      MarkDiscussionReadResponseSchema.safeParse({
        thread_id: threadWithMentions.id,
        last_read_at: 'not-a-timestamp',
      }).success,
    ).toBe(false);
  });

  it('validates ProposalAssetSchema and asset-only Create/UpdateProposalRequest', () => {
    const sha = 'a'.repeat(64);
    const asset = ProposalAssetSchema.parse({
      path: 'figures/loss_curve.pdf',
      blob_sha256: sha,
      mime_type: 'application/pdf',
      size_bytes: 24576,
    });
    expect(asset.action).toBe('upsert');

    // Asset-only proposal creation is valid
    const assetOnly = CreateProposalRequestSchema.safeParse({
      title: 'Add ablation plot',
      rationale: 'Adds newly generated figure for Section 4.',
      assets: [asset],
    });
    expect(assetOnly.success).toBe(true);
    if (assetOnly.success) {
      expect(assetOnly.data.edits).toEqual([]);
      expect(assetOnly.data.assets).toHaveLength(1);
    }

    // Empty edits AND empty assets is rejected
    const emptyBoth = CreateProposalRequestSchema.safeParse({
      title: 'Empty proposal',
      rationale: 'Nothing changed.',
      edits: [],
      assets: [],
    });
    expect(emptyBoth.success).toBe(false);

    // UpdateProposalRequest accepts assets without edits
    const updateReq = UpdateProposalRequestSchema.parse({
      assets: [{ ...asset, action: 'delete' }],
    });
    expect(updateReq.assets?.[0].action).toBe('delete');

    // ProposalSchema accepts proposed_assets
    const prop = ProposalSchema.parse({
      id: 'prp_020',
      project_id: 'prj_019',
      title: 'Add plot',
      rationale: 'Updated figure.',
      git_ref: proposalGitRef('prp_020'),
      base_revision_id: 'rev_019',
      base_commit_oid: '0123456789abcdef',
      head_commit_oid: 'fedcba9876543210',
      author_principal_id: 'agt_019',
      owner_user_id: 'usr_019',
      status: 'open',
      proposed_assets: [asset],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    expect(prop.proposed_assets).toHaveLength(1);
  });

  it('validates concurrency, merge warning, track-change overlap, and extended proposal DTO schemas', () => {
    expect(ConflictPolicySchema.parse('reject_on_conflict')).toBe('reject_on_conflict');
    expect(ConflictPolicySchema.parse('stage_with_conflicts')).toBe('stage_with_conflicts');
    expect(ConflictPolicySchema.safeParse('force_overwrite').success).toBe(false);

    for (const kind of [
      'same_paragraph_coedit',
      'adjacent_sentence_coedit',
      'track_change_overlap',
      'ref_integrity_regression',
      'post_merge_syntax_error',
      'block_moved_or_deleted',
      'large_rewrite_on_drifted_base',
    ] as const) {
      expect(MergeWarningKindSchema.parse(kind)).toBe(kind);
    }

    const warning = MergeWarningSchema.parse({
      kind: 'adjacent_sentence_coedit',
      severity: 'warn',
      file_path: 'sections/intro.tex',
      start_line: 12,
      end_line: 14,
      message: 'Adjacent sentences were co-edited in the same paragraph.',
      details: { paragraph_index: 2 },
    });
    expect(warning.severity).toBe('warn');

    const overlap = TrackChangeOverlapSchema.parse({
      change_id: 'tc_01',
      file_path: 'sections/intro.tex',
      kind: 'replace',
      author_principal_id: 'usr_alice',
      from: 100,
      to: 140,
      summary: 'Replace wording in intro',
    });
    expect(overlap.kind).toBe('replace');

    const createReq = CreateProposalRequestSchema.parse({
      title: 'Refine introduction',
      rationale: 'Improves clarity while anchored to rev_1.',
      base_revision_id: 'rev_1',
      base_etags: { 'sections/intro.tex': '"abc123"' },
      conflict_policy: 'reject_on_conflict',
      edits: [{ path: 'sections/intro.tex', new_content: 'Updated intro.' }],
    });
    expect(createReq.conflict_policy).toBe('reject_on_conflict');
    expect(createReq.base_etags?.['sections/intro.tex']).toBe('"abc123"');

    const updateReq = UpdateProposalRequestSchema.parse({
      base_revision_id: 'rev_2',
      apply_to: 'base',
      conflict_policy: 'stage_with_conflicts',
      edits: [{ path: 'sections/intro.tex', new_content: 'Reconciled intro.' }],
    });
    expect(updateReq.base_revision_id).toBe('rev_2');
    expect(updateReq.apply_to).toBe('base');

    const mergeReq = MergeProposalRequestSchema.parse({
      expected_live_head_vector: { fil_1: 'base64vec==' },
      expected_merged_hashes: { 'sections/intro.tex': 'deadbeef' },
      expected_proposal_revision: 3,
      expected_head_commit_oid: 'a'.repeat(40),
      acknowledge_warnings: true,
      track_change_policy: 'mark_stale',
    });
    expect(mergeReq.expected_merged_hashes?.['sections/intro.tex']).toBe('deadbeef');
    expect(mergeReq.expected_proposal_revision).toBe(3);
    expect(mergeReq.expected_head_commit_oid).toBe('a'.repeat(40));
    expect(mergeReq.acknowledge_warnings).toBe(true);
    expect(mergeReq.track_change_policy).toBe('mark_stale');

    expect(
      MergeProposalRequestSchema.safeParse({ expected_proposal_revision: 0 }).success,
    ).toBe(false);
    expect(
      MergeProposalRequestSchema.safeParse({ expected_proposal_revision: 1_000_001 }).success,
    ).toBe(false);
    expect(
      MergeProposalRequestSchema.safeParse({ expected_head_commit_oid: 'not-a-sha' }).success,
    ).toBe(false);
  });

  it('validates role-based sharing, member info, invite rotation, and extended manifest schemas', () => {
    expect(ProjectMemberRoleSchema.parse('owner')).toBe('owner');
    expect(ProjectMemberRoleSchema.parse('commenter')).toBe('commenter');
    expect(ProjectInviteRoleSchema.parse('viewer')).toBe('viewer');
    expect(ProjectInviteRoleSchema.safeParse('owner').success).toBe(false);

    const member = ProjectMemberInfoSchema.parse({
      principal_id: 'usr_alice',
      role: 'owner',
      joined_at: new Date().toISOString(),
      handle: 'alice',
      display_name: 'Alice',
      avatar_color: '#3F7A65',
      avatar_url: null,
    });
    expect(member.role).toBe('owner');

    const invites = RoleInviteCodesSchema.parse({
      editor: 'inv_editor_123',
      commenter: 'inv_commenter_123',
      viewer: 'inv_viewer_123',
    });
    expect(invites.viewer).toBe('inv_viewer_123');

    expect(UpdateMemberRoleRequestSchema.parse({ role: 'editor' }).role).toBe('editor');
    expect(RotateInviteLinkRequestSchema.parse({ role: 'commenter' }).role).toBe('commenter');
    expect(RotateInviteLinkRequestSchema.safeParse({ role: 'owner' }).success).toBe(false);

    const now = new Date().toISOString();
    const manifest = ProjectManifestSchema.parse({
      project: {
        id: 'prj_001',
        name: 'Paper',
        root_tex_file_id: null,
        git_repo_path: '/tmp/repo.git',
        head_revision_id: null,
        invite_code: '',
        created_at: now,
        updated_at: now,
      },
      files: [],
      principals: [],
      current_user_role: 'viewer',
      members: [member],
      role_invites: null,
    });
    expect(manifest.project.invite_code).toBe('');
    expect(manifest.current_user_role).toBe('viewer');
    expect(manifest.members).toHaveLength(1);
    expect(manifest.role_invites).toBeNull();
  });

  it('enforces CompileReport & PublishCompileReportRequest build_id, pdf_url, numeric, and diagnostics bounds (R4-H6)', () => {
    const now = new Date().toISOString();
    const baseReport = {
      build_id: 'bld_019test001',
      project_id: 'prj_001',
      target: { kind: 'canonical' as const },
      engine: 'pdflatex' as const,
      status: 'success' as const,
      duration_ms: 1200,
      page_count: 10,
      compiled_by_principal_id: 'usr_alice',
      created_at: now,
    };

    expect(CompileReportSchema.safeParse(baseReport).success).toBe(true);
    expect(
      CompileReportSchema.safeParse({
        ...baseReport,
        pdf_url: '/api/v1/projects/prj_001/compile/builds/bld_019test001/output.pdf',
      }).success,
    ).toBe(true);
    expect(
      CompileReportSchema.safeParse({
        ...baseReport,
        pdf_url: 'https://cdn.example.edu/papers/out.pdf',
      }).success,
    ).toBe(true);

    // Invalid build_ids rejected
    for (const badBuildId of ['ab', '../evil', 'bld/123', 'bld with space', 'a'.repeat(81)]) {
      expect(
        CompileReportSchema.safeParse({ ...baseReport, build_id: badBuildId }).success,
      ).toBe(false);
      expect(
        PublishCompileReportRequestSchema.safeParse({ ...baseReport, build_id: badBuildId })
          .success,
      ).toBe(false);
    }

    // Dangerous pdf_url schemes, traversal, encoded traversal, control bytes, userinfo, and malformed URLs rejected
    for (const badUrl of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://evil.example/out.pdf',
      '//evil.example/out.pdf',
      '/api/v1/projects/../secret',
      '/api/v1/%2e%2e/%2e%2e/secret',
      '/api/v1/projects/p1%5csecret',
      '/api/v1/projects/p1/compile/builds/bld_1/output.pdf\u0000evil',
      '/api/v1/projects/p1/compile/builds/bld_1/output.pdf\u001b[31m',
      '/api/v1/projects/p1/other',
      'https://user:pass@evil.example/out.pdf',
      'https://[invalid',
      'https://cdn.example.edu/out.pdf\u0000',
      'https://cdn.example.edu/%2e%2e/secret.pdf',
    ]) {
      expect(CompileReportSchema.safeParse({ ...baseReport, pdf_url: badUrl }).success).toBe(false);
      expect(
        PublishCompileReportRequestSchema.safeParse({ ...baseReport, pdf_url: badUrl }).success,
      ).toBe(false);
    }

    // Client publish DTO allows safe /api/v1/ path only (rejects external https://)
    expect(
      PublishCompileReportRequestSchema.safeParse({
        ...baseReport,
        pdf_url: '/api/v1/projects/prj_001/compile/builds/bld_019test001/output.pdf',
      }).success,
    ).toBe(true);
    expect(
      PublishCompileReportRequestSchema.safeParse({
        ...baseReport,
        pdf_url: 'https://evil.example/out.pdf',
      }).success,
    ).toBe(false);

    // Numeric & diagnostics bounds
    expect(CompileReportSchema.safeParse({ ...baseReport, page_count: 999_999 }).success).toBe(
      false,
    );
    expect(CompileReportSchema.safeParse({ ...baseReport, duration_ms: 9_999_999 }).success).toBe(
      false,
    );
    expect(
      CompileReportSchema.safeParse({ ...baseReport, page_count_delta: 60_000 }).success,
    ).toBe(false);

    const tooManyDiagnostics = Array.from({ length: 501 }, (_, i) => ({
      id: `d_${i}`,
      severity: 'warning' as const,
      source: 'tex' as const,
      path: 'main.tex',
      message: 'Overfull hbox',
    }));
    expect(
      CompileReportSchema.safeParse({ ...baseReport, diagnostics: tooManyDiagnostics }).success,
    ).toBe(false);
  });

  it('rejects oversized arrays and prototype-pollution keys in client-writable schemas (R4-M10)', () => {
    const now = new Date().toISOString();

    // safeRecordSchema directly rejects __proto__, constructor, prototype, and > maxEntries
    const recSchema = safeRecordSchema(CreateCommentRequestSchema.shape.file_id, 2);
    expect(recSchema.safeParse({ a: 'fil_1', b: 'fil_2' }).success).toBe(true);
    expect(recSchema.safeParse({ a: 'fil_1', b: 'fil_2', c: 'fil_3' }).success).toBe(false);
    expect(recSchema.safeParse(JSON.parse('{"__proto__":"fil_1"}')).success).toBe(false);
    expect(recSchema.safeParse(JSON.parse('{"constructor":"fil_1"}')).success).toBe(false);
    expect(recSchema.safeParse(JSON.parse('{"prototype":"fil_1"}')).success).toBe(false);

    // DTO record fields reject __proto__ / constructor / >500 entries
    expect(
      CreateProposalRequestSchema.safeParse({
        title: 'Valid title',
        rationale: 'Valid rationale',
        base_etags: JSON.parse('{"__proto__":"etag1"}'),
        edits: [{ path: 'main.tex', new_content: 'hello' }],
      }).success,
    ).toBe(false);

    expect(
      MergeProposalRequestSchema.safeParse({
        expected_live_head_vector: JSON.parse('{"constructor":"vec1"}'),
      }).success,
    ).toBe(false);

    expect(
      MergeProposalRequestSchema.safeParse({
        expected_merged_hashes: JSON.parse('{"prototype":"abc"}'),
      }).success,
    ).toBe(false);

    const tooManyResolutions: Record<string, { kind: 'accept_incoming' }> = {};
    for (let i = 0; i < 501; i++) {
      tooManyResolutions[`hnk_${i}`] = { kind: 'accept_incoming' };
    }
    expect(
      MergeProposalRequestSchema.safeParse({
        hunk_resolutions: tooManyResolutions,
      }).success,
    ).toBe(false);

    // Oversized array rejections across DTOs
    expect(
      CreateCommentRequestSchema.safeParse({
        file_id: 'fil_1',
        quote_selector: { exact: 'hello' },
        body_md: 'comment',
        mentions: Array.from({ length: 51 }, (_, i) => `user_${i}`),
      }).success,
    ).toBe(false);

    expect(
      PostDiscussionMessageRequestSchema.safeParse({
        body_md: 'message',
        referenced_hunk_ids: Array.from({ length: 101 }, (_, i) => `hnk_${i}`),
      }).success,
    ).toBe(false);

    expect(
      SynthesisCardSchema.safeParse({
        generated_at: now,
        consensus: Array.from({ length: 51 }, (_, i) => `point ${i}`),
      }).success,
    ).toBe(false);

    expect(
      CreateProposalRequestSchema.safeParse({
        title: 'Bulk edit',
        rationale: 'Too many files',
        edits: Array.from({ length: 201 }, (_, i) => ({
          path: `sections/s${i}.tex`,
          new_content: 'x',
        })),
      }).success,
    ).toBe(false);

    // Scalar bounds (page_budget_limit, invite_code, principal_id, size_bytes, hunk line ranges)
    expect(ProjectPolicySchema.safeParse({ page_budget_limit: 12 }).success).toBe(true);
    expect(ProjectPolicySchema.safeParse({ page_budget_limit: null }).success).toBe(true);
    expect(ProjectPolicySchema.safeParse({ page_budget_limit: 1e308 }).success).toBe(false);
    expect(ProjectPolicySchema.safeParse({ page_budget_limit: 50_001 }).success).toBe(false);
    expect(ProjectPolicySchema.safeParse({ page_budget_limit: Infinity }).success).toBe(false);

    expect(
      RegisterHumanRequestSchema.safeParse({
        handle: 'alice',
        display_name: 'Alice',
        invite_code: 'x'.repeat(129),
      }).success,
    ).toBe(false);

    expect(
      AddProjectMemberRequestSchema.safeParse({
        principal_id: 'u'.repeat(129),
        role: 'editor',
      }).success,
    ).toBe(false);

    expect(
      CreateFileRequestSchema.safeParse({
        path: 'figures/big.bin',
        kind: 'binary',
        size_bytes: 100_000_001,
      }).success,
    ).toBe(false);

    expect(
      ProposalEditHunkInputSchema.safeParse({
        start_line: 10,
        end_line: 5,
        expected_text: 'a',
        replacement_text: 'b',
      }).success,
    ).toBe(false);

    expect(
      ProposalEditHunkInputSchema.safeParse({
        start_line: 10_000_001,
        end_line: 10_000_002,
        expected_text: 'a',
        replacement_text: 'b',
      }).success,
    ).toBe(false);
  });

  it('validates in-place proposal revision history & interdiff schemas', () => {
    expect(ProposalRevisionCompareModeSchema.parse('base')).toBe('base');
    expect(ProposalRevisionCompareModeSchema.parse('prev')).toBe('prev');
    expect(ProposalRevisionCompareModeSchema.safeParse('head').success).toBe(false);

    const now = new Date().toISOString();
    const rev1 = ProposalRevisionSummarySchema.parse({
      revision_number: 1,
      commit_oid: 'a'.repeat(40),
      base_commit_oid: 'b'.repeat(40),
      author_name: 'Writer Agent',
      created_at: now,
      subject: 'Initial draft of Section 3',
      rebased: false,
    });
    const rev2 = ProposalRevisionSummarySchema.parse({
      revision_number: 2,
      commit_oid: 'c'.repeat(40),
      base_commit_oid: 'd'.repeat(40),
      author_name: 'Writer Agent',
      created_at: now,
      subject: 'Address reviewer feedback & rebase',
      rebased: true,
    });

    const listRes = ProposalRevisionListResponseSchema.parse({
      proposal_id: 'prp_001',
      current_revision: 2,
      truncated: false,
      revisions: [rev1, rev2],
    });
    expect(listRes.revisions).toHaveLength(2);
    expect(listRes.revisions[1].rebased).toBe(true);

    const binChange = ProposalRevisionBinaryChangeSchema.parse({
      path: 'figures/ablation.pdf',
      change_kind: 'modified',
      before_size: 12000,
      after_size: 15340,
    });
    expect(binChange.after_size).toBe(15340);

    const diffRes = ProposalRevisionDiffResponseSchema.parse({
      proposal_id: 'prp_001',
      revision_number: 2,
      current_revision: 2,
      compare_to: 'prev',
      compared_from_revision: 1,
      from_commit_oid: 'a'.repeat(40),
      to_commit_oid: 'c'.repeat(40),
      rebased: true,
      subject: 'Address reviewer feedback & rebase',
      created_at: now,
      files: {
        'sections/method.tex': {
          before: 'Old equation.',
          after: 'Improved equation.',
          change_kind: 'modified',
        },
      },
      binary_changes: [binChange],
    });
    expect(diffRes.compared_from_revision).toBe(1);
    expect(diffRes.files['sections/method.tex'].change_kind).toBe('modified');
    expect(diffRes.binary_changes).toHaveLength(1);

    // Base comparison allows compared_from_revision: null
    const baseDiffRes = ProposalRevisionDiffResponseSchema.parse({
      ...diffRes,
      compare_to: 'base',
      compared_from_revision: null,
    });
    expect(baseDiffRes.compared_from_revision).toBeNull();
  });

  it('validates LinkCommentRequestSchema for linking/unlinking discussions and proposals', () => {
    expect(LinkCommentRequestSchema.parse({ discussion_id: 'dsc_001' })).toEqual({
      discussion_id: 'dsc_001',
    });
    expect(LinkCommentRequestSchema.parse({ proposal_id: 'prp_001' })).toEqual({
      proposal_id: 'prp_001',
    });
    expect(
      LinkCommentRequestSchema.parse({ discussion_id: null, proposal_id: null }),
    ).toEqual({
      discussion_id: null,
      proposal_id: null,
    });
    expect(LinkCommentRequestSchema.safeParse({}).success).toBe(false);
    expect(LinkCommentRequestSchema.safeParse({ discussion_id: '' }).success).toBe(false);
    expect(LinkCommentRequestSchema.safeParse({ proposal_id: 'x'.repeat(129) }).success).toBe(
      false,
    );
  });
});
