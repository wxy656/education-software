import type { LearningEvent, TutorProfile } from '@education-software/contracts';
import type { CourseCatalog } from '../src/course-catalog/catalog.js';
import type { LocalDataStore } from '../src/local-data/index.js';
import type { ModuleResult } from '../src/modules/index.js';
import type { PreparedPreSession, PreSessionCoordinator } from '../src/pre-session/index.js';

class PreSessionServiceError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = 'PreSessionServiceError';
  }
}

function resultValue<T>(result: ModuleResult<T>): T {
  if (result.ok) return result.value;
  const statusCode = result.error.code === 'not_found'
    ? 404
    : result.error.code === 'conflict'
      ? 409
      : result.error.code === 'cancelled'
        ? 499
        : result.error.code === 'invalid_input'
          ? 400
          : 503;
  throw new PreSessionServiceError(statusCode, result.error.message);
}

function lastEvent(events: LearningEvent[]) {
  return events.length > 0 ? events[events.length - 1] : undefined;
}

function answeredWarmupIds(events: LearningEvent[]) {
  return new Set(events.flatMap((event) => {
    if (
      event.kind !== 'learner.response' ||
      event.payload?.phase !== 'pre_session' ||
      event.payload?.resultStatus !== 'ungraded' ||
      typeof event.payload?.assessmentId !== 'string'
    ) return [];
    return [event.payload.assessmentId];
  }));
}

type Preparation = { prepared: PreparedPreSession; started: boolean };

function publicState(entry: Preparation, events: LearningEvent[]) {
  const answered = answeredWarmupIds(events);
  return {
    sessionId: entry.prepared.plan.sessionId,
    courseId: entry.prepared.plan.courseId,
    lessonId: entry.prepared.plan.lessonId,
    status: entry.started ? 'playing' : 'ready',
    preparationMode: entry.prepared.preparationMode,
    overview: entry.prepared.overview,
    warmup: {
      visible: entry.prepared.warmup.visible,
      allowSkip: true,
      maximumQuestions: entry.prepared.warmup.maximumQuestions,
      items: entry.prepared.warmup.items.map(({ assessmentId, conceptId, prompt }) => ({
        assessmentId,
        conceptId,
        prompt,
        answered: answered.has(assessmentId),
      })),
    },
  };
}

export function createPreSessionService({
  store,
  coordinator,
  courseCatalog,
  tutorProfile,
  plannerPolicyVersion = 'deterministic-v1',
}: {
  store: LocalDataStore;
  coordinator: PreSessionCoordinator;
  courseCatalog: Pick<CourseCatalog, 'listCourses' | 'loadCourse'>;
  tutorProfile: TutorProfile;
  plannerPolicyVersion?: string;
}) {
  const sessions = new Map<string, Preparation>();

  function entryFor(sessionId: string) {
    const entry = sessions.get(sessionId);
    if (!entry) throw new PreSessionServiceError(404, '没有找到本次课前准备');
    return entry;
  }

  return {
    async prepare(courseId: unknown, { signal }: { signal?: AbortSignal } = {}) {
      if (typeof courseId !== 'string' || !courseId) {
        throw new PreSessionServiceError(400, '课程标识不可为空');
      }
      const catalogEntry = courseCatalog.listCourses().find((item) => item.courseId === courseId);
      if (!catalogEntry) throw new PreSessionServiceError(404, '课程不存在');
      const coursePackage = courseCatalog.loadCourse(courseId);
      const lesson = coursePackage.lessons.find(
        ({ lessonId }) => lessonId === catalogEntry.lessonId,
      );
      if (!lesson) throw new PreSessionServiceError(404, '课程没有可用课次');
      const learnerModel = store.readLearner();
      if (!learnerModel) throw new PreSessionServiceError(503, '本地学习者尚未初始化');

      store.saveCoursePackage(coursePackage);
      store.saveTutorProfile(tutorProfile);
      const prepared = resultValue(await coordinator.prepare({
        coursePackage,
        lessonId: lesson.lessonId,
        learnerModel,
        tutorProfile,
        plannerPolicyVersion,
      }, { signal }));
      store.saveSession({
        plan: prepared.plan,
        runtimeState: prepared.runtimeState,
        playbackPositionMs: 0,
      });
      for (const event of prepared.initialEvents) store.appendLearningEvent(event);
      const entry = { prepared, started: false };
      sessions.set(prepared.plan.sessionId, entry);
      return publicState(entry, prepared.initialEvents);
    },

    respond({ sessionId, assessmentId, response }: { sessionId?: unknown; assessmentId?: unknown; response?: unknown }) {
      if (
        typeof sessionId !== 'string' ||
        typeof assessmentId !== 'string' ||
        typeof response !== 'string'
      ) {
        throw new PreSessionServiceError(400, '热身回答格式无效');
      }
      const entry = entryFor(sessionId);
      if (entry.started) throw new PreSessionServiceError(409, '视频开始后不能补交课前热身');
      const events = store.listLearningEvents(sessionId);
      if (answeredWarmupIds(events).has(assessmentId)) {
        return { recorded: false, ...publicState(entry, events) };
      }
      const parent = lastEvent(events);
      const event = resultValue(coordinator.createWarmupResponseEvent({
        prepared: entry.prepared,
        assessmentId,
        response,
        sequence: (parent?.sequence ?? -1) + 1,
        ...(parent ? { parentEventId: parent.eventId } : {}),
      }));
      store.appendLearningEvent(event);
      return {
        recorded: true,
        ...publicState(entry, [...events, event]),
      };
    },

    start({ sessionId }: { sessionId?: unknown }) {
      if (typeof sessionId !== 'string' || !sessionId) {
        throw new PreSessionServiceError(400, 'Session 标识不可为空');
      }
      const entry = entryFor(sessionId);
      let events = store.listLearningEvents(sessionId);
      if (entry.started) return { started: false, ...publicState(entry, events) };

      const answered = answeredWarmupIds(events);
      const skippedAssessmentIds = entry.prepared.warmup.items
        .map(({ assessmentId }) => assessmentId)
        .filter((assessmentId) => !answered.has(assessmentId));
      if (skippedAssessmentIds.length > 0) {
        const parent = lastEvent(events);
        const skipped = resultValue(coordinator.createWarmupSkipEvent({
          prepared: entry.prepared,
          assessmentIds: skippedAssessmentIds,
          sequence: (parent?.sequence ?? -1) + 1,
          ...(parent ? { parentEventId: parent.eventId } : {}),
        }));
        store.appendLearningEvent(skipped);
        events = [...events, skipped];
      }

      const parent = lastEvent(events);
      const started = resultValue(coordinator.createStartVideoEvent({
        prepared: entry.prepared,
        sequence: (parent?.sequence ?? -1) + 1,
        answeredAssessmentIds: [...answered],
        skippedAssessmentIds,
        ...(parent ? { parentEventId: parent.eventId } : {}),
      }));
      store.appendLearningEvent(started);
      const activePlan = structuredClone(entry.prepared.plan);
      activePlan.status = 'active';
      store.saveSession({
        plan: activePlan,
        runtimeState: {
          sessionId,
          phase: 'playing',
          sequence: started.sequence + 1,
        },
        playbackPositionMs: 0,
      });
      entry.started = true;
      return {
        started: true,
        ...publicState(entry, [...events, started]),
      };
    },
  };
}

export { PreSessionServiceError };
