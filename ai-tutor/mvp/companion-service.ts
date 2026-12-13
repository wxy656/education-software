import { existsSync } from 'node:fs';
import type { MidStageDiagnosisDispatcher } from '@education-software/curriculum-planner';
import {
  buildCompanionSystemPrompt, compileCompanionAlignmentPack, formatAlignmentInstructions, getCompanionQuestionSegments,
  summarizeCompanionLearner, type AlignmentPromptOptions,
} from '@education-software/ai-core';
import {
  COMPANION_SCENE_PRESETS, DEFAULT_INPUT_CAPABILITIES,
  type CompanionAlignmentPack, type CompanionWrapUpResult, type DirectorDirective,
} from '@education-software/contracts/companion';
import {
  asRecord, type CoursePackage, type GraphProtocolClient, type LearnerModel, type TeachingObservation, type TutorProfile,
} from '@education-software/contracts';
import type { CourseCatalog } from '../src/course-catalog/catalog.js';
import { transcriptContext, type Transcript } from '../src/course-processing/transcript.js';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { DeterministicSessionPlanner } from '../src/session-planner/index.js';
import type { openCompanionHistory } from './companion-history.js';
import type { companionRealtimeReadiness } from './companion-realtime-proxy.js';
import { isText, isTextList, requestError, requireContract } from './knowledge-api.js';
import { createLearningView, getLearningPlan, matchesUnit, saveObservation, unique, windowKeys } from './learning-view.js';
import { profileCatalog, type ProfileRegistry } from './profile-registry.js';

type AlignRequest = Pick<CompanionAlignmentPack, 'inputKind' | 'mode' | 'scenePreset' | 'proactiveSpeaking' | 'parentNote'> & {
  courseId?: string;
  workId?: string;
  slotId?: string;
  atomId?: string;
  tutorProfileId?: string;
  languagePolicyId?: string;
  subjectId?: string;
  curriculumId?: string;
  activeFocusUnitKeys?: string[];
};

type PreparedQuestion = Extract<DirectorDirective, { kind: 'present_prepared_question' }> & {
  atMs: number;
  endMs: number;
};

type CompanionTurn =
  | { role: 'learner' | 'tutor'; text: string; demo?: boolean; hint?: boolean; questionId?: string }
  | { role: 'director'; text: string; questionId: string; event: 'presented' | 'hint' | 'skipped' }
  | { role: 'director'; text: string; questionId?: string; event: 'attempt' };

interface WrapUpRequest {
  sessionId: string;
  alignment: CompanionAlignmentPack;
  durationMs: number;
  turns: CompanionTurn[];
  title?: string;
  cardId?: string;
}

type CompanionObservation = Pick<TeachingObservation, 'unitKey' | 'skillDimension' | 'polarity' | 'note' | 'anchor'>
  & { trapId?: string };

