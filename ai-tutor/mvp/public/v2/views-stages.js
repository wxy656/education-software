import { state as s, persist } from './state.js'
import { api } from './api.js'
import { esc, btn, fmtTime, toast, fmtPct } from './dom.js'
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
    const { catalogLessons } = await api.playlist(data.series.seriesId)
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
    marks: new Map(reader?.stuckMarks.map(m => [m.surfaceText.toLowerCase(),m])),
    questions: data.quizItems, questionIndex: 0, results: [] }
  return reading ? 'V05' : segments.length ? 'V04' : 'V06B'
}

export const playbackDefault = series => series?.genre === 'authentic_video' ? 'continuous_manual_stop' : 'episode_intensive'
const continuous = t => t.preferences.videoPlaybackMode === 'continuous_manual_stop'
export function videoView(t) {
  const m = t.segments[t.segment]
  return `<section class="stage-shell stack">
    <div class="row-between"><h2>${esc(t.lesson?.title ?? t.work.title)}</h2>
    ${btn('ask','问老师','','accent btn-sm','spark')}
    ${t.lesson && t.lesson.lessonRole !== 'video_episode' ? '' : btn('pref',continuous(t) ? '连续播放 · 手动停止' : '单集精学','videoPlaybackMode')}</div>
    ${t.segments.length > 1 ? `<div class="row">${t.segments.map((x,i) =>
      btn('segment',x.title,i,i === t.segment ? 'primary' : 'outline')).join('')}</div>` : ''}
    <div class="video-canvas"><div class="video-frame">
      <div id="videoLoading" class="video-loading" role="status">正在准备高清画面…</div>
      <video playsinline id="player" data-action="pause" data-focus-id="player" tabindex="0"
      aria-label="播放或暂停" src="${esc(m.mediaUrl)}">
      ${m.subtitleUrl ? `<track kind="subtitles" src="${esc(m.subtitleUrl)}" srclang="en" default>` : ''}</video>
      <div class="pause-menu row" hidden>${btn('pause','继续','','primary','play')}${btn('rewind','回退 5 秒','','outline','rotateCcw')}
      ${btn('ask','问老师','','accent','spark')}${btn('back','退出保存')}</div></div>
      <div class="row video-controls">${btn('pause','播放 / 暂停','bar','outline btn-sm','pause')}
      <input type="range" id="videoSeek" min="0" max="100" step="0.1" value="0" aria-label="播放进度">
      <span id="time"></span>${btn('replay','重播 (R)','','outline btn-sm')}
      ${btn('fullscreen','全屏 (F)','video','outline btn-sm','maximize')}</div></div>
    ${btn('finishVideo','完成本节','','primary')}</section>`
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
    if (t.paused) menu.hidden = false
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
    if (!video.ended) menu.querySelector('button').focus()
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
  const coaching = r.outcome === 'needs_ai_coaching'
  const next = paper ? btn('returnPapers','返回试卷库','','primary btn-lg')
    : t.nextItem ? btn('continueStage',coaching ? '继续下一项' : t.reader ? '下一本' : '下一课','','primary btn-lg','arrowRight')
    : t.extensionSuggestion ? btn('extend','顺延追加下一批',t.work.seriesId,'primary btn-lg')
    : btn('back','返回学科首页','','primary btn-lg')
  return `<section class="stage-shell flash stack"><span class="badge badge-green">${r.outcome === 'passed_silently' ? '独立过关' : '学习完成'}</span>
    <h1>${esc(t.lesson?.title ?? t.work.title)}</h1>
    ${r.attempt ? '正确率 '+esc(fmtPct(r.attempt.accuracy)) : ''}
    ${!t.set && r.shouldPromptPractice && r.practiceSetId ? btn('openSet','重试加载练习',r.practiceSetId) : ''}
    <div class="row">${next}${coaching ? btn('ask','AI 助教讲练','','accent') : ''}</div>
    ${(r.coachingContext?.focusConceptIds ?? []).map(id => btn('confirmConcept','确认过关 · '+id,id,'ghost')).join('')}</section>`
}

