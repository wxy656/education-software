import type {
  CanonicalKnowledgeUnit, GraphProtocolClient, GraphWorkDetail, LearnerCustomConcept, LearnerLedgerQuery, LearnerLedgerResponse,
  LearnerSnapshot, TeachingObservation, WeeklyDeliveryBundle, WeeklyPlan,
} from '@education-software/contracts';
import type { LearnerStateStore } from '../src/local-data/index.js';

export const unique = <T>(values: Iterable<T>) => [...new Set(values)];
export const withUnitKey = <T extends { conceptId: string }>({ conceptId, ...record }: T) => ({
  ...record, unitKey: conceptId,
});

const activityTypes = {
  teach: 'watch_lesson', read: 'reading_session', review_clip: 'listening_drill', practice: 'planned_practice',
  quiz: 'planned_practice', assessment: 'unit_assessment', offline_task: 'planned_practice',
} as const;

export function deliveryWindow({ lessonBriefs, plan, assessmentSet }: WeeklyDeliveryBundle): WeeklyPlan['activeKnowledgeWindow'] {
  const briefs = new Map(lessonBriefs.map(brief => [brief.slotId, brief]));
  const slotConcepts = (slot: WeeklyDeliveryBundle['plan']['slots'][number]) =>
    slot.focusConceptIds ?? briefs.get(slot.slotId)?.conceptIds ?? [];
  const tier1FocusKeys = unique(plan.slots.filter(slot => slot.activityKind === 'teach' || slot.activityKind === 'read').flatMap(slotConcepts));
  const rollingReviewKeys = unique(plan.slots.filter(slot => slot.activityKind === 'review_clip').flatMap(slotConcepts));
  const focus = new Set([...tier1FocusKeys, ...rollingReviewKeys]);
  return {
    tier1FocusKeys, rollingReviewKeys,
    tier2FreshKeys: unique(lessonBriefs.flatMap(brief => brief.conceptIds)).filter(id => !focus.has(id)),
    referenceTrapIds: unique([
      ...lessonBriefs.flatMap(brief => brief.trapIds ?? []), ...assessmentSet.items.flatMap(item => item.trapIds ?? []),
    ]),
  };
}

export async function getLearningPlan(state: LearnerStateStore, learnerId: string, curriculumId?: string) {
  const delivery = await state.getActiveWeeklyDelivery(learnerId, curriculumId);
  if (!delivery) {
    const legacy = state.listLegacyWeeklyPlans({ curriculumId, status: 'active' })[0];
    return { plan: legacy ?? (!curriculumId ? state.listLegacyWeeklyPlans()[0] : undefined) };
  }
  const plan = {
    ...delivery.plan,
    activeKnowledgeWindow: deliveryWindow(delivery),
    scheduledItems: delivery.plan.slots.map(slot => ({
      ...slot, dayIndex: slot.dayIndex ?? 1, cardId: slot.workId, trackId: slot.seriesId ?? '',
      activityType: slot.activityKind ? activityTypes[slot.activityKind] : 'watch_lesson' as const,
    })),
  };
  return { plan, delivery };
}

type Filters = Partial<Pick<LearnerLedgerQuery, 'subjectId' | 'curriculumId' | 'unitId'>>;

