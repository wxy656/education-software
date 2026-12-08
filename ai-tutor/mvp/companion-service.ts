import { existsSync } from 'node:fs';
import {
  buildCompanionSystemPrompt, compileCompanionAlignmentPack, formatAlignmentInstructions, getCompanionQuestionSegments,
  summarizeCompanionLearner,
} from '@education-software/ai-core';
import {
  COMPANION_SCENE_PRESETS, DEFAULT_INPUT_CAPABILITIES,
  type CompanionAlignmentPack, type CompanionWrapUpResult, type DirectorDirective,
} from '@education-software/contracts/companion';
import { asRecord, type CoursePackage, type LearnerModel, type TeachingObservation, type TutorProfile } from '@education-software/contracts';
import type { CourseCatalog } from '../src/course-catalog/catalog.js';
import { transcriptContext, type Transcript } from '../src/course-processing/transcript.js';
import type { KnowledgeStore } from '../src/local-data/index.js';
import { DeterministicSessionPlanner } from '../src/session-planner/index.js';
import type { openCompanionHistory } from './companion-history.js';
import type { companionRealtimeReadiness } from './companion-realtime-proxy.js';
import {
  activeWindowUnits, isText, isTextList, knowledgeUnitsForKeys, makeKnowledgeUnit,
  recordTeachingObservation, requestError, requireContract,
} from './knowledge-api.js';
import { profileCatalog, type ProfileRegistry } from './profile-registry.js';

type AlignRequest = Pick<CompanionAlignmentPack, 'inputKind' | 'mode' | 'scenePreset' | 'proactiveSpeaking' | 'parentNote'> & {
  courseId?: string;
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
}

type CompanionObservation = Pick<TeachingObservation, 'unitKey' | 'skillDimension' | 'polarity' | 'note' | 'anchor'>
  & { trapId?: string };

export function createCompanionService({
  courseCatalog, tutorProfile, profileRegistry, knowledgeStore, readLearner, readStoredCourses, speech, realtime, history,
}: {
  courseCatalog: CourseCatalog;
  tutorProfile: TutorProfile;
  profileRegistry?: ProfileRegistry;
  knowledgeStore?: KnowledgeStore;
  readLearner: () => LearnerModel;
  readStoredCourses: () => CoursePackage[];
  speech: { remoteTTS: boolean; remoteStreamingASR: boolean; remoteBufferedASR: boolean; browserFallback: boolean };
  realtime: ReturnType<typeof companionRealtimeReadiness>;
  history: ReturnType<typeof openCompanionHistory>;
}) {
  const planner = new DeterministicSessionPlanner();
  const conceptTitles = (stored: CoursePackage[] = []) => new Map([
    ...stored,
    ...courseCatalog.listCourses().map(({ courseId }) => courseCatalog.loadCourse(courseId)),
  ].flatMap(course => course.concepts.map(({ conceptId, title }) => [conceptId, title] as const)));

  return {
    wrapUp(body: Record<string, unknown>, knowledge = knowledgeStore) {
      const { alignment, title } = body as unknown as WrapUpRequest;
      const { candidateEvidenceIds, ...summary } = wrapUpCompanion(body, knowledge);
      const { inputKind, mode, lessonContext } = alignment;
      history.save({
        ...summary, inputKind, mode,
        title: lessonContext?.title ?? (typeof title === 'string' && title.trim().slice(0, 250) || {
          web_player: '本地视频', screen_capture: '共享屏幕', camera: '摄像头',
        }[inputKind]),
      });
      return { ...summary, candidateEvidenceIds };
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
          || ['tutorProfileId', 'languagePolicyId', 'subjectId', 'curriculumId']
            .some(key => body[key] !== undefined && !isText(body[key]))
          || (body.activeFocusUnitKeys !== undefined && !isTextList(body.activeFocusUnitKeys))) {
        throw requestError('伴学配置无效');
      }
      const { tutorProfileId, languagePolicyId, subjectId: requestedSubjectId, curriculumId, activeFocusUnitKeys } = body as AlignRequest;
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
      const context = knowledgeStore && (curriculumId || languagePolicy || activeFocusUnitKeys)
        ? knowledgePromptContext(knowledgeStore, learnerModel.learnerId, subjectId, curriculumId, activeFocusUnitKeys)
        : undefined;
      const result = { alignment, preparedQuestions, ...(transcript && { transcript: transcriptContext(transcript) }) };
      if (languagePolicy || subjectAdapter || context?.activeFocusTerms.length || context?.knownTraps.length
          || context?.weakUnitAnchors.length) {
        const { fullInstructions, staticPrefix, dynamicSuffix } = buildCompanionSystemPrompt(alignment, {
          subjectId, languagePolicy, subjectAdapter, ...context,
        });
        return { ...result, instructions: fullInstructions, staticPrefix, dynamicSuffix, ...(languagePolicy && { languagePolicy }) };
      }
      return { ...result, instructions: formatAlignmentInstructions(alignment) };
    },
  };
}

