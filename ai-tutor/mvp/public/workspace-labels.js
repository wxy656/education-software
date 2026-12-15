const label = (labels, fallback) => value => Object.hasOwn(labels, value) ? labels[value] : fallback;

export const formatCurriculum = label({ power_up_l1: 'Power Up 1 级' }, '家庭学习');
const unitTitles = [
  'Hello', 'Our new school', 'All about us', 'Fun on the farm', 'Food with friends',
  'Happy birthday!', 'A day out', "Let's play!", 'At home', 'Happy holidays',
];
const unitNumber = id => /^pu1_u([0-9])$/i.exec(id)?.[1];

export function formatUnit(id) {
  if (id === 'pu1_prea1') return 'Pre A1 Starters · 综合练习';
  const number = unitNumber(id);
  return number === undefined ? '课程单元' : `Unit ${number} · ${unitTitles[number]}`;
}

export const formatTrack = label({
  backbone_pu1: '主线视频课', peppa_video: '动画精听', raz_reading: 'RAZ 分级阅读',
  flyguy_chapter: 'Fly Guy 章节书', practice: '互动练习',
  'series:pu1': '主线视频课', 'series:peppa_s1': '佩奇动画 S1', 'series:peppa_s2': '佩奇动画 S2',
  'series:raz_f': 'RAZ-F 分级读本', 'series:flyguy': 'Fly Guy 章节书',
}, '学习素材');
export const formatActivity = label({
  watch_lesson: '看视频课', listening_drill: '动画精听', reading_session: '绘本伴读',
  planned_practice: '互动练习', unit_assessment: '单元测试',
}, '学习任务');
export const formatTier = label({
  tier1_productive: '核心必会', tier2_receptive: '听读拓展', tier3_exposure: '泛听接触',
}, '学习内容');
export const formatUnitType = label({
  word: '词汇', chunk: '常用词块', grammar_pattern: '句型语法', phonics: '自然拼读',
  material_extract: '原版拓展表达', book_progress: '阅读书目', concept: '知识点',
  lexeme: '核心词汇', grammar: '句型语法', pragmatics: '交际语用', sight_word: '视觉高频词',
}, '知识点');
export const formatSkill = label({
  listening_comprehension: '听懂', listening: '听懂', oral_production: '会说',
  decoding: '认读拼读', written_accuracy: '正确书写', reading_fluency: '流畅朗读', general: '综合',
  decoding_reading: '认读拼读', oral_expression: '口头表达', written_spelling: '书面拼写',
}, '综合');
export const formatMastery = label({
  mastered: '已掌握', learning: '学习中', unstable: '需巩固', review_due: '该复习了',
}, '待测评');
export const formatChannel = label({
  companion_voice: '伴学对话', paper_homework: '纸笔练习', external_app_log: '阅读打卡', practice_app: '互动练习',
}, '学习记录');
export const formatPolarity = label({
  positive_signal: '表现顺畅', hesitation_or_hint: '需要提示', confirmed_gap: '需要巩固',
}, '学习观察');
export const formatQuestionMode = label({
  text_default: '句型选词', scene_context_choice: '动画情景听选', audio_to_image_choice: '听音选图',
  phonics_listening_choice: '自然拼读听辨', image_to_word_sentence: '看图选词句',
}, '句型选词');
export const formatInteractionType = label({
  picture_write_words: '看图写词', listen_match_or_tick: '听音连线/勾选', oral_qa: '亲子口语对话',
  read_and_write: '读写练习', sentence_completion: '补全句子',
}, '纸笔/口语任务');

const internalText = /(?:\b(?:en|trap|asset|workspace)\.[\w.:-]+|\b(?:en:(?:lexeme|chunk|grammar|pragmatics|phonics|sight_word)|series|custom|trap|work|atom|asset|slot):\S|\bslotId\b|\b(?:pu\d+_(?:u\d+|prea1)|asset_[\w-]+|backbone_pu\d+|peppa_video|raz_reading|flyguy_chapter|watch_lesson|tier[123]_(?:productive|receptive|exposure)|text_default|power_up_l\d+|english-early-native(?:\.v\d+)?|card_[\w-]+)(?:\b|:)|(?:^|\s)(?:\/data\/|power up\/)|得分\s*\d+.*×)/i;

