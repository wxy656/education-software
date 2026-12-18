import { randomUUID } from 'node:crypto';
import { isInteractiveExerciseItem, type SqliteKnowledgeGraphClient } from '@education-software/knowledge-graph';
import {
  getSubjectProfile, type AtlasModuleConfig, type AtlasModuleDetailResponse, type AtlasNodeDetailResponse,
  type AtlasNodeSummary, type AtlasOverviewResponse, type AtlasQuizRequest, type AtlasQuizResponse,
  type AtlasReplayAnchor, type AtlasResetRequest, type AtlasReviewStatus, type AtlasTrackEdge,
  type ExerciseItem, type ExerciseSet, type ExerciseSetItemOutcome, type GraphConcept,
} from '@education-software/contracts';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { requestError } from './knowledge-api.js';
import { createLearningView, groupBy, unique } from './learning-view.js';
import { assetUrl, matchingAsset } from './workspace-api.js';

const guidanceHint = '该知识板块暂无现成电子题，建议使用「⚡ 快速过卡」或「✦ AI 语音抽查」完成本轮复习点亮。';
const vocab: Record<string, string> = { lexeme: '核心词汇', chunk: '实用词块', sight_word: '高频词' };
const themes: Record<string, string> = {
  school_classroom: '校园学习', family_friends: '家庭与朋友', farm_animals: '农场动物', food_drinks: '饮食健康',
  birthday_celebrations: '生日与庆祝', outings_transport: '出行与交通', sports_hobbies: '运动与爱好', home_rooms: '家居与房间',
  holidays_weather: '假期与天气', nature_seasons: '自然与季节', pets_animals: '动物与宠物', body_health: '身体与健康',
  daily_routines: '日常生活', feelings_manners: '情绪与礼貌', clothes_shopping: '衣物与购物', community_jobs: '社区与职业',
  toys_games: '玩具与游戏', numbers_time: '数字与时间', colors_shapes: '颜色与形状', adventure_fantasy: '冒险与幻想',
  helping_sharing: '帮助与分享', science_discovery: '科学探索', music_art: '音乐与艺术', bedtime_sleep: '睡前与睡眠',
  cooking_baking: '烹饪与烘焙', parks_playgrounds: '公园与游乐场', bugs_creatures: '昆虫与小生物', problem_solving: '解决问题',
  story_humor: '幽默故事', space_exploration: '太空探索', other: '其他词汇',
};
const functions: Record<string, string> = {
  greetings_politeness: '问候介绍', requests: '礼貌请求', offers: '主动提供', permission: '询问许可',
  suggestions: '提出建议', refusal_decline: '礼貌婉拒', likes_preferences: '表达喜好', reminders_warnings: '提醒注意',
  comfort_reassurance: '安慰鼓励', apologies: '真诚道歉', thanking: '表达感谢', asking_for_help: '求助', sharing_turns: '轮流分享',
};
const sounds: Record<string, string> = {
  short_vowel: '短元音', long_vowel_magic_e: '魔法 e', vowel_team: '元音组合', single_consonant: '单辅音',
  digraph: '双字母组合', blend: '辅音连缀', word_structure: '词形结构', phonological_awareness: '音韵意识',
  r_controlled: 'r 控制元音', other: '其他拼读',
};
const rules: Record<string, string> = {
  must_not: '表达禁止', have_to: '表达必要', question_words: '疑问词', number_words: '数字词',
  homophones: '同音异义词', comma_after_introductory_words: '引导语逗号', recognize_question: '听辨提问',
  verbs: '动词', action_verbs: '动作动词', be_description: '描述特征', be_verb_identity: '介绍身份', can_ability: '表达能力',
  future_tense: '一般将来时', past_simple_narrative: '一般过去时', regular_past: '规则过去式', simple_present: '一般现在时',
  present_continuous: '现在进行时', present_continuous_statement: '现在进行时肯定句', present_continuous_wh: '进行时特殊疑问句',
  present_continuous_yes_no: '进行时一般疑问句', verb_ing_form: '动词 ing 形式', like_enjoy_ing: '表达爱好',
  have_got_possession: '表达拥有', have_got_question: '询问是否拥有', have_got_affirmative: '拥有的肯定句',
  have_got_negative: '拥有的否定句', like_questions: '询问喜好', like_statements: '表达喜好', want_questions: '询问需求',
  want_statements: '表达需求', how_many: '询问数量', how_old: '询问年龄', whose_questions: '询问归属', suggestions: '提出建议',
  wh_questions: '特殊疑问句', yes_no_questions: '一般疑问句', short_answers: '简短回答', there_is_are: '存在句',
  sentence_types: '句子类型', simple_sentences: '简单句', simple_subjects: '简单主语', predicates: '谓语', complete_sentences: '完整句',
  imperatives: '祈使句', exclamatory_sentences: '感叹句', interrogative_sentences: '疑问句', negative_sentences: '否定句',
  nouns: '名词', proper_nouns: '专有名词', collective_nouns: '集合名词', plural_nouns: '复数名词', irregular_plurals: '不规则复数',
  possessive_nouns: '名词所有格', possessive_s: '所有格', possessive_adjectives: '形容词性物主代词', pronouns: '代词',
  subject_pronouns: '主格代词', adjectives: '形容词', comparatives: '比较级', demonstratives: '指示词', some_any: '不定数量',
  plurals_determiners: '复数限定词', prepositions: '介词', prepositions_of_place: '方位介词', dialogue: '对话格式',
  capitalization_and_punctuation: '大写与标点', proper_noun_capitalization: '专有名词大写', quotation_marks: '引号',
  question_marks: '问号', exclamation_marks: '感叹号',
};