export function createCompanionService({
  diagnosisDispatcher, courseCatalog, tutorProfile, profileRegistry, graphClient, getGraph, learnerState, readLearner, readStoredCourses, speech,
  realtime, history,
}: {
  courseCatalog: CourseCatalog;
  tutorProfile: TutorProfile;
  profileRegistry?: ProfileRegistry;
  graphClient?: GraphProtocolClient;
  getGraph?: () => GraphProtocolClient | undefined;
  diagnosisDispatcher?: Pick<MidStageDiagnosisDispatcher, 'enqueueIfNeeded'>;
  learnerState?: LearnerStateStore;
  readLearner: () => LearnerModel;
  readStoredCourses: () => CoursePackage[];
  speech: { remoteTTS: boolean; remoteStreamingASR: boolean; remoteBufferedASR: boolean; browserFallback: boolean };
  realtime: ReturnType<typeof companionRealtimeReadiness>;
  history: ReturnType<typeof openCompanionHistory>;
}) {
  const planner = new DeterministicSessionPlanner();
  const graph = () => getGraph?.() ?? graphClient;
  const conceptTitles = (stored: CoursePackage[] = []) => new Map([
    ...stored,
    ...courseCatalog.listCourses().map(({ courseId }) => courseCatalog.loadCourse(courseId)),
  ].flatMap(course => course.concepts.map(({ conceptId, title }) => [conceptId, title] as const)));

  return {
    async wrapUp(body: Record<string, unknown>) {
      const { alignment, title, cardId } = body as unknown as WrapUpRequest;
      const { summary, observations } = wrapUpCompanion(body);
      const { inputKind, mode, lessonContext, learnerBrief } = alignment;
      const { workId, atomId } = body;
      if ([workId, atomId].some(value => value !== undefined && !isText(value))) throw requestError('Invalid work or atom ID');
      const learnerId = learnerBrief?.learnerId;
      const candidateEvidenceIds = [];
      const client = graph();
      const work = isText(workId) ? (await client?.getWorkDetail(workId))?.work : undefined;
      if (learnerState && (observations.length || workId || atomId)) {
        if (!isText(learnerId)) throw requestError('Companion learner is required');
        const sessionId = summary.sessionId;
        const channel = 'companion_voice';
        const view = createLearningView(client);
        const reports = await Promise.all(observations.map(async ({ unitKey, ...fields }) => ({
          ...fields, learnerId, sessionId, channel, unitKey: await view.canonicalId(unitKey),
          atomId: isText(atomId) ? atomId : undefined,
        } as const)));
        const persisted = await Promise.all(reports.map(report => saveObservation(learnerState, report, true)));
        if (persisted.length) diagnosisDispatcher?.enqueueIfNeeded(learnerId, persisted.map(
          ({ unitKey, skillDimension, polarity, atomId, note }) => ({ conceptId: unitKey, skillDimension, polarity, atomId, note })));
        candidateEvidenceIds.push(...unique(persisted.map(row => row.observationId)));
        const now = new Date().toISOString();
        const seriesId = work?.seriesId;
        const progress = isText(atomId) ? {
          learnerId, atomId, workId: isText(workId) ? workId : undefined, seriesId, status: 'completed' as const, updatedAt: now,
        } : undefined;
        const exposure = isText(workId) ? {
          learnerId, workId, seriesId, exposedAt: now, source: mode === 'planned' ? 'planned_session' : 'adhoc_companion',
        } as const : undefined;
        if (progress && exposure) await learnerState.recordCompletion(progress, exposure);
        else if (progress) await learnerState.updateProgress(progress);
        else if (exposure) await learnerState.markExposedWork(exposure);
      }
      const historyCard = isText(cardId) && (cardId === work?.workId || await client?.getWorkDetail(cardId)) ? cardId : undefined;
      history.save({
        ...summary, inputKind, mode, cardId: historyCard,
        title: lessonContext?.title ?? work?.title ?? (typeof title === 'string' && title.trim().slice(0, 250) || {
          web_player: '本地视频', screen_capture: '共享屏幕', camera: '摄像头',
        }[inputKind]),
      });
      return { ...summary, candidateEvidenceIds };
    },

    async lookupGraph({ conceptId, workId }: { conceptId?: unknown; workId?: unknown }) {
      if ((conceptId !== undefined && !isText(conceptId)) || (workId !== undefined && !isText(workId))
          || (!conceptId && !workId)) throw requestError('Provide conceptId or workId');
      const client = graph();
      if (!client) throw requestError('Knowledge graph is not mounted', 503);
      const [concept, work] = await Promise.all([
        isText(conceptId) ? client.getConceptNeighborhood(conceptId) : undefined,
        isText(workId) ? client.getWorkDetail(workId) : undefined,
      ]);
      if (!concept && !work) throw requestError('Graph entry not found', 404);
      return { concept, work };
    },

    history() {
      const learner = readLearner();
      const titles = conceptTitles(readStoredCourses());
      return {
        records: history.list(),
        conceptStates: learner.conceptStates.map(state => ({
          ...state, title: titles.get(state.conceptId) ?? '未命名概念',
        })),
        effectiveApproaches: learner.effectiveTeachingApproaches.map(({ value }) => value),
      };
    },

    bootstrap() {
      const engines = {
        structured_harness: speech.remoteTTS
          ? { readiness: 'ready' }
          : { readiness: 'experimental', readinessNote: '当前为演示模式，配置视觉模型后即可获得讲解。' },
        realtime_multimodal: realtime,
      } as const;
      const courses = courseCatalog.listCourses().flatMap(course => {
        const { courseId, lessonId } = course;
        const coursePackage = courseCatalog.loadCourse(courseId);
        const lesson = coursePackage.lessons.find(item => item.lessonId === lessonId)!;
        const video = coursePackage.materials.find(item => item.kind === 'video');
        if (!video) return [];
        try {
          if (!existsSync(courseCatalog.resolveBinding(courseId, video.mediaRef))) return [];
        } catch {
          return []; // The catalog allows materials without a local binding.
        }
        const concepts = lesson.conceptIds.map(id => coursePackage.concepts.find(item => item.conceptId === id)!);
        return [{
          ...course,
          videoUrl: `/media/video?courseId=${encodeURIComponent(courseId)}`,
          keyPoints: concepts.map(({ title }) => title),
          preparedQuestionCount: getCompanionQuestionSegments(coursePackage, lessonId).length,
        }];
      });
      return {
        courses,
        learnerBrief: summarizeCompanionLearner(readLearner(), conceptTitles()),
        tutorProfile: {
          profileId: tutorProfile.tutorProfileId,
          title: tutorProfile.title,
          profileVersion: tutorProfile.profileVersion,
          tone: tutorProfile.communication.tone,
        },
        ...(profileRegistry ? profileCatalog(profileRegistry) : {
          tutorProfiles: [{
            id: tutorProfile.tutorProfileId, slug: tutorProfile.tutorProfileId, title: tutorProfile.title,
            language: tutorProfile.scope.language, subjectTags: tutorProfile.scope.subjectTags,
          }],
          languagePolicies: [],
        }),
        scenePresets: COMPANION_SCENE_PRESETS,
        inputSources: DEFAULT_INPUT_CAPABILITIES,
        engines,
        speech,
      };
    },

    async align(body: Record<string, unknown>) {
      const { inputKind, mode, scenePreset = 'watch_lesson', proactiveSpeaking = 'off', courseId, parentNote } = body;
      if (typeof inputKind !== 'string' || !Object.hasOwn(DEFAULT_INPUT_CAPABILITIES, inputKind)
          || (mode !== 'planned' && mode !== 'adhoc')
          || typeof scenePreset !== 'string' || !Object.hasOwn(COMPANION_SCENE_PRESETS, scenePreset)
          || (proactiveSpeaking !== 'off' && proactiveSpeaking !== 'gentle' && proactiveSpeaking !== 'active')
          || (courseId !== undefined && typeof courseId !== 'string')
          || (parentNote !== undefined && typeof parentNote !== 'string')
          || ['tutorProfileId', 'languagePolicyId', 'subjectId', 'workId', 'slotId', 'atomId']
            .some(key => body[key] !== undefined && !isText(body[key]))
          || (body.curriculumId != null && !isText(body.curriculumId))
          || (body.activeFocusUnitKeys !== undefined && !isTextList(body.activeFocusUnitKeys))) {
        throw requestError('伴学配置无效');
      }
      const {
        tutorProfileId, languagePolicyId, subjectId: requestedSubjectId, curriculumId, activeFocusUnitKeys, workId, slotId, atomId,
      } = body as AlignRequest;
      const input = { inputKind, mode, scenePreset, proactiveSpeaking, parentNote } as AlignRequest;
      const resolved = profileRegistry?.resolve({ tutorProfileId, languagePolicyId, subjectId: requestedSubjectId });
      const activeProfile = resolved?.tutorProfile ?? tutorProfile;
      const { languagePolicy, subjectAdapter } = resolved ?? {};
      const subjectId = resolved?.subjectId ?? requestedSubjectId;
      const learnerModel = readLearner();
      const course = mode === 'planned' && courseId
        ? courseCatalog.listCourses().find(item => item.courseId === courseId)
        : undefined;
      if (mode === 'planned' && courseId && !course) throw requestError('找不到这门已预处理课程', 404);
      const coursePackage = course && courseCatalog.loadCourse(course.courseId);
      const transcript = course && await courseCatalog.readBoundJson(course.courseId, 'transcript', { required: false }) as Transcript | undefined;
      const plan = course && coursePackage && await planner.createPlan({
        coursePackage, lessonId: course.lessonId, learnerModel, tutorProfile: activeProfile, plannerPolicyVersion: '1.0.0',
      });
      if (plan && !plan.ok) throw requestError('暂时无法为所选课程生成教案', 422);
      const alignment = compileCompanionAlignmentPack({
        ...input, learnerModel, tutorProfile: activeProfile, coursePackage, sessionPlan: plan?.value, conceptTitles: conceptTitles(),
      });
      const hints = alignment.tutorPolicy.hintLadder;
      const preparedQuestions: PreparedQuestion[] = course && coursePackage
        ? getCompanionQuestionSegments(coursePackage, course.lessonId).map(({ mediaSegmentId, questionCue }) => ({
            kind: 'present_prepared_question',
            questionId: mediaSegmentId,
            atMs: questionCue.atMs,
            endMs: questionCue.atMs + 10_000,
            card: {
              cardId: mediaSegmentId,
              kind: 'prepared_question',
              title: '停一停，想一想',
              body: questionCue.question,
              hintProgress: { used: 0, max: hints.length },
              allowSkip: true,
            },
            assessmentCriteria: questionCue.assessmentBasis?.criteria ?? '',
            hintLadder: hints,
          }))
        : [];
      const client = graph();
      const lesson = mode === 'planned' && client && (workId || slotId || atomId)
        ? await plannedGraphContext(client, learnerState, learnerModel.learnerId, { workId, slotId, atomId, curriculumId })
        : undefined;
      const adhoc = mode === 'adhoc' && workId ? (await client?.getWorkDetail(workId))?.work : undefined;
      const adhocWorkContext = adhoc && {
        title: adhoc.title, storyUniverse: adhoc.storyUniverse, characters: adhoc.characters, synopsis: adhoc.synopsis,
      };
      const context = learnerState && (curriculumId || languagePolicy || activeFocusUnitKeys)
        ? await knowledgePromptContext(client, learnerState, learnerModel.learnerId, subjectId, curriculumId ?? undefined, activeFocusUnitKeys)
        : undefined;
      const result = {
        alignment, preparedQuestions, ...(transcript && { transcript: transcriptContext(transcript) }),
        workId: lesson?.workId ?? adhoc?.workId, atomId: lesson?.atomId ?? atomId, slotId: lesson?.slotId,
      };
      if (languagePolicy || subjectAdapter || lesson?.lessonBrief || adhocWorkContext
          || context?.activeFocusTerms.length || context?.knownTraps.length || context?.weakUnitAnchors.length) {
        const { fullInstructions, staticPrefix, dynamicSuffix } = buildCompanionSystemPrompt(alignment, {
          subjectId, languagePolicy, subjectAdapter, ...context, lessonBrief: lesson?.lessonBrief, adhocWorkContext,
        });
        return { ...result, instructions: fullInstructions, staticPrefix, dynamicSuffix, ...(languagePolicy && { languagePolicy }) };
      }
      return { ...result, instructions: formatAlignmentInstructions(alignment) };
    },
  };
}

