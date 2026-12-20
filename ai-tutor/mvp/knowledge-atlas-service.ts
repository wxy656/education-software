import { randomUUID } from 'node:crypto';
import { isInteractiveExerciseItem, type SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import {
  getSubjectProfile, type AtlasModuleConfig, type AtlasModuleDetailResponse, type AtlasNodeDetailResponse,
  type AtlasNodeSummary, type AtlasOverviewResponse, type AtlasScopeOption, type AtlasQuizRequest, type AtlasQuizResponse,
  type AtlasReplayAnchor, type AtlasResetRequest, type AtlasReviewStatus, type AtlasTrackEdge, type AtlasConceptSourcesResponse,
  type ExerciseItem, type ExerciseSet, type ExerciseSetItemOutcome,
  classifyEnglishPhonics, ENGLISH_CORE_VOCAB_THEMES, ENGLISH_EXTENSION_THEME_LABELS, ENGLISH_GRAMMAR_LINES,
  ENGLISH_GRAMMAR_STATIONS, ENGLISH_PRAGMATIC_OVERLAYS, isExcludedAtlasGrammar, mapThemeToCoreCluster,
  resolveEnglishGrammarStation, type AtlasOverlay, type AtlasSearchResult, type AtlasMarksUpsertRequest,
  type AtlasMarksUpsertResponse, type AtlasProgressCounts,
} from '@education-software/contracts';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { requestError } from './knowledge-api.js';
import { createLearningView, groupBy, unique } from './learning-view.js';
import { assetUrl, matchingAsset } from './workspace-api.js';

const guidanceHint = '该知识板块暂无现成电子题，建议使用「⚡ 快速过卡」或「✦ AI 语音抽查」完成本轮复习点亮。';
const vocab: Record<string, string> = { lexeme: '核心词汇', chunk: '实用词块', sight_word: '高频词' };
const functions: Record<string, string> = {
  greetings_politeness: '问候介绍', requests: '礼貌请求', offers: '主动提供', permission: '询问许可',
  suggestions: '提出建议', refusal_decline: '礼貌婉拒', likes_preferences: '表达喜好', reminders_warnings: '提醒注意',
  comfort_reassurance: '安慰鼓励', apologies: '真诚道歉', thanking: '表达感谢', asking_for_help: '求助', sharing_turns: '轮流分享',
};

type Node = Omit<AtlasNodeSummary, 'status' | 'progress'>;
type Platform = Pick<typeof ENGLISH_GRAMMAR_STATIONS[number]['platforms'][number], 'platformId' | 'code' | 'title' | 'formula'>
  & { conceptIds: string[] };
type SearchHit = AtlasSearchResult['hits'][number];
type VocabQuery = Partial<Pick<NonNullable<AtlasNodeDetailResponse['vocabPagination']>, 'tier' | 'page' | 'pageSize' | 'q'>>;
type StaticAtlasCache = Awaited<ReturnType<typeof buildAtlas>>;
type ReaderCheck = (workId: string, seriesId: string) => boolean;
const caches = new WeakMap<SqliteKnowledgeGraphClient, Map<string, StaticAtlasCache>>();
const nodeIds = (nodes: Node[]) => unique(nodes.flatMap(n => n.conceptIds));
const grammarId = (id: string) => 'grammar:' + id;

function pragmaticLane(rule: string) {
  if (['greetings_politeness', 'apologies', 'thanking'].includes(rule)) return { laneId: 'social', laneLabel: '日常社交' };
  if (['requests', 'offers', 'permission', 'suggestions', 'refusal_decline', 'asking_for_help'].includes(rule))
    return { laneId: 'requests', laneLabel: '请求与建议' };
  return { laneId: 'interaction', laneLabel: '表达与互动' };
}

function searchIndex() {
  const postings = new Map<string, { text: string; hit: SearchHit }[]>();
  function add(hit: SearchHit, extra = '') {
    const text = [hit.displayText, hit.meaningBrief, extra].join('\n').toLowerCase();
    const entry = { text, hit };
    for (const char of new Set(text)) {
      if (!postings.has(char)) postings.set(char, []);
      postings.get(char)!.push(entry);
    }
  }
  function search(q: string): AtlasSearchResult {
    const query = q.trim(), needle = query.toLowerCase();
    const rank = { node: 0, platform: 1, concept: 2 };
    const matches = new Map<string, SearchHit>();
    for (const { text, hit } of postings.get(needle[0]) ?? []) {
      if (text.includes(needle)) matches.set(hit.conceptId ?? hit.platformId ?? hit.nodeId, hit);
    }
    const score = (hit: SearchHit) => {
      const label = hit.displayText.toLowerCase();
      return (label === needle ? 0 : label.startsWith(needle) ? 3 : 6) + rank[hit.matchKind];
    };
    const hits = [...matches.values()].sort((a, b) => score(a) - score(b));
    return { query, totalCount: hits.length, nodeIds: unique(hits.map(h => h.nodeId)), hits: hits.slice(0, 40) };
  }
  return { add, search };
}

async function buildAtlas(graph: SqliteKnowledgeGraphClient, subjectId: string, seriesId: string) {
  const profile = getSubjectProfile(subjectId);
  if (!profile?.knowledgeAtlas) throw requestError('Atlas not found', 404);
  const configs = profile.knowledgeAtlas.modules;
  const subjectLabel = profile.label;
  const view = createLearningView(graph);
  const catalog = view.catalog!;
  const series = new Map(catalog.series.filter(s => s.subjectId === subjectId).map(s => [s.seriesId, s]));
  const subjectWorks = new Map(catalog.works.filter(w => series.has(w.seriesId)).map(w => [w.workId, w]));
  const atoms = new Map(catalog.atoms.filter(a => subjectWorks.has(a.workId)).map(a => [a.atomId, a]));
  const concepts = new Map(catalog.concepts.map(c => [c.conceptId, c]));
  const bySeries = new Map([...series.keys()].map(id => [id, new Set<string>()]));
  const subjectRows = catalog.appearances.filter(a => {
    const atom = atoms.get(a.atomId);
    if (!atom) return false;
    const c = concepts.get(a.conceptId)!;
    if (subjectId === 'english' && c.subtype === 'grammar' && (isExcludedAtlasGrammar(c) || !resolveEnglishGrammarStation(c))) return false;
    const owner = subjectWorks.get(atom.workId)!.seriesId;
    if (c.syllabusTier === 'story_fragment' || (!c.syllabusTier && c.subtype === 'chunk' && !c.taxonomyRuleId
      && series.get(owner)!.genre !== 'structured_textbook' && (c.displayText ?? c.prototype).split(/[\s_]+/).length >= 5)) return false;
    bySeries.get(owner)!.add(c.conceptId);
    return true;
  });
  const allIds = unique([...bySeries.values()].flatMap(ids => [...ids]));
  const genres = ['structured_textbook', 'graded_reader', 'chapter_book', 'authentic_video'];
  const scopes: AtlasScopeOption[] = [{ scopeKey: 'all', label: '全部' + subjectLabel, totalConceptCount: allIds.length }];
  const options = [...series.values()].sort((a, b) => genres.indexOf(a.genre) - genres.indexOf(b.genre)
    || a.title.localeCompare(b.title, 'en', { numeric: true })).map(s => {
    const match = s.title.match(/^(.+?)(?:\s*·\s*|\s+)(?:(Season|Level)\s+(\S+)|(\d+))$/i);
    const familyLabel = s.familyTitle ?? match?.[1] ?? s.title;
    const familyKey = s.familyKey ?? 'family:' + familyLabel.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '');
    const subLabel = s.levelLabel ?? (match ? (match[2] ?? 'Level') + ' ' + (match[3] ?? match[4]) : undefined);
    return { scopeKey: s.seriesId, seriesId: s.seriesId, label: s.title, familyKey, familyLabel, subLabel,
      genre: s.genre, totalConceptCount: bySeries.get(s.seriesId)!.size };
  });
  for (const [familyKey, children] of groupBy(options, o => o.familyKey)) {
    const { familyLabel, genre } = children[0];
    if (children.length > 1) {
      const seriesIds = children.map(o => o.seriesId);
      const subLabel = children.every(o => /^Season /i.test(o.subLabel!)) ? '全部季'
        : children.every(o => /^Level /i.test(o.subLabel!)) ? '全部级别' : '全部';
      scopes.push({ scopeKey: familyKey, label: familyLabel, familyKey, familyLabel, subLabel, seriesIds,
        genre: children.every(o => o.genre === genre) ? genre : undefined,
        totalConceptCount: unique(seriesIds.flatMap(id => [...bySeries.get(id)!])).length });
    }
    scopes.push(...children);
  }
  const activeScope = scopes.find(s => s.scopeKey === seriesId);
  if (!activeScope) throw requestError('Series not found', 404);

  const selected = new Set(activeScope.seriesIds ?? [seriesId]);
  const works = seriesId === 'all' ? subjectWorks : new Map([...subjectWorks].filter(([, w]) => selected.has(w.seriesId)));
  const appearances = seriesId === 'all' ? subjectRows : subjectRows.filter(a => works.has(atoms.get(a.atomId)!.workId));
  const byConcept = groupBy(appearances, a => a.conceptId);
  const sources = new Map<string, string[]>();
  const workOf = (atomId: string) => works.get(atoms.get(atomId)!.workId)!;
  for (const [id, rows] of byConcept)
    sources.set(id, unique(rows.map(a => series.get(workOf(a.atomId).seriesId)!.title)));
  const labels = (ids: string[]) => unique(ids.flatMap(id => sources.get(id)!));
  const nodes = new Map<string, Node>();
  const platforms = new Map<string, Platform[]>();
  const platformFor = new Map<string, Platform>();
  const edges: AtlasTrackEdge[] = [];
  const overlays: AtlasOverlay[] = [];
  const buckets = new Map<string, string[]>();
  const frequencies = new Map<string, number>();
  const siblings = new Map<string, string[]>();
  const coreCounts = new Map<string, number>();
  const index = searchIndex();
  function add(key: string, id: string) {
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(id);
  }
  function register(node: Node) {
    node.sourceSeriesLabels = labels(node.conceptIds);
    nodes.set(node.nodeId, node);
  }
  if (subjectId === 'english') {
    for (const [id, rows] of byConcept) {
      const c = concepts.get(id)!;
      if (c.subtype === 'grammar') add(resolveEnglishGrammarStation(c)!.platform.platformId, id);
      if (c.subtype === 'pragmatics') add('pragmatics:' + (c.taxonomyRuleId ?? c.prototype), id);
      if (c.subtype === 'phonics') add('phonics:' + classifyEnglishPhonics(c).ruleId, id);
      if (vocab[c.subtype]) {
        const themes = c.themeIds?.length ? c.themeIds : rows.map(a => {
          const w = workOf(a.atomId);
          return w.primaryThemeId ?? w.themeIds[0] ?? 'other';
        });
        for (const theme of unique(themes.map(t => mapThemeToCoreCluster(t) ?? t))) add('vocab_clusters:' + theme, id);
      }
    }
    for (const station of ENGLISH_GRAMMAR_STATIONS) {
      const groups = station.platforms.filter(p => buckets.has(p.platformId)).map(({ platformId, code, title, formula }) =>
        ({ platformId, code, title, formula, conceptIds: buckets.get(platformId)! }));
      if (!groups.length) continue;
      const nodeId = grammarId(station.stationId);
      const line = ENGLISH_GRAMMAR_LINES.find(l => l.lineId === station.lineId)!;
      platforms.set(nodeId, groups);
      for (const p of groups) for (const id of p.conceptIds) platformFor.set(id, p);
      register({ nodeId, moduleId: 'grammar', title: station.title, zone: station.zone, tier: station.tier,
        laneId: line.lineId, laneLabel: line.title, colorToken: line.color, coords: station.coords,
        platformCount: groups.length, conceptIds: groups.flatMap(p => p.conceptIds),
        relatedNodeIds: station.relatedStationIds.map(grammarId) });
    }
    const grammar = [...nodes.values()];
    for (const n of grammar) n.relatedNodeIds = n.relatedNodeIds!.filter(id => nodes.has(id));
    const lines = groupBy(grammar, n => n.laneId!);
    const center = lines.get('ring_core');
    for (const [lane, list] of lines) {
      list.sort((a, b) => a.coords!.ring - b.coords!.ring);
      let previous = lane === 'ring_core' ? undefined : center?.[lane === 'line_modals' ? center.length - 1 : 0];
      for (const n of list) {
        if (previous) edges.push({ fromNodeId: previous.nodeId, toNodeId: n.nodeId, kind: 'progression' });
        previous = n;
      }
    }
    for (const o of ENGLISH_PRAGMATIC_OVERLAYS) {
      const ids = o.stationIds.map(grammarId).filter(id => nodes.has(id));
      if (ids.length) overlays.push({ overlayId: o.overlayId, kind: 'pragmatic', label: o.title, nodeIds: ids });
    }
    for (let i = 0; i < 10; i++) {
      const overlayId = 'pu1_u' + i;
      const ids = grammar.filter(n => n.conceptIds.some(id => byConcept.get(id)!.some(a =>
        workOf(a.atomId).workId === overlayId))).map(n => n.nodeId);
      if (ids.length) overlays.push({ overlayId, kind: 'unit', label: 'PU1 U' + i, nodeIds: ids });
    }
    const themes = new Map(ENGLISH_CORE_VOCAB_THEMES.map(t => [t.clusterId, t.title]));
    for (const [nodeId, conceptIds] of buckets) {
      const [moduleId, key] = nodeId.split(':');
      const first = concepts.get(conceptIds[0])!;
      if (moduleId === 'vocab_clusters') {
        const isCore = (id: string) => concepts.get(id)!.syllabusTier === 'core';
        conceptIds.sort((a, b) => Number(isCore(b)) - Number(isCore(a)));
        coreCounts.set(nodeId, conceptIds.filter(isCore).length);
        for (const id of conceptIds) siblings.set(id, conceptIds);
        register({ nodeId, moduleId, conceptIds, tier: themes.has(key) ? 'core' : 'extension',
          title: themes.get(key) ?? ENGLISH_EXTENSION_THEME_LABELS[key] ?? (key === 'other' ? '其他词汇' : key) });
      } else if (moduleId === 'phonics') {
        const sound = classifyEnglishPhonics(first);
        const rows = conceptIds.flatMap(id => byConcept.get(id)!);
        frequencies.set(nodeId, rows.length + (rows.some(a => workOf(a.atomId).workId.startsWith('pu1_')) ? appearances.length : 0));
        register({ nodeId, moduleId, conceptIds, title: sound.displayText, shortSymbol: sound.ruleId,
          tier: sound.group === 'phonics_sound' ? 'core' : 'extension', laneId: sound.groupId,
          laneLabel: sound.group === 'phonics_sound' ? sound.title : '词形与阅读技巧 (Word Work)' });
      } else if (moduleId === 'pragmatics') {
        register({ nodeId, moduleId, conceptIds, title: functions[key] ?? first.meaningBrief ?? first.displayText ?? key,
          subtitle: first.displayText, ...pragmaticLane(key) });
      }
    }
  }

  const modules = new Map<string, Node[]>();
  const totals = new Map<string, string[]>();
  const order = new Map(ENGLISH_CORE_VOCAB_THEMES.map((t, i) => ['vocab_clusters:' + t.clusterId, i]));
  for (const { moduleId, title: moduleTitle } of configs) {
    const list = [...nodes.values()].filter(n => n.moduleId === moduleId);
    if (moduleId === 'vocab_clusters') list.sort((a, b) => (order.get(a.nodeId) ?? Infinity) - (order.get(b.nodeId) ?? Infinity));
    if (moduleId === 'phonics') list.sort((a, b) => frequencies.get(b.nodeId)! - frequencies.get(a.nodeId)!);
    if (moduleId === 'pragmatics') list.sort((a, b) => b.conceptIds.length - a.conceptIds.length);
    modules.set(moduleId, list);
    totals.set(moduleId, nodeIds(list));
    for (const { nodeId, title: nodeTitle, conceptIds } of list) {
      const location = { moduleId, moduleTitle, nodeId, nodeTitle };
      index.add({ ...location, matchKind: 'node', displayText: nodeTitle });
      for (const p of platforms.get(nodeId) ?? []) index.add({ ...location, matchKind: 'platform',
        platformId: p.platformId, platformTitle: p.title, displayText: p.title, meaningBrief: p.formula });
      const offsets = { core: 0, extension: 0 };
      for (const [wordIndex, conceptId] of conceptIds.entries()) {
        const c = concepts.get(conceptId)!, p = platformFor.get(conceptId);
        const tier = c.syllabusTier === 'core' ? 'core' : 'extension';
        index.add({ ...location, matchKind: 'concept', conceptId, platformId: p?.platformId, platformTitle: p?.title,
          ...(moduleId === 'vocab_clusters' && { tier, wordIndex, tierIndex: offsets[tier]++ }),
          displayText: c.displayText ?? c.prototype, meaningBrief: c.meaningBrief }, c.prototype.replaceAll('_', ' '));
      }
    }
  }
  const genre = activeScope.genre;
  const hidden = (m: AtlasModuleConfig) => !!genre && !!m.relaxedGenres?.includes(genre);
  const scopeIds = unique(configs.filter(m => !hidden(m)).flatMap(m => totals.get(m.moduleId)!));
  const electronic = new Map<string, ExerciseItem>();
  for (const set of await graph.listExerciseSets({ storedOnly: true, seriesId: activeScope.seriesId })) {
    if (!works.has(set.workId)) continue;
    for (const section of set.sections) for (const item of section.items) {
      const conceptIds = item.conceptIds.filter(id => byConcept.has(id));
      if (!conceptIds.length || electronic.has(item.atomId)) continue;
      const question = { ...item, conceptIds, instruction: item.instruction ?? section.instruction,
        audioAssetId: item.audioAssetId ?? (item.audioRelPath ? undefined : section.audioAssetId),
        audioRelPath: item.audioRelPath ?? section.audioRelPath };
      if (isInteractiveExerciseItem(question)) electronic.set(item.atomId, question);
    }
  }
  for (const [atomId, matches] of groupBy(appearances, a => a.atomId)) {
    if (electronic.has(atomId)) continue;
    const atom = atoms.get(atomId)!;
    const draft = atom.preparedAdaptationDraft;
    const { prompt, passage, options, correctOptionIds, interactionFormId, sourceAnchor } = draft ?? atom;
    if (!prompt || !(correctOptionIds?.length || atom.answerKey && !options?.length)) continue;
    const slice = atom.preparedMediaSlices?.[0];
    const question: ExerciseItem = { atomId, itemId: atomId, itemKey: atomId, sectionNo: '1', itemNo: '1', order: 0,
      prompt, passage, options, correctOptionIds, sourceAnchor, interactionFormId: interactionFormId ?? 'single_choice',
      modality: correctOptionIds?.length ? 'objective' : 'structured_writing', answerKey: atom.answerKey,
      conceptIds: unique(matches.map(a => a.conceptId)), skillDimensionIds: atom.skillDimensionIds ?? [],
      audioRelPath: draft?.audioRelPath ?? slice?.audioRelPath, imageRelPath: draft?.imageRelPath ?? slice?.keyframeRelPath };
    if (isInteractiveExerciseItem(question)) electronic.set(atomId, question);
  }
  const questions = new Map<string, ExerciseItem[]>();
  for (const item of electronic.values()) for (const id of item.conceptIds) {
    if (!questions.has(id)) questions.set(id, []);
    questions.get(id)!.push(item);
  }
  const fallback = new Map<string, ExerciseItem>();
  const words = new Map(allIds.map(id => concepts.get(id)!).filter(c => vocab[c.subtype] && /\p{Script=Han}/u.test(c.meaningBrief ?? ''))
    .map(c => [c.conceptId, c]));
  for (const [id, peers] of siblings) {
    const c = words.get(id);
    if (!c) continue;
    const distractors = new Set<string>();
    for (const pool of [peers, words.keys()]) {
      for (const candidate of pool) {
        const entry = words.get(candidate);
        if (entry && entry.meaningBrief !== c.meaningBrief && entry.prototype !== c.prototype) distractors.add(entry.meaningBrief!);
        if (distractors.size === 3) break;
      }
      if (distractors.size === 3) break;
    }
    if (distractors.size < 3) continue;
    const choices = [...distractors];
    const correct = [...id].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 4;
    choices.splice(correct, 0, c.meaningBrief!);
    const word = c.displayText ?? c.prototype;
    const itemId = 'atlas-vocab:' + id;
    fallback.set(id, { itemId, atomId: itemId, itemKey: itemId, sectionNo: '1', itemNo: '1', order: 0,
      modality: 'objective', interactionFormId: 'single_choice', prompt: '听音 / 看词选义：' + word,
      audioScript: word, audioSource: 'synthesized_tts', sourceAnchor: { assetId: itemId },
      options: choices.map((text, i) => ({ optionId: 'ABCD'[i], text })), correctOptionIds: ['ABCD'[correct]],
      conceptIds: [id], skillDimensionIds: ['decoding_reading'] });
  }
  const media = new Map(catalog.assets.map(a => [a.assetId, a]));
  function replayCandidates(rows: typeof subjectRows) {
    return rows.flatMap(row => {
      const atom = atoms.get(row.atomId)!, work = subjectWorks.get(atom.workId)!;
      const asset = media.get(atom.sourceAnchor.assetId);
      if (!asset || atom.mediaStatus === 'missing' || work.mediaStatus === 'missing') return [];
      const anchor = row.sourceAnchor;
      const pageNumber = anchor.pdfPage ?? atom.sourceAnchor.pdfPage;
      const quote = anchor.quote ?? atom.sourceAnchor.quote;
      const startMs = anchor.startMs ?? atom.sourceAnchor.startMs;
      const endMs = anchor.endMs ?? atom.sourceAnchor.endMs;
      const unsegmented = asset.mediaKind === 'video' && startMs == null;
      const context = row.pedagogicalRole === 'clear_authentic_context';
      let book: string | undefined;
      let readerPage = false;
      if (asset.mediaKind === 'pdf') {
        if (!pageNumber || asset.localRelPath.includes('printable-pdfs')) return [];
        readerPage = context || (row.pedagogicalRole === 'incidental' && pageNumber > 2 && !!quote?.trim());
        if (/PU 1 SB\b/i.test(asset.localRelPath)) book = '学生用书';
        if (/PU 1 AB\b/i.test(asset.localRelPath)) book = '活动用书';
      }
      const priority = unsegmented ? 3 : asset.mediaKind === 'audio' ? 2 : readerPage && !context ? 1 : 0;
      return [{ atom, work, asset, pageNumber, book, readerPage, context, priority, unsegmented, clarity: row.clarity,
        source: { conceptId: row.conceptId, quote, startMs, endMs } }];
    }).sort((a, b) => a.priority - b.priority || b.clarity - a.clarity);
  }
  const replayRows = new Map([...nodes.values(), ...[...platforms.values()].flat()].map(({ conceptIds }) =>
    [conceptIds, replayCandidates(conceptIds.flatMap(id => byConcept.get(id)!))]));
  const pdfWorks = new Set<string>();
  for (const rows of replayRows.values()) for (const { asset, work } of rows)
    if (asset.mediaKind === 'pdf') pdfWorks.add(work.workId);
  const readerSets = new WeakMap<ReaderCheck, Set<string>>();
  function readersFor(check?: ReaderCheck) {
    if (!check) return new Set<string>();
    let readers = readerSets.get(check);
    if (!readers) {
      readers = new Set([...pdfWorks].filter(id => check(id, works.get(id)!.seriesId) === true));
      readerSets.set(check, readers);
    }
    return readers;
  }
  const lessons = new Map((await graph.listLessons()).map(l => [l.primaryAtomId, l]));
  const subtitles = groupBy(catalog.assets.filter(a => a.mediaKind === 'subtitle'), a => a.collection);
  return { configs, subjectLabel, scopes, activeScope, catalog, series, works, atoms, concepts, byConcept,
    sources, labels, nodes, modules, totals, scopeIds, hidden, coreCounts, platforms, platformFor, edges, overlays,
    search: index.search, questions, fallback, replayRows, readersFor, lessons, subtitles,
    subjectWorks, subjectRows, media, replayCandidates };
}

