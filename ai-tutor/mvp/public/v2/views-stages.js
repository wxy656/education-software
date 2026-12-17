import { state as s, persist } from './state.js'
import { api } from './api.js'
import { esc, btn, fmtTime, toast, fmtPct, zoomableImg } from './dom.js'
import { question, scorable } from './questions.js'

export async function loadLesson(id) {
  const data = await api.lesson(id)
  return loadStage(data.work.workId,{ ...data, mediaItems:data.mediaItem ? [data.mediaItem] : [], quizItems:[] })
}

export async function loadStage(id,detail) {
  const data = detail ?? await api.work(id)
  if (!detail && data.series?.genre === 'graded_reader' && data.quizItems.length) {
    const lesson = await api.lesson(id).catch(error => { if (error.status !== 404) throw error })
    if (lesson?.practiceSet) {
      data.lesson = lesson.lesson
      data.quizItems = []
    }
  }
  if (!detail && data.series?.genre === 'structured_textbook') {
    const { catalogLessons } = await api.playlist(data.series.seriesId,data.series.subjectId)
    const first = catalogLessons?.find(l => l.workId === id)
    if (first) return loadLesson(first.lessonId)
  }
  data.preferences.videoPlaybackMode ??= playbackDefault(data.series)
  let reader
  if (data.hasReaderPack && (!data.mediaItem || ['reader_book','paper_chapter'].includes(data.lesson?.lessonRole))) {
    try { reader = await api.reader(id) }
    catch (error) { if (error.status !== 404) throw error }
  }
  const segments = data.mediaItems.filter(m => ['audio','video'].includes(m.mediaKind))
  const reading = reader?.pack.pages.length || (!segments.length && data.mediaItems.length)
  const pages = reader?.pack.pages.length ? reader.pack.pages : data.mediaItems.map((m,i) => ({
    pageNumber: i+1,
    text: m.sourceAnchor?.quote ?? m.title, tokens: [], sentences: [], media: m
  }))
  const key = JSON.stringify([s.learnerId,data.lesson?.lessonId ?? id])
  const segment = segments.findIndex(m => m.atomId === s.breakpoints[key]?.atomId)
  s.stage = { ...data, reader, pages, key, segments, segment: Math.max(0,segment), page: 0,
    deckKeys: new Set(reader?.deckKeys ?? []),
    marks: new Map(reader?.stuckMarks.map(m => [m.surfaceText.toLowerCase(),m])),
    questions: data.quizItems, singleDraft:{ ids:[] }, questionIndex: 0, results: [] }
  return reading ? 'V05' : segments.length ? 'V04' : 'V06B'
}

export const playbackDefault = series => series?.genre === 'authentic_video' ? 'continuous_manual_stop' : 'episode_intensive'
const continuous = t => t.preferences.videoPlaybackMode === 'continuous_manual_stop'
export function videoView(t) {
  const m = t.segments[t.segment]
  const isCont = continuous(t)
  return `<div class="stack">
    <div class="video-stage">
      <div class="row-between">
        <span class="muted" style="color:#94a3b8">${esc(t.series?.title ?? t.work.title)}</span>
        <div class="row">
          ${t.segments.length > 1 ? t.segments.map((x, i) => btn("segment", x.title, i, i === t.segment ? "primary btn-sm" : "outline btn-sm")).join("") : ""}
          ${btn("pref", isCont ? "播放模式：连续连播" : "播放模式：单集精学", "videoPlaybackMode", "outline btn-sm")}
        </div>
      </div>
      <div class="video-frame">
        <div id="videoLoading" class="video-loading" role="status">正在加载高清课程画面…</div>
        <video playsinline id="player" data-action="pause" data-focus-id="player" tabindex="0" src="${esc(m.mediaUrl)}">
        ${m.subtitleUrl ? `<track kind="subtitles" src="${esc(m.subtitleUrl)}" srclang="en" default>` : ''}</video>
        <div class="pause-menu" hidden>
          ${btn("pause", "继续播放", "", "primary btn-lg", "play")}
          ${btn("rewind", "回退 5 秒", "", "outline", "rotateCcw")}
          ${btn("openTutor", "带着当前画面问 AI", "", "soft", "spark")}
        </div>
      </div>
      <div class="video-controls">
        ${btn("pause", "播放 / 暂停", "bar", "outline btn-sm", "pause")}
        <input type="range" id="videoSeek" min="0" max="100" step="0.1" value="0" aria-label="播放进度">
        <span id="time">0:00 / —</span>
        ${btn("replayMedia", "重播 (R)", "", "outline btn-sm")}
      </div>
    </div>

    <div class="panel panel-pad row-between">
      <div class="row">
        <span class="tag tag-space">本课闭环</span>
        <span>看完视频后可直接进入随堂练习验证掌握度</span>
      </div>
      ${btn("finishVideo", t.lesson ? "完成观看 · 进入随堂练习" : "完成本节学习", "", "primary btn-lg", "arrowRight")}
    </div>
  </div>`
}

