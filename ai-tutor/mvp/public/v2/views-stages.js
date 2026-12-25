import { state as s, persist } from './state.js'
import { api } from './api.js'
import { esc, btn, fmtTime, toast, fmtPct, zoomableImg } from './dom.js'
import { question } from './questions.js'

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
    questions: data.quizItems, drafts:data.quizItems.map(() => ({ ids:[] })), questionIndex: 0, results: [] }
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

function formatAnswer(q,ids,text) {
  if (!ids?.length || !q.options?.length) return text || '未作答'
  return ids.map(id => {
    const option = q.options.find(o => o.optionId === id)
    const scene = option?.sceneSummary ?? (/^Scene \d+$/i.test(option?.text) && q.correctOptionIds.includes(id) && q.sceneSummary)
    return [option?.text,scene].filter(Boolean).join(' · ')
  }).join(' / ')
}

function answerDetails(t) {
  const wrong = [], right = []
  t.questions.forEach((q,i) => {
    const result = t.set ? t.completion.attempt.itemOutcomes[q.itemKey] : t.results.find(r => r.questionId === q.atomId)
    if (!result) return
    const d = t.drafts[i]
    const selected = d.ids ?? (q.options && result.learnerResponse?.split(/,\s*/))
    let mine = formatAnswer(q,selected,d.text || result.transcript || result.learnerResponse)
    let correct = formatAnswer(q,q.correctOptionIds,q.answerKey || q.acceptedAnswers?.join(' / ') ||
      q.expectedSpeechTexts?.join(' / ') || q.oralRubric?.sampleResponse || '参考题目要求')
    if (q.matchingPairs) {
      const pairs = q.matchingPairs
      const match = (p,n) => (p.leftText || '图'+(n+1))+' → '
      const target = n => pairs[n].rightText || '图'+(n+1)
      correct = pairs.map((p,n) => match(p,n)+target(n)).join('，')
      const responses = result.source === 'online_objective' ? JSON.parse(result.learnerResponse) : Object.fromEntries(d.pairs)
      mine = pairs.map((p,n) => {
        const index = pairs.findIndex(x => x.rightId === responses[p.leftId])
        return match(p,n)+(index < 0 ? '未作答' : target(index))
      }).join('，')
    }
    const explanation = q.explanation || q.listeningFocusNote || q.sceneSummary || q.sourceAnchor?.quote || result.aiFeedback
    const context = [q.instruction,q.passage,q.audioScript,q.listeningFocusNote && q.sourceAnchor?.quote].filter(Boolean).join(' · ')
    const rows = result.isCorrect ? right : wrong
    rows.push(`<article class="answer-detail stack-sm">
      <strong class="${result.isCorrect ? 'right-ans' : 'wrong-ans'}">${result.isCorrect ? '✓ 答对' : '✗ 答错'} · 第 ${i+1} 题</strong>
      <strong>${esc(q.prompt)}</strong>${context ? `<div class="muted">${esc(context)}</div>` : ''}
      <div>你的作答：${esc(mine)}</div><div>正确答案：${esc(correct)}</div>
      <div>答案解析：${esc(explanation || '请对照正确答案复习本题。')}</div></article>`)
  })
  return `<section class="answer-details stack-sm"><h3>答题结果与答案解析</h3>${wrong.join('')}
    ${right.length ? `<details><summary>查看答对的题目（${right.length}）</summary>${right.join('')}</details>` : ''}</section>`
}