const symbols: Record<string, string> = {
  medial_long_vowel_sounds: '长元音', compound_words: '合成词', final_sounds: '尾音', initial_sounds: '首音',
  inflectional_endings: '词尾', k_spellings: 'c/k/ck', long_e_digraphs: 'ee/ea', long_vowel_sounds: '长元音',
  names_spelling: '人名', rhyming_words: '押韵', silent_letters: '哑音', suffixes: '后缀', synonyms: '近义词',
  vce_pattern: 'VCe', word_families: '词族',
};

function lane(moduleId: string, group: string, rule: string) {
  if (moduleId === 'grammar') {
    if (['verbs', 'tense_aspect'].includes(group) || ['must_not', 'have_to'].includes(rule))
      return { laneId: 'verbs', laneLabel: '动词与时态' };
    if (['sentence_structure', 'questions', 'connectors'].includes(group)) return { laneId: 'sentences', laneLabel: '句型与疑问' };
    return { laneId: 'words', laneLabel: '词法与修饰' };
  }
  if (moduleId === 'pragmatics') {
    if (['greetings_politeness', 'apologies', 'thanking'].includes(rule)) return { laneId: 'social', laneLabel: '日常社交' };
    if (['requests', 'offers', 'permission', 'suggestions', 'refusal_decline', 'asking_for_help'].includes(rule))
      return { laneId: 'requests', laneLabel: '请求与建议' };
    return { laneId: 'interaction', laneLabel: '表达与互动' };
  }
  if (moduleId === 'phonics') return { laneId: group, laneLabel: sounds[group] ?? group };
  return {};
}

const nodeIds = (nodes: AtlasNodeSummary[]) => unique(nodes.flatMap(n => n.conceptIds));
const chinese = (text?: string) => !!text && /\p{Script=Han}/u.test(text);

