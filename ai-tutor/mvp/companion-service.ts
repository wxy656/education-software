import { loadPromptTemplate } from './prompt-templates.js';
import { existsSync } from 'node:fs';
import { buildAntiSpoilerContext, evaluateStageUnlocks, isChoiceInteractionForm, isGoldenClip, type MidStageDiagnosisDispatcher } from '@education-software/curriculum-planner';
import { lessonExtension, pending } from '../src/local-data/v22-helpers.js';
import { listDebugTraces, recordDebugTrace, observationKey, type CompanionControlPlane, type CompanionControlSession, type CompanionObservationDraft } from './companion-control-plane.js';
import { assetUrl, matchingAsset } from './workspace-api.js';
import {
  buildCompanionSystemPrompt, compileCompanionAlignmentPack, getCompanionQuestionSegments,
  summarizeCompanionLearner, type AlignmentPromptOptions,
} from '@education-software/ai-core';
import {
  COMPANION_SCENE_PRESETS, DEFAULT_INPUT_CAPABILITIES,
  type CompanionAlignmentPack, type CompanionWrapUpResult, type DirectorDirective, type SessionInteractionPolicy,
} from '@education-software/contracts/companion';
import {
  asRecord, type EvidenceReport, type CoursePackage, type GraphProtocolClient, type GraphWorkDetail, type LearnerModel, type LearnerSnapshot,
  type ResourceAsset, type TutorProfile, type WeeklyDeliveryBundle,
} from '@education-software/contracts';
import type { CourseCatalog } from '../src/course-catalog/catalog.js';
import { transcriptContext, type Transcript } from '../src/course-processing/transcript.js';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { DeterministicSessionPlanner } from '../src/session-planner/index.js';
import { buildCrossLessonMemoryBrief, type openCompanionHistory } from './companion-history.js';
import type { companionRealtimeReadiness } from './companion-realtime-proxy.js';
import { isText, isTextList, requestError, requireContract } from './knowledge-api.js';
import { createLearningView, getLearningPlan, matchesUnit, saveObservation, unique, windowKeys } from './learning-view.js';
import { profileCatalog, type ProfileRegistry } from './profile-registry.js';

type QuizResult = Pick<Extract<EvidenceReport, { kind: 'practice_attempt' }>,
  'questionId' | 'conceptIds' | 'skillDimension' | 'isCorrect' | 'interactionFormId' | 'verificationAspect' | 'sourceAnchor'>
  & { attemptId?: string; assisted?: boolean };

type AlignRequest = Pick<CompanionAlignmentPack, 'inputKind' | 'mode' | 'scenePreset' | 'proactiveSpeaking' | 'parentNote'> & {
  courseId?: string;
  workId?: string;
  slotId?: string;
  atomId?: string;
  checkinId?: string;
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
  completed?: boolean;
  positionMs?: number;
  durationTotalMs?: number;
  turns: CompanionTurn[];
  title?: string;
  cardId?: string;
}

function interactionPolicy(input: AlignRequest, questions: PreparedQuestion[], genre?: string): SessionInteractionPolicy {
  const adhoc = input.mode === 'adhoc';
  const reading = !adhoc && !questions.length && (genre === 'graded_reader' || genre === 'chapter_book');
  const video = !adhoc && !questions.length && (genre === 'structured_textbook' || genre === 'authentic_video');
  return {
    midVideoCheckpoints: questions.map(({ questionId, atMs, endMs, card, assessmentCriteria, hintLadder }) => ({
      checkpointId: questionId, atMs, endMs, title: card.title, prompt: card.body, assessmentCriteria, hintLadder, pausePolicy: 'auto_pause',
    })),
    micModeDuringPlayback: reading || (adhoc && input.inputKind !== 'web_player') ? 'open' : 'muted',
    postWatchWrapUp: video || reading, readingPatienceMs: adhoc ? 1000 : reading ? 1800 : 800,
    allowStaySilent: reading, prewarmPolicy: video ? 'on_playback_start' : reading ? 'on_entry' : 'none',
  };
}