function exerciseView(t) {
  const { set,questions,questionIndex:i,drafts,prior,results } = t
  const q = questions[i], d = drafts[i]
  const answered = row => results.has(row.itemKey) || prior.has(row.itemKey)
  const last = questions.every(row => row === q || answered(row))
  const current = set.sections.find(section => section.items.some(row => row.itemKey === q.itemKey))
  const indexOf = row => questions.findIndex(item => item.itemKey === row.itemKey)
  const done = questions.filter(answered).length
  return `<section class="stage-shell stack"><div class="row-between"><h2>${esc(set.title)}</h2>
    ${btn('ask','问老师','','accent btn-sm','spark')}</div>
    <label>总进度 ${esc(done)} / ${esc(questions.length)} 题
      <progress value="${esc(done)}" max="${esc(questions.length)}"></progress></label>
    <nav class="tabs">${set.sections.map(section =>
      btn('goSection',section.title+' ('+section.items.filter(answered).length+'/'+section.items.length+')',indexOf(section.items[0]),
        section === current ? 'primary' : 'outline')).join('')}</nav>
    <div class="row item-index">${current.items.map((row,n) =>
      btn('goItem',(answered(row) ? '✓ ' : '')+(n+1),indexOf(row),q.itemKey === row.itemKey ? 'primary btn-sm' : 'outline btn-sm')).join('')}</div>
    ${answered(q) ? '<span class="muted">本题已答，重新提交将替换原答案。</span>' : ''}
    ${question(q,d)}
    <div class="row">${btn('saveAnswer',(d.evaluation ? '接受结果 · ' : '')+(last ? '提交整组' : '下一题'),'','primary btn-lg')}
    ${set.setKind === 'lesson_practice' ? btn('continueStage','跳过练习','','ghost') : btn('returnPapers','返回试卷库','','ghost')}</div></section>`
}

export function quizView(t) {
  if (t.completion) return summary(t)
  if (t.set) return exerciseView(t)
  const q = t.questions[t.questionIndex]
  if (!q) return `<section class="card stack"><div class="row-between"><h2>${esc(t.lesson?.title ?? t.work.title)}</h2>${btn('ask','问老师','','accent btn-sm','spark')}</div>${btn('finish','完成学习','','primary')}</section>`
  const hint = t.concepts.find(c => q.conceptIds.includes(c.conceptId))?.meaningBrief ||
    (q.sourceAnchor?.quote !== q.prompt && q.sourceAnchor?.quote) || '再读一遍题干，找出关键词。'
  return `<section class="stage-shell stack"><div class="row-between"><strong>${esc(t.lesson?.title ?? t.work.title)}</strong>
    ${btn('ask','问老师','','accent btn-sm','spark')}
    <span class="badge badge-blue">${esc(t.questionIndex+1)} / ${esc(t.questions.length)}</span></div>${question(q)}
    <div class="reader-page" id="hint" hidden>${esc(hint)}</div>
    <div class="row">${scorable(q) ? btn('answer','提交答案','','primary btn-lg') + btn('hint','提示') : btn('answer','继续 · 不计分','','primary')}${btn('skipQuiz','跳过小测','','ghost')}</div></section>`
}

export function mathView(m) {
  return `<section class="stage-shell stack"><span class="badge badge-violet">数学专属讲练舞台</span>
    <h2>人教版二上 · 表内乘法解决实际问题（例 7）</h2><div class="reader-page">会议室里有 4 排椅子，每排有 5 把。旁边还有 1 排椅子，上面有 4 把。一共有多少把椅子？</div>
    ${!m.ready ? `<div class="card think">请先在草稿纸上画图或列式试算。</div><div class="row">
    ${btn('think','已草稿试算 · 输入得数','','primary')}${btn('think','跳过停顿 (S)','skip','ghost')}</div>` :
    `<div class="row"><label>得数（把） <input type="number" id="math" value="${esc(m.value)}"></label>
    ${btn('check','提交验证','','primary')}${btn('ask','拍草稿步骤','','outline','camera')}</div>
    ${m.correct ? `<span class="badge badge-green">${m.helped ? '辅助后答对' : '独立算对'} · 24 把</span>${btn('solution','同类变式题')}`
    : m.helped ? `<div class="review-card stack">前 4 排的椅子一样多，可以先用乘法算出多少把？
    <div class="row">${btn('solution','查看完整解析')}${btn('slip',m.slip ? '本次已标记为计算偶错' : '标记为纯计算偶错')}</div></div>` : ''}
    ${m.solution ? `<div class="card stack">4 × 5 + 4 = 20 + 4 = 24（把）<strong>书架有 3 层，每层放 6 本书，桌上还放着 5 本，一共有几本？</strong>
    <div class="row"><input aria-label="变式题得数" id="variant" type="number">${btn('variant','核对变式题','','success')}<span id="feedback"></span></div></div>` : ''}`}</section>`
}
