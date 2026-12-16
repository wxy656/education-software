import { state as s, persist } from './state.js'
import { api } from './api.js'
import { icon } from './icons.js'
import { esc, btn, toast } from './dom.js'
import { createFocusController } from './focus-controller.js'
import { topbar, members, familyHome, subjectHome, explore, catalog, catalogList, bookActions } from './views-home.js'
import { loadReview, reviewView, advanceReview } from './views-review.js'
import { loadStage, loadLesson, videoView, mountVideo, savePosition, readerView, playPage, lookup, quizView, mathView } from './views-stages.js'
import { selectOption, answer, scorable } from './questions.js'
import { papersView, paperActions } from './views-papers.js'
import { loadSet, exerciseActions } from './exercises.js'
import { parseRoute, syncHash } from './router.js'
import { manageView, loadManage, manageActions } from './views-manage.js'
import { settingsView, settingsActions } from './views-settings.js'
import { closeAdvisor } from './advisor.js'
import { readerMode, pauseReader, mountReader, explainPhrase, draggedWords } from './reader.js'
import * as tutor from './tutor.js'

const app = document.querySelector('#app')
const drawer = document.querySelector('#drawer-root')
const focus = createFocusController(s, dispatch)
const player = () => document.querySelector('#player')
const views = {
  V01:familyHome, V02:subjectHome, V03:reviewView, V04:videoView, V05:readerView, V06A:() => papersView(s.papers), V06B:quizView,
  V08:manageView, V09:manageView, V10:settingsView,
  V07:() => tutor.tutorView(s.tutor), MATH:() => mathView(s.math)
}

const lightbox = document.querySelector('#lightbox-root')
let zoomOpener, zoomAction

