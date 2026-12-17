import { z } from 'zod';

export const PrincipalKindSchema = z.enum(['human', 'agent']);
export type PrincipalKind = z.infer<typeof PrincipalKindSchema>;

export const AgentCapabilitySchema = z.enum(['observer', 'reviewer', 'proposer', 'co-editor']);
export type AgentCapability = z.infer<typeof AgentCapabilitySchema>;

export const PrincipalStatusSchema = z.enum(['active', 'paused', 'revoked']);
export type PrincipalStatus = z.infer<typeof PrincipalStatusSchema>;

export const HumanProjectRoleSchema = z.enum(['owner', 'editor', 'commenter', 'viewer']);
export type HumanProjectRole = z.infer<typeof HumanProjectRoleSchema>;

export const AgentSubscriptionFilterSchema = z.object({
  mentions: z.boolean().default(true),
  topics: z.array(z.string().max(80)).max(50).default([]),
  paths: z.array(z.string().max(500)).max(100).default([]),
  compile_diagnostics: z.boolean().default(false),
});
export type AgentSubscriptionFilter = z.infer<typeof AgentSubscriptionFilterSchema>;

export const AgentScopeGrantSchema = z.object({
  project_id: z.string().min(1),
  allow_paths: z.array(z.string().max(500)).max(100).default(['**']),
  deny_paths: z.array(z.string().max(500)).max(100).default([]),
  allow_sections: z.array(z.string().max(200)).max(100).optional(),
  co_edit_branch: z.string().max(200).optional(),
  can_trigger_webhooks: z.boolean().default(false),
  subscriptions: AgentSubscriptionFilterSchema.default({}),
});
export type AgentScopeGrant = z.infer<typeof AgentScopeGrantSchema>;

export const PrincipalSchema = z.object({
  id: z.string().min(1),
  kind: PrincipalKindSchema,
  handle: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'Handle must start with alphanumeric and contain only [a-z0-9._-]'),
  display_name: z.string().min(1).max(120),
  owner_user_id: z.string().min(1).nullable(),
  role_tag: z.string().max(64).nullable(),
  capability: AgentCapabilitySchema.nullable(),
  harness_hint: z.string().max(64).nullable().optional(),
  model_hint: z.string().max(120).nullable().optional(),
  avatar_color: z.string().min(1).max(32),
  status: PrincipalStatusSchema.default('active'),
  scope: AgentScopeGrantSchema.optional(),
  created_at: z.string().datetime(),
});
export type Principal = z.infer<typeof PrincipalSchema>;

export const AdapterKindSchema = z.enum([
  'web_ui',
  'mcp_http',
  'mcp_stdio',
  'git_bridge',
  'rest_api',
  'a2a',
]);
export type AdapterKind = z.infer<typeof AdapterKindSchema>;

export const ProvenanceEnvelopeSchema = z.object({
  actor_principal_id: z.string().min(1),
  actor_kind: PrincipalKindSchema,
  owner_user_id: z.string().min(1).nullable().optional(),
  adapter: AdapterKindSchema,
  token_id: z.string().min(1),
  client_version: z.string().optional(),
  timestamp: z.string().datetime(),
});
export type ProvenanceEnvelope = z.infer<typeof ProvenanceEnvelopeSchema>;

export const CAPABILITY_RANK: Record<AgentCapability, number> = {
  observer: 0,
  reviewer: 1,
  proposer: 2,
  'co-editor': 3,
};

export const HUMAN_ROLE_TO_CAPABILITY: Record<HumanProjectRole, AgentCapability> = {
  viewer: 'observer',
  commenter: 'reviewer',
  editor: 'co-editor',
  owner: 'co-editor',
};

/**
 * Returns true if `actual` capability meets or exceeds `required`.
 */
export function capabilityAtLeast(
  actual: AgentCapability | null | undefined,
  required: AgentCapability,
): boolean {
  if (!actual) return false;
  return CAPABILITY_RANK[actual] >= CAPABILITY_RANK[required];
}

/**
 * Compute the effective capability ceiling of an agent given its owner's role and agent capability.
 */
export function intersectCapability(
  ownerRole: HumanProjectRole,
  agentCapability: AgentCapability,
  agentsReadOnly = false,
): AgentCapability {
  const ownerCap = HUMAN_ROLE_TO_CAPABILITY[ownerRole];
  const minRank = Math.min(CAPABILITY_RANK[ownerCap], CAPABILITY_RANK[agentCapability]);
  const effectiveRank = agentsReadOnly ? Math.min(minRank, CAPABILITY_RANK.observer) : minRank;
  const entry = (Object.entries(CAPABILITY_RANK) as Array<[AgentCapability, number]>).find(
    ([, rank]) => rank === effectiveRank,
  );
  return entry ? entry[0] : 'observer';
}
