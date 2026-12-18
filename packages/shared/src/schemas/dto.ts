import { z } from 'zod';
import {
  DEFAULT_AGENT_CAPABILITY,
  DEFAULT_COMPILE_ENGINE,
  DEFAULT_PROPOSAL_VISIBILITY,
  DEFAULT_SOFT_LEASE_MAX_TTL_SECONDS,
} from '../constants.js';
import {
  CommentCategorySchema,
  CommentStatusSchema,
  TextQuoteSelectorSchema,
} from './comment.js';
import { CompileReportSchema, SafeClientPdfUrlSchema } from './compile.js';
import {
  DiscussionMessageTypeSchema,
  DiscussionScopeTypeSchema,
  DiscussionStageSchema,
  EndorsementKindSchema,
  SynthesisCardSchema,
} from './discussion.js';
import {
  AgentCapabilitySchema,
  AgentScopeGrantSchema,
  HumanProjectRoleSchema,
  PrincipalSchema,
  PrincipalStatusSchema,
} from './principal.js';
import {
  CompileEngineSchema,
  DocumentFileKindSchema,
  DocumentFileSchema,
  ProjectInviteRoleSchema,
  ProjectMemberInfoSchema,
  ProjectMemberRoleSchema,
  ProjectPolicySchema,
  ProjectSchema,
  RevisionKindSchema,
  RoleInviteCodesSchema,
} from './project.js';
import {
  ConflictPolicySchema,
  HunkResolutionActionSchema,
  ProposalAssetSchema,
  ProposalStatusSchema,
  ProposalVisibilitySchema,
} from './proposal.js';
import { safeRecordSchema } from './safeRecord.js';

// ---- Error Envelope ----

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

// ---- Auth & Session DTOs ----

export const RegisterHumanRequestSchema = z.object({
  handle: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/i),
  display_name: z.string().min(1).max(120),
  passphrase: z.string().min(4).max(256).optional(),
  invite_code: z.string().min(1).max(128).optional(),
  avatar_color: z.string().max(32).optional(),
});
export type RegisterHumanRequest = z.infer<typeof RegisterHumanRequestSchema>;

export const AuthSessionResponseSchema = z.object({
  principal: PrincipalSchema,
  token: z.string().min(1),
});
export type AuthSessionResponse = z.infer<typeof AuthSessionResponseSchema>;

// ---- Project & File DTOs ----