export function formatContent(value, fallback = '') {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && !internalText.test(text) ? text.replace(/([a-z])[’']\s*(t|s|m|d|re|ve|ll)\b/gi, "$1'$2") : fallback;
}

export function formatPhrase(unit) {
  const text = formatContent(unit?.displayText);
  return text ? [text, formatContent(unit.meaningBrief)].filter(Boolean).join(' · ') : '';
}

const topicLabel = label({
  "Let's play!": '运动与爱好', 'Let’s play!': '运动与爱好', 'At home': '家居与方位',
  school_classroom: '学校课堂', family_friends: '家人与朋友', farm_animals: '农场动物',
  food_drinks: '美食饮品', birthday_celebrations: '生日与庆祝', outings_transport: '出游与交通',
  sports_hobbies: '运动与爱好', home_rooms: '家居与房间', holidays_weather: '假期与天气',
  nature_seasons: '自然与四季', pets_animals: '宠物与动物', body_health: '身体与健康',
  daily_routines: '日常作息', feelings_manners: '情绪与礼貌', clothes_shopping: '服饰与购物',
  community_jobs: '社区与职业', toys_games: '玩具与游戏', numbers_time: '数字与时间',
  colors_shapes: '颜色与形状', adventure_fantasy: '冒险与奇幻', helping_sharing: '互助与分享',
  science_discovery: '科学探索', music_art: '音乐与艺术', bedtime_sleep: '睡前与睡眠',
  cooking_baking: '烹饪与烘焙', parks_playgrounds: '公园与游乐场', bugs_creatures: '昆虫与小生物',
  problem_solving: '解决问题', story_humor: '幽默故事', space_exploration: '太空探索',
});
export const formatTopic = topic => topicLabel(topic) ?? formatContent(topic);

export const formatStageFocus = label({
  regular: '常规推进', unit_assessment_sprint: '单元验收冲刺', remediation_focus: '薄弱专项补救',
}, '常规推进');

export function formatCoverage({ verified, scheduledForCheck, taught }) {
  return `单元覆盖：已过关 ${verified} · 已排验证 ${scheduledForCheck} · 待验证 ${taught}`;
}

export function formatScheduleReason(item) {
  if (item.activityKind === 'review_clip') return '重听熟知动画里的黄金听力片段，练连读和关键信息辨听。';
  if (item.activityKind === 'quiz') return '读完读本后完成理解小测，巩固故事和词句。';
  if (item.activityKind === 'offline_task') return '跟着纸笔或口语任务练习，把学到的表达说出来、写出来。';
  if (item.activityKind === 'practice' && item.asset?.mediaKind !== 'video') return '做几道配套巩固题，检验本课重点掌握情况。';
  const reason = label({
    backbone_pu1: '跟着本周课本的顺序学习。',
    peppa_video: '在动画情景里再听一遍学过的表达。',
    raz_reading: '在分级绘本里认读词句，边读边理解故事。',
    flyguy_chapter: '跟着章节故事继续读，把熟悉的表达连起来。',
    practice: '用几道小练习回顾本周所学。',
    'series:pu1': '跟着本周课本的顺序学习。',
    'series:peppa_s1': '在佩奇动画 S1 的情景里再听一遍学过的表达。',
    'series:peppa_s2': '在佩奇动画 S2 的情景里再听一遍学过的表达。',
    'series:raz_f': '在 RAZ-F 分级读本里认读词句，边读边理解故事。',
    'series:flyguy': '跟着 Fly Guy 的章节故事继续读，把熟悉的表达连起来。',
  }, '安排在本周一起学习。')(item.trackId);
  const terms = (item.focusUnits ?? []).map(unit => formatContent(unit.displayText))
    .filter(text => text && text.length <= 36).slice(0, 2);
  return terms.length ? `${reason}留意 ${terms.join('、')}。` : reason;
}

export function formatOffset(ms) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
}

export function formatAnchorHuman(anchor = {}) {
  const { localRelPath = '', unitOrBookId, startMs, endMs, printedPage, pdfPage } = anchor;
  const file = localRelPath.split(/[\\/]/).pop().replace(/\.[a-z\d]+$/i, '');
  const episode = /s\d+e\d+/i.exec(file)?.[0];
  const raz = /\braz[-_\s]*([a-z])(?=[^a-z]|$)/i.exec(localRelPath)?.[1]
    ?? /\braz[_-]([a-z])\d+/i.exec(unitOrBookId)?.[1];
  const book = /\b[a-z](\d+)/i.exec(file)?.[1] ?? /raz[_-][a-z](\d+)/i.exec(unitOrBookId)?.[1];
  const unit = unitNumber(unitOrBookId) ?? /\bu(?:nit\s*)?\s*(\d+)\b/i.exec(localRelPath)?.[1];
  const page = printedPage || pdfPage;
  const location = startMs !== undefined
    ? [startMs, endMs].filter(ms => ms !== undefined).map(formatOffset).join('–')
    : /^\d+(?:\s*[–-]\s*\d+)?$/.test(page) ? `第 ${page} 页` : '';
  let title = '学习资料';
  if (episode) title = `小猪佩奇 ${episode.toUpperCase()}`;
  else if (raz && book) title = `RAZ-${raz.toUpperCase()} 第 ${Number(book)} 本`;
  else if (/fly\s*guy/i.test(localRelPath)) {
    const story = formatContent(file.replace(/^\d+[.\s_-]+/, ''));
    title = story ? `Fly Guy · ${story}` : 'Fly Guy 章节书';
  } else if (unit !== undefined && /power\s*up|^pu1_u/i.test(`${localRelPath} ${unitOrBookId ?? ''}`.trim())) {
    const kind = /unit test|测试|\bUT\b/i.test(localRelPath) ? ' 单元测试'
      : /指引单/.test(file) ? ' 学习指引' : /练习|作业/.test(localRelPath) ? ' 练习纸' : '';
    title = `Power Up 1 · U${unit}${kind}`;
  } else if (/\.(mp4|webm|mov|m4v)$/i.test(localRelPath)) title = '视频课片段';
  else if (/\.(pdf|docx)$/i.test(localRelPath)) title = '学习讲义';
  return [title, location].filter(Boolean).join(' · ');
}

export function formatLanguagePolicy(policy) {
  const id = typeof policy === 'string' ? policy : policy?.policyId;
  return id === 'english-early-native.v1'
    ? '英语启蒙外教（英音 · 卡壳时简短中文点拨）'
    : '跟随老师的语言设置';
}

export function formatWeekHeading(plan) {
  const match = /^(\d{4})-W(\d{1,2})$/i.exec(plan?.weekLabel);
  return match ? `${match[1]} 年第 ${Number(match[2])} 周 · ${formatCurriculum(plan.curriculumId)}` : '本周学习';
}

export function formatCardTitle(card) {
  const title = card.title === card.cardId ? '' : formatContent(card.title);
  return title ? title.replace(/\bpp?\.\s*(\d+(?:\s*[-–]\s*\d+)?)/gi, '第 $1 页')
    : formatActivity(card.activityType);
}

export const formatPracticeTitle = ({ title, bankId }) => formatContent(title === bankId ? '' : title, '本周互动练习');

export function formatUnitBadge(overview) {
  const { curriculumId, plan, focusUnits = [] } = overview ?? {};
  if (!curriculumId) return '';
  const focus = new Set(plan?.activeKnowledgeWindow?.tier1FocusKeys);
  const unitIds = focusUnits.filter(unit => focus.has(unit.unitKey)).map(unit => unit.unitId);
  const numbers = [...new Set((unitIds.length ? unitIds : overview.unitIds ?? []).map(unitNumber))]
    .filter(number => number !== undefined).sort();
  if (curriculumId !== 'power_up_l1' || !numbers.length) return formatCurriculum(curriculumId);
  const range = numbers.every((number, index) => Number(number) === Number(numbers[0]) + index)
    ? [numbers[0], ...numbers.slice(-1).filter(number => number !== numbers[0])].join('–') : numbers.join('、');
  return `Power Up 1 · 第 ${range} 单元`;
}

export function formatObservationNote(note) {
  return formatContent(note?.replace(/^Completed\s+/i, '完成了 '));
}
