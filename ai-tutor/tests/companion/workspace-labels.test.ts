import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { DEFAULT_ENGLISH_TAXONOMIES } from '@education-software/knowledge-graph';

const labels = await import(pathToFileURL(path.resolve('mvp/public/workspace-labels.js')).href);

test('workspace curriculum, learning labels and policies use family-friendly names', () => {
  assert.equal(labels.formatCurriculum('power_up_l1'), 'Power Up 1 级');
  assert.equal(labels.formatUnit('pu1_u0'), 'Unit 0 · Hello');
  assert.equal(labels.formatUnit('pu1_u7'), "Unit 7 · Let's play!");
  assert.equal(labels.formatUnit('pu1_u8'), 'Unit 8 · At home');
  assert.equal(labels.formatUnit('pu1_prea1'), 'Pre A1 Starters · 综合练习');
  assert.equal(labels.formatTrack('peppa_video'), '动画精听');
  assert.equal(labels.formatActivity('watch_lesson'), '看视频课');
  assert.equal(labels.formatTier('tier1_productive'), '核心必会');
  assert.equal(labels.formatUnitType('chunk'), '常用词块');
  assert.equal(labels.formatSkill('listening'), labels.formatSkill('listening_comprehension'));
  assert.equal(labels.formatMastery('review_due'), '该复习了');
  assert.equal(labels.formatChannel('paper_homework'), '纸笔练习');
  assert.equal(labels.formatPolarity('confirmed_gap'), '需要巩固');
  assert.equal(labels.formatQuestionMode('text_default'), '句型选词');
  assert.equal(labels.formatInteractionType('oral_qa'), '亲子口语对话');
  assert.equal(labels.formatInteractionType('new_type'), '纸笔/口语任务');
  assert.equal(labels.formatLanguagePolicy({ policyId: 'english-early-native.v1' }),
    '英语启蒙外教（英音 · 卡壳时简短中文点拨）');
  assert.equal(labels.formatWeekHeading({ weekLabel: '2026-W50', curriculumId: 'power_up_l1' }),
    '2026 年第 50 周 · Power Up 1 级');
  assert.equal(labels.formatCardTitle({ title: "Let's play! · pp. 82–85" }), "Let's play! · 第 82–85 页");
  assert.equal(labels.formatPhrase({ displayText: 'play tennis', meaningBrief: '打网球' }), 'play tennis · 打网球');
});

test('workspace anchors describe the material and location without exposing its path', () => {
  assert.equal(labels.formatAnchorHuman({
    localRelPath: 'power up/Power Up 1级/PU1 U7/PU1 - U7 - Unit Test.docx', pdfPage: 3,
  }), 'Power Up 1 · U7 单元测试 · 第 3 页');
  assert.equal(labels.formatAnchorHuman({
    localRelPath: '英语动画/小猪佩奇/第01季/S01E09 - Glasses.mp4', startMs: 72000, endMs: 80000,
  }), '小猪佩奇 S01E09 · 01:12–01:20');
  assert.equal(labels.formatAnchorHuman({ localRelPath: 'RAZ-F级别/绘本/F25-Hide and Seek with Zog.pdf' }), 'RAZ-F 第 25 本');
  assert.equal(labels.formatAnchorHuman({ localRelPath: '1.Fly Guy/01.Hi, Fly Guy!.pdf' }), 'Fly Guy · Hi, Fly Guy!');
  assert.equal(labels.formatAnchorHuman({ assetId: 'asset_77f2', printedPage: '12' }), '学习资料 · 第 12 页');
});