function openLightbox(src, caption) {
  if (s.view === 'V05') pauseReader()
  zoomOpener = document.activeElement
  app.inert = drawer.inert = true
  lightbox.innerHTML = `<div class="lightbox" role="dialog" aria-modal="true" aria-label="${esc(caption)}">
    <div class="row-between"><strong>${esc(caption)}</strong><div class="row">
      ${btn('zoomOut','缩小 (−)','','outline btn-sm','zoomOut')}
      <span id="zoomPct" aria-live="polite">适应</span>
      ${btn('zoomIn','放大 (+)','','outline btn-sm','zoomIn')}
      ${btn('zoom100','1:1','','outline btn-sm')}${btn('zoomFit','适应屏幕','','outline btn-sm')}
      ${btn('closeZoom','关闭','','outline btn-sm','close')}</div></div>
    <div class="lightbox-viewport"><img id="lightboxImg" draggable="false" src="${esc(src)}" alt="${esc(caption)}"></div></div>`
  const viewport = lightbox.querySelector('.lightbox-viewport')
  const img = lightbox.querySelector('#lightboxImg')
  const pct = lightbox.querySelector('#zoomPct')
  const zoomState = { scale:1, fit:true, tx:0, ty:0, dragging:false, startX:0, startY:0, baseTx:0, baseTy:0 }
  function transform() {
    const { tx,ty,scale } = zoomState
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`
  }
  function zoom(scale,fit = false) {
    zoomState.scale = Math.min(4,Math.max(.5,scale))
    zoomState.fit = fit
    if (fit) {
      stopDrag()
      zoomState.tx = zoomState.ty = 0
    }
    img.classList.toggle('is-zoomed',!fit)
    pct.textContent = fit ? '适应' : Math.round(zoomState.scale*100) + '%'
    transform()
  }
  zoomAction = action => {
    if (action === 'zoomFit' || action === 'zoom100') zoom(1,action === 'zoomFit')
    else zoom(zoomState.scale + (action === 'zoomIn' ? .25 : -.25))
  }
  viewport.addEventListener('wheel',e => {
    e.preventDefault()
    zoom(zoomState.scale - Math.sign(e.deltaY)*.2)
  },{ passive:false })
  img.ondblclick = () => zoomState.fit ? zoom(2) : zoom(1,true)
  img.onpointerdown = e => {
    if (zoomState.fit || !e.isPrimary || e.button !== 0) return
    img.setPointerCapture(e.pointerId)
    Object.assign(zoomState,{ dragging:true, startX:e.clientX, startY:e.clientY, baseTx:zoomState.tx, baseTy:zoomState.ty })
    img.classList.add('dragging')
  }
  img.onpointermove = e => {
    if (!zoomState.dragging || !img.hasPointerCapture(e.pointerId)) return
    zoomState.tx = zoomState.baseTx + e.clientX - zoomState.startX
    zoomState.ty = zoomState.baseTy + e.clientY - zoomState.startY
    transform()
  }
  function stopDrag() {
    zoomState.dragging = false
    img.classList.remove('dragging')
  }
  img.onpointerup = img.onpointercancel = img.onlostpointercapture = stopDrag
  const distance = ([a,b]) => Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)
  let pinchStart, pinchScale
  viewport.addEventListener('touchstart',e => {
    if (e.touches.length !== 2) return
    stopDrag()
    pinchStart = distance(e.touches)
    pinchScale = zoomState.scale
  })
  viewport.addEventListener('touchmove',e => {
    if (e.touches.length !== 2 || !pinchStart) return
    e.preventDefault()
    zoom(pinchScale * distance(e.touches) / pinchStart)
  },{ passive:false })
  lightbox.querySelector('[data-action=closeZoom]').focus()
}

function closeLightbox() {
  if (!lightbox.firstChild) return
  lightbox.replaceChildren()
  drawer.inert = false
  app.inert = !!s.drawer
  zoomOpener?.focus({ preventScroll:true })
  zoomOpener = zoomAction = null
  if (s.view === 'V05') mountReader(dispatch)
}

document.addEventListener('keydown',e => {
  if (!lightbox.firstChild) return
  e.stopImmediatePropagation()
  if (e.key === 'Escape') {
    e.preventDefault()
    if (!e.repeat) closeLightbox()
  } else if (e.key === 'Tab') {
    e.preventDefault()
    const buttons = [...lightbox.querySelectorAll('button')]
    const index = buttons.indexOf(document.activeElement)
    buttons[(index + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus()
  } else if (['+','=','-','0'].includes(e.key)) {
    e.preventDefault()
    zoomAction(e.key === '0' ? 'zoomFit' : e.key === '-' ? 'zoomOut' : 'zoomIn')
  }
},true)

function openDrawer(name,title,html) {
  if (s.view === 'V05') pauseReader()
  if (!s.drawer) focus.saveOpener()
  s.drawer = name
  app.inert = true
  drawer.innerHTML = `<div class="drawer-backdrop"><aside class="drawer-panel" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="row-between"><h2>${esc(title)}</h2>${btn('close','关闭','','ghost','close')}</div>${html}</aside></div>`
  focus.restore()
}

function closeDrawer() {
  if (!s.drawer) return
  if (s.drawer === 'ai_advisor') closeAdvisor()
  if (s.view === 'V05') {
    tutor.stopSpeech()
    mountReader(dispatch)
  }
  s.drawer = null
  drawer.replaceChildren()
  app.inert = false
  focus.restoreOpener()
}

const root = document.documentElement
const fullscreenViews = { V04:'video', V05:'reader' }

function syncFullscreen() {
  const active = !!root.dataset.fullscreenView
  for (const button of document.querySelectorAll('[data-action=fullscreen]')) {
    const label = button.dataset.value === 'reader' ? '全屏阅读 (F)' : '全屏 (F)'
    button.innerHTML = icon(active ? 'minimize' : 'maximize') + esc(active ? '退出全屏' : label)
  }
}

async function toggleFullscreen(value) {
  if (document.fullscreenElement) return document.exitFullscreen()
  if (root.dataset.fullscreenView) delete root.dataset.fullscreenView
  else {
    root.dataset.fullscreenView = value
    // Keep the viewport layout when native fullscreen is blocked.
    try { await root.requestFullscreen?.() } catch {}
  }
  syncFullscreen()
}

document.addEventListener('fullscreenchange',() => {
  if (!document.fullscreenElement) delete root.dataset.fullscreenView
  syncFullscreen()
})

function leaveFullscreen() {
  if (!root.dataset.fullscreenView) return
  delete root.dataset.fullscreenView
  if (document.fullscreenElement === root) document.exitFullscreen().catch(() => {})
}

function render(view = s.view) {
  closeLightbox()
  closeDrawer()
  const changed = s.view !== view
  if (changed) leaveFullscreen()
  const id = !changed && document.activeElement?.dataset?.focusId
  tutor.stopSpeech()
  if (s.stage?.set) tutor.stopRecording(s.stage)
  document.querySelector('#questionAudio')?.pause()
  const old = player()
  if (old) {
    old.onpause = old.ontimeupdate = old.onended = old.onloadedmetadata = null
    old.pause()
  }
  if (s.view === 'V05') pauseReader()
  s.view = view
  app.innerHTML = topbar() + `<main class="main-container stack">${views[view](s.stage)}</main>`
  if (root.dataset.fullscreenView) syncFullscreen()
  syncHash(s)
  if (changed) window.scrollTo(0,0)
  focus.restore(id)
  if (view === 'V04') mountVideo(continuous => dispatch('ended',continuous))
  if (view === 'V05') {
    mountReader(dispatch)
    if (readerMode(s.stage.preferences) !== 'manual') dispatch('replay')
  }
}

async function loadFamily(learnerId = s.learnerId) {
  const { members, activeLearnerId } = await api.members()
  s.members = members
  const learner = members.find(m => m.learnerId === learnerId) ?? members.find(m => m.learnerId === activeLearnerId)
  persist('learnerId',learner.learnerId)
  s.home = { learner, subjects:[] }
  s.stage = s.review = s.subject = s.papers = null
  try { s.home = await api.home() }
  catch (error) {
    if (error.status !== 503) throw error
    toast('学习图谱尚未就绪，可在设置中导入资源')
  }
  if (!learner.enabledSubjects.includes(s.subjectId)) persist('subjectId',learner.enabledSubjects[0] ?? 'english')
}

async function family() {
  await loadFamily()
  render('V01')
}

async function subject(id) {
  persist('subjectId',id)
  s.subject = await api.subjectHome()
  s.stage = s.review = null
  render('V02')
}

async function launch(id,lesson = false) {
  const view = lesson ? await loadLesson(id) : await loadStage(id)
  s.review = null
  render(view)
}

function ask(route,prompt) {
  if (s.view === 'V07' || !s.home) return
  savePosition()
  if (s.view === 'MATH') s.math.helped = true
  if (s.view === 'V06B' && !s.stage.completion) {
    const t = s.stage
    if (t.set) t.drafts[t.questionIndex].assisted = true
    else t.assisted = true
  }
  if (s.view === 'V03') {
    s.review.flipped = true
    s.review.assisted = true
  }
  tutor.startTutor(route)
  render('V07')
  if (prompt) return tutor.sendTurn(prompt)
  if (s.tutor.context) return tutor.sendTurn('请从刚才的卡点开始，一步一步带我想。')
}

async function complete(skippedQuiz = false, continuous = false) {
  const t = s.stage
  const explicitStuckConceptIds = [...new Set([...t.marks.values()].map(m => m.conceptId).filter(Boolean))]
  const workId = t.work.workId, seriesId = t.work.seriesId
  const result = await api.complete(t.lesson ? { workId,seriesId,atomId:t.lesson.primaryAtomId,
    ...(explicitStuckConceptIds.length ? { explicitStuckConceptIds } : {}) } :
    { workId,seriesId,atomId:t.segments[t.segment]?.atomId ?? t.mediaItems[0]?.atomId,
      quizResults:t.results.filter(Boolean), skippedQuiz, explicitStuckConceptIds })
  const { nextItem,extensionSuggestion } = result
  t.completion = result
  Object.assign(t,{ nextItem,extensionSuggestion })
  if (t.lesson) {
    delete s.breakpoints[t.key]
    persist('breakpoints',s.breakpoints)
  }
  if (result.shouldPromptPractice && result.practiceSetId) {
    try { await loadSet(result.practiceSetId,{ nextItem,extensionSuggestion }) }
    catch (error) { render('V06B'); throw error }
  } else if (continuous && nextItem) return launchNext(nextItem)
  render('V06B')
}

function launchNext(item) {
  return item.lessonId ? launch(item.lessonId,true) : launch(item.workId)
}

function finish(continuous = false) {
  if (!continuous && s.stage.questions.length) return render('V06B')
  return complete(continuous,continuous)
}

async function manage(view = 'V08') {
  s.manage = await loadManage(view)
  s.stage = s.review = null
  render(view)
}

const actions = { ...manageActions({ render,openDrawer,ask }), ...settingsActions(render),
  ...bookActions({ openDrawer,ask,subject }), ...paperActions({ render,openDrawer }), ...exerciseActions(render,dispatch) }

async function navigate() {
  leaveFullscreen()
  closeLightbox()
  if (s.view === 'V05') pauseReader()
  const { view,params } = parseRoute(location.hash)
  savePosition()
  if (s.stage) tutor.stopRecording(s.stage)
  if (s.tutor) tutor.closeTutor()
  closeDrawer()
  tutor.stopSpeech()
  app.textContent = '正在加载学习空间…'
  try {
    await loadFamily(params.learnerId)
    if (view === 'V01') return render(view)
    if (view === 'V10') return await actions.category()
    const { workId,subjectId } = params
    if (subjectId || view === 'MATH') persist('subjectId',subjectId || 'math')
    s.subject = await api.subjectHome()
    s.view = 'V02'
    if (view === 'V03') await loadReview(Number(params.minutes) || 10)
    if (view === 'V06A') return await actions.unitPapers(params)
    if (view === 'V06B' && params.setId) await loadSet(params.setId)
    else if (['V04','V05','V06B'].includes(view)) {
      const focus = s.subject.focusMaterial
      const lesson = params.lessonId || (!workId && focus?.currentLesson?.lessonId)
      const id = workId || focus?.cursorWorkId
      if (view === 'V04' && lesson) {
        try { return await launch(lesson,true) }
        catch (error) { if (error.status !== 404) throw error }
        return await launch(lesson)
      }
      if (!id) return render('V02')
      const stage = await loadStage(id)
      return render(view === 'V06B' ? view : stage)
    }
    if (view === 'V07') return ask(params)
    if (['V08','V09'].includes(view)) return await manage(view)
    if (view === 'MATH') s.math = {}
    render(view)
  } catch (error) {
    app.innerHTML = `<main class="main-container stack">${esc(error.message)}${btn('retry','重新加载','','primary')}${btn('family','家庭首页')}</main>`
  }
}

function toggleTV() {
  if (s.drawer === 'debug') closeDrawer()
  persist('displayMode',s.displayMode === 'tv' ? 'desktop' : 'tv')
  document.documentElement.dataset.display = s.displayMode
  if (s.view === 'V10' && s.settings.category === 'debug') return render()
  if (!document.querySelector('.topbar')) return
  const id = document.activeElement?.dataset?.focusId
  document.querySelector('.topbar').outerHTML = topbar()
  const traces = document.querySelector('[data-action=traces]')
  if (traces) traces.hidden = s.displayMode === 'tv'
  else if (s.tutor && s.debugDrawerEnabled && s.displayMode === 'desktop') {
    document.querySelector('main [data-action=back]').insertAdjacentHTML('beforebegin', btn('traces','Debug Traces'))
  }
  focus.restore(id)
}

async function act(action,value,el) {
  const t = s.stage, r = s.review, u = s.tutor, m = s.math
  const video = player()
  if (Object.hasOwn(actions,action)) return actions[action](value,el)
  switch (action) {
    case 'zoom': return openLightbox(value,el.dataset.caption)
    case 'closeZoom': return closeLightbox()
    case 'zoomOut': case 'zoomIn': case 'zoom100': case 'zoomFit': return zoomAction(action)
    case 'fullscreen': return toggleFullscreen(value)
    case 'retry': return navigate()
    case 'family': return family()
    case 'tv': return toggleTV()
    case 'close': return closeDrawer()
    case 'back':
      if (u) {
        tutor.closeTutor()
        return render(u.returnView)
      }
      if (s.view === 'V01') return
      if (t?.set) tutor.stopRecording(t)
      if (t?.set?.setKind === 'unit_paper') return actions.unitPapers(t.set)
      if (s.view === 'V02' || s.view === 'V10') return family()
      savePosition()
      return subject(s.subjectId)
    case 'settings': return actions.category()
    case 'members': return openDrawer('members','切换成员',members())
    case 'member': persist('learnerId',value); return family()
    case 'subject': return subject(value)
    case 'manage': return manage(value || 'V08')
    case 'openSet':
      await loadSet(value,t?.completion ? { nextItem:t.nextItem,extensionSuggestion:t.extensionSuggestion } : {})
      return render('V06B')
    case 'returnPapers':
      tutor.stopRecording(t)
      return actions.unitPapers(t.set)
    case 'continueStage':
      tutor.stopRecording(t)
      if (t.nextItem) return launchNext(t.nextItem)
      if (t.extensionSuggestion) return act('extend',t.work.seriesId)
      return subject(s.subjectId)
    case 'launchLesson': return launch(value,true)
    case 'explore': return openDrawer('free_explore','自由探索',explore(await api.playlists()))
    case 'catalog': {
      const data = await api.playlist(value)
      s.catalogState = { data, query:'', status:'all' }
      return openDrawer('catalog',data.series.title,catalog(data,s.catalogState))
    }
    case 'catalogFilter': {
      if (!s.catalogState) return
      s.catalogState.status = value
      const listEl = document.querySelector('#catalogList')
      if (listEl) listEl.innerHTML = catalogList(s.catalogState.data,s.catalogState)
      for (const b of document.querySelectorAll('#catalogFilters button')) {
        b.className = 'btn btn-' + (b.dataset.value === value ? 'primary btn-sm' : 'outline btn-sm')
      }
      return
    }
    case 'extend': {
      const { playlist,catalogLessons } = await api.extend(value)
      const next = playlist.items.find(item => item.status === 'pending')
      const lesson = catalogLessons?.find(l => l.atomId === next?.atomId)
      return next ? launch(lesson?.lessonId ?? next.workId,!!lesson) : subject(s.subjectId)
    }
    case 'launch': return launch(value)
    case 'review': await loadReview(+value); return render('V03')
    case 'flip': r.flipped = true; return render()
    case 'rate': case 'verified': case 'recall': case 'practice': case 'skip': case 'pass':
      if (!r.batch[r.index]) return
      await advanceReview(action,value)
      return render()
    case 'pauseReader':
      pauseReader()
      return mountReader(dispatch)
    case 'speak':
      if (s.view === 'V05') { pauseReader(); mountReader(dispatch) }
      return tutor.speak(value)
    case 'replay':
      if (video) { video.currentTime = 0; return video.play() }
      if (s.view === 'V05') return playPage(dispatch)
      if (t?.set && !t.completion) {
        const q = t.questions[t.questionIndex], audio = document.querySelector('#questionAudio')
        if (!audio) return tutor.speak(q.audioScript || q.prompt)
        audio.currentTime = 0
        return audio.play()
      }
      if (r?.q?.audioUrl) return document.querySelector('.question audio').play()
      if (r?.batch?.[r.index]) {
        if (!r.q && !r.flipped) {
          r.flipped = true
          render()
        }
        return tutor.speak(r.q?.prompt ?? r.batch[r.index].displayText)
      }
      return
    case 'pause': if (!video) return
      return video.paused ? video.play() : video.pause()
    case 'rewind': if (!video) return
      video.currentTime = Math.max(0,video.currentTime-5); return video.play()
    case 'segment':
      if (t.segment !== +value) {
        t.segment = +value
        t.paused = false
        render()
      }
      return
    case 'finishVideo': video.pause(); return finish()
    case 'ended':
      if (t.segment + 1 < t.segments.length) { t.segment++; return render() }
      return finish(value)
    case 'pref': {
      const next = value === 'videoPlaybackMode'
        ? t.preferences[value] === 'continuous_manual_stop' ? 'episode_intensive' : 'continuous_manual_stop'
        : !t.preferences[value]
      const id = t.work.seriesId
      const { playlist:current, catalogWorks } = await api.playlist(id)
      const preferences = ['manual','auto_turn','repeat_page'].includes(value)
        ? { readerPlaybackMode:value,autoPlayAudio:value !== 'manual' } : { [value]:next }
      const patch = { preferences, expectedVersion:current.version }
      // The first preference write materializes the implicit playlist. Preserve its queue.
      if (!current.version) {
        patch.status = current.status
        if (current.status === 'active') patch.addWorkIds = catalogWorks.filter(w => w.status === 'pending').map(w => w.workId)
      }
      const { playlist } = await api.patch(id,patch)
      t.preferences = playlist.preferences
      if (s.stage !== t || s.drawer || s.view === 'V07') return
      if (video) {
        el.textContent = next === 'continuous_manual_stop' ? '连续播放 · 手动停止' : '单集精学'
        return
      }
      return render()
    }
    case 'page':
      if (t.page + +value >= t.pages.length) return finish()
      t.selection = t.lookup = null
      t.page += +value
      return render()
    case 'sentence': return playPage(dispatch,+value)
    case 'explainPhrase': return explainPhrase(openDrawer)
    case 'coachFollowup': return ask(undefined,t.coachPrompt)
    case 'word': case 'expand': case 'related': case 'dragWords':
    case 'mark': case 'revoke': case 'dismiss': return lookup(action,value)
    case 'option':
      selectOption(u?.variant ?? r?.q ?? t.questions[t.questionIndex],el)
      if (!u && t?.set) t.drafts[t.questionIndex].ids = [...document.querySelectorAll('.quiz-option[aria-pressed=true]')].map(b => b.dataset.value)
      return
    case 'hint': {
      t.assisted = true
      const hint = document.querySelector('#hint')
      hint.hidden = !hint.hidden
      return
    }
    case 'answer': {
      const q = t.questions[t.questionIndex]
      if (scorable(q)) {
        const result = answer(q)
        if (!result) return
        t.results[t.questionIndex] = { ...result, assisted:!!t.assisted, attemptId:crypto.randomUUID() }
      }
      if (t.questionIndex + 1 === t.questions.length) return complete()
      t.questionIndex++
      t.assisted = false
      render()
      return
    }
    case 'skipQuiz': return complete(true)
    case 'finish': return complete()
    case 'ask': return ask()
    case 'traces':
      if (!s.debugDrawerEnabled || s.displayMode === 'tv') return
      await tutor.connect(u)
      const traces = await api.traces(u.sessionId)
      if (u === s.tutor && s.displayMode !== 'tv') openDrawer('debug','Debug Traces',`<pre>${esc(JSON.stringify(traces,null,2))}</pre>`)
      return
    case 'parent':
      await api.humanPass({ conceptId:u.target.conceptId, skillDimension:u.target.skillDimension, confirmedBy:'parent' })
      return toast('已确认本项过关')
    case 'camera': return tutor.camera(el)
    case 'clearPhoto': return tutor.setPhoto()
    case 'upload': return document.querySelector('#file').click()
    case 'mic': return tutor.record(el)
    case 'say': return tutor.sendTurn(value)
    case 'readReply': return u.history.length ? tutor.speak(u.history.at(-1).text) : toast('暂无回复')
    case 'showVariant': return tutor.showVariant()
    case 'requestVariant': return tutor.sendTurn('请出一道可以作答的同类变式题。')
    case 'followup': return tutor.checkVariant()
    case 'math': s.math = {}; return render('MATH')
    case 'think': m.ready = true; return render()
    case 'check':
      m.value = document.querySelector('#math').value
      m.correct = Number(m.value) === 24
      if (!m.correct) m.helped = true
      return render()
    case 'slip': m.slip = true; return render()
    case 'solution': m.solution = true; return render()
    case 'variant':
      document.querySelector('#feedback').textContent = +document.querySelector('#variant').value === 23 ? '答对了 · 23 本' : '试试 3 × 6 + 5'
  }
}

const pending = new Set()
const latestOnly = new Set(['category', 'track', 'period', 'word', 'expand', 'dragWords', 'related', 'replay', 'sentence'])
async function dispatch(action,value,el) {
  if (!latestOnly.has(action) && pending.has(action)) return
  if (['savePaper','saveAnswer','confirmPhotos','analyzePhotos','manualPhotos','answer','skipQuiz','finish','page','finishVideo','ended','rate','verified','recall','pass','practice','skip']
      .some(key => pending.has(key)) && action !== 'replay') return
  if (s.view === 'V05' && ['back','family','member','settings','page','pref','ask','subject'].includes(action)) pauseReader()
  pending.add(action)
  try { await act(action,value,el) }
  catch (error) { if (error.name !== 'AbortError') toast(error.message) }
  finally { pending.delete(action) }
}
document.addEventListener('input',e => {
  if (e.target.id === 'response') s.stage.drafts[s.stage.questionIndex].text = e.target.value
  if (e.target.id === 'queueSearch') actions.queueFilter(undefined,e.target.value)
  if (e.target.id === 'catalogSearch' && s.catalogState) {
    s.catalogState.query = e.target.value
    const listEl = document.querySelector('#catalogList')
    if (listEl) listEl.innerHTML = catalogList(s.catalogState.data,s.catalogState)
  }
})
document.addEventListener('pointerdown',e => {
  const button = e.target.closest('[data-action=voiceAnswer]')
  if (!button || s.stage.recorder?.state === 'recording') return
  const timer = setTimeout(() => {
    if (!button.isConnected) return
    button.dataset.held = 'true'
    dispatch('voiceAnswer','',button)
  },350)
  const end = () => {
    clearTimeout(timer)
    if (button.dataset.held) {
      if (s.stage?.recorder?.state === 'recording') s.stage.recorder.stop()
      else button.dataset.released = 'true'
      setTimeout(() => delete button.dataset.held,0)
    }
    button.onpointerup = button.onpointercancel = null
  }
  button.setPointerCapture(e.pointerId)
  button.onpointerup = button.onpointercancel = end
})
let dragged = false, dragStart
document.addEventListener('mousedown',e => {
  dragStart = e.target.closest('.word-token')
  if (e.shiftKey && dragStart) e.preventDefault()
})
document.addEventListener('mouseup',e => {
  dragged = false
  const root = e.target.closest('.reader-sentence')
  if (!root || e.button !== 0) return
  const range = draggedWords(root,dragStart,e.target.closest('.word-token'))
  if (range) {
    dragged = true
    dispatch('dragWords',range)
  }
})
document.addEventListener('click',e => {
  if (e.target.matches('.lightbox,.lightbox-viewport')) return closeLightbox()
  if (e.target.matches('.drawer-backdrop')) return closeDrawer()
  const el = e.target.closest('[data-action]')
  if (el?.dataset.action === 'word') {
    if (dragged && e.detail) return
    if (e.shiftKey) return dispatch('expand',el.dataset.value)
  }
  if (el && !el.dataset.held) dispatch(el.dataset.action,el.dataset.value,el)
})
document.addEventListener('submit',e => {
  e.preventDefault()
  tutor.sendTurn(document.querySelector('#message').value.trim())
})
document.addEventListener('change',e => {
  if (e.target.id === 'queueUnit') actions.queueFilter(e.target.value,undefined)
  if (e.target.matches('[data-photo-index]')) actions.photoStatus(e.target)
  if (e.target.id === 'handwriting' && e.target.files.length) dispatch('checkWriting','',e.target)
  if (e.target.id === 'file' && e.target.files.length) tutor.upload(e.target.files[0]).catch(error => toast(error.message))
})
window.addEventListener('pagehide',() => {
  savePosition()
  if (s.view === 'V05') pauseReader()
})
document.documentElement.dataset.display = s.displayMode
document.addEventListener('keydown',e => {
  if (e.key.toLowerCase() === 'f' && fullscreenViews[s.view] && !s.drawer && !lightbox.firstChild &&
      !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && !e.target.matches('input,textarea,select,[contenteditable=true]')) {
    e.preventDefault()
    if (!e.repeat) dispatch('fullscreen',fullscreenViews[s.view])
  }
  if ((e.key === ' ' || e.key === 'Enter') && e.target.matches('.word-token')) {
    e.preventDefault()
    if (!e.repeat) e.target.click()
  }
  const echo = document.querySelector('#keyEcho')
  if (echo && !e.target.matches?.('input,textarea')) echo.textContent = e.key
})
window.addEventListener('hashchange',navigate)
navigate()
