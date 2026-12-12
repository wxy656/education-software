import {
  validateContract, type EvidenceProtocolClient, type GraphProtocolClient, type PolicyTranslationProposal,
  type StandingPolicy, type WeeklyOverride,
} from "@education-software/contracts";
import { computePolicyDiff, withinPlanningBudget } from "./policy.js";

type PolicyKind = StandingPolicy["kind"] | WeeklyOverride["kind"];
type PolicyPatch = Omit<WeeklyOverride, "kind" | "policyId" | "curriculumId" | "weekLabel">;
type Entity = NonNullable<PolicyTranslationProposal["groundedEntities"]>[number];
type EntityKind = "series" | "theme" | "work" | "concept";

export interface PolicyTranslatorLlmInput {
  request: string;
  standingPolicy: StandingPolicy;
  weeklyOverride?: WeeklyOverride;
  weekLabel: string;
  groundedEntities: Entity[];
  signal: AbortSignal;
}

export interface PolicyTranslatorLlmOutput {
  kind?: PolicyKind;
  patch: PolicyPatch;
  summary?: string;
  ambiguities?: string[];
}

export type PolicyTranslatorLlm = (input: PolicyTranslatorLlmInput) => Promise<PolicyTranslatorLlmOutput>;

interface TranslationContext {
  learnerId: string;
  standingPolicy: StandingPolicy;
  weeklyOverride?: WeeklyOverride;
  weekLabel: string;
  kind?: PolicyKind;
}

export type TranslatePolicyRequestParams = TranslationContext & (
  | { mode: "llm"; request: string; graph: GraphProtocolClient; evidence: EvidenceProtocolClient; llm: PolicyTranslatorLlm }
  | { mode?: "direct"; request?: string; patch?: PolicyPatch; graph?: GraphProtocolClient; evidence?: EvidenceProtocolClient }
);

const weeklyWords = /这周|本周|下周|临时|this week|next week|temporar|weekly override/i;
const standingWords = /以后|长期|每周|from now on|long[- ]term|every week|permanent/i;
const weeklyFields = ["stageFocus", "focusConceptIds", "focusThemeIds", "excludedWorkIds", "notes"] as const;
const entityFields = {
  focusConceptIds: "concept",
  focusThemeIds: "theme",
  excludedWorkIds: "work",
} as const;

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected a policy patch object");
  return Object.fromEntries(Object.entries(value));
}

function readPatch(value: unknown, ambiguities: string[]): PolicyPatch {
  const patch: PolicyPatch = {};
  for (const [key, field] of Object.entries(asRecord(value))) {
    if ((key === "weekdayMinutes" || key === "weekendMinutes") && typeof field === "number" &&
      Number.isFinite(field) && field >= 0) {
      patch[key] = field;
    } else if (key === "carryOverUnfinished" && typeof field === "boolean") {
      patch[key] = field;
    } else if (key === "stageFocus" && (field === "regular" || field === "unit_assessment_sprint" || field === "remediation_focus")) {
      patch.stageFocus = field;
    } else if (key === "notes" && typeof field === "string" && field.trim()) {
      patch.notes = field;
    } else if ((key === "focusConceptIds" || key === "focusThemeIds" || key === "excludedWorkIds") &&
      Array.isArray(field) && field.every((id): id is string => typeof id === "string" && id.trim().length > 0)) {
      patch[key] = [...new Set(field)];
    } else if ((key === "seriesTargets" || key === "skillWeights") && field && typeof field === "object" && !Array.isArray(field)) {
      const entries = Object.entries(asRecord(field)).flatMap(([id, amount]): Array<[string, number]> => {
        if (id.trim() && typeof amount === "number" && Number.isFinite(amount) && amount >= 0 &&
          (key === "skillWeights" || Number.isInteger(amount))) return [[id, amount]];
        ambiguities.push(`Invalid value for ${key}.${id}`);
        return [];
      });
      patch[key] = Object.fromEntries(entries);
    } else {
      ambiguities.push(`Unrecognized or invalid policy field: ${key}`);
    }
  }
  return patch;
}

function mentions(request: string, label: string): boolean {
  const start = request.indexOf(label);
  if (start < 0) return false;
  return /[^\x00-\x7F]/.test(label) ||
    !/[a-z0-9_]/i.test(request.charAt(start - 1)) && !/[a-z0-9_]/i.test(request.charAt(start + label.length));
}

