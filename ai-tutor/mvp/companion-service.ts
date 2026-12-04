import { existsSync } from 'node:fs';
import {
  compileCompanionAlignmentPack, formatAlignmentInstructions, getCompanionQuestionSegments, summarizeCompanionLearner,
} from '@education-software/ai-core';
import {
  COMPANION_SCENE_PRESETS, DEFAULT_INPUT_CAPABILITIES,
  type CompanionAlignmentPack, type CompanionWrapUpResult, type DirectorDirective,
} from '@education-software/contracts/companion';
import type { CoursePackage, LearnerModel, TutorProfile } from '@education-software/contracts';
import type { CourseCatalog } from '../src/course-catalog/catalog.js';
import { transcriptContext, type Transcript } from '../src/course-processing/transcript.js';
import { DeterministicSessionPlanner } from '../src/session-planner/index.js';
import type { openCompanionHistory } from './companion-history.js';
import type { companionRealtimeReadiness } from './companion-realtime-proxy.js';

type AlignRequest = Pick<CompanionAlignmentPack, 'inputKind' | 'mode' | 'scenePreset' | 'proactiveSpeaking' | 'parentNote'> & {
  courseId?: string;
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

const requestError = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export function createCompanionService({ courseCatalog, tutorProfile, readLearner, readStoredCourses, speech, realtime, history }: {
  courseCatalog: CourseCatalog;
  tutorProfile: TutorProfile;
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
    wrapUp(body: Record<string, unknown>) {
      const { alignment, title } = body as unknown as WrapUpRequest;
      const { candidateEvidenceIds, ...summary } = wrapUpCompanion(body);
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
          || (parentNote !== undefined && typeof parentNote !== 'string')) {
        throw requestError('伴学配置无效');
      }
      const input = { inputKind, mode, scenePreset, proactiveSpeaking, courseId, parentNote } as AlignRequest;
      const learnerModel = readLearner();
      const course = mode === 'planned' && courseId
        ? courseCatalog.listCourses().find(item => item.courseId === courseId)
        : undefined;
      if (mode === 'planned' && courseId && !course) throw requestError('找不到这门已预处理课程', 404);
      const coursePackage = course && courseCatalog.loadCourse(course.courseId);
      const transcript = course && await courseCatalog.readBoundJson(course.courseId, 'transcript', { required: false }) as Transcript | undefined;
      const plan = course && coursePackage && await planner.createPlan({
        coursePackage, lessonId: course.lessonId, learnerModel, tutorProfile, plannerPolicyVersion: '1.0.0',
      });
      if (plan && !plan.ok) throw requestError('暂时无法为所选课程生成教案', 422);
      const alignment = compileCompanionAlignmentPack({
        ...input, learnerModel, tutorProfile, coursePackage, sessionPlan: plan?.value, conceptTitles: conceptTitles(),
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
      return {
        alignment, instructions: formatAlignmentInstructions(alignment), preparedQuestions,
        ...(transcript && { transcript: transcriptContext(transcript) }),
      };
    },
  };
}

function wrapUpCompanion(body: Record<string, unknown>): CompanionWrapUpResult {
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
    candidateEvidenceIds: [],
  };
}