function knowledgePromptContext(
  knowledge: KnowledgeStore, learnerId: string, subjectId?: string, curriculumId?: string, activeFocusUnitKeys: string[] = [],
) {
  const plan = curriculumId ? knowledge.getActiveWeeklyPlan(curriculumId) : undefined;
  const units = plan ? activeWindowUnits(knowledge, plan) : knowledgeUnitsForKeys(knowledge, activeFocusUnitKeys);
  const referenceTrapIds = new Set(plan?.activeKnowledgeWindow.referenceTrapIds);
  const traps = units.flatMap(unit => unit.knownTraps);
  for (const trap of traps) referenceTrapIds.delete(trap.trapId);
  if (referenceTrapIds.size) {
    traps.push(...knowledge.listKnowledgeUnits({ curriculumId }).flatMap(unit =>
      unit.knownTraps.filter(trap => referenceTrapIds.has(trap.trapId))));
  }
  const weakUnitAnchors = [];
  const seen = new Set<string>();
  for (const { unitKey, status } of knowledge.listDimensionalMastery(learnerId)) {
    if (seen.has(unitKey) || (status !== 'unstable' && status !== 'review_due' && status !== 'learning')) continue;
    const unit = knowledge.getKnowledgeUnit(unitKey);
    if ((curriculumId && unit?.curriculumId !== curriculumId) || (subjectId && unit?.subjectId !== subjectId)) continue;
    const anchor = unit?.sourceAnchors?.[0];
    weakUnitAnchors.push({ unitKey, status, label: unit?.displayText ?? unitKey, sourceRef: anchor?.localRelPath ?? anchor?.assetId });
    seen.add(unitKey);
    if (weakUnitAnchors.length === 6) break;
  }
  return {
    activeFocusTerms: [...new Set(units.map(unit => unit.displayText))],
    knownTraps: [...new Set(traps.map(trap => trap.description))],
    weakUnitAnchors,
  };
}

function wrapUpCompanion(body: Record<string, unknown>, knowledge?: KnowledgeStore): CompanionWrapUpResult {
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
  const combined = [...explicit, ...derived];
  const candidateEvidenceIds = [];
  if (knowledge && combined.length) {
    if (!isText(learnerId)) throw requestError('Companion learner is required');
    const existing = knowledge.listObservations(learnerId, { channel, sessionId });
    const now = new Date().toISOString();
    const persisted = existing.length ? existing : combined.map(({ unitKey, skillDimension, polarity, note, anchor, trapId }) => {
      return recordTeachingObservation(knowledge, {
        learnerId, sessionId, channel, unitKey, skillDimension, polarity, note, anchor, trapId,
      }, makeKnowledgeUnit(unitKey, skillDimension ?? 'general'), now);
    });
    candidateEvidenceIds.push(...persisted.map(({ observationId }) => observationId));
  }
  return {
    sessionId,
    durationMs,
    summaryForParent: `完成一次${alignment.mode === 'planned' ? '备课' : '随心'}伴学。${discussed.size ? `交流了 ${discussed.size} 个话题。` : '本次暂无完成的问答。'}`,
    discussedTopics: [...discussed],
    unresolvedQuestions: [...unresolved],
    proposedObservations: [
      ...(questions.size ? [`展示预设题 ${questions.size} 道，围绕 ${discussedQuestionIds.size} 道进行了讨论，使用提示 ${hints} 次，跳过 ${skipped.size} 道。预设题的掌握情况待验证。`] : []),
      ...(attempts ? [`实时对话记录到 ${attempts} 次作答，供后续回顾。`] : []),
    ],
    candidateEvidenceIds,
  };
}