export async function knowledgeAtlas(graph: SqliteKnowledgeGraphClient, state: LearnerStateStore,
  learnerId: string, subjectId: string, seriesId = 'all', hasReaderPack?: (workId: string, seriesId: string) => boolean) {
  const profile = getSubjectProfile(subjectId);
  if (!profile?.knowledgeAtlas) throw requestError('Atlas not found', 404);
  const configs = profile.knowledgeAtlas.modules;
  const subjectLabel = profile.label;
  const view = createLearningView(graph);
  const catalog = view.catalog!;
  const taxonomies = await graph.getTaxonomies();
  const series = new Map(catalog.series.filter(s => s.subjectId === subjectId).map(s => [s.seriesId, s]));
  const works = new Map(catalog.works.filter(w => series.has(w.seriesId)).map(w => [w.workId, w]));
  const atoms = new Map(catalog.atoms.filter(a => works.has(a.workId)).map(a => [a.atomId, a]));
  const concepts = new Map(catalog.concepts.map(c => [c.conceptId, c]));
  const bySeries = new Map([...series.keys()].map(id => [id, new Set<string>()]));
  const appearances = catalog.appearances.filter(a => {
    const atom = atoms.get(a.atomId);
    if (!atom) return false;
    const c = concepts.get(a.conceptId)!;
    const owner = works.get(atom.workId)!.seriesId;
    if (c.syllabusTier === 'story_fragment' || (!c.syllabusTier && c.subtype === 'chunk' && !c.taxonomyRuleId
      && series.get(owner)!.genre !== 'structured_textbook' && (c.displayText ?? c.prototype).split(/[\s_]+/).length >= 5)) return false;
    bySeries.get(owner)!.add(c.conceptId);
    return seriesId === 'all' || seriesId === owner;
  });
  const allIds = unique([...bySeries.values()].flatMap(ids => [...ids]));
  const genres = ['structured_textbook', 'graded_reader', 'chapter_book', 'authentic_video'];
  const scopes = [{ scopeKey: 'all', label: '全部' + subjectLabel, totalConceptCount: allIds.length },
    ...[...series.values()].sort((a, b) => genres.indexOf(a.genre) - genres.indexOf(b.genre) || a.title.localeCompare(b.title))
      .map(s => ({ scopeKey: s.seriesId, seriesId: s.seriesId, label: s.title,
      genre: s.genre, totalConceptCount: bySeries.get(s.seriesId)!.size }))];
  const activeScope = scopes.find(s => s.scopeKey === seriesId);
  if (!activeScope) throw requestError('Series not found', 404);
  const round = state.getAtlasRound(learnerId, subjectId, seriesId);
  const base = { subjectId, subjectLabel, activeScope, round };
  const marks = new Map(state.listAtlasMarks(learnerId, subjectId).map(m => [m.conceptId, m]));
  function progress(ids: string[]) {
    const totalCount = ids.length;
    const reviewedCount = ids.filter(id => marks.get(id)?.status === 'reviewed').length;
    const needsWorkCount = ids.filter(id => marks.get(id)?.status === 'needs_work').length;
    return { totalCount, reviewedCount, needsWorkCount, unreviewedCount: totalCount - reviewedCount - needsWorkCount,
      reviewedRatio: totalCount ? reviewedCount / totalCount : 0, needsWorkRatio: totalCount ? needsWorkCount / totalCount : 0 };
  }
  function summary(node: Omit<AtlasNodeSummary, 'status' | 'progress'>): AtlasNodeSummary {
    const counts = progress(node.conceptIds);
    return { ...node, progress: counts, status: counts.needsWorkCount ? 'needs_work'
      : counts.reviewedCount === counts.totalCount ? 'reviewed' : 'unreviewed' };
  }

  const byConcept = groupBy(appearances, a => a.conceptId);
  const nodes = new Map<string, AtlasNodeSummary>();
  const children = new Map<string, AtlasNodeSummary[]>();
  const grammarIds = new Map<string, string>();
  for (const config of configs) {
    const { moduleId, sourceKind } = config;
    const vocabulary = moduleId === 'vocab_clusters';
    const taxonomy = taxonomies[sourceKind as 'themes' | 'grammarRules' | 'phonicsRules' | 'pragmaticsFunctions'] ?? [];
    const buckets = new Map<string, GraphConcept[]>();
    for (const [id, rows] of byConcept) {
      const c = concepts.get(id)!;
      if (vocabulary ? !vocab[c.subtype] : c.subtype !== moduleId) continue;
      const keys = !vocabulary ? [c.taxonomyRuleId ?? c.prototype] : c.themeIds?.length ? c.themeIds : unique(rows.map(a => {
        const w = works.get(atoms.get(a.atomId)!.workId)!;
        return w.primaryThemeId ?? w.themeIds[0] ?? 'other';
      }));
      for (const key of keys) {
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key)!.push(c);
      }
    }
    for (const [key, members] of buckets) {
      const rule = taxonomy.find(r => r.id === key);
      const first = members.find(c => c.displayText?.includes('·')) ?? members[0];
      const nodeId = moduleId + ':' + key;
      const conceptIds = members.map(c => c.conceptId);
      const group = first.taxonomyGroupId ?? rule?.groupId ?? 'other';
      const [name, formula] = first.displayText?.split(/\s*·\s*/) ?? [];
      const phonics = moduleId === 'phonics';
      const shortSymbol = phonics ? symbols[key] ?? key.replace(/^(short|ending)_/, '')
        .replace(/_(voiced|unvoiced|long|short|blends?)$/, '') : undefined;
      const title = vocabulary ? themes[key] ?? rule?.label ?? key
        : phonics ? (sounds[group] ?? '拼读') + ' ' + shortSymbol
        : functions[key] ?? rules[key] ?? (chinese(name) ? name : chinese(rule?.label) ? rule!.label : first.meaningBrief ?? name ?? key);
      const split = vocabulary && conceptIds.length > 20;
      const node = summary({ nodeId, moduleId, conceptIds, title, shortSymbol, ...lane(moduleId, group, key),
        subtitle: vocabulary ? undefined : formula ?? first.displayText ?? rule?.description,
        ...(split && { hasChildren: true, childGroupId: nodeId }) });
      nodes.set(nodeId, node);
      if (moduleId === 'grammar') for (const id of conceptIds) grammarIds.set(id, nodeId);
      if (split) children.set(nodeId, [...groupBy(members, c => c.subtype)].map(([type, entries]) =>
        summary({ moduleId, nodeId: nodeId + ':' + type, title: vocab[type], subtitle: title,
          conceptIds: entries.map(c => c.conceptId) })));
    }
  }

  const edges: AtlasTrackEdge[] = [];
  for (const edge of catalog.edges) {
    const fromNodeId = grammarIds.get(edge.fromId), toNodeId = grammarIds.get(edge.toId);
    if (!fromNodeId || !toNodeId || fromNodeId === toNodeId || edges.some(e => e.fromNodeId === fromNodeId && e.toNodeId === toNodeId)) continue;
    edges.push({ fromNodeId, toNodeId, kind: nodes.get(fromNodeId)!.laneId !== nodes.get(toNodeId)!.laneId
      ? 'interchange' : edge.type === 'requires' ? 'requires' : 'extends' });
  }
  function moduleConfig(id?: string) {
    const config = configs.find(c => c.moduleId === id);
    if (!config) throw requestError('Atlas module not found', 404);
    return config;
  }
  function getNode(id?: string) {
    const node = id && (nodes.get(id) ?? [...children.values()].flat().find(n => n.nodeId === id));
    if (!node) throw requestError('Atlas node not found', 404);
    return node;
  }
  function moduleNodes(moduleId: string) {
    return [...nodes.values()].filter(n => n.moduleId === moduleId);
  }
  function moduleView({ moduleId, title, subtitle, kind, l0Quota }: AtlasModuleConfig, overview: boolean, groupId?: string) {
    let full = moduleNodes(moduleId);
    if (['vocab_clusters', 'phonics', 'pragmatics'].includes(moduleId))
      full.sort((a, b) => b.conceptIds.length - a.conceptIds.length || a.nodeId.localeCompare(b.nodeId));
    const groups = groupBy(full.filter(n => n.laneId), n => n.laneId!);
    const subgroups = [...groups].map(([id, list]) => ({ groupId: id, title: list[0].laneLabel!, progress: progress(nodeIds(list)) }));
    for (const n of full) if (n.hasChildren) subgroups.push({ groupId: n.nodeId, title: n.title, progress: n.progress });
    const group = subgroups.find(g => g.groupId === groupId);
    if (groupId && !group) throw requestError('Atlas group not found', 404);
    if (group) full = groups.get(group.groupId) ?? children.get(group.groupId)!;
    if (moduleId === 'grammar') {
      const pending = new Map(full.map(n => [n.nodeId, n]));
      const sorted = [];
      while (pending.size) {
        const ready = [...pending.values()].filter(n => !edges.some(e => e.toNodeId === n.nodeId && pending.has(e.fromNodeId)));
        if (!ready.length) ready.push(pending.values().next().value!);
        for (const n of ready) {
          sorted.push(n);
          pending.delete(n.nodeId);
        }
      }
      full = sorted;
    }
    const byLane = groupBy(full, n => n.laneId);
    const ordered = [...byLane.values()];
    const displayed = !overview ? full : kind !== 'path_track' ? full.slice(0, l0Quota)
      : Array.from({ length: l0Quota }, (_, i) => ordered.flatMap(list => list[i] ?? [])).flat().slice(0, l0Quota);
    const visible = new Set(displayed.map(n => n.nodeId));
    const lanes = [...byLane].flatMap(([laneId, list]) => {
      const ids = list.map(n => n.nodeId).filter(id => visible.has(id));
      return laneId && ids.length ? [{ laneId, label: list[0].laneLabel!, nodeIds: ids }] : [];
    });
    const links = edges.filter(e => visible.has(e.fromNodeId) && visible.has(e.toNodeId));
    if (kind === 'path_track') for (const { nodeIds: ids } of lanes) {
      ids.slice(1).forEach((toNodeId, i) => {
        if (!links.some(e => e.fromNodeId === ids[i] && e.toNodeId === toNodeId))
          links.push({ fromNodeId: ids[i], toNodeId, kind: 'progression' });
      });
    }
    return { moduleId, title, subtitle, kind, progress: progress(nodeIds(full)), nodes: displayed, lanes, edges: links,
      emptyHint: full.length ? undefined : '当前范围暂无' + title + '资料',
      ...(!overview && { groupId, groupTitle: group?.title, subgroups }) };
  }
  function overview(): AtlasOverviewResponse {
    const genre = series.get(seriesId)?.genre;
    const modules = configs.map(config => {
      const view = moduleView(config, true);
      const totalNodeCount = moduleNodes(config.moduleId).length;
      return { ...view, hiddenByGenre: !!genre && !!config.relaxedGenres?.includes(genre),
        totalNodeCount, displayedNodeCount: view.nodes.length, overflowCount: totalNodeCount - view.nodes.length,
        hasFullPage: totalNodeCount > 0 };
    });
    const visible = modules.filter(m => !m.hiddenByGenre).flatMap(m => moduleNodes(m.moduleId));
    return { ...base, scopes, progress: progress(nodeIds(visible)), modules };
  }
  function moduleDetail(id: string, groupId?: string): AtlasModuleDetailResponse {
    return { ...base, ...moduleView(moduleConfig(id), false, groupId) };
  }
  function reset({ scope, moduleId, nodeId }: AtlasResetRequest) {
    if (scope === 'subject') return state.resetAtlasMarks(learnerId, subjectId, { scopeKey: 'all' });
    if (scope === 'series' && seriesId === 'all') throw requestError('Missing seriesId');
    const conceptIds = scope === 'node' ? getNode(nodeId).conceptIds : scope === 'module'
      ? nodeIds(moduleNodes(moduleConfig(moduleId).moduleId)) : [...byConcept.keys()];
    if (!conceptIds.length) throw requestError('Empty reset scope');
    const scopeKey = scope === 'series' ? seriesId : [seriesId, scope, scope === 'node' ? nodeId : moduleId].join(':');
    return state.resetAtlasMarks(learnerId, subjectId, { scopeKey, conceptIds });
  }

  async function practicePool(ids: string[]) {
    const targets = new Set(ids);
    const snapshot = await state.queryLearnerSnapshot({ learnerId, conceptIds: ids });
    const exposed = new Set(snapshot.exposedWorks.map(w => w.workId));
    function allowed(workId: string) {
      const work = works.get(workId);
      return work && (seriesId === 'all' || work.seriesId === seriesId)
        && (series.get(work.seriesId)!.genre !== 'authentic_video' || exposed.has(workId));
    }
    const electronic = new Map<string, ExerciseItem>();
    for (const set of await graph.listExerciseSets({ storedOnly: true, seriesId: seriesId === 'all' ? undefined : seriesId })) {
      if (!allowed(set.workId)) continue;
      for (const section of set.sections) for (const item of section.items) {
        const conceptIds = item.conceptIds.filter(id => targets.has(id));
        if (!conceptIds.length || electronic.has(item.atomId)) continue;
        const question = { ...item, conceptIds, instruction: item.instruction ?? section.instruction,
          audioAssetId: item.audioAssetId ?? (item.audioRelPath ? undefined : section.audioAssetId),
          audioRelPath: item.audioRelPath ?? section.audioRelPath };
        if (isInteractiveExerciseItem(question)) electronic.set(item.atomId, question);
      }
    }
    const rows = appearances.filter(a => targets.has(a.conceptId) && allowed(atoms.get(a.atomId)!.workId));
    for (const [atomId, matches] of groupBy(rows, a => a.atomId)) {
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
    const fallback: ExerciseItem[] = [];
    let canFallbackVocabQuiz = false;
    const words = new Map(allIds.map(id => concepts.get(id)!).filter(c => vocab[c.subtype] && chinese(c.meaningBrief))
      .map(c => [c.conceptId, c]));
    const clusters = moduleNodes('vocab_clusters');
    for (const id of ids) {
      const c = words.get(id);
      if (!c) continue;
      const siblings = clusters.filter(n => n.conceptIds.includes(id)).flatMap(n => n.conceptIds);
      const distractors = new Set<string>();
      for (const pool of [siblings, words.keys()]) {
        for (const candidate of pool) {
          const entry = words.get(candidate);
          if (entry && entry.meaningBrief !== c.meaningBrief && entry.prototype !== c.prototype) distractors.add(entry.meaningBrief!);
          if (distractors.size === 3) break;
        }
        if (distractors.size === 3) break;
      }
      if (distractors.size < 3) continue;
      canFallbackVocabQuiz = true;
      if (electronic.size) break;
      const choices = [...distractors];
      const correct = [...id].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 4;
      choices.splice(correct, 0, c.meaningBrief!);
      const word = c.displayText ?? c.prototype;
      const itemId = 'atlas-vocab:' + id;
      fallback.push({ itemId, atomId: itemId, itemKey: itemId, sectionNo: '1', itemNo: '1', order: 0,
        modality: 'objective', interactionFormId: 'single_choice', prompt: '听音 / 看词选义：' + word,
        audioScript: word, audioSource: 'synthesized_tts', sourceAnchor: { assetId: itemId },
        options: choices.map((text, i) => ({ optionId: 'ABCD'[i], text })), correctOptionIds: ['ABCD'[correct]],
        conceptIds: [id], skillDimensionIds: ['decoding_reading'] });
    }
    const items = electronic.size ? [...electronic.values()] : fallback;
    return { snapshot, exposed, rows, items, quizAvailability: { electronicItemCount: electronic.size,
      canFallbackVocabQuiz, totalAvailableCount: items.length, guidanceHint: items.length ? undefined : guidanceHint } };
  }

  async function getNodeDetail(id: string): Promise<AtlasNodeDetailResponse> {
    const { moduleId, nodeId, title, subtitle, conceptIds, progress, status } = getNode(id);
    const config = moduleConfig(moduleId);
    const { snapshot, exposed, rows, quizAvailability } = await practicePool(conceptIds);
    const lookups = groupBy(state.listWordLookups(learnerId), l => l.conceptId);
    const mastery = groupBy(snapshot.mastery, m => m.conceptId);
    const items = conceptIds.map(conceptId => {
      const c = concepts.get(conceptId)!;
      const mark = marks.get(conceptId);
      const count = lookups.get(conceptId)?.reduce((sum, l) => sum + (l.lookupCount ?? 1), 0);
      const history = mastery.get(conceptId) ?? [];
      const lapses = history.reduce((sum, m) => sum + m.repetition.lapseCount, 0);
      const ordinaryClue = count ? '平时曾查词 ' + count + ' 次' : lapses ? '平时练习曾错 ' + lapses + ' 次'
        : history.some(m => m.status === 'unstable' || m.status === 'learning') ? '平时练习曾不稳定' : undefined;
      return { conceptId, subtype: c.subtype, displayText: c.displayText ?? c.prototype,
        meaningBrief: c.meaningBrief ?? c.examples?.[0] ?? '', examples: c.examples ?? [], ordinaryClue,
        status: mark?.status ?? 'unreviewed' as const, markSource: mark?.markSource, updatedAt: mark?.updatedAt };
    });
    const traps = [...new Map(conceptIds.flatMap(id => catalog.trapsByConcept.get(id) ?? []).map(t => [t.trapId, t])).values()]
      .map(({ trapId, description, exampleWrong, exampleRight, remediationGuidance }) =>
        ({ trapId, description, exampleWrong, exampleRight, remediationGuidance }));
    const learned = new Set(snapshot.atomProgress.filter(a => a.status !== 'not_started').map(a => a.atomId));
    const media = new Map(catalog.assets.map(a => [a.assetId, a]));
    const readers = new Set<string>();
    const priorities = new Map<string, number>();
    for (const id of unique(rows.map(r => r.atomId))) {
      const { workId, sourceAnchor } = atoms.get(id)!;
      const kind = media.get(sourceAnchor.assetId)?.mediaKind;
      if (kind === 'pdf' && hasReaderPack?.(workId, works.get(workId)!.seriesId)) readers.add(workId);
      priorities.set(id, 2 * Number(learned.has(id) || exposed.has(workId)) +
        Number(kind === 'video' || kind === 'pdf' && readers.has(workId)));
    }
    const lessons = new Map((await graph.listLessons()).map(l => [l.primaryAtomId, l]));
    const replayAnchors: AtlasReplayAnchor[] = [];
    let paperBookHint: string | undefined;
    const seen = new Set<string>();
    for (const row of rows.sort((a, b) => priorities.get(b.atomId)! - priorities.get(a.atomId)! || b.clarity - a.clarity)) {
      const atom = atoms.get(row.atomId)!;
      const work = works.get(atom.workId)!;
      if (atom.mediaStatus === 'missing' || work.mediaStatus === 'missing') continue;
      const asset = media.get(atom.sourceAnchor.assetId);
      if (!asset) continue;
      const anchor = row.sourceAnchor;
      const pageNumber = anchor.pdfPage ?? atom.sourceAnchor.pdfPage;
      if (asset.mediaKind === 'pdf' && pageNumber && asset.archivedOffline && !readers.has(work.workId)) {
        const title = /PU 1 SB/i.test(asset.localRelPath) ? 'Power Up 1 学生用书'
          : /PU 1 AB/i.test(asset.localRelPath) ? 'Power Up 1 活动用书' : work.title;
        paperBookHint ??= `纸质教材参考：${title} 第 ${pageNumber} 页（可直接翻阅手边纸质书对照）`;
        continue;
      }
      if (replayAnchors.length === 3) continue;
      const lesson = lessons.get(atom.atomId);
      const info = { workId: work.workId, seriesId: work.seriesId, seriesTitle: series.get(work.seriesId)!.title,
        atomId: atom.atomId, label: lesson?.title ?? work.title, quote: anchor.quote ?? atom.sourceAnchor.quote,
        startMs: anchor.startMs ?? atom.sourceAnchor.startMs, endMs: anchor.endMs ?? atom.sourceAnchor.endMs };
      const key = asset.assetId + ':' + (pageNumber ?? info.startMs ?? atom.atomId);
      if (seen.has(key)) continue;
      if (asset.mediaKind === 'video') {
        const sub = matchingAsset(asset, await view.listResourceAssets({ collection: asset.collection, mediaKind: 'subtitle' }), info.label);
        replayAnchors.push({ ...info, label: '讲解课 · ' + info.label, kind: 'video', lessonId: lesson?.lessonId, mediaUrl: assetUrl(asset.assetId),
          subtitleUrl: sub && assetUrl(sub.assetId, 'subtitles.vtt') });
      } else if (asset.mediaKind === 'pdf' && pageNumber) {
        const label = (readers.has(work.workId) ? '绘本' : '教材') + '第 ' + pageNumber + ' 页 · ' + info.label;
        replayAnchors.push({ ...info, label, kind: 'reader_page', pageNumber, mediaUrl: assetUrl(asset.assetId) });
      } else if (asset.mediaKind === 'audio' && info.startMs !== undefined && info.endMs !== undefined) {
        replayAnchors.push({ ...info, label: '原声片段 · ' + info.label, kind: 'audio_clip', audioUrl: assetUrl(asset.assetId) });
      } else continue;
      seen.add(key);
    }
    return { subjectId, moduleId, moduleTitle: config.title, nodeId, title, subtitle, kind: config.kind, progress, status,
      items, traps, ordinarySummaryClue: items.find(i => i.ordinaryClue)?.ordinaryClue, replayAnchors, paperBookHint, quizAvailability };
  }

  async function createAtlasQuiz(input: AtlasQuizRequest): Promise<AtlasQuizResponse> {
    const node = input.nodeId ? getNode(input.nodeId) : undefined;
    const module = input.moduleId ? moduleConfig(input.moduleId) : undefined;
    const selected = node?.conceptIds ?? (module && nodeIds(moduleNodes(module.moduleId)));
    const ids = input.conceptIds ?? selected;
    if (!ids || ids.some(id => !byConcept.has(id) || selected && !selected.includes(id))
      || node && module && node.moduleId !== module.moduleId) throw requestError('Invalid quiz target');
    const pool = await practicePool(ids);
    if (!pool.items.length) return { available: false, set: null, guidanceHint };
    const items = pool.items.slice(0, input.maxItems ?? 10).map((item, order) =>
      ({ ...item, order, sectionNo: '1', itemNo: String(order + 1), itemKey: String(order + 1) }));
    const setId = 'atlas-quiz:' + randomUUID();
    const title = node?.title ?? module?.title ?? '图鉴刷题检验';
    const workId = atoms.get(items[0].atomId)?.workId;
    const set: ExerciseSet = { setId, setKind: 'dynamic_practice', subjectId, title,
      seriesId: workId ? works.get(workId)!.seriesId : seriesId, workId: workId ?? setId, unitId: setId, unitTitle: title,
      conceptIds: unique(items.flatMap(i => i.conceptIds)), skillDimensionIds: unique(items.flatMap(i => i.skillDimensionIds)),
      modalityCounts: Object.fromEntries([...groupBy(items, i => i.modality)].map(([key, list]) => [key, list.length])),
      itemCount: items.length, sections: [{ sectionNo: '1', title, items }] };
    if (sessions.size === 100) sessions.delete(sessions.keys().next().value!);
    sessions.set(setId, { learnerId, scopeKey: seriesId, set });
    return { available: true, set };
  }
  return { overview, moduleDetail, getNodeDetail, reset, createAtlasQuiz, byConcept };
}