export function savePosition() {
  const video = document.querySelector('#player')
  if (!video || video.ended || !video.readyState) return
  const t = s.stage
  s.breakpoints[t.key] = { atomId:t.segments[t.segment].atomId, seconds:video.currentTime }
  persist('breakpoints',s.breakpoints)
}

export function mountVideo(onEnd) {
  const video = document.querySelector('#player')
  const menu = document.querySelector('.pause-menu')
  const t = s.stage
  const m = t.segments[t.segment]
  const saved = s.breakpoints[t.key]
  const loading = document.querySelector('#videoLoading')
  const seek = document.querySelector('#videoSeek')
  video.onwaiting = () => loading.hidden = false
  video.oncanplay = video.onplaying = () => loading.hidden = true
  seek.oninput = () => {
    if (Number.isFinite(video.duration)) video.currentTime = video.duration * seek.value / 100
  }
  let last = -1
  video.onloadedmetadata = () => {
    if (saved?.atomId === m.atomId) video.currentTime = saved.seconds
    if (s.drawer || t.paused) menu.hidden = false
    else video.play().catch(() => menu.hidden = false)
  }
  video.ontimeupdate = () => {
    if (video.duration > 0) seek.value = video.currentTime / video.duration * 100
    document.querySelector('#time').textContent = fmtTime(video.currentTime*1000) + ' / ' + fmtTime(video.duration*1000)
    if (Math.floor(video.currentTime) !== last) {
      last = Math.floor(video.currentTime)
      savePosition()
    }
  }
  video.onpause = () => {
    menu.hidden = false
    if (!video.ended && !s.drawer) menu.querySelector('button').focus()
  }
  video.onplay = () => {
    t.paused = false
    menu.hidden = true
    video.focus({ preventScroll:true })
  }
  video.onerror = () => {
    loading.hidden = true
    toast('媒体无法加载，请检查本地文件')
  }
  video.onended = () => {
    delete s.breakpoints[t.key]
    persist('breakpoints',s.breakpoints)
    onEnd(continuous(t))
  }
}

export { readerView, playPage, lookup } from './reader.js'

