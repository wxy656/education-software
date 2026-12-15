import assert from 'node:assert/strict';
import test from 'node:test';
import { validateContract } from '@education-software/contracts';
import { evaluateAiOralRetell, evaluateAsrSpeech } from '../../mvp/speech-eval-service.js';
import { analyzePaperPhotos, confirmPaperPhotoGrade } from '../../mvp/paper-grading-service.js';
import { LearnerStateStore } from '../../src/local-data/index.js';
import { paper } from './exercise-fixture.js';

const [listen, speech, oral] = paper.sections[0].items;
test('speech matches normalized alternatives in order, with injected transcription', async () => {
  const result = await evaluateAsrSpeech({ ...speech, expectedSpeechTexts: [...speech.expectedSpeechTexts!,
    'let us do not it is i am is not are not cannot i would there is what is'] }, { audioBase64: 'YWJj' },
    { transcribe: async audio => {
      assert.equal(audio.toString(), 'abc');
      return "Let’s, don't! IT'S  I'm isn't aren't can't I'd there's what's?";
    } });
  assert.deepEqual(result.diffTokens, []);
  assert.equal(result.passed, true);
  assert.equal((await evaluateAsrSpeech(speech, { transcript: 'a cat it is' })).passed, false);
});

test('oral rubric rewards coverage and reports missing points', async () => {
  assert.ok((await evaluateAiOralRetell(oral, { transcript: 'The cat eats fish.' })).passed);
  const result = await evaluateAiOralRetell(oral, { transcript: 'cat' });
  assert.equal(result.passed, false);
  assert.deepEqual(result.missingPoints, ['eats fish']);
});

test('multi-page draft and confirmed answers merge with listening and deduplicate evidence', async t => {
  const state = LearnerStateStore.open(':memory:');
  t.after(() => state.close());
  const learnerId = 'child', submittedAt = new Date().toISOString();
  const photos = ['data:image/png;base64,YWJj', 'data:image/jpeg;base64,YWJj'];
  for (const invalid of [[], ['data:text/plain;base64,YWJj'], Array(13).fill(photos[0])])
    await assert.rejects(analyzePaperPhotos(paper, { photos: invalid }));
  const draft = await analyzePaperPhotos(paper, { photos });
  assert.equal(draft.items.length, 4);
  assert.deepEqual(await analyzePaperPhotos(paper, { photos }, { analyzeWithVision: async () => draft }), draft);
  await assert.rejects(analyzePaperPhotos(paper, { photos }, { analyzeWithVision: async () => ({ ...draft, setId: 'other' }) }));
  state.recordExerciseSetAttempt({ learnerId, set: paper, mode: 'online', outcomes: [{
    itemKey: listen.itemKey, itemId: listen.itemId, submittedAt, isCorrect: true, source: 'online_listening',
    conceptIds: listen.conceptIds, skillDimension: listen.skillDimensionIds[0],
  }] });
  const confirm = () => confirmPaperPhotoGrade(state, learnerId, paper, { submittedAt,
    items: [{ itemKey: '1', status: 'unanswered' }, { itemKey: '4', status: 'wrong' }] });
  confirm();
  const { attempt } = confirm();
  assert.ok(validateContract('exerciseSetAttempt', attempt).ok);
  assert.equal(attempt.answeredItems, 2);
  assert.equal(attempt.accuracy, 0.5);
  assert.equal(attempt.itemOutcomes['1'].source, 'online_listening');
  assert.equal(state.listMisconceptions(learnerId)[0].occurrenceCount, 1);
  assert.equal(state.quizSummary(learnerId, 'pu1', submittedAt).independentAccuracy, 0.5);
});
