import type { SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import type {
  CanonicalKnowledgeUnit, ResourceAsset, GraphWork, LearningAtom, GraphProtocolClient, GraphWorkDetail, LearnerCustomConcept, LearnerLedgerQuery, LearnerLedgerResponse,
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

export function groupBy<Key, Value>(values: Value[], getKey: (value: Value) => Key) {
  const groups = new Map<Key, Value[]>();
  for (const value of values) {
    const key = getKey(value);
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  return groups;
}

type StaticGraphCache = ReturnType<typeof buildGraphCache>;
const graphCaches = new WeakMap<GraphProtocolClient, StaticGraphCache>();

function buildGraphCache(graph?: GraphProtocolClient) {
  const catalog: ReturnType<SqliteKnowledgeGraphClient['readCatalogSnapshot']> | undefined =
    graph && 'readCatalogSnapshot' in graph && typeof graph.readCatalogSnapshot === 'function'
      ? graph.readCatalogSnapshot() : undefined;
  const assets = new Map<string, Promise<ResourceAsset | null>>();
  const collections = new Map<string, Promise<ResourceAsset[]>>();
  const assetKey = ({ collection, mediaKind }: Partial<ResourceAsset>) => JSON.stringify([collection, mediaKind]);
  function getResourceAsset(id: string) {
    let asset = assets.get(id);
    if (!asset) assets.set(id, asset = !catalog && graph ? graph.getResourceAsset(id) : Promise.resolve(null));
    return asset;
  }
  function listResourceAssets(filter: Partial<Pick<ResourceAsset, 'collection' | 'mediaKind'>> = {}) {
    const key = assetKey(filter);
    let result = collections.get(key);
    if (!result) collections.set(key, result = catalog ? Promise.resolve(catalog.assets.filter(asset =>
      (!filter.collection || asset.collection === filter.collection) && (!filter.mediaKind || asset.mediaKind === filter.mediaKind)))
      : graph?.listResourceAssets?.(filter) ?? Promise.resolve([]));
    return result;
  }
  const neighborhoods = new Map<string, ReturnType<GraphProtocolClient['getConceptNeighborhood']>>();
  const workDetails = new Map<string, ReturnType<GraphProtocolClient['getWorkDetail']>>();
  const concepts = new Map(catalog?.concepts.map(c => [c.conceptId, c]));
  async function getConcept(id: string) {
    return catalog ? concepts.get(catalog.aliases.get(id) ?? id) : (await neighborhood(id))?.concept;
  }
  const units = new Map<string, CanonicalKnowledgeUnit | Promise<CanonicalKnowledgeUnit | undefined>>();
  let series: ReturnType<GraphProtocolClient['listSeries']> | undefined;
  const listSeries = () => series ??= graph?.listSeries() ?? Promise.resolve([]);
  function workDetail(id: string) {
    let detail = workDetails.get(id);
    if (!detail) workDetails.set(id, detail = !catalog && graph ? graph.getWorkDetail(id) : Promise.resolve(null));
    return detail;
  }
  let works: ReturnType<typeof loadWorks> | undefined;
  async function loadWorks() {
    const groups = await Promise.all((await listSeries()).map(entry => graph!.getProgression({ seriesId: entry.seriesId })));
    const details = await Promise.all(groups.flat().map(({ workId }) => workDetail(workId)));
    const loaded = details.flatMap(detail => detail ?? []);
    loaded.forEach(indexAtoms);
    return loaded;
  }
  const listWorks = () => works ??= loadWorks();
  function neighborhood(id: string) {
    let result = neighborhoods.get(id);
    if (!result) neighborhoods.set(id, result = graph?.getConceptNeighborhood(id) ?? Promise.resolve(null));
    return result;
  }
  type UnitData = Pick<NonNullable<Awaited<ReturnType<typeof neighborhood>>>, 'concept' | 'appearances' | 'traps'>;
  const atomById = new Map<string, { atom: LearningAtom; work: GraphWork }>();
  const seriesById = new Map(catalog?.series.map(s => [s.seriesId, s]));
  function indexAtoms({ atoms, work }: GraphWorkDetail) {
    for (const atom of atoms) atomById.set(atom.atomId, { atom, work });
  }
  async function loadUnit(data: UnitData) {
    if (works) await works;
    else {
      const matches = await graph!.findAtoms({
        conceptIds: [data.concept.conceptId], includeConflicts: true, includeUnreadyMedia: true,
      });
      for (const detail of await Promise.all(unique(matches.map(({ atom }) => atom.workId)).map(workDetail))) {
        if (detail) indexAtoms(detail);
      }
    }
    for (const entry of await listSeries()) seriesById.set(entry.seriesId, entry);
    return hydrate(data);
  }
  function hydrate({ concept, appearances, traps }: UnitData): CanonicalKnowledgeUnit {
    const primary = appearances.find(row => row.pedagogicalRole === 'systematic_teach'
      || row.pedagogicalRole === 'deliberate_practice' || row.pedagogicalRole === 'unit_assessment');
    const work = atomById.get((primary ?? appearances[0])?.atomId)?.work;
    const owner = work && seriesById.get(work.seriesId);
    const sourceAnchors = [...new Map(appearances.map(({ sourceAnchor }) => [JSON.stringify(sourceAnchor), sourceAnchor])).values()];
    return {
      unitKey: concept.conceptId, displayText: concept.displayText ?? concept.prototype, unitType: concept.subtype,
      subjectId: owner?.subjectId ?? concept.language, unitId: work?.workId,
      curriculumId: work?.seriesId,
      tier: primary ? 'tier1_productive' : appearances.some(row => row.pedagogicalRole === 'clear_authentic_context')
        ? 'tier2_receptive' : 'tier3_exposure',
      expectedSkills: unique(appearances.flatMap(({ atomId }) => {
        const match = atomById.get(atomId);
        return match ? match.atom.skillDimensionIds ?? match.work.skillDimensionIds : [];
      })),
      meaningBrief: concept.meaningBrief, canonicalExamples: concept.examples, sourceAnchors, knownTraps: traps,
    };
  }

  let cachedBaseUnits: CanonicalKnowledgeUnit[] | undefined;
  if (catalog) {
    const workByAtom = new Map<string, GraphWorkDetail>();
    series = Promise.resolve(catalog.series);
    const atoms = groupBy(catalog.atoms, atom => atom.workId);
    const details: GraphWorkDetail[] = catalog.works.map(work => ({
      work, atoms: atoms.get(work.workId) ?? [], appearances: [],
      storyContinuations: [], themePredecessors: [], themeSuccessors: [],
    }));
    works = Promise.resolve(details);
    for (const detail of details) {
      indexAtoms(detail);
      workDetails.set(detail.work.workId, Promise.resolve(detail));
      for (const atom of detail.atoms) workByAtom.set(atom.atomId, detail);
    }
    for (const row of catalog.appearances) workByAtom.get(row.atomId)?.appearances.push(row);
    const byConcept = groupBy(catalog.appearances, row => row.conceptId);
    cachedBaseUnits = [];
    for (const concept of catalog.concepts) {
      const id = concept.conceptId;
      const unit = hydrate({ concept, appearances: byConcept.get(id) ?? [], traps: catalog.trapsByConcept.get(id) ?? [] });
      units.set(id, unit);
      if (byConcept.has(id)) cachedBaseUnits.push(unit);
    }
    for (const asset of catalog.assets) assets.set(asset.assetId, Promise.resolve(asset));
    for (const [key, group] of groupBy(catalog.assets, assetKey)) collections.set(key, Promise.resolve(group));
  }
  async function resolveId(id: string) {
    if (catalog) return units.has(id) ? id : catalog.aliases.get(id);
    return (await neighborhood(id))?.concept.conceptId;
  }
  function baseUnit(id: string) {
    let unit = units.get(id);
    if (!unit && !catalog) units.set(id, unit = neighborhood(id).then(result => result ? loadUnit(result) : undefined));
    return unit;
  }
  return { catalog, cachedBaseUnits, resolveId, baseUnit, getConcept, listSeries, listWorks, workDetail, neighborhood, getResourceAsset, listResourceAssets };
}

export function createLearningView(
  graph?: GraphProtocolClient, customConcepts: LearnerCustomConcept[] = [],
  plan?: { curriculumId: string; activeKnowledgeWindow: WeeklyPlan['activeKnowledgeWindow'] },
) {
  const custom = new Map(customConcepts.map(concept => [concept.conceptId, concept]));
  const windowIds = new Set(plan && windowKeys(plan.activeKnowledgeWindow));
  let cache = graph && graphCaches.get(graph);
  if (!cache) {
    cache = buildGraphCache(graph);
    if (graph) graphCaches.set(graph, cache);
  }
  const { cachedBaseUnits, resolveId, baseUnit, listWorks, ...shared } = cache;
  async function canonicalId(id: string) {
    const mapped = custom.get(id)?.mappedCanonicalId;
    return await resolveId(id) ?? (mapped ? await resolveId(mapped) : undefined) ?? id;
  }
  async function getUnit(id: string): Promise<CanonicalKnowledgeUnit | undefined> {
    const unit = await baseUnit(await canonicalId(id));
    if (!unit) {
      const entry = custom.get(id);
      return entry && {
        unitKey: id, displayText: entry.displayText, meaningBrief: entry.meaningBrief, subjectId: entry.subjectId ?? 'general',
        unitType: 'concept', tier: 'tier2_receptive', expectedSkills: [], knownTraps: [],
        sourceAnchors: entry.sourceAnchor ? [entry.sourceAnchor] : undefined,
      };
    }
    return windowIds.has(unit.unitKey) || windowIds.has(id) ? { ...unit, curriculumId: plan?.curriculumId } : unit;
  }
  async function unitsForKeys(keys: Iterable<string>) {
    const resolved = await Promise.all(unique(keys).map(getUnit));
    return [...new Map(resolved.flatMap(unit => unit ? [[unit.unitKey, unit] as const] : [])).values()];
  }
  async function listUnits(filters: Filters = {}, q?: string) {
    const found = q && graph ? await graph.searchConcepts({ text: q }) : [];
    const foundIds = new Set((found || []).map(concept => concept.conceptId));
    const extras = [...custom.keys(), ...foundIds];
    const base = cachedBaseUnits
      ? cachedBaseUnits.map(unit => windowIds.has(unit.unitKey) ? { ...unit, curriculumId: plan?.curriculumId } : unit)
      : await unitsForKeys((await listWorks()).flatMap(detail => detail.appearances.map(row => row.conceptId)));
    const all = extras.length
      ? [...new Map([...base, ...await unitsForKeys(extras)].map(unit => [unit.unitKey, unit])).values()]
      : base;
    const text = q?.toLowerCase();
    return all.filter(unit => matchesUnit(unit, filters)
      && (!text || foundIds.has(unit.unitKey) || [unit.displayText, unit.meaningBrief, unit.unitKey, ...unit.canonicalExamples ?? []]
        .some(value => value?.toLowerCase().includes(text))))
      .sort((a, b) => a.unitKey.localeCompare(b.unitKey));
  }
  return { canonicalId, getUnit, unitsForKeys, listUnits, listWorks, ...shared };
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
