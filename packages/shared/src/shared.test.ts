import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN,
  DEFAULT_MAX_OPEN_PROPOSALS,
  DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND,
  DEFAULT_PROPOSAL_VISIBILITY,
  DEFAULT_SERVER_PORT,
  ConflictPolicySchema,
  CreateProposalRequestSchema,
  DiscussionThreadSchema,
  MergeProposalRequestSchema,
  MergeWarningKindSchema,
  MergeWarningSchema,
  PrincipalSchema,
  ProjectInviteRoleSchema,
  ProjectManifestSchema,
  ProjectMemberInfoSchema,
  ProjectMemberRoleSchema,
  ProposalAssetSchema,
  ProposalSchema,
  RoleInviteCodesSchema,
  RotateInviteLinkRequestSchema,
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
      acknowledge_warnings: true,
      track_change_policy: 'mark_stale',
    });
    expect(mergeReq.expected_merged_hashes?.['sections/intro.tex']).toBe('deadbeef');
    expect(mergeReq.acknowledge_warnings).toBe(true);
    expect(mergeReq.track_change_policy).toBe('mark_stale');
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
});