export const CreateProjectRequestSchema = z.object({
  name: z.string().min(1).max(200),
  default_engine: CompileEngineSchema.default(DEFAULT_COMPILE_ENGINE),
  default_proposal_visibility: ProposalVisibilitySchema.default(DEFAULT_PROPOSAL_VISIBILITY),
  template: z.enum(['blank', 'article', 'neurips']).default('article'),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const UpdateProjectPolicyRequestSchema = ProjectPolicySchema.partial();
export type UpdateProjectPolicyRequest = z.infer<typeof UpdateProjectPolicyRequestSchema>;

export const CreateFileRequestSchema = z.object({
  path: z.string().min(1).max(500),
  kind: DocumentFileKindSchema.default('text'),
  mime_type: z.string().min(1).max(128).default('text/x-tex'),
  initial_content: z.string().max(5_000_000).optional(),
  blob_sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  size_bytes: z.number().int().min(0).max(100_000_000).optional(),
});
export type CreateFileRequest = z.infer<typeof CreateFileRequestSchema>;

export const RenameFileRequestSchema = z.object({
  new_path: z.string().min(1).max(500),
});
export type RenameFileRequest = z.infer<typeof RenameFileRequestSchema>;

export const ProjectManifestResponseSchema = z.object({
  project: ProjectSchema,
  files: z.array(DocumentFileSchema),
  principals: z.array(PrincipalSchema),
  current_user_role: ProjectMemberRoleSchema.optional(),
  members: z.array(ProjectMemberInfoSchema).optional(),
  role_invites: RoleInviteCodesSchema.nullable().optional(),
});
export type ProjectManifestResponse = z.infer<typeof ProjectManifestResponseSchema>;
export const ProjectManifestSchema = ProjectManifestResponseSchema;
export type ProjectManifest = ProjectManifestResponse;

// ---- Agent Onboarding DTOs ----

export const RegisterAgentRequestSchema = z.object({
  handle: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/i),
  display_name: z.string().min(1).max(120),
  role_tag: z.string().max(64).default('reviewer'),
  capability: AgentCapabilitySchema.default(DEFAULT_AGENT_CAPABILITY),
  harness_hint: z.string().max(64).nullable().optional(),
  model_hint: z.string().max(120).nullable().optional(),
  scope: AgentScopeGrantSchema.omit({ project_id: true }).partial().optional(),
});
export type RegisterAgentRequest = z.infer<typeof RegisterAgentRequestSchema>;

export const RegisterAgentResponseSchema = z.object({
  principal: PrincipalSchema,
  agent_token: z.string().startsWith('colatex_agt_'),
  mcp_config: z.record(z.string(), z.unknown()),
  cli_command: z.string(),
});
export type RegisterAgentResponse = z.infer<typeof RegisterAgentResponseSchema>;

export const UpdateAgentRequestSchema = z.object({
  status: PrincipalStatusSchema.optional(),
  capability: AgentCapabilitySchema.optional(),
  role_tag: z.string().max(64).optional(),
  scope: AgentScopeGrantSchema.omit({ project_id: true }).partial().optional(),
});
export type UpdateAgentRequest = z.infer<typeof UpdateAgentRequestSchema>;

export const AddProjectMemberRequestSchema = z.object({
  principal_id: z.string().min(1).max(128),
  role: HumanProjectRoleSchema,
});
export type AddProjectMemberRequest = z.infer<typeof AddProjectMemberRequestSchema>;

export const UpdateMemberRoleRequestSchema = z.object({
  role: ProjectMemberRoleSchema,
});
export type UpdateMemberRoleRequest = z.infer<typeof UpdateMemberRoleRequestSchema>;

export const RotateInviteLinkRequestSchema = z.object({
  role: ProjectInviteRoleSchema,
});
export type RotateInviteLinkRequest = z.infer<typeof RotateInviteLinkRequestSchema>;

// ---- Proposal DTOs ----

export const ProposalEditHunkInputSchema = z
  .object({
    start_line: z.number().int().min(1).max(10_000_000),
    end_line: z.number().int().min(1).max(10_000_000),
    expected_text: z.string().max(1_000_000),
    replacement_text: z.string().max(1_000_000),
  })
  .refine((h) => h.end_line >= h.start_line, {
    message: 'end_line must be >= start_line',
    path: ['end_line'],
  });
export type ProposalEditHunkInput = z.infer<typeof ProposalEditHunkInputSchema>;

export const ProposalFileEditInputSchema = z.object({
  path: z.string().min(1).max(500),
  /** Full replacement content (optional alternative to hunk-based edits). */
  new_content: z.string().max(5_000_000).optional(),
  hunks: z.array(ProposalEditHunkInputSchema).max(500).optional(),
});
export type ProposalFileEditInput = z.infer<typeof ProposalFileEditInputSchema>;

export const CreateProposalRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    rationale: z.string().trim().min(1, 'Proposal rationale is mandatory').max(8000),
    description_md: z.string().max(32_000).default(''),
    base_revision_id: z.string().min(1).max(128).optional(),
    base_etags: safeRecordSchema(z.string().max(256), 500).optional(),
    conflict_policy: ConflictPolicySchema.optional(),
    visibility: ProposalVisibilitySchema.optional(),
    linked_discussion_id: z.string().min(1).max(128).optional(),
    linked_comment_id: z.string().min(1).max(128).optional(),
    supersedes_proposal_ids: z.array(z.string().min(1).max(128)).max(50).default([]),
    edits: z.array(ProposalFileEditInputSchema).max(200).default([]),
    assets: z.array(ProposalAssetSchema).max(100).optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
  })
  .refine(
    (data) => data.edits.length > 0 || (data.assets !== undefined && data.assets.length > 0),
    {
      message: 'Proposal must include at least one file edit or proposed asset',
      path: ['edits'],
    },
  );