type AtlasQuizSession = { learnerId: string; scopeKey: string; set: ExerciseSet };
const sessions = new Map<string, AtlasQuizSession>();

export function atlasSession(learnerId: string, setId: string) {
  const session = sessions.get(setId);
  if (session?.learnerId !== learnerId) throw requestError('Atlas quiz not found', 404);
  return session;
}

export function submitAtlasQuiz(state: LearnerStateStore, { learnerId, scopeKey, set }: AtlasQuizSession,
  outcomes: ExerciseSetItemOutcome[]) {
  const results = new Map<string, AtlasReviewStatus>();
  for (const outcome of outcomes) for (const id of outcome.conceptIds) {
    if (results.get(id) !== 'needs_work') results.set(id, outcome.isCorrect && !outcome.assisted ? 'reviewed' : 'needs_work');
  }
  const marks = state.upsertAtlasMarks(learnerId, set.subjectId,
    [...results].map(([conceptId, status]) => ({ conceptId, status, markSource: 'atlas_quiz' })), { scopeKey });
  const wrongItems = outcomes.filter(o => !o.isCorrect);
  const correctItems = outcomes.length - wrongItems.length;
  const accuracy = correctItems / outcomes.length;
  const itemOutcomes = Object.fromEntries(outcomes.map(o => [o.itemKey, o]));
  return { attempt: { totalItems: outcomes.length, answeredItems: outcomes.length, correctItems, accuracy, itemOutcomes },
    marks, isAtlasQuiz: true, aiInterventionNeeded: wrongItems.length > 0,
    outcome: wrongItems.length ? 'needs_ai_coaching' : 'completed',
    coachingContext: wrongItems.length ? { workId: set.workId, setId: set.setId,
      wrongQuestionIds: wrongItems.map(o => o.itemId), focusConceptIds: unique(wrongItems.flatMap(o => o.conceptIds)) } : undefined };
}
