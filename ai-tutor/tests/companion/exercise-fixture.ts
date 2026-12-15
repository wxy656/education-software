import type { ExerciseSet, LessonNode } from '@education-software/contracts';

const unit = { workId: 'pu1_u7', seriesId: 'pu1', unitId: 'u7', unitTitle: 'Unit 7', conceptIds: ['cat'] };
const sectionGroupId = 'p82';
export const lessons: LessonNode[] = (['main_lecture', 'ab_walkthrough'] as const).map((lessonRole, order) => {
  const lessonId = 'pu1_u7:aj_' + (42 + order);
  return { ...unit, lessonRole, order, lessonId, primaryAtomId: lessonId, sectionGroupId, practiceSetId: 'practice',
    title: order ? '43--p82 AB.mp4' : '42--p82.mp4' };
});
export const paper: ExerciseSet = {
  ...unit, subjectId: 'english', setKind: 'unit_paper', setId: 'test7', title: 'Unit test', printableAssetId: 'pdf',
  itemCount: 4, skillDimensionIds: ['decoding_reading'], modalityCounts: { listening: 1, asr_speech: 1, ai_oral_retell: 1, structured_writing: 1 },
  sections: [{ sectionNo: '1', title: 'Animals', items: (['listening', 'asr_speech', 'ai_oral_retell', 'structured_writing'] as const)
    .map((modality, order) => ({
      itemKey: String(order + 1), itemId: 'q' + order, atomId: 'test' + order, sectionNo: '1', itemNo: String(order + 1),
      order, modality, interactionFormId: 'quiz', prompt: 'Cat', answerKey: 'cat', sourceAnchor: { assetId: 'pdf' },
      conceptIds: ['cat'], skillDimensionIds: ['decoding_reading'],
      ...(order === 0 && { audioAssetId: 'audio', imageRelPath: 'cat.png' }),
      ...(order === 1 && { expectedSpeechTexts: ["It's a cat"], wordCards: ["It's", 'a', 'cat'] }),
      ...(order === 2 && { oralRubric: { targetKeywords: ['cat', 'fish'], targetPatterns: [], referencePoints: ['eats fish'] } }),
    })) }],
};
export const practice: ExerciseSet = { ...paper, setId: 'practice', setKind: 'lesson_practice', sectionGroupId,
  itemCount: 1, modalityCounts: { listening: 1 }, sections: [{ ...paper.sections[0], items: [paper.sections[0].items[0]] }] };