export type CreateProposalRequest = z.infer<typeof CreateProposalRequestSchema>;

export const UpdateProposalRequestSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  rationale_append: z.string().trim().min(1).max(4000).optional(),
  base_revision_id: z.string().min(1).max(128).optional(),
  apply_to: z.enum(['proposal_head', 'base']).optional(),
  conflict_policy: ConflictPolicySchema.optional(),
  rebase_to_latest: z.boolean().optional(),
  edits: z.array(ProposalFileEditInputSchema).max(200).optional(),
  assets: z.array(ProposalAssetSchema).max(100).optional(),
  status: z.enum(['draft', 'open', 'withdrawn']).optional(),
  idempotency_key: z.string().min(1).max(128).optional(),
});
export type UpdateProposalRequest = z.infer<typeof UpdateProposalRequestSchema>;

export const UpdateProposalVisibilityRequestSchema = z.object({
  visibility: ProposalVisibilitySchema,
});
export type UpdateProposalVisibilityRequest = z.infer<
  typeof UpdateProposalVisibilityRequestSchema
>;

export const MergeProposalRequestSchema = z.object({
  expected_live_head_vector: safeRecordSchema(z.string().max(16_384), 500).optional(),
  expected_merged_hashes: safeRecordSchema(z.string().max(256), 500).optional(),
  expected_proposal_revision: z.number().int().min(1).max(1_000_000).optional(),
  expected_head_commit_oid: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
  acknowledge_warnings: z.boolean().optional(),
  track_change_policy: z.enum(['block_on_overlap', 'mark_stale']).optional(),
  hunk_resolutions: safeRecordSchema(HunkResolutionActionSchema, 500).default({}),
  commit_message: z.string().max(1000).optional(),
  idempotency_key: z.string().min(1).max(128).optional(),
});
export type MergeProposalRequest = z.infer<typeof MergeProposalRequestSchema>;

export const RejectProposalRequestSchema = z.object({
  reason: z.string().max(2000).optional(),
  request_revision: z.boolean().default(false),
});
export type RejectProposalRequest = z.infer<typeof RejectProposalRequestSchema>;

export const ListProposalsQuerySchema = z.object({
  status: ProposalStatusSchema.optional(),
  visibility: ProposalVisibilitySchema.optional(),
  author_principal_id: z.string().optional(),
});
export type ListProposalsQuery = z.infer<typeof ListProposalsQuerySchema>;

// ---- Comment DTOs ----

export const CreateCommentRequestSchema = z.object({
  file_id: z.string().min(1).max(128),
  proposal_id: z.string().min(1).max(128).nullable().optional(),
  thread_id: z.string().min(1).max(128).optional(),
  anchor_start_relpos: z.string().max(4096).default(''),
  anchor_end_relpos: z.string().max(4096).default(''),
  quote_selector: TextQuoteSelectorSchema,
  fallback_start_line: z.number().int().min(1).optional(),
  fallback_end_line: z.number().int().min(1).optional(),
  base_revision_id: z.string().min(1).max(128).optional(),
  category: CommentCategorySchema.default('comment'),
  body_md: z.string().trim().min(1).max(32_000),
  mentions: z.array(z.string().max(80)).max(50).default([]),
  idempotency_key: z.string().min(1).max(128).optional(),
});
export type CreateCommentRequest = z.infer<typeof CreateCommentRequestSchema>;

export const UpdateCommentStatusRequestSchema = z.object({
  status: CommentStatusSchema,
});
export type UpdateCommentStatusRequest = z.infer<typeof UpdateCommentStatusRequestSchema>;

export const PromoteCommentRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  topics: z.array(z.string().max(80)).max(50).default([]),
  initial_stage: z.enum(['framing', 'blind_propose', 'open_qa']).default('open_qa'),
  invited_handles: z.array(z.string().max(80)).max(50).default([]),
});
export type PromoteCommentRequest = z.infer<typeof PromoteCommentRequestSchema>;

