import type {
  FindAtomsResponse, GraphConceptNeighborhood, GraphProtocolClient, GraphWork, GraphWorkDetail,
  LearnerSnapshot, LearningAtom, LessonBrief,
} from "@education-software/contracts";
import { gateConceptByPurpose } from "./stage-coverage.js";
import { withinPlanningBudget } from "./policy.js";

export function buildAntiSpoilerContext(snapshot: LearnerSnapshot) {
  const completedAtoms = new Set(snapshot.atomProgress.filter(p =>
    p.status === "completed" || p.status === "external_completed").map(p => p.atomId));
  const exposedWorks = new Set(snapshot.exposedWorks.map(p => p.workId));
  const tracked = new Set(snapshot.atomProgress.map(p => p.workId));
  const recorded = new Set(snapshot.atomProgress.map(p => p.atomId));
  function isAtomSafelyExposed(workId: string, atomId?: string, workAtoms: LearningAtom[] = []) {
    return exposedWorks.has(workId) && (!atomId || completedAtoms.has(atomId) ||
      (!tracked.has(workId) && !workAtoms.some(a => recorded.has(a.atomId))));
  }
  return { completedAtoms, exposedWorks, isAtomSafelyExposed };
}

type Hook = NonNullable<LessonBrief["crossSeriesHooks"]>[number];
type Note = NonNullable<LessonBrief["topologyNotes"]>[number];
export interface StageCandidate extends Hook {
  sourceWorkId: string;
  channel: "exact" | "application" | "topology" | "listening" | "strategy" | "theme" | "fts";
  score: number;
  quote?: string;
  sceneSummary?: string;
  listeningFocusNote?: string;
  collocationTarget?: string;
}
const unique = (ids: string[]) => [...new Set(ids)];
export const isGoldenClip = (atom: LearningAtom) => ["golden_audio_clip", "review_clip"].includes(atom.atomType) &&
  atom.mediaStatus === "ready" && !atom.conflictFlag && (atom.durationMs ?? 0) >= 3000 && (atom.durationMs ?? 0) <= 8000;

export const hasMasteryGap = ({ skillDimension, status, aspectStates }: LearnerSnapshot["mastery"][number]) =>
  status !== "mastered" || skillDimension === "decoding_reading" && aspectStates &&
    (aspectStates.decoding?.status !== "mastered" || aspectStates.meaning?.status !== "mastered");