function status(p: AtlasProgressCounts): AtlasReviewStatus {
  return p.needsWorkCount ? 'needs_work' : p.reviewedCount === p.totalCount ? 'reviewed' : 'unreviewed';
}

export async function knowledgeAtlas(graph: SqliteKnowledgeGraphClient, state: LearnerStateStore,
  learnerId: string, subjectId: string, seriesId = 'all', hasReaderPack?: ReaderCheck) {
  let cache = caches.get(graph);
  if (!cache) caches.set(graph, cache = new Map());
  const key = JSON.stringify([graph.graphRevision, subjectId, seriesId]);
  let topology = cache.get(key);
  if (!topology) {
    topology = await buildAtlas(graph, subjectId, seriesId);
    cache.set(key, topology);
  }
  const { configs, subjectLabel, scopes, activeScope, catalog, series, works, atoms, concepts, byConcept,
    sources, labels, nodes, modules, totals, scopeIds, hidden, coreCounts, platforms, platformFor, edges, overlays,
    search, questions, fallback, replayRows, lessons, subtitles, subjectWorks, subjectRows, media, replayCandidates } = topology;
  const round = state.getAtlasRound(learnerId, subjectId, seriesId);
  const base = { subjectId, subjectLabel, activeScope, round };
  const marks = new Map(state.listAtlasMarks(learnerId, subjectId).map(m => [m.conceptId, m]));
  const snapshot = await state.queryLearnerSnapshot({ learnerId });
  const exposed = new Set(snapshot.exposedWorks.map(w => w.workId));
  const learned = new Set(snapshot.atomProgress.filter(a => a.status !== 'not_started').map(a => a.atomId));
  const mistakes = new Set(snapshot.misconceptions.map(m => m.conceptId));
  const trapHistory = new Set(snapshot.misconceptions.map(m => m.trapId));
  const clues = new Map<string, string>();
  for (const id of mistakes) clues.set(id, '平时曾错');
  for (const [id, history] of groupBy(snapshot.mastery, m => m.conceptId)) {
    const lapses = history.reduce((sum, m) => sum + m.repetition.lapseCount, 0);
    if (lapses) {
      mistakes.add(id);
      clues.set(id, '平时练习曾错 ' + lapses + ' 次');
    }
    else if (history.some(m => m.status === 'unstable')) clues.set(id, '平时练习曾不稳定');
  }
  for (const [id, rows] of groupBy(state.listWordLookups(learnerId), l => l.conceptId)) {
    if (id) clues.set(id, '平时曾查词 ' + rows.reduce((sum, l) => sum + (l.lookupCount ?? 1), 0) + ' 次');
  }
  function progress(ids: string[]) {
    const totalCount = ids.length;
    let reviewedCount = 0, needsWorkCount = 0;
    for (const id of ids) {
      const value = marks.get(id)?.status;
      if (value === 'reviewed') reviewedCount++;
      if (value === 'needs_work') needsWorkCount++;
    }
    return { totalCount, reviewedCount, needsWorkCount, unreviewedCount: totalCount - reviewedCount - needsWorkCount,
      reviewedRatio: totalCount ? reviewedCount / totalCount : 0, needsWorkRatio: totalCount ? needsWorkCount / totalCount : 0 };
  }
  function summary(node: Node): AtlasNodeSummary {
    const counts = progress(node.conceptIds);
    return { ...node, progress: counts, status: status(counts), hasOrdinaryClue: node.conceptIds.some(id => clues.has(id)),
      hasOrdinaryMistake: node.conceptIds.some(id => mistakes.has(id)),
      reviewedConceptIds: node.conceptIds.filter(id => marks.get(id)?.status === 'reviewed') };
  }
  function moduleConfig(id?: string) {
    const config = configs.find(c => c.moduleId === id);
    if (!config) throw requestError('Atlas module not found', 404);
    return config;
  }
  function getNode(id?: string) {
    const node = id && nodes.get(id);
    if (!node) throw requestError('Atlas node not found', 404);
    return node;
  }
  function moduleView({ moduleId, title, subtitle, kind, l0Quota }: AtlasModuleConfig, overview: boolean, groupId?: string) {
    const all = modules.get(moduleId)!;
    const groups = groupBy(all.filter(n => n.laneId), n => n.laneId!);
    const titles = new Map([...groups].map(([id, list]) => [id, list[0].laneLabel!]));
    if (moduleId === 'phonics') {
      groups.set('phonics_sound', all.filter(n => n.tier === 'core'));
      groups.set('word_work', all.filter(n => n.tier === 'extension'));
      titles.set('phonics_sound', '核心自然拼读');
      titles.set('word_work', '词形与阅读技巧 (Word Work)');
      groups.delete('word_structure');
    }
    const full = groupId ? groups.get(groupId) : all;
    if (!full) throw requestError('Atlas group not found', 404);
    const core = overview ? full.filter(n => n.tier !== 'extension') : [];
    const displayed = overview ? (core.length ? core : full).slice(0, l0Quota) : full;
    const visible = new Set(displayed.map(n => n.nodeId));
    const lanes = [...groupBy(displayed.filter(n => n.laneId), n => n.laneId!)].map(([laneId, list]) =>
      ({ laneId, label: list[0].laneLabel!, colorToken: list[0].colorToken, nodeIds: list.map(n => n.nodeId) }));
    return { moduleId, title, subtitle, kind, progress: progress(groupId ? nodeIds(full) : totals.get(moduleId)!),
      nodes: displayed.map(summary), lanes, edges: edges.filter(e => visible.has(e.fromNodeId) && visible.has(e.toNodeId)),
      ...(kind === 'metro_radial' && { overlays: overlays.map(o => ({ ...o, nodeIds: o.nodeIds.filter(id => visible.has(id)) }))
        .filter(o => o.nodeIds.length) }),
      emptyHint: full.length ? undefined : '当前范围暂无' + title + '资料',
      ...(!overview && { groupId, groupTitle: groupId && titles.get(groupId), subgroups: [...groups].map(([id, list]) =>
        ({ groupId: id, title: titles.get(id)!, progress: progress(nodeIds(list)) })) }) };
  }
  function overview(): AtlasOverviewResponse {
    const views = configs.map(config => {
      const view = moduleView(config, true);
      const totalNodeCount = modules.get(config.moduleId)!.length;
      return { ...view, hiddenByGenre: hidden(config),
        totalNodeCount, displayedNodeCount: view.nodes.length, overflowCount: totalNodeCount - view.nodes.length,
        hasFullPage: totalNodeCount > 0 };
    });
    return { ...base, scopes, progress: progress(scopeIds), modules: views };
  }
  function moduleDetail(id: string, groupId?: string): AtlasModuleDetailResponse {
    return { ...base, ...moduleView(moduleConfig(id), false, groupId) };
  }
  function reset({ scope, moduleId, nodeId }: AtlasResetRequest) {
    if (scope === 'subject') return state.resetAtlasMarks(learnerId, subjectId, { scopeKey: 'all' });
    if (scope === 'series' && seriesId === 'all') throw requestError('Missing seriesId');
    const conceptIds = scope === 'node' ? getNode(nodeId).conceptIds : scope === 'module'
      ? totals.get(moduleConfig(moduleId).moduleId)! : [...byConcept.keys()];
    if (!conceptIds.length) throw requestError('Empty reset scope');
    const scopeKey = scope === 'series' ? seriesId : [seriesId, scope, scope === 'node' ? nodeId : moduleId].join(':');
    return state.resetAtlasMarks(learnerId, subjectId, { scopeKey, conceptIds });
  }

  function allowed(workId: string) {
    const work = subjectWorks.get(workId)!;
    return series.get(work.seriesId)!.genre !== 'authentic_video' || exposed.has(workId);
  }

  function practicePool(ids: string[]) {
    const electronic = new Set<ExerciseItem>();
    const extra: ExerciseItem[] = [];
    for (const id of ids) {
      let covered = false;
      for (const item of questions.get(id) ?? []) {
        if (!allowed(atoms.get(item.atomId)!.workId)) continue;
        covered = true;
        electronic.add(item);
      }
      if (!covered && fallback.has(id)) extra.push(fallback.get(id)!);
    }
    const totalAvailableCount = electronic.size + extra.length;
    return { electronic, extra, quizAvailability: { electronicItemCount: electronic.size,
      canFallbackVocabQuiz: extra.length > 0, totalAvailableCount, guidanceHint: totalAvailableCount ? undefined : guidanceHint } };
  }

  const readers = topology.readersFor(hasReaderPack);
  function clipTime(ms: number) {
    const seconds = Math.floor(ms / 1000);
    return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
  }
  function anchorFor({ atom, work, asset, source, unsegmented, pageNumber }: ReturnType<typeof replayCandidates>[number]): AtlasReplayAnchor | undefined {
    const lesson = lessons.get(atom.atomId);
    const info = { workId: work.workId, seriesId: work.seriesId, seriesTitle: series.get(work.seriesId)!.title,
      atomId: atom.atomId, label: lesson?.title ?? work.title, ...source };
    if (asset.mediaKind === 'video') {
      const sub = matchingAsset(asset, subtitles.get(asset.collection) ?? [], info.label);
      const prefix = unsegmented ? '整节录播未分段' : '片段 ' + clipTime(info.startMs!) + (info.endMs == null ? '' : '–' + clipTime(info.endMs));
      return { ...info, unsegmented, label: prefix + ' · ' + info.label, kind: 'video', lessonId: lesson?.lessonId,
        mediaUrl: assetUrl(asset.assetId), subtitleUrl: sub && assetUrl(sub.assetId, 'subtitles.vtt') };
    }
    if (asset.mediaKind === 'pdf' && pageNumber)
      return { ...info, label: '绘本第 ' + pageNumber + ' 页 · ' + info.label, kind: 'reader_page', pageNumber, mediaUrl: assetUrl(asset.assetId) };
    if (asset.mediaKind === 'audio' && info.startMs !== undefined && info.endMs !== undefined)
      return { ...info, label: '原声片段 · ' + info.label, kind: 'audio_clip', audioUrl: assetUrl(asset.assetId) };
  }
  function replay(ids: string[]) {
    const replayAnchors: AtlasReplayAnchor[] = [];
    let paperBookHint: string | undefined;
    const seen = new Set<string>();
    const rows = replayRows.get(ids)!;
    const ordered = learned.size || exposed.size ? rows.toSorted((a, b) =>
      a.priority - b.priority ||
      Number(learned.has(b.atom.atomId) || exposed.has(b.work.workId)) -
      Number(learned.has(a.atom.atomId) || exposed.has(a.work.workId))) : rows;
    for (const row of ordered) {
      const { atom, work, asset, source, readerPage, pageNumber, book } = row;
      if (replayAnchors.length === 3 && paperBookHint) break;
      if (replayAnchors.length === 3 && !book || !allowed(work.workId)) continue;
      if (asset.mediaKind === 'pdf' && !readers.has(work.workId)) {
        if (book) paperBookHint ??= '纸质教材参考：Power Up 1 ' + book + ' 第 ' + pageNumber + ' 页（可直接翻阅手边纸质书对照）';
        continue;
      }
      if (replayAnchors.length === 3 || (asset.mediaKind === 'pdf' && !readerPage)) continue;
      const key = asset.assetId + ':' + (pageNumber ?? source.startMs ?? atom.atomId);
      if (seen.has(key)) continue;
      const anchor = anchorFor(row);
      if (!anchor) continue;
      replayAnchors.push(anchor);
      seen.add(key);
    }
    return { replayAnchors, paperBookHint };
  }

  function sourceGroups(rows: typeof subjectRows) {
    return groupBy(rows.filter(row => {
      const atom = atoms.get(row.atomId)!;
      return atom.mediaStatus !== 'missing' && subjectWorks.get(atom.workId)!.mediaStatus !== 'missing'
        && !media.get(atom.sourceAnchor.assetId)?.localRelPath.includes('printable-pdfs');
    }), row => {
      const atom = atoms.get(row.atomId)!;
      const owner = series.get(subjectWorks.get(atom.workId)!.seriesId)!;
      if (owner.genre === 'structured_textbook' && media.get(atom.sourceAnchor.assetId)?.mediaKind === 'video')
        return lessons.get(atom.atomId)?.lessonId ?? atom.workId;
      return atom.workId;
    });
  }

  function getConceptSources(conceptId: string, targetSeriesId: string): AtlasConceptSourcesResponse {
    const c = concepts.get(conceptId), target = series.get(targetSeriesId);
    if (!c || !target) throw requestError('Atlas concept or series not found', 404);
    const rows = seriesId === 'all' ? byConcept.get(conceptId) ?? [] : subjectRows.filter(a => a.conceptId === conceptId);
    const groups = sourceGroups(rows.filter(a => subjectWorks.get(atoms.get(a.atomId)!.workId)!.seriesId === targetSeriesId));
    const entries: AtlasConceptSourcesResponse['entries'] = [];
    const textbook = target.genre === 'structured_textbook';
    let lockedCount = 0;
    for (const [entryId, matches] of groups) {
      const atom = atoms.get(matches[0].atomId)!, work = subjectWorks.get(atom.workId)!;
      const { workId, title: workTitle } = work;
      if (!allowed(workId)) {
        lockedCount++;
        continue;
      }
      const lesson = entryId === workId ? undefined : lessons.get(atom.atomId);
      const candidates = replayCandidates(matches);
      const unit = textbook && workId.match(/u(\d+)$/i);
      const prefix = unit ? 'Unit ' + Number(unit[1]) : '';
      const name = workTitle.replace(/^(?:PU\d+[_ ]*)?U(?:nit)?\s*\d+\s*[.·:：–-]?\s*/i, '');
      const unitTitle = textbook ? (prefix ? [prefix, name].filter(Boolean).join(' · ') : workTitle) : undefined;
      const title = lesson ? [prefix, lesson.title].filter(Boolean).join(' · ') : unitTitle ?? workTitle;
      let subtitle: string | undefined, paperBookHint: string | undefined, replayAnchor: AtlasReplayAnchor | undefined;
      const quotes = matches.flatMap(a => [a.sourceAnchor.quote, atoms.get(a.atomId)!.sourceAnchor.quote]).map(q => q?.trim())
        .filter((q): q is string => !!q && !/^(PU\d+\s+U\d+|Visual stimulus:)/i.test(q));
      let quote = quotes.find(q => /^[A-Z]/.test(q) && /[A-Za-z]+\s+[A-Za-z]+/.test(q) && !/\b[b-hj-z]\s*[.,]|\t/.test(q))
        ?? quotes.find(q => /[A-Za-z]+\s+[A-Za-z]+/.test(q)) ?? quotes[0];
      if (textbook && !lesson) {
        const page = candidates.find(r => r.book);
        subtitle = page ? page.book + ' 第 ' + page.pageNumber + ' 页' : '单元练习例句';
        if (page) paperBookHint = '纸质教材参考：' + target.title + ' ' + subtitle;
      } else {
        const reader = readers.has(workId) || (!works.has(workId) && hasReaderPack?.(workId, targetSeriesId));
        const pages = reader ? candidates.filter(r => r.asset.mediaKind === 'pdf') : [];
        const best = pages.find(r => r.context && r.source.quote) ?? pages.find(r => r.readerPage) ?? pages.find(r => r.source.quote) ?? pages[0]
          ?? candidates.find(r => r.asset.mediaKind === 'video' ||
            r.asset.mediaKind === 'audio' && r.source.startMs != null && r.source.endMs != null);
        if (best) {
          replayAnchor = anchorFor(best)!;
          if (!textbook) quote = replayAnchor.quote ?? quote;
          replayAnchor.quote = quote;
          if (lesson) {
            subtitle = '整节录播未分段';
            Object.assign(replayAnchor, { unsegmented: true, startMs: undefined, endMs: undefined });
          } else if (replayAnchor.kind === 'video' && replayAnchor.unsegmented) subtitle = '整集回看';
          else subtitle = replayAnchor.label.split(' · ')[0];
          replayAnchor.label = subtitle + ' · ' + title;
        } else subtitle = target.genre === 'chapter_book' ? '纸质章节书' : '原文参考';
      }
      entries.push({ entryId, workId, workTitle, unitTitle, lessonId: lesson?.lessonId, title, subtitle, quote, paperBookHint,
        learned: exposed.has(workId) || matches.some(a => learned.has(a.atomId)), replayAnchor });
    }
    const rank = (a?: AtlasReplayAnchor) => !a ? 2 : a.unsegmented ? 1 : 0;
    const lessonOrder = (a?: AtlasReplayAnchor) => a?.lessonId ? lessons.get(a.atomId!)!.order : 0;
    entries.sort((a, b) => Number(b.learned) - Number(a.learned) || rank(a.replayAnchor) - rank(b.replayAnchor)
      || subjectWorks.get(a.workId)!.order - subjectWorks.get(b.workId)!.order
      || lessonOrder(a.replayAnchor) - lessonOrder(b.replayAnchor));
    return { conceptId, displayText: c.displayText ?? c.prototype, meaningBrief: c.meaningBrief ?? c.examples?.[0] ?? '',
      seriesId: targetSeriesId, seriesTitle: target.title, lockedCount, entries };
  }

  function platformProgress({ platformId, conceptIds }: Platform) {
    const counts = progress(conceptIds);
    return { platformId, progress: counts, status: status(counts) };
  }
  function upsertMarks(input: AtlasMarksUpsertRequest): AtlasMarksUpsertResponse {
    const node = input.nodeId ? getNode(input.nodeId) : undefined;
    const moduleId = input.moduleId ?? node?.moduleId;
    if (moduleId) moduleConfig(moduleId);
    if (node && node.moduleId !== moduleId) throw requestError('Invalid atlas module');
    if (input.marks.some(m => !byConcept.has(m.conceptId))) throw requestError('Invalid atlas concept');
    const saved = state.upsertAtlasMarks(learnerId, subjectId, input.marks.map(m => ({
      ...m, markSource: m.markSource ?? 'manual',
    })), { scopeKey: input.scopeKey ?? seriesId });
    for (const m of saved) marks.set(m.conceptId, m);
    const current = node && summary(node);
    return { marks: saved, scopeProgress: progress(scopeIds), moduleProgress: moduleId ? progress(totals.get(moduleId)!) : undefined,
      nodeProgress: current?.progress, nodeStatus: current?.status, platformProgress: node && platforms.get(node.nodeId)?.map(platformProgress) };
  }

  async function getNodeDetail(id: string, query: VocabQuery = {}): Promise<AtlasNodeDetailResponse> {
    const { moduleId, nodeId, title, subtitle, conceptIds, reviewedConceptIds, progress, status, zone, tier, sourceSeriesLabels, relatedNodeIds } = summary(getNode(id));
    const config = moduleConfig(moduleId);
    const { quizAvailability } = practicePool(conceptIds);
    let visible = conceptIds;
    let vocabPagination: AtlasNodeDetailResponse['vocabPagination'];
    if (moduleId === 'vocab_clusters') {
      const coreCount = coreCounts.get(id)!;
      const { page = 1, tier = 'all' } = query;
      const pageSize = Math.min(100, query.pageSize ?? 30);
      const q = query.q?.trim() || undefined;
      const needle = q?.toLowerCase();
      const matches = conceptIds.filter(id => {
        const c = concepts.get(id)!;
        return (tier === 'all' || (tier === 'core') === (c.syllabusTier === 'core')) &&
          (!needle || [c.displayText, c.prototype, c.meaningBrief].some(v => v?.toLowerCase().includes(needle)));
      });
      vocabPagination = { tier, page, pageSize, totalCount: matches.length, coreCount, extensionCount: conceptIds.length - coreCount, q };
      visible = matches.slice((page - 1) * pageSize, page * pageSize);
    }
    const items = visible.map(conceptId => {
      const c = concepts.get(conceptId)!;
      const mark = marks.get(conceptId);
      const sourceSeries = [...groupBy(byConcept.get(conceptId)!, a => works.get(atoms.get(a.atomId)!.workId)!.seriesId)]
        .map(([seriesId, rows]) => ({ seriesId, title: series.get(seriesId)!.title, count: sourceGroups(rows).size }))
        .filter(s => s.count);
      return { conceptId, subtype: c.subtype, displayText: c.displayText ?? c.prototype,
        meaningBrief: c.meaningBrief ?? c.examples?.[0] ?? '', examples: c.examples ?? [], ordinaryClue: clues.get(conceptId),
        syllabusTier: c.syllabusTier === 'core' ? 'core' as const : 'extension' as const,
        sourceSeries, sourceSeriesLabels: sources.get(conceptId), platformId: platformFor.get(conceptId)?.platformId,
        trapIds: (catalog.trapsByConcept.get(conceptId) ?? []).map(t => t.trapId),
        status: mark?.status ?? 'unreviewed' as const, markSource: mark?.markSource, updatedAt: mark?.updatedAt };
    });
    const traps = [...new Map(conceptIds.flatMap(id => catalog.trapsByConcept.get(id) ?? []).map(t => [t.trapId, t])).values()]
      .map(({ trapId, description, exampleWrong, exampleRight, remediationGuidance, conceptIds }) =>
        ({ trapId, description, exampleWrong, exampleRight, remediationGuidance,
          triggeredHistorically: trapHistory.has(trapId) || conceptIds.some(id => mistakes.has(id)) }))
      .sort((a, b) => Number(b.triggeredHistorically) - Number(a.triggeredHistorically));
    return { subjectId, moduleId, moduleTitle: config.title, nodeId, title, subtitle, kind: config.kind, progress, status,
      tier, zone, conceptIds, reviewedConceptIds: reviewedConceptIds!, sourceSeriesLabels, vocabPagination, items, traps, ...replay(conceptIds), quizAvailability,
      ordinarySummaryClue: clues.get(conceptIds.find(id => clues.has(id))!),
      platforms: platforms.get(id)?.map(p => ({ ...platformProgress(p), code: p.code, title: p.title, formula: p.formula,
        items: items.filter(i => i.platformId === p.platformId), sourceSeriesLabels: labels(p.conceptIds),
        replayAnchors: replay(p.conceptIds).replayAnchors })),
      relatedNodes: relatedNodeIds?.map(id => {
        const { nodeId, title, subtitle, progress, status } = summary(getNode(id));
        return { nodeId, title, subtitle, progress, status };
      }) };
  }

  async function createAtlasQuiz(input: AtlasQuizRequest): Promise<AtlasQuizResponse> {
    const node = input.nodeId ? getNode(input.nodeId) : undefined;
    const module = input.moduleId ? moduleConfig(input.moduleId) : undefined;
    const selected = node?.conceptIds ?? (module && totals.get(module.moduleId));
    const ids = input.conceptIds ?? selected;
    const scope = input.conceptIds && selected && new Set(selected);
    if (!ids || ids.some(id => !byConcept.has(id) || scope && !scope.has(id))
      || node && module && node.moduleId !== module.moduleId) throw requestError('Invalid quiz target');
    const { electronic, extra } = practicePool(ids);
    const limit = input.maxItems ?? 10;
    const targets = new Set(ids);
    const chosen: ExerciseItem[] = [];
    function priority(id: string) {
      const value = marks.get(id)?.status;
      return value === 'needs_work' ? 0 : value === 'reviewed' ? 3 : clues.has(id) ? 1 : 2;
    }
    const buckets = Array.from({ length: 4 }, () => new Map<string, { item: ExerciseItem; conceptIds: string[] }[]>());
    const fillers = Math.max(0, limit - electronic.size);
    for (const item of fillers ? [...electronic, ...extra] : electronic) {
      const conceptIds = item.conceptIds.filter(id => targets.has(id));
      const id = conceptIds.reduce((a, b) => priority(a) <= priority(b) ? a : b);
      const bucket = buckets[priority(id)];
      if (!bucket.has(id)) bucket.set(id, []);
      bucket.get(id)!.push({ item, conceptIds });
    }
    let filled = 0;
    for (const bucket of buckets) {
      const queues = [...bucket.values()];
      for (let i = queues.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [queues[i], queues[j]] = [queues[j], queues[i]];
      }
      while (queues.length && chosen.length < limit) {
        const queue = queues.shift()!;
        const i = Math.floor(Math.random() * queue.length);
        const { item, conceptIds } = queue.splice(i, 1)[0];
        if (!electronic.has(item)) {
          if (filled === fillers) continue;
          filled++;
        }
        chosen.push({ ...item, conceptIds });
        if (queue.length) queues.push(queue);
      }
    }
    if (!chosen.length) return { available: false, set: null, guidanceHint };
    const items = chosen.map((item, order) =>
      ({ ...item, order, sectionNo: '1', itemNo: String(order + 1), itemKey: String(order + 1) }));
    const setId = 'atlas-quiz:' + randomUUID();
    const title = node?.title ?? module?.title ?? '图鉴刷题检验';
    const source = items.find(i => atoms.has(i.atomId));
    const workId = source && atoms.get(source.atomId)!.workId;
    const set: ExerciseSet = { setId, setKind: 'dynamic_practice', subjectId, title,
      seriesId: workId ? works.get(workId)!.seriesId : seriesId, workId: workId ?? setId, unitId: setId, unitTitle: title,
      conceptIds: unique(items.flatMap(i => i.conceptIds)), skillDimensionIds: unique(items.flatMap(i => i.skillDimensionIds)),
      modalityCounts: Object.fromEntries([...groupBy(items, i => i.modality)].map(([key, list]) => [key, list.length])),
      itemCount: items.length, sections: [{ sectionNo: '1', title, items }] };
    if (sessions.size === 100) sessions.delete(sessions.keys().next().value!);
    sessions.set(setId, { learnerId, scopeKey: seriesId, set, nodeId: input.nodeId });
    return { available: true, set };
  }
  return { overview, moduleDetail, getNodeDetail, getConceptSources, reset, createAtlasQuiz, byConcept, search, upsertMarks };
}

