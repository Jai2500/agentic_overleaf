import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN,
  DEFAULT_MAX_OPEN_PROPOSALS,
  DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND,
  DEFAULT_PROPOSAL_VISIBILITY,
  DEFAULT_SERVER_PORT,
  CreateProposalRequestSchema,
  DiscussionThreadSchema,
  PrincipalSchema,
  ProposalAssetSchema,
  ProposalSchema,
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
});
