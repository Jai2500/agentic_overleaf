import { z } from 'zod';
import {
  DEFAULT_COMPILE_ENGINE,
  DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN,
  DEFAULT_MAX_OPEN_PROPOSALS,
  DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND,
  DEFAULT_PROPOSAL_VISIBILITY,
} from '../constants.js';
import { HumanProjectRoleSchema, PrincipalSchema } from './principal.js';

export const CompileEngineSchema = z.enum([
  'pdflatex',
  'xelatex',
  'lualatex',
  'tectonic',
  'wasm-busytex',
]);
export type CompileEngine = z.infer<typeof CompileEngineSchema>;

export const ProposalVisibilityDefaultSchema = z.enum(['team_visible', 'owner_staged']);

export const ProjectPolicySchema = z.object({
  default_proposal_visibility: ProposalVisibilityDefaultSchema.default(DEFAULT_PROPOSAL_VISIBILITY),
  agents_paused: z.boolean().default(false),
  agents_read_only: z.boolean().default(false),
  max_open_proposals_per_agent: z.number().int().min(1).max(50).default(DEFAULT_MAX_OPEN_PROPOSALS),
  max_agent_turns_without_human: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN),
  max_turns_per_agent_per_round: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND),
  page_budget_limit: z.number().finite().positive().max(50_000).nullable().optional(),
});
export type ProjectPolicy = z.infer<typeof ProjectPolicySchema>;

export const ProjectMemberRoleSchema = z.enum(['owner', 'editor', 'commenter', 'viewer']);
export type ProjectMemberRole = z.infer<typeof ProjectMemberRoleSchema>;

export const ProjectInviteRoleSchema = z.enum(['editor', 'commenter', 'viewer']);
export type ProjectInviteRole = z.infer<typeof ProjectInviteRoleSchema>;

export const ProjectMemberInfoSchema = z.object({
  principal_id: z.string().min(1),
  role: ProjectMemberRoleSchema,
  joined_at: z.string(),
  handle: z.string(),
  display_name: z.string(),
  avatar_color: z.string(),
  avatar_url: z.string().nullable().optional(),
});
export type ProjectMemberInfo = z.infer<typeof ProjectMemberInfoSchema>;

export const RoleInviteCodesSchema = z.object({
  editor: z.string(),
  commenter: z.string(),
  viewer: z.string(),
});
export type RoleInviteCodes = z.infer<typeof RoleInviteCodesSchema>;

export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(200),
  root_tex_file_id: z.string().min(1).nullable(),
  default_engine: CompileEngineSchema.default(DEFAULT_COMPILE_ENGINE),
  git_repo_path: z.string().min(1),
  head_revision_id: z.string().min(1).nullable(),
  invite_code: z.string().optional(),
  policy: ProjectPolicySchema.default({}),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const ProjectMemberSchema = z.object({
  project_id: z.string().min(1),
  principal_id: z.string().min(1),
  role: HumanProjectRoleSchema,
  joined_at: z.string().datetime(),
  principal: PrincipalSchema.optional(),
});
export type ProjectMember = z.infer<typeof ProjectMemberSchema>;

export const DocumentFileKindSchema = z.enum(['text', 'binary']);
export type DocumentFileKind = z.infer<typeof DocumentFileKindSchema>;

export const DocumentFileSchema = z.object({
  id: z.string().min(1),
  project_id: z.string().min(1),
  path: z.string().min(1),
  kind: DocumentFileKindSchema,
  mime_type: z.string().min(1),
  yjs_doc_key: z.string().min(1).nullable(),
  blob_sha256: z.string().regex(/^[0-9a-f]{64}$/i).nullable(),
  size_bytes: z.number().int().min(0).default(0),
  deleted_at: z.string().datetime().nullable().default(null),
  updated_at: z.string().datetime(),
});
export type DocumentFile = z.infer<typeof DocumentFileSchema>;

export const RevisionKindSchema = z.enum([
  'auto',
  'manual',
  'proposal_merge',
  'rollback',
  'import',
]);
export type RevisionKind = z.infer<typeof RevisionKindSchema>;

export const RevisionSchema = z.object({
  id: z.string().min(1),
  project_id: z.string().min(1),
  git_commit_oid: z.string().min(7).max(64),
  parent_commit_oids: z.array(z.string().min(7).max(64)).default([]),
  yjs_state_vectors: z.record(z.string(), z.string()).default({}),
  kind: RevisionKindSchema,
  label: z.string().max(160).nullable().default(null),
  summary: z.string().max(1000).nullable().default(null),
  created_by_principal_id: z.string().min(1),
  created_at: z.string().datetime(),
});
export type Revision = z.infer<typeof RevisionSchema>;