function summary(t) {
  const r = t.completion, paper = t.set?.setKind === 'unit_paper'
  if (r.isAtlasQuiz) {
    const { accuracy,correctItems,totalItems,itemOutcomes } = r.attempt
    const lit = r.marks.filter(m => m.status === 'reviewed').length
    const wrong = (t.questions ?? []).map((q,i) => ({ q,draft:t.drafts?.[i],outcome:itemOutcomes?.[q.itemKey] }))
      .filter(({ outcome }) => outcome && !outcome.isCorrect)
    return `<section class="stage-wrap stack stage-summary"><h1>本轮图鉴刷题检验完成</h1>
      <p>正确率 <strong>${esc(fmtPct(accuracy))}</strong>（答对 ${esc(correctItems)} / ${esc(totalItems)} 题）</p>
      <p>已点亮 ${esc(lit)} 项 · 需巩固 ${esc(r.marks.length-lit)} 项</p>
      ${wrong.length ? `<div class="atlas-wrong-list stack-sm"><strong>错题对照清单（${wrong.length} 题）</strong>
        ${wrong.map(({ q,draft,outcome }) => `<article class="atlas-wrong-item">
          <div class="atlas-wrong-stem">${esc(q.prompt)}</div>
          <div class="atlas-wrong-diff"><span class="wrong-ans">✗ 你的答案：${esc(formatAnswer(q,draft?.ids ?? outcome.selectedOptionIds,draft?.text ?? outcome.responseText))}</span>
          <span class="right-ans">✓ 正确答案：${esc(formatAnswer(q,q.correctOptionIds,q.answerKey))}</span></div></article>`).join('')}</div>` : ''}
      <div class="row">
        ${wrong.length ? btn('atlasRetryWrong','↻ 只重练本批错题','','primary btn-lg')+btn('atlasAskWrong','✦ 针对错题问 AI','','soft btn-lg','spark') : ''}
        ${btn('atlasReturn','返回知识图鉴','',wrong.length ? 'outline btn-lg' : 'primary btn-lg')}
      </div></section>`
  }
  const coaching = r.outcome === 'needs_ai_coaching'
  const ids = r.coachingContext?.focusConceptIds ?? []
  const readable = name => name && !/\b[\w-]+:[\w-]+:/.test(name)
  const labels = { ...t.conceptLabels,...r.conceptLabels }
  for (const c of t.concepts ?? []) labels[c.conceptId] ??= [c.displayText,c.meaningBrief].find(readable)
  const evidence = r.attempt ? Object.values(r.attempt.itemOutcomes).flatMap(o => o.conceptIds) : Object.keys(r.conceptLabels ?? labels)
  const synced = [...new Set((r.syncedConceptNames ?? evidence.map(id => labels[id])).filter(readable))]
  const a = r.attempt
  const total = a?.totalItems ?? t.results?.length
  const correct = a?.correctItems ?? t.results?.filter?.(x => x?.isCorrect).length
  const genre = t.series?.genre ?? (t.set?.paperTag === 'reader_quiz' ? 'graded_reader' : 'structured_textbook')
  const nextLabel = { authentic_video:'继续下一集',graded_reader:'继续下一本',chapter_book:'继续下一本' }[genre] ?? '继续下一课'
  const next = !paper && t.nextItem ? btn('continueStage',nextLabel,'','primary btn-lg','arrowRight')
    : !paper && t.extensionSuggestion ? btn('extendSeries','顺延追加下一批',t.work.seriesId,'primary btn-lg') : ''
  const seriesId = t.work?.seriesId ?? t.series?.seriesId
  let nextStopBar = ''
  if (!paper && !t.nextItem && !t.extensionSuggestion && seriesId) {
    const known = t.series?.referenceAlignmentSummary
      ?? s.subject?.activeMaterials?.find(m => m.seriesId === seriesId)?.referenceAlignmentSummary
      ?? Object.values(s.manage?.lists ?? {}).flat().find(m => m.seriesId === seriesId)?.referenceAlignmentSummary
    const sid = t.work?.subjectId ?? t.series?.subjectId ?? s.subjectId
    const nextStage = known?.nextStageGroupId ?? known?.stageGroupId ?? ''
    const title = t.series?.title ?? t.work?.title ?? seriesId
    nextStopBar = `<div class="completion-next-bar">
      <span class="tag tag-mastered">整套目录已全部学完</span>
      <div class="row">
        ${btn('openCatalogStage','查看下一站选课',JSON.stringify({ stageGroupId:nextStage,subjectId:sid }),'outline btn-sm')}
        ${btn('openNextStopAdvisor','问 AI 下一站接什么',JSON.stringify({ seriesId,title,subjectId:sid,stageGroupId:nextStage,stageLabel:known?.stageLabel }),'soft btn-sm','spark')}
      </div>
    </div>`
  }
  const back = s.returnTab === 'assess' ? '返回测评与试卷' : s.returnTab === 'plan' ? '返回规划与图谱' : '返回今日学习'
  return `<section class="stage-wrap stack stage-summary">
    <span class="tag ${coaching ? 'tag-review' : 'tag-mastered'}">${coaching ? '有错题待巩固' : r.outcome === 'passed_silently' ? '独立过关' : '任务完成'}</span>
    <h1>${esc(t.set?.title ?? t.lesson?.title ?? t.work.title)}</h1>
    ${total ? `<p>本次正确率：<strong>${esc(fmtPct(a?.accuracy ?? correct/total))}</strong>（答对 ${esc(correct)} / ${esc(total)} 题）</p>` : ''}
    ${total ? answerDetails(t) : ''}
    ${synced.length ? `<div class="panel panel-pad"><strong>跨资料能力联动已同步</strong><p>已更新知识点：${esc(synced.join('、'))}</p></div>` : ''}
    ${nextStopBar}
    ${!t.set && r.shouldPromptPractice && r.practiceSetId ? btn('openQuizSet','重试加载练习',r.practiceSetId) : ''}
    <div class="row">${next}${btn('exitStage',back,'',next ? 'outline btn-lg' : 'primary btn-lg')}
      ${coaching ? btn('openTutor','针对卡点问 AI 助手','','soft','spark') : ''}</div>
    <div class="row">${ids.map((id,i) => readable(labels[id]) ? btn('confirmConcept','确认过关 · '+labels[id],i,'outline btn-sm') : '').join('')}</div></section>`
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

export function quizProgress(t) {
  const answered = t.drafts.filter(d => d.ids.length).length
  return `<div class="progress-bar"><i style="width:${fmtPct(answered/t.questions.length)}"></i></div>
    <div class="row item-index">${t.drafts.map((d,i) => btn('goItem',(d.ids.length ? '✓ ' : '')+(i+1),i,
      i === t.questionIndex ? 'primary btn-sm' : 'outline btn-sm')).join('')}</div>`
}

export function quizView(t) {
  if (t.expiredAtlasQuiz) {
    return `<section class="stage-wrap stack stage-summary"><h1>本轮图鉴小测验已失效</h1>
      <p class="muted">刷新页面或会话过期后，临时图鉴题卷会自动清理，已完成点亮的图鉴记录不受影响。</p>
      <div class="row">${s.atlasQuizReturn?.quizInput ? btn('atlasReopenQuiz','↻ 一键重新开测','','primary btn-lg') : ''}
      ${btn('atlasReturn','返回知识图鉴','',s.atlasQuizReturn?.quizInput ? 'outline btn-lg' : 'primary btn-lg')}</div></section>`
  }
  if (t.completion) return summary(t)
  if (t.set) return exerciseView(t)
  const q = t.questions[t.questionIndex]
  if (!q) return `<section class="stage-wrap stack"><h2>${esc(t.lesson?.title ?? t.work.title)}</h2>${btn('finish','完成学习','','primary')}</section>`
  const hint = t.concepts?.find(c => q.conceptIds?.includes(c.conceptId))?.meaningBrief ||
    (q.sourceAnchor?.quote !== q.prompt && q.sourceAnchor?.quote) || '再读一遍题干，找出关键词。'
  return `<section class="stage-wrap stack"><div class="row-between">
    <span class="tag tag-space">随堂检验 · 第 ${esc(t.questionIndex+1)} / ${t.questions.length} 题</span>
    ${btn('hint','查看提示')}</div>
    <div id="quizProgress" class="stack-sm">${quizProgress(t)}</div>
    ${question(q,t.drafts[t.questionIndex])}
    <div id="hint" class="speech-feedback" hidden>${esc(hint)}</div>
    <div class="row-between">${btn('skipQuiz','跳过检测','','ghost')}
    ${btn('answer',t.questionIndex+1 === t.questions.length ? '提交本节小测' : '下一题','','primary btn-lg')}</div></section>`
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