async function plannedGraphContext(
  graph: GraphProtocolClient, state: LearnerStateStore | undefined, learnerId: string,
  requested: Pick<AlignRequest, 'workId' | 'slotId' | 'atomId' | 'curriculumId'>,
) {
  const delivery = await state?.getActiveWeeklyDelivery(learnerId, requested.curriculumId);
  const slot = delivery?.plan.slots.find(slot => requested.slotId ? slot.slotId === requested.slotId
    : (!requested.workId || slot.workId === requested.workId) && (!requested.atomId || slot.atomId === requested.atomId));
  const brief = delivery?.lessonBriefs.find(brief => brief.slotId === slot?.slotId);
  const atomId = requested.atomId ?? slot?.atomId;
  const workId = requested.workId ?? slot?.workId ?? (atomId
    ? (await graph.findAtoms({ includeConflicts: true, includeUnreadyMedia: true })).find(row => row.atom.atomId === atomId)?.atom.workId
    : undefined);
  if (!workId) {
    if (requested.slotId || requested.atomId) throw requestError('Planned slot or atom not found', 404);
    return;
  }
  if (slot && (workId !== slot.workId || atomId !== slot.atomId)) throw requestError('Planned slot does not match work or atom');
  const [detail, matches] = await Promise.all([graph.getWorkDetail(workId), graph.getCrossSeriesMatches({ workId })]);
  if (!detail && !brief) throw requestError('Work not found', 404);
  if (atomId && detail && !detail.atoms.some(atom => atom.atomId === atomId)) throw requestError('Atom not found in work', 404);
  const appearances = detail?.appearances ?? [];
  const focusIds = brief?.conceptIds ?? slot?.focusConceptIds ?? unique(appearances
    .filter(row => !atomId || row.atomId === atomId).map(row => row.conceptId));
  const context = await Promise.all(focusIds.map(id => graph.getConceptNeighborhood(id)));
  const trapIds = new Set(brief?.trapIds);
  const traps = unique(context.flatMap(row => row?.traps
    .filter(trap => !trapIds.size || trapIds.has(trap.trapId)).map(trap => trap.description) ?? []));
  const previous = detail?.storyContinuations.find(edge => edge.toId === workId);
  const recap = brief?.storyContinuity;
  const previousId = recap?.prevWorkId ?? previous?.fromId;
  const previousTitle = recap?.prevTitle ?? (previousId ? (await graph.getWorkDetail(previousId))?.work.title : undefined);
  const hooks = new Map(matches.themeMatches.map(work => [work.workId, work.title]));
  for (const { work } of matches.conceptMatches) hooks.set(work.workId, work.title);
  for (const hook of brief?.crossSeriesHooks ?? []) {
    const concept = context.find(row => row?.concept.conceptId === hook.conceptId)?.concept;
    hooks.set(hook.workId, `${hook.title} (${concept?.displayText ?? concept?.prototype ?? hook.conceptId})`);
  }
  const hasTimedAsr = brief?.hasTimedAsr ?? (brief?.guideMode ? brief.guideMode === 'timed_asr' : appearances.some(row => {
    const { quote, startMs, endMs } = row.sourceAnchor;
    return (!atomId || atomId === row.atomId) && quote && startMs !== undefined && endMs !== undefined && endMs > startMs;
  }));
  const lessonBrief: AlignmentPromptOptions['lessonBrief'] = {
    title: brief?.title ?? detail?.work.title, objectives: brief?.objectives,
    focusConcepts: focusIds.map((id, index) => context[index]?.concept.displayText ?? context[index]?.concept.prototype ?? id),
    traps, storyContinuity: [previousTitle ?? previousId, recap?.recapCue ?? previous?.note].filter(Boolean).join(' — '),
    crossSeriesHooks: [...hooks.values()], guideMode: hasTimedAsr ? 'timed_asr' : 'page_or_chapter_manual',
  };
  return { workId, atomId, slotId: slot?.slotId, lessonBrief };
}

