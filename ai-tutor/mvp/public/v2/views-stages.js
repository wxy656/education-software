import { state as s, persist } from './state.js'
import { api } from './api.js'
import { esc, btn, fmtTime, toast, fmtPct, safeHref } from './dom.js'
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
  if (data.hasReaderPack && (!data.mediaItem || data.lesson?.lessonRole === 'reader_book')) {
    try { reader = await api.reader(id) }
    catch (error) { if (error.status !== 404) throw error }
  }
  const segments = data.mediaItems.filter(m => ['audio','video'].includes(m.mediaKind))
  const reading = reader?.pack.pages.length || (!segments.length && data.mediaItems.length)
  const pages = reader?.pack.pages.length ? reader.pack.pages : data.mediaItems.map(m => ({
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
    ${t.lesson && t.lesson.lessonRole !== 'video_episode' ? '' : btn('pref',continuous(t) ? '连续播放 · 手动停止' : '单集精学','videoPlaybackMode')}</div>
    ${t.segments.length > 1 ? `<div class="row">${t.segments.map((x,i) =>
      btn('segment',x.title,i,i === t.segment ? 'primary' : 'outline')).join('')}</div>` : ''}
    <div class="video-canvas"><video playsinline id="player" data-action="pause" data-focus-id="player" tabindex="0"
      aria-label="播放或暂停" src="${esc(m.mediaUrl)}">
      ${m.subtitleUrl ? `<track kind="subtitles" src="${esc(m.subtitleUrl)}" srclang="en" default>` : ''}</video>
      <div class="pause-menu row" hidden>${btn('pause','继续','','primary','play')}${btn('rewind','回退 5 秒','','outline','rotateCcw')}
      ${btn('ask','问老师','','accent','spark')}${btn('back','退出保存')}</div>
      <div class="row">${btn('pause','播放 / 暂停','bar','outline','pause')}<span id="time"></span>
      ${btn('replay','重播 (R)','','outline')}</div></div>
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
  let last = -1
  video.onloadedmetadata = () => {
    if (saved?.atomId === m.atomId) video.currentTime = saved.seconds
    if (t.paused) menu.hidden = false
    else video.play().catch(() => menu.hidden = false)
  }
  video.ontimeupdate = () => {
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
  video.onerror = () => toast('媒体无法加载，请检查本地文件')
  video.onended = () => {
    delete s.breakpoints[t.key]
    persist('breakpoints',s.breakpoints)
    onEnd(continuous(t))
  }
}

export function readerView(t) {
  const page = t.pages[t.page]
  const { autoPlayAudio, showChineseGloss } = t.preferences
  const audio = t.reader?.pack.audioUrl ?? page.media?.audioUrl
  const words = page.tokens.map(token => {
    if (!token.isWord) return esc(token.text)
    const stuck = t.marks.has(token.text.toLowerCase())
    return `<button class="word-token${stuck ? ' is-stuck' : ''}" data-action="word" data-value="${esc(token.tokenIndex)}"
      data-focus-id="word-${esc(token.tokenIndex)}">${esc(token.text)}</button>`
  }).join('')
  const ids = new Set(page.tokens.map(x => x.conceptId))
  const wordsOnPage = new Set(page.tokens.map(x => x.text.toLowerCase()))
  const gloss = t.concepts.filter(c => (ids.has(c.conceptId) || wordsOnPage.has(c.displayText.toLowerCase())) && c.meaningBrief).map(c => c.displayText + ' · ' + c.meaningBrief)
  return `<section class="stage-shell stack">
    <div class="row-between"><h2>${esc(t.lesson?.title ?? t.work.title)} · ${esc(t.page+1)} / ${esc(t.pages.length)}</h2><div class="row">
    ${btn('pref','自动朗读','autoPlayAudio',autoPlayAudio ? 'primary' : 'outline')}
    ${btn('pref','中文释义','showChineseGloss',showChineseGloss ? 'primary' : 'outline')}</div></div>
    <article class="reader-page">
    ${page.imageRelPath ? `<img src="${esc(page.imageRelPath)}" alt="第 ${esc(page.pageNumber)} 页">` : ''}
    ${page.media?.mediaUrl ? `<a href="${safeHref(page.media.mediaUrl)}" target="_blank" rel="noopener">打开原文</a>` : ''}
    <div class="reader-sentence">${words || esc(page.text)}</div>
    ${showChineseGloss ? esc(gloss.join('　')) : ''}
    <div id="lookup"></div></article>
    <div class="row">${audio ? `<audio id="reader-audio" src="${esc(audio)}" controls></audio>` : ''}
    ${btn('replay','重听 (R)','','outline','volume')}
    ${page.sentences.map((line,i) => btn('sentence','第 '+(i+1)+' 句',i,'ghost btn-sm')).join('')}</div>
    <div class="row-between">${t.page ? btn('page','上一页',-1) : '<span></span>'}
    ${btn('page',t.page+1 === t.pages.length ? '读完了' : '下一页',1,'primary btn-lg','arrowRight')}</div></section>`
}

export function playPage(speak, index) {
  const t = s.stage
  const page = t.pages[t.page]
  const line = page.sentences[index]
  const audio = document.querySelector('#reader-audio')
  if (!audio || (line && line.startMs == null)) {
    audio?.pause()
    return speak(line?.text ?? page.text)
  }
  const end = line?.endMs ?? page.audioEndMs
  audio.currentTime = (line?.startMs ?? page.audioStartMs ?? 0) / 1000
  audio.ontimeupdate = () => { if (audio.currentTime * 1000 >= end) audio.pause() }
  return audio.play()
}

export async function lookup(action, index) {
  const t = s.stage
  const page = t.pages[t.page]
  const token = page.tokens.find(x => x.tokenIndex === +index)
  const key = token.text.toLowerCase()
  const result = await api.lookup(t.work.workId, { surfaceText:token.text, conceptId:token.conceptId,
    tokenIndex:token.tokenIndex, pageNumber:page.pageNumber, explicitStuck:action === 'mark', revokeStuck:action === 'revoke' })
  if (s.view !== 'V05' || s.stage !== t || page !== t.pages[t.page]) return
  if (result.signalLevel === 'explicit_stuck') t.marks.set(key,result)
  if (action === 'revoke') t.marks.delete(key)
  const stuck = t.marks.has(key)
  for (const el of document.querySelectorAll('.word-token')) {
    if (el.textContent.toLowerCase() === key) el.classList.toggle('is-stuck',stuck)
  }
  const panel = document.querySelector('#lookup')
  const level = stuck ? '已标记' : result.signalLevel === 'lookup_weak_signal' ? '多次查阅 · 尚未标记' : '快速查词'
  panel.innerHTML = `<div class="word-popover row-between"><strong>${esc(token.text)} · ${esc(result.meaningBrief ?? '暂无释义')}</strong>
    <span class="muted">${esc(level)}</span>${btn('speak','听发音',token.text,'outline','volume')}
    ${btn(stuck ? 'revoke' : 'mark',stuck ? '撤销标记' : '没读顺',index,'primary')}${btn('dismiss','收起',index,'ghost')}</div>`
  panel.querySelector('button').focus()
}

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
  return `<section class="stage-shell stack"><div class="row-between"><h2>${esc(set.title)}</h2>
    <span class="badge badge-blue">${esc(i+1)} / ${esc(questions.length)}</span></div>
    ${set.sections.length > 1 ? `<nav class="tabs">${set.sections.map(section =>
      btn('goSection',section.title,questions.findIndex(row => row.itemKey === section.items[0].itemKey),
        section.sectionNo === q.sectionNo ? 'primary' : 'outline')).join('')}</nav>` : ''}
    <div class="row item-index">${questions.map((row,n) => btn('goItem',(answered(row) ? '✓ ' : '')+(n+1),n,i === n ? 'primary btn-sm' : 'outline btn-sm')).join('')}</div>
    ${answered(q) ? '<span class="muted">本题已答，重新提交将替换原答案。</span>' : ''}
    ${question(q,d)}
    <div class="row">${btn('saveAnswer',(d.evaluation ? '接受结果 · ' : '')+(last ? '提交整组' : '下一题'),'','primary btn-lg')}
    ${set.setKind === 'lesson_practice' ? btn('continueStage','跳过练习','','ghost') : btn('returnPapers','返回试卷库','','ghost')}</div></section>`
}

export function quizView(t) {
  if (t.completion) return summary(t)
  if (t.set) return exerciseView(t)
  const q = t.questions[t.questionIndex]
  if (!q) return `<section class="card stack"><h2>${esc(t.lesson?.title ?? t.work.title)}</h2>${btn('finish','完成学习','','primary')}</section>`
  const hint = t.concepts.find(c => q.conceptIds.includes(c.conceptId))?.meaningBrief ||
    (q.sourceAnchor?.quote !== q.prompt && q.sourceAnchor?.quote) || '再读一遍题干，找出关键词。'
  return `<section class="stage-shell stack"><div class="row-between"><strong>${esc(t.lesson?.title ?? t.work.title)}</strong>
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
