import { randomBytes, randomUUID } from 'node:crypto';

export type AutonomyTier = 'guided_child' | 'teen' | 'self_directed_adult';
export type ActorRole = 'learner' | 'guardian' | 'admin';
export type McpAgentId = 'companion-prewarm' | 'companion-deep' | 'learning-advisor' | 'local-cli';
export type McpScope = 'companion:read' | 'companion:prewarm' | 'companion:vision' | 'companion:stage'
  | 'companion:observe' | 'planner:read' | 'planner:draft';
export type McpCaller = {
  tokenId: string;
  actor: { memberId: string; role: ActorRole };
  target: { learnerId: string; autonomyTier: AutonomyTier; subjectId?: string; curriculumId?: string; sessionId?: string };
  agentId: McpAgentId;
  scopes: readonly McpScope[];
  expiresAt: number;
};
export type McpToolPolicy = { isAllowed: boolean; requiredScopes: readonly McpScope[] };

export const COMPANION_TOOL_POLICIES: Record<string, McpToolPolicy> = {
  get_session_brief: { isAllowed: true, requiredScopes: ['companion:read'] },
  lookup_graph_or_fts: { isAllowed: true, requiredScopes: ['companion:read'] },
  save_prewarm_brief: { isAllowed: true, requiredScopes: ['companion:prewarm'] },
  get_current_frame: { isAllowed: true, requiredScopes: ['companion:vision'] },
  write_blackboard: { isAllowed: true, requiredScopes: ['companion:stage'] },
  show_practice_item: { isAllowed: true, requiredScopes: ['companion:stage'] },
  play_audio_clip: { isAllowed: true, requiredScopes: ['companion:stage'] },
  suggest_resume: { isAllowed: true, requiredScopes: ['companion:stage'] },
  stay_silent: { isAllowed: true, requiredScopes: ['companion:stage'] },
  record_observation: { isAllowed: true, requiredScopes: ['companion:observe'] },
};

export const PLANNER_TOOL_POLICIES: Record<string, McpToolPolicy> = {
  list_material_playlists: { isAllowed: true, requiredScopes: ['planner:read'] },
  draft_playlist_changes: { isAllowed: true, requiredScopes: ['planner:draft'] },
  preview_playlist_changes: { isAllowed: true, requiredScopes: ['planner:draft'] },
  get_stage_overview: { isAllowed: true, requiredScopes: ['planner:read'] },
  get_unit_coverage_ledger: { isAllowed: true, requiredScopes: ['planner:read'] },
  list_diagnosis_cards: { isAllowed: true, requiredScopes: ['planner:read'] },
  query_learner_mastery: { isAllowed: true, requiredScopes: ['planner:read'] },
  lookup_curriculum_graph: { isAllowed: true, requiredScopes: ['planner:read'] },
  query_curriculum_alignment: { isAllowed: true, requiredScopes: ['planner:read'] },
  recommend_stage_materials: { isAllowed: true, requiredScopes: ['planner:read'] },
  draft_policy_proposal: { isAllowed: true, requiredScopes: ['planner:draft'] },
  draft_external_progress_proposal: { isAllowed: true, requiredScopes: ['planner:draft'] },
  preview_stage_plan: { isAllowed: true, requiredScopes: ['planner:draft'] },
};

export const AGENT_ALLOWED_SCOPES: Record<McpAgentId, readonly McpScope[]> = {
  'companion-prewarm': ['companion:read', 'companion:prewarm'],
  'companion-deep': ['companion:read', 'companion:vision', 'companion:stage', 'companion:observe'],
  'learning-advisor': ['planner:read', 'planner:draft'],
  'local-cli': ['companion:read', 'companion:prewarm', 'companion:vision', 'companion:stage', 'companion:observe'],
};

export function roleMaxScopes(role: ActorRole, autonomyTier: AutonomyTier): readonly McpScope[] {
  const companion = AGENT_ALLOWED_SCOPES['local-cli'];
  return role === 'learner' && autonomyTier !== 'self_directed_adult'
    ? companion : [...companion, ...AGENT_ALLOWED_SCOPES['learning-advisor']];
}

export type McpTokenParams = Pick<McpCaller, 'actor' | 'target' | 'agentId'> & {
  requestedScopes?: readonly McpScope[];
  ttlMs?: number;
};

export function createMcpAuthorizer() {
  const tokens = new Map<string, McpCaller>();
  function revoke(matches: (caller: McpCaller) => boolean) {
    for (const [token, caller] of tokens) if (matches(caller)) tokens.delete(token);
  }
  function missingScopes(caller: McpCaller, policy: McpToolPolicy) {
    return policy.requiredScopes.filter(scope => !caller.scopes.includes(scope));
  }
  return {
    issueToken({ actor, target, agentId, requestedScopes, ttlMs = 30 * 60_000 }: McpTokenParams) {
      const max = roleMaxScopes(actor.role, target.autonomyTier);
      const scopes = AGENT_ALLOWED_SCOPES[agentId].filter(scope =>
        max.includes(scope) && (!requestedScopes || requestedScopes.includes(scope)));
      const token = randomBytes(24).toString('base64url');
      const caller = { tokenId: randomUUID(), actor, target, agentId, scopes, expiresAt: Date.now() + ttlMs };
      tokens.set(token, caller);
      return { token, caller };
    },
    resolveBearer(authorizationHeader?: string): McpCaller | null {
      const token = authorizationHeader?.match(/^Bearer +([\w-]+)$/i)?.[1];
      if (!token) return null;
      const caller = tokens.get(token);
      if (!caller) return null;
      if (caller.expiresAt <= Date.now()) {
        tokens.delete(token);
        return null;
      }
      return caller;
    },
    missingScopes,
    isToolAllowed(caller: McpCaller, policy: McpToolPolicy, dynamicAllowed = true) {
      return policy.isAllowed && dynamicAllowed && missingScopes(caller, policy).length === 0;
    },
    revokeBySession: (id: string) => revoke(caller => caller.target.sessionId === id),
    revokeByMember: (id: string) => revoke(caller => caller.actor.memberId === id),
    revokeToken: (id: string) => revoke(caller => caller.tokenId === id),
  };
}

export type McpAuthorizer = ReturnType<typeof createMcpAuthorizer>;