export async function recallStageEnrichment({
  graph, snapshot, works, scheduledAtomIds, focusConceptIds = [], excludedWorkIds = [], reviewDueBy,
  getDetail = id => graph.getWorkDetail(id),
}: {
  graph: GraphProtocolClient;
  snapshot: LearnerSnapshot;
  works: GraphWorkDetail[];
  scheduledAtomIds: Set<string>;
  focusConceptIds?: string[];
  excludedWorkIds?: string[];
  reviewDueBy: string;
  getDetail?: GraphProtocolClient["getWorkDetail"];
}) {
  const { exposedWorks, completedAtoms, isAtomSafelyExposed } = buildAntiSpoilerContext(snapshot);
  const active = snapshot.misconceptions.filter(m => !m.resolvedAt && (!m.status || m.status === "active" || m.status === "probe_pending"));
  const gaps = new Set(active.map(m => m.conceptId));
  const weak = snapshot.mastery.filter(m => hasMasteryGap(m) ||
    gateConceptByPurpose({ mastery: m, purpose: "review", reviewDueBy }).allow);
  const listeningGaps = weak.filter(m => m.skillDimension === "listening_comprehension").map(m => m.conceptId);
  const listening = unique([...listeningGaps, ...active.flatMap(m => m.weakSkillAspect ? [m.weakSkillAspect] : []),
    ...works.flatMap(w => w.atoms.flatMap(a => a.listeningSkillId &&
      w.appearances.some(p => p.atomId === a.atomId && listeningGaps.includes(p.conceptId)) ? a.listeningSkillId : []))]);
  const core = works.flatMap(w => w.appearances.filter(a => scheduledAtomIds.has(a.atomId) || a.pedagogicalRole === "systematic_teach"));
  const ids = unique([...focusConceptIds, ...gaps, ...weak.map(m => m.conceptId), ...core.map(a => a.conceptId)])
    .filter(id => !id.startsWith("custom:"));
  const nodes = new Map<string, GraphConceptNeighborhood>();
  async function load(id: string) {
    if (!nodes.has(id)) {
      const node = await graph.getConceptNeighborhood(id);
      if (node) nodes.set(id, node);
    }
    return nodes.get(id);
  }
  await Promise.all(ids.map(load));
  const [statistics, bridges, audio] = await Promise.all([
    ids.length ? graph.getConceptStats(ids) : [],
    ids.length ? graph.getCrossSubtypeLemmaLinks({ conceptIds: ids }) : [],
    listening.length ? graph.findAtoms({ listeningSkillIds: listening }) : [],
  ]);
  const familiarBridges = new Set(bridges.flatMap(link => {
    const pair = [link.sightWordConceptId, link.lexemeConceptId];
    return snapshot.mastery.some(m => pair.includes(m.conceptId) && m.status === "mastered") ? pair : [];
  }));
  const stats = new Map(statistics.map(s => [s.conceptId, s]));
  const mastery = (id: string) => weak.find(m => m.conceptId === id) ?? snapshot.mastery.find(m => m.conceptId === id);
  const review = (id: string) => gateConceptByPurpose({ concept: nodes.get(id)?.concept, mastery: mastery(id), purpose: "review", reviewDueBy });
  const focus = new Set([...focusConceptIds, ...gaps, ...weak.map(m => m.conceptId),
    ...core.filter(a => a.pedagogicalRole !== "incidental").map(a => a.conceptId)].filter(id => review(id).allow));
  const notes = new Map<string, Note[]>();
  const candidates: StageCandidate[] = [];
  const discrimination = new Set<string>();
  const scaffolds = new Set<string>();
  const labels = new Map(snapshot.customConcepts.map(c => [c.conceptId, c.displayText]));
  const label = (id: string) => nodes.get(id)?.concept.displayText ?? nodes.get(id)?.concept.prototype ?? labels.get(id);
  const pool = focus.size ? await graph.findAtoms({ conceptIds: [...focus] }) : [];
  const clips = new Map<string, FindAtomsResponse[number]>();
  for (const hit of [...pool, ...audio]) {
    const { atom } = hit;
    if (isGoldenClip(atom) && exposedWorks.has(atom.workId) && !excludedWorkIds.includes(atom.workId) &&
      !completedAtoms.has(atom.atomId)) clips.set(atom.atomId, hit);
  }
  const covered = new Set([...clips.values()].flatMap(c => c.appearances.map(a => a.conceptId)));
  const exposedIds = [...exposedWorks].filter(id => !excludedWorkIds.includes(id));
  const seenAtoms = new Set<string>();
  for (const id of exposedIds) {
    const detail = await getDetail(id);
    if (!detail) continue;
    for (const atom of detail.atoms) if (isAtomSafelyExposed(id, atom.atomId, detail.atoms)) seenAtoms.add(atom.atomId);
  }
  for (const { work, appearances, atoms } of works) {
    const { workId } = work;
    const local = appearances.filter(a => scheduledAtomIds.has(a.atomId));
    const concepts = unique(local.map(a => a.conceptId));
    const topology: Note[] = [];
    notes.set(workId, topology);
    const related = new Set<string>();
    async function visit(id: string, depth = 1) {
      for (const edge of nodes.get(id)?.edges ?? []) {
        const type = edge.type;
        if (type === "precedes" || type === "continues_story" || type === "related_to" || edge.conflictType) continue;
        if ((depth === 2 && type !== "requires") || (["requires", "extends"].includes(type) && edge.toId !== id)) continue;
        const target = edge.fromId === id ? edge.toId : edge.fromId;
        const node = await load(target);
        if (!node) continue;
        const state = mastery(target);
        const learned = (state && state.status !== "unknown") || node.appearances.some(a => seenAtoms.has(a.atomId));
        const evidence = gaps.has(id) || gaps.has(target);
        if (type === "requires") {
          if (state?.status === "mastered" && !gaps.has(target)) continue;
          if (depth === 1 && gaps.has(target)) await visit(target, 2);
        } else if (type === "combines_with") {
          const scaffold = gateConceptByPurpose({ mastery: state, purpose: "scaffold" });
          if (!scaffold.priorityBoost || topology.filter(n => n.edgeType === type).length >= 5) continue;
          scaffolds.add(target);
        } else if (type === "confusable_with" && evidence) {
          discrimination.add(target);
        } else if (!learned) continue;
        const cue = { requires: "先热身", extends: "对照已学形式", combines_with: "借用熟词",
          polysemy_link: "旧词新义", confusable_with: evidence ? "重点辨析" : "轻提醒，注意区分" }[type];
        topology.push({ edgeType: type, fromConceptId: id, toConceptId: target, note: cue + "：" + label(target) });
        related.add(target);
      }
    }
    for (const id of concepts) await visit(id);
    const ranked: StageCandidate[] = [];
    const collocations = new Set(local.flatMap(a => a.collocationTarget ?? []));
    async function add(channel: StageCandidate["channel"], targetId: string, atomId: string, conceptId: string,
      clarity: number, cue?: string, collocationTarget?: string) {
      if (!conceptId || targetId === workId || excludedWorkIds.includes(targetId)) return;
      const synergy = scheduledAtomIds.has(atomId);
      if (!synergy && !seenAtoms.has(atomId)) return;
      const target = await getDetail(targetId);
      const atom = target?.atoms.find(a => a.atomId === atomId);
      if (!target || !atom || atom.conflictFlag || (atom.mediaStatus && atom.mediaStatus !== "ready") ||
        target.work.seriesId === work.seriesId && channel !== "fts") return;
      const scaffold = scaffolds.has(conceptId);
      const gate = review(conceptId);
      if (!gate.allow && !scaffold && !synergy) return;
      const stat = stats.get(conceptId);
      const rarity = stat ? (stat.corpusIdf + stat.focusIdf) / (1 + stat.corpusWorkDf + stat.focusWorkDf) : 0;
      const recent = snapshot.exposedWorks.find(e => e.workId === targetId);
      const memory = (synergy ? 0 : 1) + (familiarBridges.has(conceptId) ? 0.25 : 0);
      const score = memory + (concepts.includes(conceptId) ? 3 : 1) + (discrimination.has(conceptId) ? 5 : gaps.has(conceptId) ? 3 :
        weak.some(m => m.conceptId === conceptId) ? 2 : 0) + clarity * 5 + (related.has(conceptId) ? 2 : 1) +
        (scaffold ? 2 : gate.priorityBoost) + rarity - (recent && Date.parse(reviewDueBy) - Date.parse(recent.exposedAt) < 7 * 86400000 ? 0.5 : 0);
      ranked.push({ sourceWorkId: workId, channel, score, conceptId, atomId, workId: targetId,
        seriesId: target.work.seriesId, title: target.work.title,
        quote: atom.sourceAnchor.quote, sceneSummary: atom.sceneSummary, listeningFocusNote: atom.listeningFocusNote, collocationTarget,
        relationType: synergy ? "sameStageSynergy" : channel,
        ...(synergy && { conditionAtomIds: [atomId] }),
        teacherCue: cue ?? "还记得《" + target.work.title + "》里怎么用“" + (label(conceptId) ?? "这个表达") + "”吗？" });
    }
    const rules = unique(concepts.flatMap(id => nodes.get(id)?.concept.taxonomyRuleId ?? []));
    const strategies = unique([...work.strategyIds, ...atoms.filter(a => scheduledAtomIds.has(a.atomId)).flatMap(a => a.strategyIds ?? [])]);
    const [cross, themes, applications, reading, neighbors] = await Promise.all([
      graph.getCrossSeriesMatches({ workId }), graph.getCrossSeriesMatches({ workId, themeTier: "primary" }),
      rules.length ? graph.findAtoms({ taxonomyRuleIds: rules }) : [],
      strategies.length ? graph.findAtoms({ strategyIds: strategies }) : [],
      related.size ? graph.findAtoms({ conceptIds: [...related] }) : [],
    ]);
    if (collocations.size) for (const hit of pool) for (const a of hit.appearances) {
      if (a.collocationTarget && collocations.has(a.collocationTarget)) {
        await add("application", hit.atom.workId, a.atomId, a.conceptId, a.clarity, a.contextBrief, a.collocationTarget);
      }
    }
    for (const match of cross.conceptMatches) for (const a of match.appearances) {
      if (concepts.includes(a.conceptId)) await add(a.collocationTarget ? "application" : "exact",
        match.work.workId, a.atomId, a.conceptId, a.clarity, a.contextBrief, a.collocationTarget);
    }
    for (const [channel, hits] of [["application", applications], ["listening", audio], ["strategy", reading], ["topology", neighbors]] as const) {
      for (const hit of hits) for (const a of hit.appearances) {
        if (channel !== "topology" || related.has(a.conceptId)) await add(channel, hit.atom.workId, hit.atom.atomId, a.conceptId, a.clarity, undefined, a.collocationTarget);
      }
    }
    for (const theme of themes.themeMatches) {
      if (!exposedWorks.has(theme.workId) && !works.some(w => w.work.workId === theme.workId)) continue;
      const target = await getDetail(theme.workId);
      const atom = target?.atoms.find(a => seenAtoms.has(a.atomId) || scheduledAtomIds.has(a.atomId));
      if (atom) await add("theme", theme.workId, atom.atomId, concepts[0], 0.5, "这两个故事的场景有什么相似之处？");
    }
    if (exposedIds.length) for (const id of unique([...concepts, ...gaps])) {
      const text = label(id);
      if (!text || covered.has(id) || !focus.has(id)) continue;
      for (const hit of await graph.searchAtomText({ text, workIds: exposedIds, excludeIntro: true, limit: 3 })) {
        if (seenAtoms.has(hit.atomId)) await add("fts", hit.workId, hit.atomId, id, 0.7, "回想这句台词：“" + hit.text + "”");
      }
    }
    ranked.sort((a, b) => b.score - a.score);
    const best = new Map<StageCandidate["channel"], StageCandidate>();
    for (const c of ranked) if (!best.has(c.channel)) best.set(c.channel, c);
    const scenes = new Set<string>();
    const distinctWorks = new Map<string, StageCandidate>();
    for (const c of ranked) if (!distinctWorks.has(c.workId)) distinctWorks.set(c.workId, c);
    for (const c of [...best.values(), ...distinctWorks.values(), ...ranked]) {
      const key = JSON.stringify([c.atomId, c.conceptId]);
      if (!scenes.has(key)) candidates.push(c);
      scenes.add(key);
      if (scenes.size === 10) break;
    }
  }
  for (const [id, node] of nodes) labels.set(id, node.concept.displayText ?? node.concept.prototype);
  return { candidates, notes, clips: [...clips.values()], labels, nodes, bridges, discrimination, scaffolds, focus };
}