export function createLearningView(
  graph?: GraphProtocolClient, customConcepts: LearnerCustomConcept[] = [],
  plan?: { curriculumId: string; activeKnowledgeWindow: WeeklyPlan['activeKnowledgeWindow'] },
) {
  const custom = new Map(customConcepts.map(concept => [concept.conceptId, concept]));
  const windowIds = new Set(plan && windowKeys(plan.activeKnowledgeWindow));
  const neighborhoods = new Map<string, ReturnType<GraphProtocolClient['getConceptNeighborhood']>>();
  const workDetails = new Map<string, ReturnType<GraphProtocolClient['getWorkDetail']>>();
  const workByAtom = new Map<string, GraphWorkDetail>();
  const units = new Map<string, Promise<CanonicalKnowledgeUnit | undefined>>();
  let series: ReturnType<GraphProtocolClient['listSeries']> | undefined;
  const listSeries = () => series ??= graph?.listSeries() ?? Promise.resolve([]);
  function workDetail(id: string) {
    let detail = workDetails.get(id);
    if (!detail) workDetails.set(id, detail = graph?.getWorkDetail(id) ?? Promise.resolve(null));
    return detail;
  }
  let works: ReturnType<typeof loadWorks> | undefined;
  async function loadWorks() {
    const groups = await Promise.all((await listSeries()).map(entry => graph!.getProgression({ seriesId: entry.seriesId })));
    const details = await Promise.all(groups.flat().map(({ workId }) => workDetail(workId)));
    const loaded = details.flatMap(detail => detail ?? []);
    for (const detail of loaded) for (const atom of detail.atoms) workByAtom.set(atom.atomId, detail);
    return loaded;
  }
  const listWorks = () => works ??= loadWorks();
  function neighborhood(id: string) {
    let result = neighborhoods.get(id);
    if (!result) neighborhoods.set(id, result = graph?.getConceptNeighborhood(id) ?? Promise.resolve(null));
    return result;
  }
  async function canonicalId(id: string) {
    const mapped = custom.get(id)?.mappedCanonicalId;
    return (await neighborhood(id))?.concept.conceptId
      ?? (mapped ? (await neighborhood(mapped))?.concept.conceptId : undefined) ?? id;
  }

  async function hydrate(id: string): Promise<CanonicalKnowledgeUnit | undefined> {
    const entry = custom.get(id);
    const result = await neighborhood(id) ?? (entry?.mappedCanonicalId ? await neighborhood(entry.mappedCanonicalId) : null);
    if (!result) {
      return entry && {
        unitKey: id, displayText: entry.displayText, meaningBrief: entry.meaningBrief, subjectId: entry.subjectId ?? 'general',
        unitType: 'concept', tier: 'tier2_receptive', expectedSkills: [], knownTraps: [],
        sourceAnchors: entry.sourceAnchor ? [entry.sourceAnchor] : undefined,
      };
    }
    const { concept, appearances, traps } = result;
    const atomIds = new Set(appearances.map(appearance => appearance.atomId));
    const relevantWorks = works ? await works.then(() => unique([...atomIds].flatMap(id => workByAtom.get(id) ?? [])))
      : await Promise.all(unique((await graph!.findAtoms({
        conceptIds: [concept.conceptId], includeConflicts: true, includeUnreadyMedia: true,
      })).map(({ atom }) => atom.workId)).map(workDetail));
    const primary = appearances.find(row => row.pedagogicalRole === 'systematic_teach'
      || row.pedagogicalRole === 'deliberate_practice' || row.pedagogicalRole === 'unit_assessment');
    const work = relevantWorks.find(detail => detail?.atoms.some(atom => atom.atomId === (primary ?? appearances[0])?.atomId))?.work;
    const owner = (await listSeries()).find(entry => entry.seriesId === work?.seriesId);
    const sourceAnchors = [...new Map(appearances.map(({ sourceAnchor }) => [JSON.stringify(sourceAnchor), sourceAnchor])).values()];
    return {
      unitKey: concept.conceptId, displayText: concept.displayText ?? concept.prototype, unitType: concept.subtype,
      subjectId: owner?.subjectId ?? concept.language, unitId: work?.workId,
      curriculumId: windowIds.has(concept.conceptId) || windowIds.has(id) ? plan?.curriculumId : work?.seriesId,
      tier: primary ? 'tier1_productive' : appearances.some(row => row.pedagogicalRole === 'clear_authentic_context')
        ? 'tier2_receptive' : 'tier3_exposure',
      expectedSkills: unique(relevantWorks.flatMap(detail => detail?.atoms
        .filter(atom => atomIds.has(atom.atomId)).flatMap(atom => atom.skillDimensionIds ?? detail.work.skillDimensionIds) ?? [])),
      meaningBrief: concept.meaningBrief, canonicalExamples: concept.examples, sourceAnchors, knownTraps: traps,
    };
  }
  function getUnit(id: string) {
    let unit = units.get(id);
    if (!unit) units.set(id, unit = hydrate(id));
    return unit;
  }
  async function unitsForKeys(keys: Iterable<string>) {
    const resolved = await Promise.all(unique(keys).map(getUnit));
    return [...new Map(resolved.flatMap(unit => unit ? [[unit.unitKey, unit] as const] : [])).values()];
  }
  async function listUnits(filters: Filters = {}, q?: string) {
    const found = q && graph ? await graph.searchConcepts({ text: q }) : [];
    const ids = [
      ...(await listWorks()).flatMap(detail => detail.appearances.map(row => row.conceptId)),
      ...custom.keys(), ...(found || []).map(concept => concept.conceptId),
    ];
    const foundIds = new Set((found || []).map(concept => concept.conceptId));
    const text = q?.toLowerCase();
    return (await unitsForKeys(ids)).filter(unit => matchesUnit(unit, filters)
      && (!text || foundIds.has(unit.unitKey) || [unit.displayText, unit.meaningBrief, unit.unitKey, ...unit.canonicalExamples ?? []]
        .some(value => value?.toLowerCase().includes(text))))
      .sort((a, b) => a.unitKey.localeCompare(b.unitKey));
  }
  return { canonicalId, getUnit, unitsForKeys, listUnits, listWorks, workDetail, neighborhood };
}