function summary(t) {
  const r = t.completion, paper = t.set?.setKind === 'unit_paper'
  if (r.isAtlasQuiz) {
    const { accuracy,correctItems,totalItems } = r.attempt
    const lit = r.marks.filter(m => m.status === 'reviewed').length
    return `<section class="stage-wrap stack stage-summary"><h1>本轮图鉴刷题检验完成</h1>
      <p>正确率 ${esc(fmtPct(accuracy))}（答对 ${esc(correctItems)} / ${esc(totalItems)} 题）</p>
      <p>已点亮 ${esc(lit)} 项 · 需巩固 ${esc(r.marks.length-lit)} 项</p>
      ${btn('atlasReturn','返回知识图鉴','','primary btn-lg')}</section>`
  }
  const coaching = r.outcome === 'needs_ai_coaching'
  const ids = r.coachingContext?.focusConceptIds ?? []
  const labels = new Map(t.concepts?.map(c => [c.conceptId,c.displayText]))
  const evidence = Object.values(r.attempt?.itemOutcomes ?? {}).flatMap(o => o.conceptIds ?? [])
  const synced = r.syncedConceptNames ?? (evidence.length
    ? [...new Set(evidence)].map(id => labels.get(id) ?? id) : t.concepts?.map(c => c.displayText) ?? [])
  const a = r.attempt
  const total = a?.totalItems ?? t.results?.length
  const correct = a?.correctItems ?? t.results?.filter?.(x => x?.isCorrect).length
  const next = !paper && t.nextItem ? btn('continueStage','继续下一项','','primary btn-lg','arrowRight')
    : !paper && t.extensionSuggestion ? btn('extendSeries','顺延追加下一批',t.work.seriesId,'primary btn-lg') : ''
  const back = s.returnTab === 'assess' ? '返回测评与试卷' : s.returnTab === 'plan' ? '返回规划与图谱' : '返回今日学习'
  return `<section class="stage-wrap stack stage-summary">
    <span class="tag tag-mastered">${r.outcome === 'passed_silently' ? '独立过关' : '任务完成'}</span>
    <h1>${esc(t.set?.title ?? t.lesson?.title ?? t.work.title)}</h1>
    ${total ? `<p>本次正确率：<strong>${esc(fmtPct(a?.accuracy ?? correct/total))}</strong>（答对 ${esc(correct)} / ${esc(total)} 题）</p>` : ''}
    ${synced.length ? `<div class="panel panel-pad"><strong>跨资料能力联动已同步</strong><p>已更新知识点：${esc(synced.join('、'))}</p></div>` : ''}
    ${!t.set && r.shouldPromptPractice && r.practiceSetId ? btn('openQuizSet','重试加载练习',r.practiceSetId) : ''}
    <div class="row">${next}${btn('exitStage',back,'',next ? 'outline btn-lg' : 'primary btn-lg')}
      ${coaching ? btn('openTutor','针对卡点问 AI 助手','','soft','spark') : ''}</div>
    <div class="row">${ids.map(id => btn('confirmConcept','确认过关 · '+id,id,'outline btn-sm')).join('')}</div></section>`
}

function exerciseView(t) {
  const { set,questions,questionIndex:i,drafts,prior,results } = t
  const q = questions[i], d = drafts[i]
  const answered = row => results.has(row.itemKey) || prior.has(row.itemKey)
  const last = questions.every(row => row === q || answered(row))
  const current = set.sections.find(section => section.items.some(row => row.itemKey === q.itemKey))
  const indexOf = row => questions.findIndex(item => item.itemKey === row.itemKey)
  const done = questions.filter(answered).length
  return `<section class="stage-wrap stack">
    <nav class="row">${set.sections.filter(section => section.items.length).map(section =>
      btn('goSection',section.title+' ('+section.items.filter(answered).length+'/'+section.items.length+')',indexOf(section.items[0]),
        section === current ? 'primary' : 'outline')).join('')}</nav>
    <span class="tag tag-space">进度 ${done} / ${questions.length} 题</span>
    <div class="progress-bar"><i style="width:${fmtPct(done/questions.length)}"></i></div>
    <div class="row item-index">${current.items.map((row,n) =>
      btn('goItem',(answered(row) ? '✓ ' : '')+(n+1),indexOf(row),q.itemKey === row.itemKey ? 'primary btn-sm' : 'outline btn-sm')).join('')}</div>
    ${answered(q) ? '<span class="muted">本题已答，重新提交将替换原答案。</span>' : ''}
    ${question(q,d)}
    <div class="row-between">${btn('exitStage',d.atlas ? '退出检验' : '暂存并退出')}
      <div class="row">${set.setKind === 'lesson_practice' ? btn('continueStage','跳过练习','','ghost') : ''}
      ${btn('saveAnswer',last ? '提交整卷' : '下一题','','primary btn-lg')}</div></div></section>`
}