type AtlasQuizSession = { learnerId: string; scopeKey: string; set: ExerciseSet; nodeId?: string };
const sessions = new Map<string, AtlasQuizSession>();

export function atlasSession(learnerId: string, setId: string) {
  const session = sessions.get(setId);
  if (session?.learnerId !== learnerId) throw requestError('Atlas quiz not found', 404);
  return session;
}

export function submitAtlasQuiz(atlas: Awaited<ReturnType<typeof knowledgeAtlas>>, { nodeId, scopeKey, set }: AtlasQuizSession,
  outcomes: ExerciseSetItemOutcome[]) {
  const results = new Map<string, AtlasReviewStatus>();
  for (const outcome of outcomes) for (const id of outcome.conceptIds) {
    if (results.get(id) !== 'needs_work') results.set(id, outcome.isCorrect && !outcome.assisted ? 'reviewed' : 'needs_work');
  }
  const delta = atlas.upsertMarks({ nodeId, scopeKey, marks:
    [...results].map(([conceptId, status]) => ({ conceptId, status, markSource: 'atlas_quiz' })) });
  const wrongItems = outcomes.filter(o => !o.isCorrect);
  const correctItems = outcomes.length - wrongItems.length;
  const accuracy = correctItems / outcomes.length;
  const itemOutcomes = Object.fromEntries(outcomes.map(o => [o.itemKey, o]));
  return { attempt: { totalItems: outcomes.length, answeredItems: outcomes.length, correctItems, accuracy, itemOutcomes },
    ...delta, isAtlasQuiz: true, aiInterventionNeeded: wrongItems.length > 0,
    outcome: wrongItems.length ? 'needs_ai_coaching' : 'completed',
    coachingContext: wrongItems.length ? { workId: set.workId, setId: set.setId,
      wrongQuestionIds: wrongItems.map(o => o.itemId), focusConceptIds: unique(wrongItems.flatMap(o => o.conceptIds)) } : undefined };
}