async function knowledgePromptContext(
  graph: GraphProtocolClient | undefined, state: LearnerStateStore, learnerId: string,
  subjectId?: string, curriculumId?: string, activeFocusUnitKeys: string[] = [],
) {
  const [planning, snapshot] = await Promise.all([
    getLearningPlan(state, learnerId, curriculumId), state.queryLearnerSnapshot({ learnerId }),
  ]);
  const plan = curriculumId || (planning.delivery && !activeFocusUnitKeys.length) ? planning.plan : undefined;
  const view = createLearningView(graph, snapshot.customConcepts, plan);
  const units = await view.unitsForKeys(plan ? windowKeys(plan.activeKnowledgeWindow) : activeFocusUnitKeys);
  const traps = units.flatMap(unit => unit.knownTraps);
  const trapIds = new Set(plan?.activeKnowledgeWindow.referenceTrapIds);
  for (const trap of traps) trapIds.delete(trap.trapId);
  if (trapIds.size) {
    traps.push(...(await view.listUnits({ curriculumId })).flatMap(unit =>
      unit.knownTraps.filter(trap => trapIds.has(trap.trapId))));
  }
  const weakUnitAnchors = [];
  const seen = new Set<string>();
  for (const { conceptId, status } of snapshot.mastery) {
    if (status !== 'unstable' && status !== 'review_due' && status !== 'learning') continue;
    const unit = await view.getUnit(conceptId);
    const unitKey = unit?.unitKey ?? conceptId;
    if (!unit || seen.has(unitKey) || !matchesUnit(unit, { subjectId, curriculumId })) continue;
    const anchor = unit.sourceAnchors?.[0];
    weakUnitAnchors.push({ unitKey, status, label: unit.displayText, sourceRef: anchor?.localRelPath ?? anchor?.assetId });
    seen.add(unitKey);
    if (weakUnitAnchors.length === 6) break;
  }
  return { activeFocusTerms: unique(units.map(unit => unit.displayText)), knownTraps: unique(traps.map(trap => trap.description)), weakUnitAnchors };
}