export function quizView(t) {
  if (t.completion) return summary(t)
  if (t.set) return exerciseView(t)
  const q = t.questions[t.questionIndex]
  if (!q) return `<section class="stage-wrap stack"><h2>${esc(t.lesson?.title ?? t.work.title)}</h2>${btn('finish','完成学习','','primary')}</section>`
  const hint = t.concepts?.find(c => q.conceptIds?.includes(c.conceptId))?.meaningBrief ||
    (q.sourceAnchor?.quote !== q.prompt && q.sourceAnchor?.quote) || '再读一遍题干，找出关键词。'
  return `<section class="stage-wrap stack"><div class="row-between">
    <span class="tag tag-space">随堂检验 · 第 ${esc(t.questionIndex+1)} / ${t.questions.length} 题</span>
    ${btn('hint','查看提示')}</div>${question(q,t.singleDraft)}
    <div id="hint" class="speech-feedback" hidden>${esc(hint)}</div>
    <div class="row-between">${btn('skipQuiz','跳过检测','','ghost')}
    ${btn('answer',scorable(q) ? '提交答案' : '继续 · 不计分','','primary btn-lg')}</div></section>`
}

export function mathView(m) {
  const step = (n,title,body) => `<div class="math-step stack-sm ${m.step === n ? 'is-active' : m.step > n ? 'is-done' : ''}">
    <span class="math-step-dot"></span><div class="row-between"><strong>${title}</strong>
    ${m.step > n || (n === 4 && m.solved) ? '<span class="tag tag-mastered">已完成</span>' : m.step === n ? '<span class="tag tag-space">当前步骤</span>' : ''}</div>${body}</div>`
  return `<div class="math-workbench">
    <section class="math-problem-pane"><div class="row-between"><span class="tag tag-space">乘加应用问题 · 例题</span><span class="muted">先观察数量分组，再列式</span></div>
    ${zoomableImg('/v2/thumbs/math-chairs.webp','会议室椅子分组示意图')}
    <div class="math-problem-text">会议室里有 4 排椅子，每排有 5 把。旁边还有 1 排椅子，上面有 4 把。一共有多少把椅子？</div>
    ${btn('openTutor','问本题：拍草稿步骤问 AI 助手','','soft','camera')}</section>
    <section class="math-steps-track">
    ${step(1,'① 自主试算',`<p class="muted">先在草稿纸上画图或写出算式，想一想前 4 排和第 5 排有什么不同。</p>
      ${m.step === 1 ? btn('mathNextStep','已列式试算 · 输入得数',2,'primary')+btn('mathNextStep','直接输入 (S)',2,'ghost') : ''}`)}
    ${step(2,'② 提交得数验证',m.correct ? (m.hinted ? '提示后答对' : '独立算对')+' · 24 把' : m.step === 1 ? '完成自主试算后解锁输入验证' :
      `<div class="row"><label>你的得数（把）<input type="number" id="mathAnswerInput" value="${esc(m.value)}"></label>
      ${btn('checkMathAnswer','提交验证','','primary')}${btn('toggleMathHint','分步提示')}</div>
      ${m.showHint ? '<p class="speech-feedback">先算 4 组 5 把，再加最后一排的 4 把。</p>' : ''}
      ${btn('slip',m.slip ? '已标记计算偶错' : '标记为纯计算偶错','','ghost')}`)}
    ${step(3,'③ 对照数量关系',m.correct ? '前 4 排是相同的 4 组，每组 5 把；第 5 排再加 4 把。'+
      (m.step === 3 ? btn('mathNextStep','理解了，查看完整算式',4,'primary') : '') : '验证通过后解锁数量关系')}
    ${step(4,'④ 迁移练习',m.step === 4 ? `<p>4 × 5 + 4 = 24。书架有 3 层，每层放 6 本书，桌上还放着 5 本，一共有几本？</p>
      <div class="row"><input aria-label="变式题得数" id="mathVariantInput" type="number" value="${esc(m.variantVal)}">
      ${btn('checkMathVariant','核对变式题','','primary')}<output id="mathVariantFeedback">${esc(m.feedback)}</output></div>
      ${btn('openTutor','问本题：换个数再出一道类似题','换个数再出一道类似题','soft','spark')}` : '验证通过后解锁迁移练习。')}
    </section></div>`
}