test('unsupported values and score formulas stay out of workspace display text', () => {
  const rationale = '得分 25.2（主线 8.4×3，复习 0×2）';
  const id = 'pu1_u7:lesson:1';
  const focusUnits = [{ unitKey: 'en.chunk.play_tennis', displayText: 'play tennis' }];
  const output = [
    labels.formatScheduleReason({ trackId: 'backbone_pu1', rationale, focusUnits }),
    labels.formatCardTitle({ title: id, cardId: id, activityType: 'watch_lesson' }),
    labels.formatContent('待复习 trap.u7.tennis'),
    labels.formatContent('/data/private/worksheet.pdf'),
    labels.formatLanguagePolicy('future-policy.v9'),
    labels.formatUnit('subject_legacy:4'),
    labels.formatTrack('new_track'),
    labels.formatPhrase({ displayText: 'en.vocab.swim' }),
  ].join('\n');
  assert.match(output, /play tennis/);
  assert.doesNotMatch(output,
    /en\.(?:chunk|vocab)\.|pu1_u7|backbone_pu1|watch_lesson|trap\.u7|\/data\/|得分|8\.4×3|future-policy|subject_legacy|new_track/);
});

test('workspace labels cover v6 series, concept subtypes, skills and controlled themes', () => {
  const series = {
    'series:pu1': '主线视频课', 'series:peppa_s1': '佩奇动画 S1', 'series:peppa_s2': '佩奇动画 S2',
    'series:raz_f': 'RAZ-F 分级读本', 'series:flyguy': 'Fly Guy 章节书',
  };
  for (const [id, title] of Object.entries(series)) {
    assert.equal(labels.formatTrack(id), title);
    const reason = labels.formatScheduleReason({ trackId: id });
    assert.notEqual(reason, labels.formatScheduleReason({}));
    assert.ok(!reason.includes(id));
  }
  for (const [id, title] of Object.entries({
    lexeme: '核心词汇', grammar: '句型语法', pragmatics: '交际语用', sight_word: '视觉高频词',
    chunk: '常用词块', phonics: '自然拼读', word: '词汇', grammar_pattern: '句型语法',
  })) assert.equal(labels.formatUnitType(id), title);
  for (const [id, title] of Object.entries({
    listening_comprehension: '听懂', decoding_reading: '认读拼读', oral_expression: '口头表达', written_spelling: '书面拼写',
    listening: '听懂', decoding: '认读拼读', oral_production: '会说', written_accuracy: '正确书写', reading_fluency: '流畅朗读',
  })) assert.equal(labels.formatSkill(id), title);
  assert.equal(labels.formatTopic('school_classroom'), '学校课堂');
  assert.equal(labels.formatTopic('home_rooms'), '家居与房间');
  assert.equal(labels.formatTopic('At home'), '家居与方位');
  for (const { id } of DEFAULT_ENGLISH_TAXONOMIES.themes) assert.match(labels.formatTopic(id), /\p{Script=Han}/u, id);
});

test('colon-style engineering IDs stay out of workspace display text', () => {
  for (const id of ['en:lexeme:tennis', 'en:chunk:play_tennis', 'en:grammar:can', 'en:pragmatics:can_permission',
    'en:phonics:sh', 'en:sight_word:the', 'series:pu1', 'custom:新词', 'trap:u7.tennis', 'trap.u7.tennis', 'week-aj:slot:1', 'slotId']) {
    assert.equal(labels.formatContent(`需要复习 ${id}`, '待复习'), '待复习', id);
    assert.equal(labels.formatPhrase({ displayText: id }), '', id);
  }
});

test('stage focus and activity instructions reflect the task', () => {
  assert.equal(labels.formatStageFocus('regular'), '常规推进');
  assert.equal(labels.formatStageFocus('unit_assessment_sprint'), '单元验收冲刺');
  assert.equal(labels.formatStageFocus('remediation_focus'), '薄弱专项补救');
  assert.equal(labels.formatStageFocus('unknown'), '常规推进');
  assert.match(labels.formatScheduleReason({ activityKind: 'review_clip' }), /黄金听力片段/);
  assert.match(labels.formatScheduleReason({ activityKind: 'quiz' }), /理解小测/);
  assert.match(labels.formatScheduleReason({ activityKind: 'offline_task' }), /纸笔或口语/);
});
