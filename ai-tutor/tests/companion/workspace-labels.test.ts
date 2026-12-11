import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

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