const skillLabels: Record<string, RegExp> = {
  listening_comprehension: /听力|listening/i,
  decoding_reading: /阅读|reading/i,
  oral_expression: /口语|speaking|oral/i,
  written_spelling: /写作|拼写|writing|spelling/i,
};

function directPatch(request: string, entities: Entity[]): PolicyPatch {
  const patch: PolicyPatch = {};
  for (const [key, label] of [
    ["weekdayMinutes", "工作日|平日|周一到周五|weekdays?"],
    ["weekendMinutes", "周末|weekends?"],
  ] as const) {
    const minutes = "(\\d+(?:\\.\\d+)?)\\s*(?:分钟|min\\b|minutes?\\b)";
    const match = request.match(new RegExp(`(?:${label})[^0-9,，;；。]*?${minutes}`, "i")) ??
      request.match(new RegExp(`${minutes}\\s*(?:on\\s+|for\\s+|per\\s+)?(?:${label})`, "i"));
    if (match) patch[key] = Number(match[1]);
  }
  if (/不结转|不补做|不要.*结转|don't carry|do not carry|no carry|disable carry/i.test(request)) patch.carryOverUnfinished = false;
  else if (/结转|补做未完成|carry[ -]?over|carry unfinished/i.test(request)) patch.carryOverUnfinished = true;
  const skills = Object.entries(skillLabels).flatMap(([id, label]): Array<[string, number]> => {
    const match = request.match(new RegExp(`(?:${label.source})(?:\\s*(?:权重|weight|=|:|：|to|调到|设为))*\\s*(\\d+(?:\\.\\d+)?)`, "i"));
    return match ? [[id, Number(match[1])]] : [];
  });
  if (skills.length) patch.skillWeights = Object.fromEntries(skills);
  if (/准备\s*(?:U\d+\s*)?单测|单元测试|单元验收/i.test(request)) patch.stageFocus = "unit_assessment_sprint";
  else if (/薄弱专项|专项补弱|专项补救/.test(request)) patch.stageFocus = "remediation_focus";
  else if (/常规推进/.test(request)) patch.stageFocus = "regular";
  const notes = request.match(/(?:备注|notes?)\s*[:：]\s*(.+)$/i)?.[1]?.trim();
  if (notes) patch.notes = notes;

  const concepts = new Set<string>();
  const themes = new Set<string>();
  const excluded = new Set<string>();
  const seriesTargets = new Map<string, number>();
  for (const clause of request.toLowerCase().split(/[,，;；。\n]/)) {
    for (const { kind, id, label } of entities) {
      const names = [id, label].map(name => name.toLowerCase());
      if (!names.some(name => mentions(clause, name))) continue;
      if (/重点|聚焦|加强|复习|巩固|focus|review|prioriti[sz]e/.test(clause)) {
        if (kind === "concept") concepts.add(id);
        if (kind === "theme") themes.add(id);
      }
      if (kind === "work" && /跳过|排除|不学|skip|exclude/.test(clause)) excluded.add(id);
      if (kind === "series") {
        const count = clause.match(/(\d+)\s*(?:本|册|集|课|个单元|单元|节|books?\b|episodes?\b|units?\b|works?\b|lessons?\b)/)?.[1];
        if (count !== undefined) seriesTargets.set(id, Number(count));
        else if (/暂停|停学|停掉|暂停推进|pause|disable/.test(clause)) seriesTargets.set(id, 0);
      }
    }
  }
  if (concepts.size) patch.focusConceptIds = [...concepts];
  if (themes.size) patch.focusThemeIds = [...themes];
  if (excluded.size) patch.excludedWorkIds = [...excluded];
  if (seriesTargets.size) patch.seriesTargets = Object.fromEntries(seriesTargets);
  return patch;
}

async function ground(request: string, params: TranslatePolicyRequestParams) {
  const { graph, evidence, learnerId } = params;
  const phrases = request.split(/重点|聚焦|加强|复习|巩固|跳过|排除|[\s,，.。;；]+/u);
  const terms = [...new Set([
    request.trim(), ...phrases, ...(request.match(/[\p{Script=Han}]{2,}|[a-z][a-z'-]{2,}/giu) ?? []),
  ].filter(text => text.length > 1))].slice(0, 16);
  const [series, taxonomies, concepts, snapshot] = await Promise.all([
    graph?.listSeries(),
    graph?.getTaxonomies(),
    graph ? Promise.all(terms.map(text => graph.searchConcepts({ text, limit: 8 }))) : [],
    evidence?.queryLearnerSnapshot({ learnerId }),
  ]);
  const works = graph ? (await Promise.all((series ?? []).map(({ seriesId }) => graph.getProgression({ seriesId })))).flat() : [];
  const byKind: Record<EntityKind, Map<string, string>> = {
    series: new Map(series?.map(({ seriesId, title }) => [seriesId, title])),
    theme: new Map(taxonomies?.themes.map(({ id, label }) => [id, label])),
    work: new Map(works.map(({ workId, title }) => [workId, title])),
    concept: new Map([
      ...concepts.flat().map(({ conceptId, displayText, prototype }): [string, string] => [conceptId, displayText ?? prototype]),
      ...snapshot?.customConcepts.map(({ conceptId, displayText }): [string, string] => [conceptId, displayText]) ?? [],
    ]),
  };
  const entities = (Object.keys(byKind) as EntityKind[]).flatMap(kind =>
    [...byKind[kind]].map(([id, label]) => ({ kind, id, label })));
  return { byKind, entities };
}

export async function translatePolicyRequest(params: TranslatePolicyRequestParams): Promise<PolicyTranslationProposal> {
  const request = params.request ?? "";
  const { standingPolicy, weekLabel, graph, evidence } = params;
  const weeklyOverride = params.weeklyOverride?.weekLabel === weekLabel &&
    params.weeklyOverride.curriculumId === standingPolicy.curriculumId ? params.weeklyOverride : undefined;
  const mode = params.mode ?? "direct";
  const ambiguities: string[] = [];
  const { byKind, entities } = await ground(request, params);
  const text = request.toLowerCase();
  const candidates = entities.toSorted((a, b) =>
    Number([b.id, b.label].some(label => mentions(text, label.toLowerCase()))) -
    Number([a.id, a.label].some(label => mentions(text, label.toLowerCase()))));
  const compact = (Object.keys(byKind) as EntityKind[]).flatMap(kind =>
    candidates.filter(entity => entity.kind === kind).slice(0, 30));
  let output: PolicyTranslatorLlmOutput;
  if (params.mode === "llm") {
    const llm = params.llm;
    output = await withinPlanningBudget(signal => llm({
      request, standingPolicy: structuredClone(standingPolicy), weeklyOverride: structuredClone(weeklyOverride),
      weekLabel, groundedEntities: structuredClone(compact), signal,
    }));
  } else {
    const trimmed = request.trim();
    if (!params.patch && trimmed.startsWith("{")) {
      const { kind, patch, ...fields } = asRecord(JSON.parse(trimmed));
      output = {
        kind: kind === "standing" || kind === "weekly_override" ? kind : undefined,
        patch: asRecord(patch ?? fields) as PolicyPatch,
      };
    } else {
      output = { patch: params.patch ?? directPatch(request, entities) };
    }
  }
  if (Array.isArray(output.ambiguities)) {
    ambiguities.push(...output.ambiguities.filter(message => typeof message === "string" && message.trim()));
  }
  const patch = readPatch(output.patch, ambiguities);
  const temporary = weeklyWords.test(request);
  const longTerm = standingWords.test(request);
  if (!params.kind && temporary && longTerm) ambiguities.push("Both long-term and weekly language was supplied. Review the selected policy scope.");
  const llmKind = output.kind === "standing" || output.kind === "weekly_override" ? output.kind : undefined;
  const kind = params.kind ?? (temporary ? "weekly_override" : longTerm ? "standing" : llmKind)
    ?? (weeklyFields.some(field => patch[field] !== undefined) ? "weekly_override" : "standing");
  const before = kind === "standing" ? standingPolicy : weeklyOverride;
  const proposedPolicy: StandingPolicy | WeeklyOverride = kind === "standing" ? structuredClone(standingPolicy) : {
    policyId: weeklyOverride?.policyId ?? `${standingPolicy.policyId}:week:${weekLabel}`,
    curriculumId: standingPolicy.curriculumId, weekLabel, kind, ...structuredClone(weeklyOverride),
  };
  const { stageFocus, focusConceptIds, focusThemeIds, excludedWorkIds, notes, ...settings } = patch;
  if (kind === "standing") {
    for (const field of weeklyFields) if (patch[field] !== undefined) ambiguities.push(`${field} requires a weekly override`);
  } else if (proposedPolicy.kind === "weekly_override") {
    if (stageFocus) proposedPolicy.stageFocus = stageFocus;
    if (focusConceptIds) proposedPolicy.focusConceptIds = focusConceptIds;
    if (focusThemeIds) proposedPolicy.focusThemeIds = focusThemeIds;
    if (excludedWorkIds) proposedPolicy.excludedWorkIds = excludedWorkIds;
    if (notes) proposedPolicy.notes = notes;
  }
  for (const key of ["weekdayMinutes", "weekendMinutes", "carryOverUnfinished"] as const) {
    if (settings[key] !== undefined) Object.assign(proposedPolicy, { [key]: settings[key] });
  }
  for (const key of ["skillWeights", "seriesTargets"] as const) {
    if (settings[key]) proposedPolicy[key] = { ...proposedPolicy[key], ...settings[key] };
  }

  const grounded = new Map<string, Entity>();
  async function verify(entityKind: EntityKind, id: string): Promise<string | null> {
    const known = byKind[entityKind].get(id);
    if (known) {
      grounded.set(`${entityKind}:${id}`, { kind: entityKind, id, label: known });
      return id;
    }
    if (entityKind === "concept" && graph) {
      const conceptId = await graph.resolveConceptId(id);
      if (conceptId) {
        const concept = (await graph.getConceptNeighborhood(conceptId))?.concept;
        grounded.set(`concept:${conceptId}`, { kind: "concept", id: conceptId,
          label: concept?.displayText ?? concept?.prototype ?? conceptId });
        return conceptId;
      }
    }
    if (mode === "direct" && !(entityKind === "concept" ? graph || evidence : graph)) return id;
    ambiguities.push(`Unknown ${entityKind} ID removed: ${id}`);
    return null;
  }

  if (proposedPolicy.seriesTargets) {
    const entries: Array<[string, number]> = [];
    for (const [id, count] of Object.entries(proposedPolicy.seriesTargets)) {
      const verified = await verify("series", id);
      if (verified) entries.push([verified, count]);
    }
    proposedPolicy.seriesTargets = Object.fromEntries(entries);
  }
  if (proposedPolicy.kind === "weekly_override") {
    for (const field of Object.keys(entityFields) as Array<keyof typeof entityFields>) {
      const ids = proposedPolicy[field];
      if (!ids) continue;
      const verified = new Set<string>();
      for (const id of ids) {
        const valid = await verify(entityFields[field], id);
        if (valid) verified.add(valid);
      }
      proposedPolicy[field] = [...verified];
    }
  }
  if (mode === "direct" && request.trim() && !Object.keys(patch).length) {
    ambiguities.push("No policy changes could be extracted. Use named settings and explicit values or a structured patch.");
  }

  const diff = computePolicyDiff(before, proposedPolicy);
  const proposal: PolicyTranslationProposal = {
    mode, proposedPolicy, diff,
    summary: !ambiguities.length && typeof output.summary === "string" && output.summary.trim() ? output.summary :
      `${diff.length} field change(s) to ${kind === "standing" ? "standing policy" : `weekly override for ${weekLabel}`}`,
    groundedEntities: [...grounded.values()],
    ambiguities: [...new Set(ambiguities)],
  };
  const validation = validateContract("policyTranslationProposal", proposal);
  if (!validation.ok) throw new TypeError(validation.errors.join("; "));
  return proposal;
}

export function createOpenAiPolicyLlm({ baseUrl, apiKey, model, fetchImpl = fetch }: {
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
}): PolicyTranslatorLlm {
  return async ({ signal, ...context }) => {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST", signal,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        response_format: { type: "json_object" },
        messages: [{
          role: "system",
          content: "Translate the parent's request into JSON with kind (standing or weekly_override), patch, summary, and ambiguities. " +
            "Return only changes in patch. Allowed fields: weekdayMinutes, weekendMinutes, skillWeights, seriesTargets, " +
            "carryOverUnfinished, focusConceptIds, focusThemeIds, excludedWorkIds, notes, stageFocus (regular, unit_assessment_sprint or remediation_focus). The last five are weekly-only. " +
            "Use grounded entity IDs. Report unresolved requests in ambiguities.",
        }, { role: "user", content: JSON.stringify(context) }],
      }),
    });
    if (!response.ok) throw new Error(`Policy LLM returned HTTP ${response.status}`);
    const data = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error("Policy LLM returned no proposal");
    const proposal = JSON.parse(content) as PolicyTranslatorLlmOutput;
    asRecord(proposal?.patch);
    return proposal;
  };
}
