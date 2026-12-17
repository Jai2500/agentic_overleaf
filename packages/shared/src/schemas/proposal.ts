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

export const ConflictPolicySchema = z.enum(['reject_on_conflict', 'stage_with_conflicts']);
export type ConflictPolicy = z.infer<typeof ConflictPolicySchema>;

export const MergeWarningKindSchema = z.enum([
  'same_paragraph_coedit',
  'adjacent_sentence_coedit',
  'track_change_overlap',
  'ref_integrity_regression',
  'post_merge_syntax_error',
  'block_moved_or_deleted',
  'large_rewrite_on_drifted_base',
]);
export type MergeWarningKind = z.infer<typeof MergeWarningKindSchema>;

export const MergeWarningSeveritySchema = z.enum(['info', 'warn', 'blocking']);
export type MergeWarningSeverity = z.infer<typeof MergeWarningSeveritySchema>;

export const MergeWarningSchema = z.object({
  kind: MergeWarningKindSchema,
  severity: MergeWarningSeveritySchema,
  file_path: z.string().min(1),
  start_line: z.number().int().min(1),
  end_line: z.number().int().min(1),
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type MergeWarning = z.infer<typeof MergeWarningSchema>;

export const TrackChangeOverlapSchema = z.object({
  change_id: z.string().min(1),
  file_path: z.string().min(1),
  kind: z.enum(['insert', 'delete', 'replace']),
  author_principal_id: z.string().min(1),
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  summary: z.string(),
});
export type TrackChangeOverlap = z.infer<typeof TrackChangeOverlapSchema>;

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
    separator: z.string().max(64).optional(),
  }),
  z.object({
    kind: z.literal('manual_edit'),
    resolved_text: z.string().max(1_000_000),
  }),
  z.object({
    kind: z.literal('delegate_agent_synthesis'),
    target_agent_id: z.string().min(1).max(128),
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
  path: z.string().min(1).max(500),
  blob_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  mime_type: z.string().min(1).max(128),
  size_bytes: z.number().int().nonnegative(),
  action: z.enum(['upsert', 'delete']).default('upsert'),
});
export type ProposalAsset = z.infer<typeof ProposalAssetSchema>;

export const ProposalSchema = z.object({
  id: z.string().min(1),
  project_id: z.string().min(1),
  title: z.string().min(1).max(300),
  rationale: z.string().trim().min(1, 'Proposal rationale is required').max(8000),
  description_md: z.string().max(32_000).default(''),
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
  supersedes_proposal_ids: z.array(z.string().min(1).max(128)).max(50).default([]),
  superseded_by_proposal_id: z.string().nullable().default(null),
  merged_revision_id: z.string().nullable().default(null),
  merged_by_principal_id: z.string().nullable().default(null),
  linked_discussion_id: z.string().nullable().optional(),
  linked_comment_id: z.string().nullable().optional(),
  files_touched: z.array(z.string()).default([]),
  hunks: z.array(ProposalHunkSchema).optional(),
  proposed_assets: z.array(ProposalAssetSchema).max(100).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type Proposal = z.infer<typeof ProposalSchema>;

// ---- In-Place Proposal Revision History & Interdiffs ----

export const ProposalRevisionCompareModeSchema = z.enum(['base', 'prev']);
export type ProposalRevisionCompareMode = z.infer<typeof ProposalRevisionCompareModeSchema>;

export const ProposalRevisionChangeKindSchema = z.enum(['added', 'modified', 'deleted']);
export type ProposalRevisionChangeKind = z.infer<typeof ProposalRevisionChangeKindSchema>;

export const ProposalRevisionSummarySchema = z.object({
  revision_number: z.number().int().min(1),
  commit_oid: z.string().min(7).max(64),
  base_commit_oid: z.string().min(7).max(64),
  author_name: z.string().max(200),
  created_at: z.string(),
  subject: z.string().max(400),
  /** True when `base_commit_oid` differs from the prior revision's `base_commit_oid`. */
  rebased: z.boolean(),
});
export type ProposalRevisionSummary = z.infer<typeof ProposalRevisionSummarySchema>;

export const ProposalRevisionListResponseSchema = z.object({
  proposal_id: z.string().min(1),
  current_revision: z.number().int().min(1),
  /** True if the revision chain exceeded the server cap (e.g. 50 revisions). */
  truncated: z.boolean(),
  /** Proposal revisions ordered ascending (`v1..vN`). */
  revisions: z.array(ProposalRevisionSummarySchema),
});
export type ProposalRevisionListResponse = z.infer<typeof ProposalRevisionListResponseSchema>;

export const ProposalRevisionBinaryChangeSchema = z.object({
  path: z.string().min(1).max(500),
  change_kind: ProposalRevisionChangeKindSchema,
  before_size: z.number().int().nonnegative().nullable(),
  after_size: z.number().int().nonnegative().nullable(),
});
export type ProposalRevisionBinaryChange = z.infer<typeof ProposalRevisionBinaryChangeSchema>;

export const ProposalRevisionTextFileDiffSchema = z.object({
  before: z.string(),
  after: z.string(),
  change_kind: ProposalRevisionChangeKindSchema,
});
export type ProposalRevisionTextFileDiff = z.infer<typeof ProposalRevisionTextFileDiffSchema>;

export const ProposalRevisionDiffResponseSchema = z.object({
  proposal_id: z.string().min(1),
  revision_number: z.number().int().min(1),
  current_revision: z.number().int().min(1),
  compare_to: ProposalRevisionCompareModeSchema,
  /** `null` when comparing against `base`; `N - 1` when comparing against `prev`. */
  compared_from_revision: z.number().int().min(1).nullable(),
  from_commit_oid: z.string().min(7).max(64),
  to_commit_oid: z.string().min(7).max(64),
  rebased: z.boolean(),
  subject: z.string().max(400),
  created_at: z.string(),
  files: z.record(z.string(), ProposalRevisionTextFileDiffSchema),
  binary_changes: z.array(ProposalRevisionBinaryChangeSchema),
});
export type ProposalRevisionDiffResponse = z.infer<typeof ProposalRevisionDiffResponseSchema>;
