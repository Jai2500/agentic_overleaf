import { z } from 'zod';
import { DEFAULT_PROPOSAL_VISIBILITY } from '../constants.js';

export const ProposalStatusSchema = z.enum([
  'draft',
  'open',
  'merged',
  'rejected',
  'superseded',
  'withdrawn',
]);
export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

export const MergeabilityStatusSchema = z.enum([
  'unknown',
  'clean',
  'auto_rebased',
  'conflicted',
]);
export type MergeabilityStatus = z.infer<typeof MergeabilityStatusSchema>;

export const ProposalVisibilitySchema = z.enum(['team_visible', 'owner_staged']);
export type ProposalVisibility = z.infer<typeof ProposalVisibilitySchema>;

export const CompileBadgeStatusSchema = z.enum(['pass', 'warn', 'fail', 'unchecked']);
export type CompileBadgeStatus = z.infer<typeof CompileBadgeStatusSchema>;

export const RefIntegrityStatusSchema = z.enum([
  'ok',
  'missing_cite',
  'missing_ref',
  'unchecked',
]);
export type RefIntegrityStatus = z.infer<typeof RefIntegrityStatusSchema>;

export const VerificationBadgesSchema = z.object({
  compile_status: CompileBadgeStatusSchema.default('unchecked'),
  ref_integrity: RefIntegrityStatusSchema.default('unchecked'),
  novel_claim_flags: z.array(z.string()).default([]),
  missing_cites: z.array(z.string()).optional(),
  missing_refs: z.array(z.string()).optional(),
  page_delta: z.number().nullable().optional(),
});
export type VerificationBadges = z.infer<typeof VerificationBadgesSchema>;

export const DEFAULT_VERIFICATION_BADGES: VerificationBadges = {
  compile_status: 'unchecked',
  ref_integrity: 'unchecked',
  novel_claim_flags: [],
};

export const HunkUnitKindSchema = z.enum([
  'sentence',
  'paragraph',
  'math_env',
  'latex_block',
  'bib_entry',
  'binary',
  'line',
]);
export type HunkUnitKind = z.infer<typeof HunkUnitKindSchema>;

export const HunkStatusSchema = z.enum(['clean', 'auto_rebased', 'conflicted']);
export type HunkStatus = z.infer<typeof HunkStatusSchema>;

export const HunkSyntaxRiskSchema = z.enum([
  'none',
  'unbalanced_braces',
  'unbalanced_env',
  'unbalanced_math',
  'citation_changed',
]);
export type HunkSyntaxRisk = z.infer<typeof HunkSyntaxRiskSchema>;

export const ProposalHunkSchema = z.object({
  id: z.string().min(1),
  proposal_id: z.string().min(1),
  file_id: z.string().min(1),
  file_path: z.string().min(1),
  section_path: z.string().nullable().default(null),
  unit_kind: HunkUnitKindSchema.default('sentence'),
  base_start_relpos: z.string().nullable().default(null),
  base_end_relpos: z.string().nullable().default(null),
  start_line: z.number().int().min(1).optional(),
  end_line: z.number().int().min(1).optional(),
  base_text: z.string(),
  proposed_text: z.string(),
  canonical_text_at_eval: z.string().nullable().default(null),
  status: HunkStatusSchema.default('clean'),
  syntax_risk: HunkSyntaxRiskSchema.default('none'),
});
export type ProposalHunk = z.infer<typeof ProposalHunkSchema>;

export const ConflictHunkSchema = z.object({
  id: z.string().min(1),
  file_id: z.string().nullable().default(null),
  file_path: z.string().min(1),
  section_path: z.string().nullable().default(null),
  unit_kind: HunkUnitKindSchema.default('sentence'),
  start_line: z.number().int().min(1),
  end_line: z.number().int().min(1),
  base_text: z.string(),
  ours_text: z.string(),
  theirs_text: z.string(),
  syntax_risk: HunkSyntaxRiskSchema.default('none'),
});
export type ConflictHunk = z.infer<typeof ConflictHunkSchema>;

export const HunkResolutionActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('accept_canonical') }),
  z.object({ kind: z.literal('accept_incoming') }),
  z.object({
    kind: z.literal('accept_both'),
    order: z.enum(['canonical_first', 'incoming_first']),
    separator: z.string().optional(),
  }),
  z.object({
    kind: z.literal('manual_edit'),
    resolved_text: z.string(),
  }),
  z.object({
    kind: z.literal('delegate_agent_synthesis'),
    target_agent_id: z.string().min(1),
    instruction: z.string().max(2000).optional(),
  }),
]);
export type HunkResolutionAction = z.infer<typeof HunkResolutionActionSchema>;

export const ClashGroupSchema = z.object({
  id: z.string().min(1),
  file_id: z.string().min(1),
  file_path: z.string().min(1),
  start_line: z.number().int().min(1),
  end_line: z.number().int().min(1),
  proposal_ids: z.array(z.string().min(1)).min(2),
  clash_type: z.enum(['adjacent', 'overlapping']),
});
export type ClashGroup = z.infer<typeof ClashGroupSchema>;

export const ProposalAssetSchema = z.object({
  path: z.string().min(1),
  blob_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  mime_type: z.string().min(1),
  size_bytes: z.number().int().nonnegative(),
  action: z.enum(['upsert', 'delete']).default('upsert'),
});
export type ProposalAsset = z.infer<typeof ProposalAssetSchema>;

export const ProposalSchema = z.object({
  id: z.string().min(1),
  project_id: z.string().min(1),
  title: z.string().min(1).max(200),
  rationale: z.string().trim().min(1, 'Proposal rationale is required').max(4000),
  description_md: z.string().default(''),
  git_ref: z.string().startsWith('refs/proposals/'),
  revision_number: z.number().int().min(1).default(1),
  base_revision_id: z.string().min(1),
  base_commit_oid: z.string().min(7).max(64),
  head_commit_oid: z.string().min(7).max(64),
  author_principal_id: z.string().min(1),
  owner_user_id: z.string().min(1),
  visibility: ProposalVisibilitySchema.default(DEFAULT_PROPOSAL_VISIBILITY),
  status: ProposalStatusSchema,
  mergeability: MergeabilityStatusSchema.default('unknown'),
  verification_badges: VerificationBadgesSchema.default(DEFAULT_VERIFICATION_BADGES),
  evaluated_against_head_oid: z.string().nullable().default(null),
  supersedes_proposal_ids: z.array(z.string().min(1)).default([]),
  superseded_by_proposal_id: z.string().nullable().default(null),
  merged_revision_id: z.string().nullable().default(null),
  merged_by_principal_id: z.string().nullable().default(null),
  linked_discussion_id: z.string().nullable().optional(),
  linked_comment_id: z.string().nullable().optional(),
  files_touched: z.array(z.string()).default([]),
  hunks: z.array(ProposalHunkSchema).optional(),
  proposed_assets: z.array(ProposalAssetSchema).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type Proposal = z.infer<typeof ProposalSchema>;