interface StageInput {
  activeMisconceptions?: Array<{ conceptId: string; weakSkillAspect?: string; patternSummary: string }>;
  candidates: StageCandidate[];
  works: Pick<GraphWork, "workId" | "title" | "discourseProfile">[];
  briefs: LessonBrief[];
  phase: "score" | "global";
}
interface Refinement {
  orderedAtomIds: string[];
  lessons?: { slotId: string; objectives: string[] }[];
  cues?: { atomId: string; teacherCue: string }[];
}
export interface StageLlmClient {
  rerankAndRefine(input: StageInput, signal: AbortSignal): Promise<Refinement>;
}

export interface OpenAiSettings { baseUrl: string; apiKey: string; model: string; fetchImpl?: typeof fetch }

export async function planningJson({ baseUrl, apiKey, model, fetchImpl = fetch }: OpenAiSettings,
  prompt: string, input: unknown, signal: AbortSignal, response_format: object = { type: "json_object" }) {
  const response = await fetchImpl(baseUrl.replace(/\/+$/, "") + "/chat/completions", {
    method: "POST", signal, headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ model, response_format, messages: [
      { role: "system", content: prompt }, { role: "user", content: JSON.stringify(input) },
    ] }),
  });
  if (!response.ok) throw new Error("Planning returned HTTP " + response.status);
  const data = await response.json() as { choices: { message: { content: string } }[] };
  return JSON.parse(data.choices[0].message.content);
}