function wrapUpCompanion(body: Record<string, unknown>): {
  summary: Omit<CompanionWrapUpResult, 'candidateEvidenceIds'>;
  observations: CompanionObservation[];
} {
  const { sessionId, alignment, durationMs, turns } = body as unknown as WrapUpRequest;
  if (typeof sessionId !== 'string' || !sessionId || alignment?.sessionId !== sessionId
      || (alignment.mode !== 'planned' && alignment.mode !== 'adhoc')
      || !Number.isFinite(durationMs) || durationMs < 0 || !Array.isArray(turns)
      || turns.some(turn => typeof turn?.text !== 'string')) {
    throw requestError('小结需要本次伴学对齐包、时长和对话记录');
  }

  const directorTurns = turns.filter(turn => turn.role === 'director');
  const questions = new Map(directorTurns.flatMap(turn => turn.event === 'presented'
    ? [[turn.questionId, turn.text] as const] : []));
  const conversation = turns.filter(turn => (turn.role === 'learner' || turn.role === 'tutor') && !turn.hint);
  const discussed = new Set<string>();
  const unresolved = new Set<string>();
  const discussedQuestionIds = new Set<string>();
  for (const [index, turn] of conversation.entries()) {
    if (turn.role !== 'learner' || !turn.text.trim()) continue;
    const next = conversation[index + 1];
    if (next?.role === 'tutor' && !next.demo) {
      const prepared = turn.questionId && questions.get(turn.questionId);
      discussed.add(prepared || turn.text);
      if (prepared) discussedQuestionIds.add(turn.questionId!);
    } else {
      unresolved.add(turn.text);
    }
  }
  for (const topic of discussed) unresolved.delete(topic);

  const hints = directorTurns.filter(turn => turn.event === 'hint').length;
  const attempts = directorTurns.filter(turn => turn.event === 'attempt').length;
  const skipped = new Set(directorTurns.filter(turn => turn.event === 'skipped').map(turn => turn.questionId));
  for (const [id, question] of questions) {
    if (!discussedQuestionIds.has(id)) unresolved.add(question);
  }
  const { observations = [], linkedUnitKeys = [] } = body;
  if (!Array.isArray(observations) || !isTextList(linkedUnitKeys)) throw requestError('Invalid companion evidence');
  const learnerId = alignment.learnerBrief?.learnerId;
  const channel = 'companion_voice';
  const explicit = observations.map((item): CompanionObservation => {
    const fields = asRecord(item);
    if (!fields || (fields.trapId !== undefined && !isText(fields.trapId))) throw requestError('Invalid companion observation');
    requireContract('quickLogObservationRequest', { ...fields, learnerId, sessionId, channel });
    return fields as CompanionObservation;
  });
  const observedKeys = new Set(explicit.map(item => item.unitKey));
  const polarity = hints || skipped.size ? 'hesitation_or_hint' : discussed.size ? 'positive_signal' : undefined;
  const derived = polarity ? [...new Set(linkedUnitKeys)].filter(unitKey => !observedKeys.has(unitKey))
    .map<CompanionObservation>(unitKey => ({
      unitKey, polarity, note: polarity === 'positive_signal' ? 'Discussed during companion session' : 'Needed a hint or skipped',
    })) : [];
  return { observations: [...explicit, ...derived], summary: {
    sessionId,
    durationMs,
    summaryForParent: `完成一次${alignment.mode === 'planned' ? '备课' : '随心'}伴学。${discussed.size ? `交流了 ${discussed.size} 个话题。` : '本次暂无完成的问答。'}`,
    discussedTopics: [...discussed],
    unresolvedQuestions: [...unresolved],
    proposedObservations: [
      ...(questions.size ? [`展示预设题 ${questions.size} 道，围绕 ${discussedQuestionIds.size} 道进行了讨论，使用提示 ${hints} 次，跳过 ${skipped.size} 道。预设题的掌握情况待验证。`] : []),
      ...(attempts ? [`实时对话记录到 ${attempts} 次作答，供后续回顾。`] : []),
    ],
  } };
}