export const LinkCommentRequestSchema = z
  .object({
    discussion_id: z.string().min(1).max(128).nullable().optional(),
    proposal_id: z.string().min(1).max(128).nullable().optional(),
  })
  .refine(
    (data) => data.discussion_id !== undefined || data.proposal_id !== undefined,
    { message: 'Provide at least one of discussion_id or proposal_id' },
  );
export type LinkCommentRequest = z.infer<typeof LinkCommentRequestSchema>;

// ---- Discussion DTOs ----

export const CreateDiscussionRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  scope_type: DiscussionScopeTypeSchema.default('project'),
  scope_ref: z.string().max(500).nullable().optional(),
  topics: z.array(z.string().max(80)).max(50).default([]),
  stage: DiscussionStageSchema.default('open_qa'),
  blind_round_deadline: z.string().datetime().nullable().optional(),
  initial_message: z
    .object({
      message_type: DiscussionMessageTypeSchema.default('comment'),
      body_md: z.string().trim().min(1).max(64_000),
      mentions: z.array(z.string().max(80)).max(50).default([]),
    })
    .optional(),
  idempotency_key: z.string().min(1).max(128).optional(),
});
export type CreateDiscussionRequest = z.infer<typeof CreateDiscussionRequestSchema>;

export const PostDiscussionMessageRequestSchema = z.object({
  in_reply_to_id: z.string().min(1).max(128).nullable().optional(),
  message_type: DiscussionMessageTypeSchema.default('comment'),
  body_md: z.string().trim().min(1).max(64_000),
  mentions: z.array(z.string().max(80)).max(50).default([]),
  referenced_hunk_ids: z.array(z.string().max(128)).max(100).default([]),
  linked_proposal_ids: z.array(z.string().max(128)).max(50).default([]),
  idempotency_key: z.string().min(1).max(128).optional(),
});
export type PostDiscussionMessageRequest = z.infer<typeof PostDiscussionMessageRequestSchema>;

export const EndorseMessageRequestSchema = z.object({
  kind: EndorsementKindSchema.default('agree'),
});
export type EndorseMessageRequest = z.infer<typeof EndorseMessageRequestSchema>;

export const UpdateDiscussionStageRequestSchema = z.object({
  stage: DiscussionStageSchema,
  blind_round_deadline: z.string().datetime().nullable().optional(),
  synthesis_card: SynthesisCardSchema.nullable().optional(),
});
export type UpdateDiscussionStageRequest = z.infer<typeof UpdateDiscussionStageRequestSchema>;

// ---- Compile & Diagnostics DTOs ----

export const PublishCompileReportRequestSchema = CompileReportSchema.omit({
  compiled_by_principal_id: true,
  created_at: true,
  pdf_url: true,
}).extend({
  pdf_url: SafeClientPdfUrlSchema.optional(),
  compiled_by_principal_id: z.string().min(1).max(128).optional(),
  created_at: z.string().datetime().optional(),
});
export type PublishCompileReportRequest = z.infer<typeof PublishCompileReportRequestSchema>;

// ---- Revision & Lease DTOs ----

export const CreateRevisionRequestSchema = z.object({
  kind: RevisionKindSchema.default('manual'),
  label: z.string().max(160).nullable().optional(),
  summary: z.string().max(1000).nullable().optional(),
});
export type CreateRevisionRequest = z.infer<typeof CreateRevisionRequestSchema>;

export const AcquireSoftLeaseRequestSchema = z.object({
  path: z.string().min(1).max(500),
  section_id: z.string().max(256).nullable().optional(),
  intent: z.string().trim().min(1).max(300),
  ttl_seconds: z
    .number()
    .int()
    .min(10)
    .max(DEFAULT_SOFT_LEASE_MAX_TTL_SECONDS)
    .default(120),
});
export type AcquireSoftLeaseRequest = z.infer<typeof AcquireSoftLeaseRequestSchema>;