export function createOpenAiStageLlm(settings: OpenAiSettings): StageLlmClient {
  return { rerankAndRefine: (input, signal) => planningJson(settings,
    "Return JSON {orderedAtomIds:string[],lessons:{slotId,objectives:string[]}[],cues:{atomId,teacherCue}[]}. " +
    "Score supplied candidates only. In global phase deduplicate repeated scenes, retain distinct contexts. " +
    "Write concise Chinese objectives using discourseProfile and topology. Keep conditional content only in its own cue.", input, signal) };
}

export async function refineStage(input: Omit<StageInput, "phase">, llm?: StageLlmClient) {
  let { candidates } = input;
  let output: Refinement = { orderedAtomIds: [] };
  if (llm) {
    const call = (phase: StageInput["phase"], batch: StageCandidate[]) => withinPlanningBudget(signal =>
      llm.rerankAndRefine({ ...input, phase, candidates: batch, briefs: phase === "score" ? [] : input.briefs }, signal));
    if (candidates.length > 24) {
      const finalists: StageCandidate[] = [];
      for (let i = 0; i < candidates.length; i += 24) {
        const batch = candidates.slice(i, i + 24);
        const result = await call("score", batch);
        const picks = unique(result.orderedAtomIds).flatMap(id => batch.filter(c => c.atomId === id));
        finalists.push(...picks.slice(0, 12));
      }
      const scenes = new Map<string, StageCandidate>();
      for (const c of finalists) {
        const key = JSON.stringify([c.atomId, c.conceptId]);
        if (!scenes.has(key)) scenes.set(key, c);
      }
      candidates = [...scenes.values()];
    }
    output = await call("global", candidates);
    candidates = unique(output.orderedAtomIds).flatMap(id => candidates.filter(c => c.atomId === id));
  }
  const used = new Set<string>();
  for (const brief of input.briefs) {
    const copy = output.lessons?.find(l => l.slotId === brief.slotId);
    if (copy?.objectives.length) brief.objectives = copy.objectives;
    const hooks: Hook[] = [];
    const local = candidates.filter(c => c.sourceWorkId === brief.workId);
    if (brief.conceptIds.length) local.sort((a, b) =>
      Number(brief.conceptIds.includes(b.conceptId)) - Number(brief.conceptIds.includes(a.conceptId)));
    for (const { sourceWorkId, channel, score, quote, sceneSummary, listeningFocusNote, collocationTarget, ...hook } of local) {
      const key = JSON.stringify([hook.atomId, hook.conceptId]);
      if (used.has(key)) continue;
      const cue = output.cues?.find(c => c.atomId === hook.atomId);
      if (cue) hook.teacherCue = cue.teacherCue;
      hooks.push(hook);
      used.add(key);
      if (hooks.length === 3) break;
    }
    if (hooks.length) brief.crossSeriesHooks = hooks;
  }
}