export function windowKeys(window: WeeklyPlan['activeKnowledgeWindow']) {
  return [...window.tier1FocusKeys, ...window.tier2FreshKeys, ...window.rollingReviewKeys];
}

export function matchesUnit(unit: CanonicalKnowledgeUnit | undefined, filters: Filters) {
  return (!filters.subjectId || unit?.subjectId === filters.subjectId)
    && (!filters.curriculumId || !unit?.curriculumId || unit.curriculumId === filters.curriculumId)
    && (!filters.unitId || unit?.unitId === filters.unitId);
}

export async function readLearnerLedger(
  state: LearnerStateStore, graph: GraphProtocolClient | undefined, query: LearnerLedgerQuery,
  snapshot?: LearnerSnapshot,
): Promise<LearnerLedgerResponse> {
  const { learnerId, unitKey, skillDimension, curriculumId, unitId } = query;
  const [data, { plan }] = await Promise.all([
    snapshot ?? state.queryLearnerSnapshot({ learnerId }), getLearningPlan(state, learnerId, curriculumId),
  ]);
  const view = createLearningView(graph, data.customConcepts, plan);
  const selected = unitKey && await view.canonicalId(unitKey);
  const mastery = data.mastery.filter(row => !skillDimension || row.skillDimension === skillDimension).map(withUnitKey);
  const misconceptions = data.misconceptions.map(withUnitKey);
  const observations = state.listObservations(learnerId, { skillDimension });
  const conceptIds = unique([
    ...mastery.map(row => row.unitKey), ...misconceptions.map(row => row.unitKey), ...observations.map(row => row.unitKey),
    ...data.customConcepts.map(row => row.conceptId), ...(unitKey ? [unitKey] : []),
  ]);
  const canonical = new Map(await Promise.all(conceptIds.map(async id => [id, await view.canonicalId(id)] as const)));
  const keys = conceptIds.filter(id => !selected || canonical.get(id) === selected);
  const hydrated = unitId ? await view.listUnits() : await view.unitsForKeys(keys);
  const known = new Map(hydrated.map(unit => [unit.unitKey, unit]));
  const matches = (id: string) => (!selected || selected === id) && matchesUnit(known.get(id), query);
  function rows<T extends { unitKey: string }>(records: T[]) {
    return records.map(record => ({ ...record, unitKey: canonical.get(record.unitKey) ?? record.unitKey }))
      .filter(record => matches(record.unitKey));
  }
  const dimensionalMastery = rows(mastery);
  const visibleMisconceptions = rows(misconceptions);
  const visibleObservations = rows(observations);
  const knowledgeUnits = hydrated.filter(unit => matches(unit.unitKey));
  if (!query.subjectId && !unitId) {
    for (const id of unique([...dimensionalMastery, ...visibleMisconceptions, ...visibleObservations].map(row => row.unitKey))) {
      if (!known.has(id)) knowledgeUnits.push(unknownUnit(id));
    }
  }
  return {
    learnerId, knowledgeUnits: knowledgeUnits.sort((a, b) => a.unitKey.localeCompare(b.unitKey)),
    dimensionalMastery, misconceptions: visibleMisconceptions, observations: visibleObservations,
  };
}

export function unknownUnit(unitKey: string): CanonicalKnowledgeUnit {
  return { unitKey, displayText: unitKey, unitType: 'concept', subjectId: 'general', tier: 'tier2_receptive',
    expectedSkills: [], knownTraps: [] };
}

export type ObservationInput = Omit<TeachingObservation, 'observationId' | 'createdAt'> & { trapId?: string; atomId?: string };

export async function saveObservation(
  state: LearnerStateStore, { learnerId, unitKey, ...fields }: ObservationInput, deduplicateSession = false,
) {
  return state.recordEvidence(learnerId, { kind: 'observation', conceptId: unitKey, ...fields }, deduplicateSession);
}