export function createCompanionService({
  diagnosisDispatcher, courseCatalog, tutorProfile, profileRegistry, graphClient, getGraph, learnerState, readLearner, readStoredCourses, speech,
  realtime, history, controlPlane, onSessionClosed,
}: {
  controlPlane: CompanionControlPlane;
  onSessionClosed?: (sessionId: string) => void;
  courseCatalog: CourseCatalog;
  tutorProfile: TutorProfile;
  profileRegistry?: ProfileRegistry;
  graphClient?: GraphProtocolClient;
  getGraph?: () => GraphProtocolClient | undefined;
  diagnosisDispatcher?: Pick<MidStageDiagnosisDispatcher, 'enqueueIfNeeded'>;
  learnerState: LearnerStateStore;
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

  function recordAttempt(learnerId: string, atomId: string | undefined, submittedAt: string,
    { assisted, attemptId = crypto.randomUUID(), ...result }: QuizResult, followup = false, quizOrigin?: { seriesId: string; workId: string }) {
    return learnerState.recordEvidence(learnerId, {
      ...result, quizOrigin, kind: 'practice_attempt', bankId: followup ? 'companion' : 'single_item', atomId, attemptId, submittedAt,
      independence: assisted || followup ? 'hinted' : 'independent',
      evidenceSource: followup ? 'tutor_followup' : assisted && result.isCorrect ? 'assisted_correct' : 'validated_quiz',
    });
  }

  return {
    getDebugTraces: listDebugTraces,

    async recordTutorFollowupAttempt({ learnerId, sessionId, atomId, submittedAt = new Date().toISOString(), ...result }:
      QuizResult & { learnerId?: string; sessionId?: string; atomId?: string; submittedAt?: string }) {
      const session = sessionId ? controlPlane.getSession(sessionId) : undefined;
      if (sessionId && !session) throw requestError('Companion session not found', 404);
      if (!Number.isFinite(Date.parse(submittedAt))) throw requestError('Invalid submittedAt');
      return recordAttempt(session?.learnerId ?? learnerId ?? readLearner().learnerId, atomId ?? session?.atomId, submittedAt, result, true);
    },

    async evaluateSingleItemCompletion({
      learnerId = readLearner().learnerId, subjectId, seriesId: requestedSeries, workId, atomId: requestedAtom,
      skippedQuiz, quizResults = [], explicitStuckConceptIds = [], completedAt = new Date().toISOString(),
    }: {
      learnerId?: string; subjectId?: string; seriesId?: string; workId: string; atomId?: string;
      skippedQuiz?: boolean; quizResults?: QuizResult[]; explicitStuckConceptIds?: string[]; completedAt?: string;
    }) {
      const client = graph();
      const detail = await client?.getWorkDetail(workId);
      if (!client || !detail || (requestedSeries && requestedSeries !== detail.work.seriesId))
        throw requestError('Work not found in series', 404);
      const { seriesId } = detail.work;
      const series = (await client.listSeries()).find(s => s.seriesId === seriesId);
      const owner = series?.subjectId;
      if (subjectId && subjectId !== owner) throw requestError('Subject mismatch');
      if (!Number.isFinite(Date.parse(completedAt))) throw requestError('Invalid completedAt');
      const lessons = await client.listLessons?.({ workId }) ?? [];
      const lesson = lessons.find(l => l.primaryAtomId === requestedAtom) ?? lessons.find(l => l.lessonId === workId)
        ?? (!requestedAtom ? lessons[0] : undefined);
      const atomId = requestedAtom ?? lesson?.primaryAtomId ?? detail.atoms[0]?.atomId;
      if (!atomId || !detail.atoms.some(a => a.atomId === atomId)) throw requestError('Atom not found in work', 404);
      const catalog = await client.getProgression({ seriesId });
      const existing = learnerState.getMaterialPlaylist(learnerId, seriesId);
      if (existing && existing.subjectId !== owner) throw requestError('Subject mismatch');
      const source = { learnerId, seriesId, workId };
      await learnerState.recordCompletion({ ...source, atomId, status: 'completed', updatedAt: completedAt },
        { ...source, exposedAt: completedAt, source: 'practice_app' });
      // Completion advances the cursor and consumes the priority in one transaction.
      const list = learnerState.getMaterialPlaylist(learnerId, seriesId);
      const index = catalog.findIndex(w => w.workId === workId);
      let nextItem: { workId: string; atomId?: string; lessonId?: string; title?: string } | undefined = index >= 0 ? catalog[index + 1] : undefined;
      let extensionSuggestion = null;
      if (list) {
        const next = list.items.find(i => i.workId === list.cursorWorkId && (!i.atomId || i.atomId === list.cursorAtomId) && pending(i)) ?? list.items.find(pending);
        nextItem = next && list.status === 'active' ? { ...next, title: catalog.find(w => w.workId === next.workId)?.title } : undefined;
        if (!next && series?.genre !== 'structured_textbook') extensionSuggestion = learnerState.computePlaylistExtensionSuggestion(learnerId, seriesId, catalog.map(w => w.workId));
      }

      if (series?.genre === 'structured_textbook' && lesson) {
        const all = await client.listLessons?.({ seriesId }) ?? [];
        if (list) extensionSuggestion = lessonExtension(list, all);
        const next = list ? all.find(l => l.workId === nextItem?.workId && l.primaryAtomId === nextItem.atomId)
          : all[all.findIndex(l => l.lessonId === lesson.lessonId) + 1];
        if (next || !list) nextItem = next && { workId: next.workId, atomId: next.primaryAtomId, lessonId: next.lessonId, title: next.title };
      }
      const results = skippedQuiz ? [] : quizResults;
      let recordedCount = 0;
      for (const result of results) {
        const anchor = result.sourceAnchor ?? detail.atoms.find(a => a.atomId === result.questionId)?.sourceAnchor;
        const attempt = anchor ? { ...result, sourceAnchor: { ...anchor, unitOrBookId: workId } } : result;
        if (await recordAttempt(learnerId, atomId, completedAt, attempt, false, { seriesId, workId })) recordedCount++;
      }
      const stuckConceptIds = unique(explicitStuckConceptIds);
      for (const conceptId of stuckConceptIds) {
        if (learnerState.listObservations(learnerId, { conceptId }).some(o =>
          o.polarity === 'hesitation_or_hint' && o.anchor?.unitOrBookId === workId)) continue;
        await learnerState.recordEvidence(learnerId, {
          kind: 'observation', conceptId, atomId, createdAt: completedAt, channel: 'external_app_log',
          skillDimension: 'decoding_reading', polarity: 'hesitation_or_hint', note: 'Explicit stuck point',
          anchor: { assetId: workId, unitOrBookId: workId },
        });
      }
      const quizStatus = results.length ? 'submitted' as const : 'unverified' as const;
      const practiceCompleted = !!lesson?.practiceSetId && learnerState.hasCompletedSectionPractice(learnerId, lesson.sectionGroupId);
      const shouldPromptPractice = !!lesson?.practiceSetId && !practiceCompleted &&
        ['main_lecture', 'ab_walkthrough', 'reader_book'].includes(lesson.lessonRole);
      const progress = { nextItem, extensionSuggestion, quizStatus, recordedCount, lessonId: lesson?.lessonId,
        lessonRole: lesson?.lessonRole, sectionGroupId: lesson?.sectionGroupId, practiceSetId: lesson?.practiceSetId,
        practiceCompleted, shouldPromptPractice };
      if (skippedQuiz || (!results.length && !stuckConceptIds.length)) {
        return { ...progress, outcome: 'completed_unverified', aiInterventionNeeded: false } as const;
      }
      const difficulties = results.filter(r => !r.isCorrect || r.assisted);
      if (!difficulties.length && !stuckConceptIds.length) {
        return { ...progress, outcome: 'passed_silently', aiInterventionNeeded: false } as const;
      }
      const { exposedWorks } = await learnerState.queryLearnerSnapshot({ learnerId });
      const focusConceptIds = unique([...stuckConceptIds, ...difficulties.flatMap(r => r.conceptIds)]);
      const coachingContext = {
        workId, title: detail.work.title, wrongQuestionIds: difficulties.filter(r => !r.isCorrect).map(r => r.questionId),
        stuckConceptIds, focusConceptIds, allowedExposedWorkIds: unique([workId, ...exposedWorks.map(w => w.workId)]).slice(0, 32),
        suggestedOpeningFocus: focusConceptIds[0] ?? difficulties[0]?.questionId,
      };
      return { ...progress, outcome: 'needs_ai_coaching', aiInterventionNeeded: true, coachingContext } as const;
    },

    async wrapUp(body: Record<string, unknown>) {
      const { alignment, title, cardId, completed, positionMs, durationTotalMs } = body as unknown as WrapUpRequest;
      if (completed !== undefined && typeof completed !== 'boolean') throw requestError('Invalid completed');
      if (positionMs !== undefined && (!Number.isInteger(positionMs) || positionMs < 0)) throw requestError('Invalid positionMs');
      if (durationTotalMs !== undefined && (!Number.isFinite(durationTotalMs) || durationTotalMs <= 0)) throw requestError('Invalid durationTotalMs');
      const isCompleted = completed === true || (completed !== false && typeof positionMs === 'number'
        && typeof durationTotalMs === 'number' && positionMs / durationTotalMs >= 0.8);
      const { summary, observations } = wrapUpCompanion(body);
      const { inputKind, mode, lessonContext, learnerBrief } = alignment;
      const session = controlPlane.getSession(summary.sessionId);
      const workId = session?.workId ?? body.workId;
      const atomId = session?.atomId ?? body.atomId;
      if ([workId, atomId].some(value => value !== undefined && !isText(value))) throw requestError('Invalid work or atom ID');
      const learnerId = session?.learnerId ?? learnerBrief?.learnerId;
      const candidateEvidenceIds = [];
      const client = graph();
      const workDetail = isText(workId) ? await client?.getWorkDetail(workId) : undefined;
      const work = workDetail?.work;
      const drafts = session ? controlPlane.peekObservations(session.sessionId) : [];
      const defaultSkill = session?.genre === 'authentic_video' ? 'listening_comprehension'
        : session?.genre === 'graded_reader' || session?.genre === 'chapter_book' ? 'decoding_reading'
        : 'oral_expression';
      const defaultAnchor = isText(atomId)
        ? workDetail?.atoms.find(atom => atom.atomId === atomId)?.sourceAnchor
        : workDetail?.atoms[0]?.sourceAnchor;
      const normalizedDrafts = drafts.map(draft => ({
        ...draft,
        skillDimension: draft.skillDimension ?? defaultSkill,
        anchor: draft.anchor ?? (defaultAnchor ? { ...defaultAnchor, unitOrBookId: defaultAnchor.unitOrBookId ?? work?.workId } : undefined),
      }));
      observations.push(...normalizedDrafts);
      if (observations.length || workId || atomId) {
        if (!isText(learnerId)) throw requestError('Companion learner is required');
        const sessionId = summary.sessionId;
        const channel = 'companion_voice';
        const view = createLearningView(client);
        const reports = await Promise.all(observations.map(async ({ unitKey, ...fields }) => ({
          ...fields, learnerId, sessionId, channel, unitKey: await view.canonicalId(unitKey),
          atomId: isText(atomId) ? atomId : undefined,
        } as const)));
        const distinct = new Map(reports.map(report => [observationKey(report), report]));
        const persisted = await Promise.all([...distinct.values()].map(report => saveObservation(learnerState, report, true)));
        if (session && drafts.length) controlPlane.clearObservations(session.sessionId, drafts.length);
        if (persisted.length) diagnosisDispatcher?.enqueueIfNeeded(learnerId, persisted.map(
          ({ unitKey, skillDimension, polarity, independence, atomId, note }) =>
            ({ conceptId: unitKey, skillDimension: skillDimension ?? defaultSkill, polarity, independence, atomId, note })));
        candidateEvidenceIds.push(...unique(persisted.map(row => row.observationId)));
        const now = new Date().toISOString();
        const seriesId = work?.seriesId;
        if (isCompleted) {
          const progress = isText(atomId) ? {
            learnerId, atomId, workId: isText(workId) ? workId : undefined, seriesId, status: 'completed' as const, updatedAt: now,
          } : undefined;
          const exposure = isText(workId) ? {
            learnerId, workId, seriesId, exposedAt: now, source: mode === 'planned' ? 'planned_session' : 'adhoc_companion',
          } as const : undefined;
          if (progress && exposure) await learnerState.recordCompletion(progress, exposure);
          else if (progress) await learnerState.updateProgress(progress);
          else if (exposure) await learnerState.markExposedWork(exposure);
        } else if (isText(atomId)) {
          const current = await learnerState.getAtomProgress(learnerId, atomId);
          if (current?.status !== 'completed' && current?.status !== 'external_completed') {
            await learnerState.updateProgress({
              learnerId, atomId, workId: isText(workId) ? workId : undefined, seriesId, status: 'in_progress',
              ...(positionMs !== undefined && { positionMs }), updatedAt: now,
            });
          }
        }
      }
      const historyCard = isText(cardId) && (cardId === work?.workId || await client?.getWorkDetail(cardId)) ? cardId : undefined;
      history.save({
        ...summary, inputKind, mode, cardId: historyCard, learnerId, subjectId: session?.subjectId,
        title: lessonContext?.title ?? work?.title ?? (typeof title === 'string' && title.trim().slice(0, 250) || {
          web_player: '本地视频', screen_capture: '共享屏幕', camera: '摄像头',
        }[inputKind]),
      });
      controlPlane.closeSession(summary.sessionId);
      onSessionClosed?.(summary.sessionId);
      return { ...summary, candidateEvidenceIds };
    },

    async lookupGraph({ sessionId, ...query }: Record<string, string>) {
      const session = controlPlane.getSession(sessionId);
      if (sessionId && !session) throw requestError('Companion session not found', 404);
      return controlPlane.lookupGraphOrFts({ ...query, learnerId: session?.learnerId ?? readLearner().learnerId,
        sessionWorkId: session?.workId, sessionAtomId: session?.atomId });
    },

    history() {
      const learner = readLearner();
      const titles = conceptTitles(readStoredCourses());
      return {
        records: history.list().map(({ learnerId, subjectId, ...record }) => record),
        conceptStates: learner.conceptStates.map(state => ({
          ...state, title: titles.get(state.conceptId) ?? '未命名概念',
        })),
        effectiveApproaches: learner.effectiveTeachingApproaches.map(({ value }) => value),
      };
    },

    async bootstrap() {
      const learnerId = readLearner().learnerId;
      const delivery = await learnerState.getActiveWeeklyDelivery(learnerId);
      const client = graph();
      const stageSlots = [];
      if (delivery && client) {
        const snapshot = await learnerState.queryLearnerSnapshot({ learnerId });
        const { unlockedSlotIds } = evaluateStageUnlocks({ delivery, snapshot, nowIso: new Date().toISOString() });
        const series = await client.listSeries();
        const works = new Map<string, GraphWorkDetail | null>();
        const assets = new Map<string, ResourceAsset[]>();
        for (const { slotId, workId, atomId, activityKind, taskTier = 'primary' } of delivery.plan.slots) {
          if (activityKind && !['teach', 'read', 'review_clip'].includes(activityKind)) continue;
          if (taskTier !== 'primary' && !unlockedSlotIds.includes(slotId)) continue;
          if (!works.has(workId)) works.set(workId, await client.getWorkDetail(workId));
          const detail = works.get(workId);
          if (!detail) continue;
          const { seriesId, title } = detail.work;
          const brief = delivery.lessonBriefs.find(row => row.slotId === slotId);
          const assetId = detail.atoms.find(atom => atom.atomId === atomId)?.sourceAnchor.assetId;
          const asset = assetId && await client.getResourceAsset(assetId);
          const related = async (mediaKind: 'audio' | 'subtitle') => {
            if (!asset || !client.listResourceAssets) return;
            const key = mediaKind + ':' + asset.collection;
            if (!assets.has(key)) assets.set(key, await client.listResourceAssets({ collection: asset.collection, mediaKind }));
            return matchingAsset(asset, assets.get(key)!, title);
          };
          const audio = asset && asset.mediaKind === 'pdf' ? await related('audio') : undefined;
          const subtitle = asset && asset.mediaKind === 'video' ? await related('subtitle') : undefined;
          const metadata = series.find(row => row.seriesId === seriesId);
          stageSlots.push({ slotId, workId, atomId, seriesId, genre: metadata?.genre, subjectId: metadata?.subjectId,
            title: brief?.title ?? title, activityKind, taskTier, postVideoCheckCount: brief?.postVideoCheckItemIds?.length ?? 0,
            ...(asset && { assetId, mediaKind: asset.mediaKind,
              ...(asset.mediaKind === 'video' && { mediaUrl: assetUrl(asset.assetId) }),
              ...(asset.mediaKind === 'pdf' && { pdfUrl: assetUrl(asset.assetId) }),
              audioUrl: asset.mediaKind === 'audio' ? assetUrl(asset.assetId) : audio && assetUrl(audio.assetId),
              subtitleUrl: subtitle && assetUrl(subtitle.assetId, 'subtitles.vtt') }) });
        }
      }
      const capabilities = { ...speech };
      const engines = {
        structured_harness: capabilities.remoteTTS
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
        courses, stageSlots,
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
        speech: capabilities,
      };
    },

    async align(body: Record<string, unknown>, memberId?: string) {
      const start = performance.now();
      const { sessionKind = 'lesson_bound', questionText, photoDataUrl } = body;
      if ((sessionKind !== 'lesson_bound' && sessionKind !== 'free_ask' && sessionKind !== 'homework_photo')
          || (questionText !== undefined && !isText(questionText)) || (photoDataUrl !== undefined && !isText(photoDataUrl))) {
        throw requestError('Invalid companion session');
      }
      const unbound = sessionKind !== 'lesson_bound';
      if (unbound) {
        body = { ...body, mode: 'adhoc', inputKind: body.inputKind ?? 'camera',
          scenePreset: sessionKind === 'homework_photo' ? 'homework_coach' : 'free_explore',
          courseId: undefined, workId: undefined, slotId: undefined, atomId: undefined, activeFocusUnitKeys: undefined };
      }
      const { inputKind, mode, scenePreset = 'watch_lesson', proactiveSpeaking = 'off', courseId, parentNote } = body;
      if (typeof inputKind !== 'string' || !Object.hasOwn(DEFAULT_INPUT_CAPABILITIES, inputKind)
          || (mode !== 'planned' && mode !== 'adhoc')
          || typeof scenePreset !== 'string' || !Object.hasOwn(COMPANION_SCENE_PRESETS, scenePreset)
          || (proactiveSpeaking !== 'off' && proactiveSpeaking !== 'gentle' && proactiveSpeaking !== 'active')
          || (courseId !== undefined && typeof courseId !== 'string')
          || (parentNote !== undefined && typeof parentNote !== 'string')
          || ['tutorProfileId', 'languagePolicyId', 'subjectId', 'workId', 'slotId', 'atomId', 'checkinId']
            .some(key => body[key] !== undefined && !isText(body[key]))
          || (body.curriculumId != null && !isText(body.curriculumId))
          || (body.activeFocusUnitKeys !== undefined && !isTextList(body.activeFocusUnitKeys))) {
        throw requestError('伴学配置无效');
      }
      const {
        tutorProfileId, languagePolicyId, subjectId: requestedSubjectId, curriculumId, activeFocusUnitKeys, workId, slotId, atomId, checkinId,
      } = body as AlignRequest;
      const input = { inputKind, mode, scenePreset, proactiveSpeaking, parentNote } as AlignRequest;
      const resolved = profileRegistry?.resolve({ tutorProfileId, languagePolicyId, subjectId: requestedSubjectId });
      const activeProfile = resolved?.tutorProfile ?? tutorProfile;
      const { languagePolicy, subjectAdapter } = resolved ?? {};
      const subjectId = resolved?.subjectId ?? requestedSubjectId ?? 'english';
      const local = readLearner();
      const learnerModel = memberId && memberId !== local.learnerId ? {
        ...local, learnerId: memberId, profile: { primaryLanguage: local.profile.primaryLanguage, accessibilityNeeds: [] },
        conceptStates: [], observedMisconceptions: [], effectiveTeachingApproaches: [], interactionPreferences: [],
      } : local;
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
      const learnerId = learnerModel.learnerId;
      const graphSource = client && (workId || slotId || atomId || activeFocusUnitKeys?.length);
      const delivery = graphSource ? await learnerState.getActiveWeeklyDelivery(learnerId, curriculumId) : null;
      const snapshot = graphSource || unbound ? await learnerState.queryLearnerSnapshot({ learnerId }) : undefined;
      const exposure = snapshot && buildAntiSpoilerContext(snapshot);
      const lesson = mode === 'planned' && client && exposure && (workId || slotId || atomId)
        ? await plannedGraphContext(client, learnerState, learnerId, delivery, snapshot!, exposure, { workId, slotId, atomId, checkinId })
        : undefined;
      const adhoc = mode === 'adhoc' && workId ? await client?.getWorkDetail(workId) ?? undefined : undefined;
      if (adhoc && atomId && !adhoc.atoms.some(atom => atom.atomId === atomId)) throw requestError('Atom not found in work', 404);
      const adhocSynopsisSafe = adhoc && exposure && exposure.exposedWorks.has(adhoc.work.workId)
        && adhoc.atoms.every(atom => exposure.isAtomSafelyExposed(adhoc.work.workId, atom.atomId, adhoc.atoms));
      const adhocWorkContext = adhoc && {
        title: adhoc.work.title, storyUniverse: adhoc.work.storyUniverse, characters: adhoc.work.characters,
        ...(adhocSynopsisSafe && adhoc.work.synopsis && { synopsis: adhoc.work.synopsis }),
      };
      const context = !unbound && !lesson && (curriculumId || languagePolicy || activeFocusUnitKeys)
        ? await knowledgePromptContext(client, learnerState, learnerModel.learnerId, subjectId, curriculumId ?? undefined, activeFocusUnitKeys)
        : undefined;
      const policy = interactionPolicy(input, preparedQuestions, lesson?.genre);
      const postVideoCheckItemIds = lesson?.lessonBrief.postVideoCheckItemIds ?? [];
      const exposedWorkIds = [...(exposure?.exposedWorks ?? [])];
      const notes = unbound ? [
        'Only refer to already exposed works: ' + exposedWorkIds.slice(0, 32).join(', '),
        ...(questionText ? ['Learner question: ' + questionText] : []),
        ...(photoDataUrl ? ['Use get_current_frame for the submitted photo.'] : []),
      ] : lesson?.dynamicInterventionNotes;
      const { fullInstructions, staticPrefix, dynamicSuffix } = buildCompanionSystemPrompt(alignment, {
        promptTemplates: {
          zh: loadPromptTemplate('companion/alignment-zh.md'),
          en: loadPromptTemplate('companion/alignment-en.md'),
        },
        subjectId, languagePolicy, subjectAdapter, ...context, adhocWorkContext,
        lessonBrief: lesson && { ...lesson.lessonBrief, interactionPolicy: policy },
        dynamicInterventionNotes: notes,
      });
      const source = { workId: lesson?.workId ?? adhoc?.work.workId, atomId: lesson?.atomId ?? atomId, slotId: lesson?.slotId };
      const materials = !unbound && client && snapshot && exposure ? await sessionMaterials(client, delivery, snapshot, exposure, lesson?.detail ?? adhoc,
        lesson?.focusIds ?? activeFocusUnitKeys ?? [], postVideoCheckItemIds) : undefined;
      const title = lesson?.lessonBrief.title ?? adhoc?.work.title ?? alignment.lessonContext?.title ?? COMPANION_SCENE_PRESETS[input.scenePreset].title;
      const session = controlPlane.registerSession({
        sessionKind, debugTrace: recordDebugTrace({
          kind: 'companion', sessionId: alignment.sessionId, systemPrompt: fullInstructions,
          allowedExposureScope: { exposedWorkIds, currentWorkId: source.workId, currentAtomId: source.atomId },
          latencyMs: Math.round(performance.now() - start),
        }),
        memoryBrief: unbound ? undefined : buildCrossLessonMemoryBrief({
          learnerId, subjectId, records: history.recentFor(learnerId, subjectId),
          effectiveApproaches: learnerModel.effectiveTeachingApproaches.map(({ value }) => value),
        }),
        subjectId, curriculumId: curriculumId ?? undefined, checkinId,
        ...source, sessionId: alignment.sessionId, learnerId, mode, genre: lesson?.genre, planId: delivery?.plan.planId,
        lessonBrief: lesson?.lessonBrief, dynamicInterventionNotes: notes,
        title, interactionPolicy: policy, briefSummary: lesson
          ? [...(lesson.lessonBrief.objectives ?? []), ...lesson.lessonBrief.focusConcepts].join(' · ')
          : alignment.lessonContext?.keyPointsSummary ?? title,
        allowedPracticeItems: materials?.allowedPracticeItems ?? new Map(), allowedAudioClips: materials?.allowedAudioClips ?? new Map(),
      });
      if (photoDataUrl) controlPlane.updateFrame(session.sessionId, { imageDataUrl: photoDataUrl });
      return {
        sessionKind, alignment, preparedQuestions, ...(transcript && { transcript: transcriptContext(transcript) }), ...source,
        instructions: fullInstructions, staticPrefix, dynamicSuffix, ...(languagePolicy && { languagePolicy }),
        interactionPolicy: policy, postVideoCheckItemIds,
        postWatchClipIds: materials?.postWatchClipIds ?? [],
        allowedClipIds: [...session.allowedAudioClips.keys()],
        allowedPracticeItemIds: [...session.allowedPracticeItems.keys()],
      };
    },
  };
}

async function sessionMaterials(
  graph: GraphProtocolClient, delivery: WeeklyDeliveryBundle | null, snapshot: LearnerSnapshot, exposure: ReturnType<typeof buildAntiSpoilerContext>,
  detail: GraphWorkDetail | null | undefined, focusIds: string[], checkIds: readonly string[],
) {
  const workId = detail?.work.workId;
  const unlockedAssessmentItemIds = delivery
    ? evaluateStageUnlocks({ delivery, snapshot, nowIso: new Date().toISOString() }).unlockedAssessmentItemIds : [];
  const allowedPracticeItems = new Map((delivery?.assessmentSet.items ?? []).filter(item =>
    isChoiceInteractionForm(item.interactionFormId) && Boolean(item.correctOptionIds?.length) && item.conflictFlag !== true && (
    checkIds.includes(item.itemId) ||
    (workId && item.workId === workId && (item.taskTier !== 'conditional' || unlockedAssessmentItemIds.includes(item.itemId))) ||
    (item.taskTier === 'reserve' && item.conceptIds.some(id => focusIds.includes(id)) &&
      (!item.workId || exposure.exposedWorks.has(item.workId) || item.workId === workId))))
    .map(item => [item.itemId, item]));
  const MAX_ALLOWED_CLIPS = 8;
  const allowedAudioClips: CompanionControlSession['allowedAudioClips'] = new Map();
  const postWatchClipIds: string[] = [];
  const focusSet = new Set(focusIds);
  const scheduledClipIds = new Set((delivery?.plan.slots ?? [])
    .filter(slot => slot.activityKind === 'review_clip')
    .map(slot => slot.atomId));
  const addClip = (source: GraphWorkDetail, atom: GraphWorkDetail['atoms'][number], isPostWatch = false) => {
    if (allowedAudioClips.size >= MAX_ALLOWED_CLIPS && !isPostWatch) return;
    if (!isGoldenClip(atom) || !atom.preparedMediaSlices?.[0]?.audioRelPath) return;
    if (!allowedAudioClips.has(atom.atomId)) allowedAudioClips.set(atom.atomId, { atom, workTitle: source.work.title });
    if (isPostWatch && !postWatchClipIds.includes(atom.atomId)) postWatchClipIds.push(atom.atomId);
  };
  if (detail && workId) {
    for (const atom of detail.atoms) addClip(detail, atom, true);
  }
  const otherWorkIds = [...exposure.exposedWorks].filter(id => id !== workId);
  const otherDetails = await Promise.all(otherWorkIds.map(id => graph.getWorkDetail(id)));
  const candidates: Array<{ source: GraphWorkDetail; atom: GraphWorkDetail['atoms'][number]; priority: number }> = [];
  for (const source of otherDetails) {
    if (!source) continue;
    for (const atom of source.atoms) {
      if (!isGoldenClip(atom) || !atom.preparedMediaSlices?.[0]?.audioRelPath) continue;
      if (source.atoms.some(a => a.atomType === 'chapter_reading')
        && !exposure.isAtomSafelyExposed(source.work.workId, atom.atomId, source.atoms)) continue;
      const isScheduled = scheduledClipIds.has(atom.atomId);
      const matchesFocus = focusSet.size > 0 && source.appearances.some(row => row.atomId === atom.atomId && focusSet.has(row.conceptId));
      if (!isScheduled && !matchesFocus) continue;
      candidates.push({ source, atom, priority: isScheduled ? 2 : 1 });
    }
  }
  candidates.sort((a, b) => b.priority - a.priority);
  for (const { source, atom } of candidates) {
    if (allowedAudioClips.size >= MAX_ALLOWED_CLIPS) break;
    addClip(source, atom, false);
  }
  return { allowedPracticeItems, allowedAudioClips, postWatchClipIds };
}

async function plannedGraphContext(
  graph: GraphProtocolClient, state: LearnerStateStore, learnerId: string,
  delivery: WeeklyDeliveryBundle | null, snapshot: LearnerSnapshot, exposure: ReturnType<typeof buildAntiSpoilerContext>,
  requested: Pick<AlignRequest, 'workId' | 'slotId' | 'atomId' | 'checkinId'>,
) {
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
  const [detail, series] = await Promise.all([graph.getWorkDetail(workId), graph.listSeries()]);
  const { exposedWorks, completedAtoms } = exposure;
  const completedWorks = new Set([
    ...exposedWorks,
    ...snapshot.atomProgress.filter(row => row.workId && (row.status === 'completed' || row.status === 'external_completed')).map(row => row.workId!),
  ]);
  const genre = series.find(row => row.seriesId === (detail?.work.seriesId ?? slot?.seriesId))?.genre;
  if (!detail && !brief) throw requestError('Work not found', 404);
  if (atomId && detail && !detail.atoms.some(atom => atom.atomId === atomId)) throw requestError('Atom not found in work', 404);
  const appearances = detail?.appearances ?? [];
  const allObservations = state.listObservations(learnerId);
  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
  const checkinStuck = requested.checkinId
    ? allObservations.filter(obs => obs.sessionId === requested.checkinId && obs.polarity !== 'positive_signal')
    : (genre === 'graded_reader' || genre === 'chapter_book')
      ? allObservations.filter(obs =>
          obs.channel === 'paper_homework'
          && obs.anchor?.unitOrBookId === workId
          && obs.polarity !== 'positive_signal'
          && Date.parse(obs.createdAt) >= cutoffMs)
      : [];
  const stuckIds = unique(checkinStuck.map(obs => obs.unitKey));
  const focusIds = unique([
    ...stuckIds,
    ...(brief?.conceptIds ?? slot?.focusConceptIds ?? unique(appearances
      .filter(row => !atomId || row.atomId === atomId).map(row => row.conceptId))),
  ]);
  const context = await Promise.all(focusIds.map(id => graph.getConceptNeighborhood(id)));
  const trapIds = new Set(brief?.trapIds);
  const traps = unique(context.flatMap(row => row?.traps
    .filter(trap => !trapIds.size || trapIds.has(trap.trapId)).map(trap => trap.description) ?? []));
  const previous = detail?.storyContinuations.find(edge => edge.toId === workId);
  const recap = brief?.storyContinuity;
  const previousId = recap?.prevWorkId ?? previous?.fromId;
  const previousExposed = previousId ? completedWorks.has(previousId) : false;
  const previousTitle = previousExposed
    ? (recap?.prevTitle ?? (previousId ? (await graph.getWorkDetail(previousId))?.work.title : undefined))
    : undefined;
  const storyContinuity = previousExposed || (!previousId && recap?.recapCue)
    ? [previousTitle ?? (previousExposed ? previousId : undefined), recap?.recapCue ?? previous?.note].filter(Boolean).join(' — ')
    : '';
  const hooks = (brief?.crossSeriesHooks ?? []).filter(hook => hook.conditionAtomIds?.length
    ? hook.conditionAtomIds.every(id => completedAtoms.has(id)) : exposedWorks.has(hook.workId))
    .slice(0, 3).map(hook => [hook.title, hook.teacherCue].filter(Boolean).join(' — '));
  const planId = delivery?.plan.planId;
  const interventions = planId ? await state.listStageInterventions(learnerId, { planId, status: 'active' }) : [];
  const stuckLabels = stuckIds.map(id => {
    const idx = focusIds.indexOf(id);
    const node = idx >= 0 ? context[idx] : undefined;
    return node?.concept.displayText ?? node?.concept.prototype ?? id;
  });
  const stuckNote = stuckLabels.length
    ? `本次纸书刚标记卡壳词（优先围绕这些词做拼读拆词/熟词类比/语境主动提取）：${stuckLabels.join('、')}`
    : undefined;
  const dynamicInterventionNotes = unique([
    ...(stuckNote ? [stuckNote] : []),
    ...(brief?.dynamicInterventionNotes ?? []),
    ...interventions
      .filter(row => row.targetAtomId ? row.targetAtomId === atomId : row.targetWorkId ? row.targetWorkId === workId : focusIds.includes(row.conceptId))
      .map(row => row.nextLessonNote).filter(isText),
  ]);
  const profile = detail?.work.discourseProfile;
  const discourseSummary = profile && (profile.kind === 'story' ? [profile.setting, profile.problem]
    : profile.kind === 'video_episode' ? [profile.coreEvent, profile.punchline, profile.scenes?.[0]]
    : profile.kind === 'nonfiction' ? [profile.topic, profile.mainIdea] : [profile.topic, profile.objectives?.[0]])
    .filter(Boolean).join(' — ').slice(0, 300);
  const hasTimedAsr = brief?.hasTimedAsr ?? (brief?.guideMode ? brief.guideMode === 'timed_asr' : appearances.some(row => {
    const { quote, startMs, endMs } = row.sourceAnchor;
    return (!atomId || atomId === row.atomId) && quote && startMs !== undefined && endMs !== undefined && endMs > startMs;
  }));
  const lessonBrief = {
    title: brief?.title ?? detail?.work.title, objectives: brief?.objectives,
    focusConcepts: focusIds.map((id, index) => context[index]?.concept.displayText ?? context[index]?.concept.prototype ?? id),
    traps, storyContinuity,
    discourseSummary, topologyNotes: brief?.topologyNotes?.slice(0, 3).map(row => row.note),
    postVideoCheckItemIds: brief?.postVideoCheckItemIds, crossSeriesHooks: hooks,
    guideMode: hasTimedAsr ? 'timed_asr' : 'page_or_chapter_manual',
  } satisfies AlignmentPromptOptions['lessonBrief'];
  return { workId, atomId, slotId: slot?.slotId, lessonBrief, genre, dynamicInterventionNotes, detail, focusIds };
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
  observations: CompanionObservationDraft[];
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
  const { observations = [] } = body;
  if (!Array.isArray(observations)) throw requestError('Invalid companion evidence');
  const learnerId = alignment.learnerBrief?.learnerId;
  const channel = 'companion_voice';
  const explicit = observations.map((item): CompanionObservationDraft => {
    const fields = asRecord(item);
    if (!fields || (fields.trapId !== undefined && !isText(fields.trapId))) throw requestError('Invalid companion observation');
    requireContract('quickLogObservationRequest', { ...fields, learnerId, sessionId, channel });
    return fields as CompanionObservationDraft;
  });
  return { observations: explicit, summary: {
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
