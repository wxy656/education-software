import { compileJsonSchema, PhotoGradeDraftSchema, type ErrorKind, type ExerciseSet, type ExerciseSetItemOutcome,
  type PhotoGradeDraft } from '@education-software/contracts';
import type { LearnerStateStore } from '../src/local-data/index.js';
import { requestError } from './knowledge-api.js';
import { exerciseJson, type ChatModel } from './exercise-model.js';

const validDraft = compileJsonSchema<PhotoGradeDraft>(PhotoGradeDraftSchema);
type VisionOptions = { model?: ChatModel; analyzeWithVision?: (set: ExerciseSet, photos: string[]) => Promise<PhotoGradeDraft> };

export async function analyzePaperPhotos(set: ExerciseSet, { photos }: { photos: string[] },
  { analyzeWithVision, model }: VisionOptions = {}): Promise<PhotoGradeDraft> {
  if (!Array.isArray(photos) || !photos.length || photos.length > 12 || photos.some(url =>
    typeof url !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(url)
    || url.slice(url.indexOf(',') + 1).length % 4 !== 0)) throw requestError('Expected 1–12 base64 image pages');
  const key = set.sections.flatMap(s => s.items.map(({ itemKey, prompt, answerKey, acceptedAnswers, options, correctOptionIds }) =>
    ({ itemKey, prompt, answerKey, acceptedAnswers, options, correctOptionIds })));
  const base = { setId: set.setId, analyzedAt: new Date().toISOString(), photoRefs: [] };
  if (!analyzeWithVision && !model) return { ...base,
    summaryZh: '未配置视觉批改模型，请直接勾选卷内错题后确认入库',
    items: key.map(({ itemKey, answerKey, acceptedAnswers, correctOptionIds }) => ({ itemKey, status: 'correct',
      expectedAnswer: answerKey ?? acceptedAnswers?.[0] ?? correctOptionIds?.join(', ') })) };
  const draft = analyzeWithVision ? await analyzeWithVision(set, photos) : await exerciseJson(model!,
    '按题号合并各页并批改，未看到作答标 unanswered。仅返回符合 schema 的 JSON。' +
    JSON.stringify({ ...base, key, schema: PhotoGradeDraftSchema }), photos);
  const keys = new Set(key.map(i => i.itemKey));
  if (!validDraft(draft) || draft.setId !== set.setId ||
    draft.items.length !== keys.size || draft.items.some(i => !keys.delete(i.itemKey))) throw requestError('Invalid photo grade draft', 502);
  return draft;
}

export function confirmPaperPhotoGrade(state: LearnerStateStore, learnerId: string, set: ExerciseSet, input: {
  items: Array<{ itemKey: string; status: 'correct' | 'wrong' | 'unanswered'; detectedAnswer?: string;
    errorKind?: ErrorKind; errorReasonZh?: string }>; photoRefs?: string[]; submittedAt?: string;
}) {
  const submittedAt = input.submittedAt ?? new Date().toISOString();
  const index = new Map(set.sections.flatMap(s => s.items.map(i => [i.itemKey, i] as const)));
  const outcomes: ExerciseSetItemOutcome[] = [];
  for (const { itemKey, status, detectedAnswer, errorKind, errorReasonZh } of input.items) {
    const item = index.get(itemKey);
    if (!item) throw requestError('Unknown or duplicate itemKey');
    index.delete(itemKey);
    if (status === 'unanswered') continue;
    outcomes.push({ itemKey, itemId: item.itemId, atomId: item.atomId, conceptIds: item.conceptIds,
      skillDimension: item.skillDimensionIds[0] ?? 'general', submittedAt, isCorrect: status === 'correct',
      learnerResponse: detectedAnswer, errorKind, aiFeedback: errorReasonZh, source: 'offline_photo_graded' });
  }
  const attempt = state.recordExerciseSetAttempt({ learnerId, set, mode: 'photo_grade', markCompleted: true,
    photoRefs: input.photoRefs, updatedAt: submittedAt, outcomes });
  const correctCount = outcomes.filter(o => o.isCorrect).length;
  return { attempt, correctCount, wrongCount: outcomes.length - correctCount };
}
