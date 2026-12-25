import { state as s, persist } from './state.js'
import { api } from './api.js'
import { icon } from './icons.js'
import { esc, btn, buttonLabel, byId, toast } from './dom.js'
import { createFocusController } from './focus-controller.js'
import { renderHeader, renderMobileTabbar, renderLearnView, loadLearn, bookActions, seriesIntro } from './views-home.js'
import { loadDeck, deckActions, deckSpeech, currentDeckItem, searchDeck, addPlaceholder } from './deck.js'
import { loadReview, reviewView, advanceReview } from './views-review.js'
import { loadStage, loadLesson, videoView, mountVideo, savePosition, readerView, playPage, lookup, quizView, quizProgress, mathView } from './views-stages.js'
import { selectOption, answer, scorable } from './questions.js'
import { loadPapers, papersView, paperActions, closePhotoGrade } from './views-papers.js'
import { loadSet, exerciseActions, activeExercise } from './exercises.js'
import { atlasActions, highlightAtlas, searchAtlas } from './views-atlas.js'
import { parseRoute, syncHash } from './router.js'
import { manageView, loadManage, manageActions } from './views-manage.js'
import { settingsView, settingsActions } from './views-settings.js'
import { closeAdvisor, pauseAdvisor } from './advisor.js'
import { searchCatalog, clearCatalogSearchDropdown, resetCatalogState } from './views-catalog.js'
import { toggleReaderDeck, readerMode, pauseReader, mountReader, explainPhrase, draggedWords } from './reader.js'
import * as tutor from './tutor.js'

const app = document.querySelector('#app')
const drawer = document.querySelector('#drawer-root')
const confirmRoot = document.querySelector('#confirm-root')
const focus = createFocusController(s, dispatch)
const player = () => document.querySelector('#player')
const views = {
  learn:renderLearnView, assess:() => papersView(s.papers), plan:manageView,
  review:reviewView, video:videoView, reader:readerView, quiz:quizView,
  settings:settingsView, math:() => mathView(s.math)
}

const lightbox = document.querySelector('#lightbox-root')
let zoomOpener, zoomAction

function openLightbox(src, caption) {
  if (s.stageKind === 'reader') pauseReader()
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
  if (!s.drawer && s.stageKind === 'reader') mountReader(dispatch)
}

let confirmOpener

function openConfirm({ title, body, hint = '', confirmLabel = '确认', confirmStyle = 'primary', onConfirm }) {
  confirmOpener = document.activeElement
  s.confirm = { title, body, hint, confirmLabel, confirmStyle, onConfirm }
  app.inert = true
  if (drawer) drawer.inert = true
  if (confirmRoot) {
    confirmRoot.innerHTML = `<div class="confirm-backdrop" role="presentation"><div class="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirmTitle">
      <h3 id="confirmTitle">${esc(title)}</h3>
      <p class="confirm-body">${esc(body)}</p>
      ${hint ? `<p class="confirm-hint muted">${esc(hint)}</p>` : ''}
      <div class="confirm-actions row">
        ${btn('confirmModalCancel','取消','','outline')}
        ${btn('confirmModalAccept',confirmLabel,'',confirmStyle)}
      </div></div></div>`
    confirmRoot.querySelector?.('[data-action=confirmModalAccept]')?.focus?.()
  }
}

function closeConfirm() {
  if (!s.confirm) return
  s.confirm = null
  if (confirmRoot) {
    if (confirmRoot.replaceChildren) confirmRoot.replaceChildren()
    else confirmRoot.innerHTML = ''
  }
  if (drawer) drawer.inert = false
  app.inert = !!s.drawer
  confirmOpener?.focus?.({ preventScroll:true })
  confirmOpener = null
}

document.addEventListener('keydown',e => {
  if (lightbox?.firstChild) {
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
    return
  }
  if (!s.confirm) return
  if (e.key === 'Escape') {
    e.stopImmediatePropagation()
    e.preventDefault()
    if (!e.repeat) closeConfirm()
  } else if (e.key === 'Tab') {
    const buttons = [...(confirmRoot?.querySelectorAll?.('button') ?? [])]
    if (!buttons.length) return
    e.stopImmediatePropagation()
    e.preventDefault()
    const index = buttons.indexOf(document.activeElement)
    buttons[(index + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus()
  }
},true)

function openDrawer(name,title,html,wide = false) {
  if (s.drawer && s.drawer !== name) closeDrawer()
  if (s.stageKind === 'reader') pauseReader()
  if (!s.drawer) focus.saveOpener()
  s.drawer = name
  app.inert = true
  drawer.innerHTML = `<div class="drawer-backdrop"><aside class="drawer-panel${wide ? ' drawer-panel--wide' : ''}${name === 'queue_editor' ? ' drawer-panel--split' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="drawer-head row-between"><h2>${esc(title)}</h2>${btn('closeDrawer','关闭','','ghost','close')}</div>${html}</aside></div>`
  focus.restore()
}

function closeDrawer() {
  if (!s.drawer) return
  if (s.drawer === 'atlas_node') {
    tutor.stopSpeech()
    if (s.atlasScan?.quiz) tutor.stopRecording(s.atlasScan.quiz)
    s.atlasScan = s.atlasReplay = s.atlasSources = null
  }
  if (s.drawer === 'ai_copilot') tutor.closeTutor()
  if (s.drawer === 'advisor') pauseAdvisor()
  if (s.drawer === 'photo_grade') closePhotoGrade()
  if (s.stageKind === 'reader') {
    tutor.stopSpeech()
    mountReader(dispatch)
  }
  s.drawer = null
  drawer.replaceChildren()
  app.inert = false
  focus.restoreOpener()
}

const root = document.documentElement
const viewport = window.visualViewport
if (viewport) {
  function updateViewport() {
    root.style.setProperty('--vvh',viewport.height+'px')
    root.style.setProperty('--kb-offset',Math.max(0,window.innerHeight-viewport.height-viewport.offsetTop)+'px')
  }
  viewport.addEventListener('resize',updateViewport)
  viewport.addEventListener('scroll',updateViewport)
  updateViewport()
}
const planHeader = new ResizeObserver(([entry]) => {
  app.style.setProperty('--plan-top',entry.target.offsetHeight+'px')
})
const fullscreenViews = { video:'video', reader:'reader' }

function syncFullscreen() {
  const active = !!root.dataset.fullscreenView
  for (const button of document.querySelectorAll('[data-action=fullscreen]')) {
    const label = button.dataset.value === 'reader' ? '全屏阅读 (F)' : '全屏 (F)'
    button.innerHTML = icon(active ? 'minimize' : 'maximize') + buttonLabel(active ? '退出全屏' : label)
  }
}

async function toggleFullscreen(value) {
  if (document.fullscreenElement) return document.exitFullscreen()
  if (root.dataset.fullscreenView) delete root.dataset.fullscreenView
  else {
    root.dataset.fullscreenView = value
    const enterVideo = () => {
      const player = document.querySelector('#player')
      if (value === 'video' && player?.webkitEnterFullscreen) {
        player.webkitEnterFullscreen()
        delete root.dataset.fullscreenView
      }
    }
    if (root.requestFullscreen) {
      try { await root.requestFullscreen() } catch { enterVideo() }
    } else enterVideo()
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

let rendered
function render(kind) {
  closeConfirm()
  closeLightbox()
  closeDrawer()
  if (kind) {
    if (s.layer === 'L1') {
      s.returnTab = s.mainTab
      closeAdvisor()
    }
    s.layer = 'L2'
    s.stageKind = kind
  }
  const view = s.stageKind ?? s.mainTab
  const changed = rendered !== view
  if (changed) leaveFullscreen()
  const id = !changed && document.activeElement?.dataset?.focusId
  tutor.stopSpeech()
  if (s.stage?.set) tutor.stopRecording(s.stage)
  if (rendered === 'reader') pauseReader()
  if (player()) {
    const old = player()
    old.onpause = old.ontimeupdate = old.onended = old.onloadedmetadata = null
    old.pause()
  }
  root.dataset.space = s.spaceId
  root.dataset.display = s.displayMode
  const bodyHtml = views[view](s.stage)
  app.innerHTML = `${renderHeader()}<main class="main-container">${bodyHtml}</main>${renderMobileTabbar()}`
  planHeader.disconnect()
  if (view === 'plan') planHeader.observe(app.querySelector('.topbar'))
  rendered = view
  if (root.dataset.fullscreenView) syncFullscreen()
  syncHash(s)
  if (changed) window.scrollTo(0,0)
  focus.restore(id)
  if (view === 'video') mountVideo(continuous => dispatch('ended',continuous))
  if (view === 'reader') {
    mountReader(dispatch)
    if (readerMode(s.stage.preferences) !== 'manual') dispatch('replayMedia')
  }
}

async function loadFamily(learnerId = s.learnerId) {
  const { members, activeLearnerId } = await api.members()
  s.members = members
  const learner = members.find(m => m.learnerId === learnerId) ?? members.find(m => m.learnerId === activeLearnerId) ?? members[0]
  if (s.learnerId !== learner.learnerId) {
    resetAtlas()
    resetCatalogState()
  }
  persist('learnerId',learner.learnerId)
  s.home = { learner, subjects:[] }
  s.spaceHomes = {}
  s.stage = s.deck = s.review = s.subject = s.papers = s.manage = null
  try { s.home = await api.home() }
  catch (error) {
    if (error.status !== 503) throw error
    toast('学习图谱尚未就绪，可在设置中导入资源')
  }
  if (s.spaceId !== 'all' && !learner.enabledSubjects.includes(s.spaceId)) persist('spaceId',learner.enabledSubjects[0] ?? 'all')
}

async function switchTab(value,params) {
  const [tab,sub] = value.split(':')
  if (sub) s.planSubTab = sub
  if (tab !== 'plan' || s.planSubTab !== 'schedule') closeAdvisor()
  if (tab === 'learn') {
    if (s.spaceId === 'all') s.home = await loadLearn()
    else s.subject = await loadLearn()
  } else if (tab === 'plan') s.manage = await loadManage()
  else s.papers = await loadPapers(params)
  if (s.stage) tutor.stopRecording(s.stage)
  s.mainTab = tab
  s.layer = 'L1'
  s.stageKind = s.stage = s.deck = s.review = null
  render()
}

async function launch(id,lesson = false,quiz = false) {
  const view = lesson ? await loadLesson(id) : await loadStage(id)
  closeDrawer()
  s.review = null
  if (!quiz && s.stage.series?.subjectId === 'math' && !s.stage.reader && !s.stage.segments.length && !s.stage.questions.length)
    return openMath()
  render(quiz ? 'quiz' : { V04:'video',V05:'reader',V06B:'quiz' }[view])
}

function ask(route,prompt) {
  if (s.tutor || !s.home) return
  savePosition()
  byId('questionAudio')?.pause()
  if (s.stageKind === 'math' && !s.math.correct) s.math.hinted = true
  if (s.stageKind === 'quiz' && !s.stage.completion) {
    const t = s.stage
    if (t.questions.length) t.drafts[t.questionIndex].assisted = true
  }
  if (s.review && s.reviewTab === 'course') {
    s.review.assisted = true
    if (!s.review.q && !s.review.flipped) {
      s.review.flipped = true
      render()
    }
  }
  return tutor.openTutorDrawer(openDrawer,{ ...route,prompt })
}

async function complete(skippedQuiz = false, continuous = false) {
  const t = s.stage
  const explicitStuckConceptIds = [...new Set([...t.marks.values()].map(m => m.conceptId).filter(Boolean))]
  const workId = t.work.workId, seriesId = t.work.seriesId
  const result = await api.complete({
    subjectId:t.work.subjectId ?? t.series?.subjectId,workId,seriesId,explicitStuckConceptIds,
    atomId:t.lesson?.primaryAtomId ?? t.segments[t.segment]?.atomId ?? t.mediaItems[0]?.atomId,
    ...(!t.lesson && { quizResults:t.results,skippedQuiz })
  })
  if (s.stage !== t) return
  const { nextItem,extensionSuggestion } = result
  t.completion = result
  Object.assign(t,{ nextItem,extensionSuggestion })
  if (t.key) {
    delete s.breakpoints[t.key]
    persist('breakpoints',s.breakpoints)
  }
  if (result.shouldPromptPractice && result.practiceSetId) {
    try { await loadSet(result.practiceSetId,{ concepts:t.concepts,series:t.series,nextItem,extensionSuggestion }) }
    catch (error) { render('quiz'); throw error }
  } else if (continuous && nextItem) return launchNext(nextItem)
  render('quiz')
}

function launchNext(item) {
  return item.lessonId ? launch(item.lessonId,true) : launch(item.workId)
}

function finish(continuous = false) {
  if (!continuous && s.stage.questions.length) return render('quiz')
  return complete(continuous,continuous)
}

function resetAtlas() {
  Object.assign(s,{ atlasSubjectId:'',atlasSeriesId:'all',atlasModuleId:'',atlasGroupId:'',atlasQuizReturn:null,
    atlasQuery:'',atlasStatusFilter:'all',atlasZoom:1,atlasOverlay:'',atlasMistakes:false,atlasMatches:null,
    atlasPlatform:'',atlasWord:'',atlasNode:null })
}

const atlas = atlasActions({ render,openDrawer,closeDrawer,switchTab,focus })
const actions = {
  ...atlas,
  ...deckActions({ render,ask }),
  ...manageActions({ render,openDrawer,closeDrawer,ask,openConfirm,closeConfirm }),
  ...settingsActions(render,loadFamily),
  ...bookActions({ openDrawer,ask,refresh:() => switchTab(s.mainTab),render }),
  ...paperActions({ render,openDrawer,closeDrawer }),
  ...exerciseActions(render,dispatch,atlas.atlasShowCard,atlas.atlasScored)
}

function openMath() {
  s.math = { step:1,value:'',variantVal:'' }
  render('math')
}

function resetAssessFilters(seriesId = '') {
  s.assessSeriesId = seriesId
  s.assessUnitFilter = undefined
  s.assessStatusFilter = 'all'
}

async function navigate() {
  leaveFullscreen()
  closeConfirm()
  closeLightbox()
  savePosition()
  if (s.stageKind === 'reader') pauseReader()
  if (s.stage) tutor.stopRecording(s.stage)
  closeDrawer()
  closeAdvisor()
  tutor.stopSpeech()
  app.textContent = '正在加载学习空间…'
  const route = parseRoute(location.hash)
  const { params,space,mainTab,sub,stageKind,reviewTab,category,openTutor } = route
  try {
    await loadFamily(params.learnerId)
    s.layer = 'L1'
    s.mainTab = mainTab ?? (params.setId ? 'assess' : 'learn')
    s.stageKind = null
    if (space || stageKind === 'math') persist('spaceId',space || 'math')
    if (location.hash.toLowerCase().split('?')[0] === '#v02' && s.spaceId === 'all') persist('spaceId',s.subjectId)
    if (mainTab) {
      if (mainTab === 'assess') {
        s.assessSpaceFilter = 'all'
        resetAssessFilters()
      }
      if (sub) s.planSubTab = sub
      if (sub === 'insights') {
        resetAtlas()
        Object.assign(s,{ insightsMode:route.view,atlasSubjectId:route.atlasSubject || s.subjectId,
          atlasSeriesId:route.seriesId || 'all',atlasModuleId:route.module || '',atlasGroupId:route.group || '' })
      }
      await switchTab(mainTab,params)
      if (openTutor) await ask(params)
    } else if (stageKind === 'settings') await actions.category(category)
    else if (stageKind === 'math') openMath()
    else if (stageKind === 'review') await act(reviewTab === 'deck' ? 'openDeck' : 'review',params.minutes || 5)
    else if (params.setId) {
      if (params.setId.startsWith('atlas-quiz:')) s.atlasQuizReturn = history.state
      await act('openQuizSet',params.setId)
    }
    else {
      const focus = !params.workId && !params.lessonId && (await api.subjectHome()).focusMaterial
      const lesson = params.lessonId || focus?.currentLesson?.lessonId
      const id = params.workId || focus?.cursorWorkId
      if (!lesson && !id) return await switchTab('learn')
      try { await launch(lesson || id,!!lesson,stageKind === 'quiz') }
      catch (error) {
        if (!lesson || error.status !== 404) throw error
        await launch(id || lesson,false,stageKind === 'quiz')
      }
    }
  } catch (error) {
    app.innerHTML = `<main class="main-container stack">${esc(error.message)}${btn('retry','重新加载','','primary')}${btn('family','家庭首页')}${btn('openSettings','设置')}</main>`
  }
}

function toggleTV() {
  if (s.drawer === 'debug') closeDrawer()
  persist('displayMode',s.displayMode === 'tv' ? 'desktop' : 'tv')
  root.dataset.display = s.displayMode
  if (s.stageKind === 'settings' && s.settings.category === 'debug' && !s.drawer) return render()
  const bar = app.querySelector('header')
  if (bar) bar.outerHTML = renderHeader()
  const traces = drawer.querySelector('[data-action=traces]')
  if (traces) traces.hidden = s.displayMode === 'tv'
  focus.restore()
}

async function act(action,value,el) {
  const t = s.stage, r = s.review, u = s.tutor, m = s.math
  const video = player()
  if (action === 'extendSeries' && s.layer === 'L2') action = 'extend'
  if (Object.hasOwn(actions,action)) return actions[action](value,el)
  switch (action) {
    case 'zoom': return openLightbox(value,el.dataset.caption)
    case 'closeZoom': return closeLightbox()
    case 'zoomOut': case 'zoomIn': case 'zoom100': case 'zoomFit': return zoomAction(action)
    case 'fullscreen': return toggleFullscreen(value)
    case 'retry': return navigate()
    case 'family': persist('spaceId','all'); history.replaceState(null,'','#learn'); return navigate()
    case 'tv': return toggleTV()
    case 'closeDrawer': return closeDrawer()
    case 'confirmModalCancel': return closeConfirm()
    case 'confirmModalAccept': {
      const onConfirm = s.confirm?.onConfirm
      closeConfirm()
      return onConfirm?.()
    }
    case 'openSeriesIntro': return openDrawer('series_intro','资料简介',seriesIntro(value, el?.closest?.('[data-subject-id]')?.dataset?.subjectId))
    case 'switchTab': return switchTab(value)
    case 'goLearnTab': byId('toast').hidden = true; return switchTab('learn')
    case 'setAssessSpaceFilter':
      s.assessSpaceFilter = value
      resetAssessFilters()
      return render()
    case 'selectAssessSeries':
      resetAssessFilters(value)
      return render()
    case 'selectUnit':
      s.assessUnitFilter = value
      return render()
    case 'setAssessStatusFilter':
      s.assessStatusFilter = value
      return render()
    case 'selectSpace':
      resetAtlas()
      resetCatalogState()
      persist('spaceId',value)
      s.assessSpaceFilter = s.insightsSpaceFilter = 'all'
      resetAssessFilters()
      s.papers = s.subject = null
      return switchTab(s.mainTab)
    case 'switchMember':
      await loadFamily(value)
      return switchTab('learn')
    case 'exitStage':
      if (t?.set?.setId.startsWith('atlas-quiz:')) return atlas.atlasReturn()
      savePosition()
      video?.pause()
      await actions.saveProgress()
      return switchTab(s.returnTab)
    case 'openSettings': case 'openSettingsMembers': return actions.category()
    case 'openQuizSet':
      try {
        await loadSet(value,t?.completion ? { nextItem:t.nextItem,extensionSuggestion:t.extensionSuggestion } : {})
      } catch (error) {
        if (String(value).startsWith('atlas-quiz:') && error.status === 404) {
          s.stage = { expiredAtlasQuiz:true,work:{ title:'图鉴小测验' } }
          s.review = null
          return render('quiz')
        }
        throw error
      }
      return render('quiz')
    case 'continueStage':
      tutor.stopRecording(t)
      if (t.nextItem) return launchNext(t.nextItem)
      if (t.extensionSuggestion) return act('extend',t.work.seriesId)
      return switchTab(s.returnTab)
    case 'launchLesson': return launch(value,true)
    case 'launchWork': return launch(value)
    case 'extend': {
      const { playlist,catalogLessons } = await api.extend(value,{},t.work.subjectId ?? t.series?.subjectId)
      const next = playlist.items.find(item => item.status === 'pending')
      const lesson = catalogLessons?.find(l => l.atomId === next?.atomId)
      return next ? launch(lesson?.lessonId ?? next.workId,!!lesson) : switchTab(s.returnTab)
    }
    case 'openDeck':
      await loadDeck()
      s.reviewMinutesDraft = Number(value) || s.reviewMinutesDraft
      s.reviewTab = 'deck'
      return render('review')
    case 'switchReviewTab':
      if (value === s.reviewTab) return
      if (value === 'deck' && !s.deck) await loadDeck()
      if (value === 'course' && !r) await loadReview(s.reviewMinutesDraft)
      s.reviewTab = value
      return render()
    case 'startReviewSelected': case 'review':
      await loadReview(Number(value) || s.reviewMinutesDraft)
      s.reviewTab = 'course'
      return render('review')
    case 'flip': r.flipped = true; return render()
    case 'rate': case 'verified': case 'recall': case 'practice': case 'skip': case 'pass':
      if (action === 'skip' && s.stageKind === 'review' && s.reviewTab === 'deck') return actions.deckSkip()
      if (!r.batch[r.index]) return
      await advanceReview(action,value)
      return render()
    case 'pauseReader':
      pauseReader()
      return mountReader(dispatch)
    case 'speak':
      if (s.stageKind === 'reader' && !s.drawer) { pauseReader(); mountReader(dispatch) }
      return tutor.speak(value)
    case 'replayMedia':
      if (s.atlasScan?.quiz) {
        const q = s.atlasScan.quiz.questions[0]
        return byId('questionAudio') ? byId('questionAudio').play() : tutor.speak(q.audioScript || q.prompt)
      }
      if (u) return tutor.speak(u.variant?.prompt ?? u.excerpt)
      if (s.stageKind === 'review' && s.reviewTab === 'deck') {
        const word = deckSpeech()
        if (word) return tutor.speak(word)
        return
      }
      if (video) { video.currentTime = 0; return video.play() }
      if (s.stageKind === 'reader') return playPage(dispatch)
      if (t && !t.completion && t.questions[t.questionIndex]) {
        const q = t.questions[t.questionIndex], audio = document.querySelector('#questionAudio')
        if (!audio) return tutor.speak(q.audioScript || q.prompt)
        audio.currentTime = 0
        return audio.play()
      }
      if (r?.q?.audioUrl) {
        const audio = byId('questionAudio')
        audio.currentTime = 0
        return audio.play()
      }
      if (r?.batch?.[r.index]) return tutor.speak(r.q?.prompt ?? r.batch[r.index].displayText)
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
      const sid = t.work.subjectId ?? t.series?.subjectId
      const { playlist:current, catalogWorks, catalogLessons } = await api.playlist(id,sid)
      const preferences = ['manual','auto_turn','repeat_page'].includes(value)
        ? { readerPlaybackMode:value,autoPlayAudio:value !== 'manual' } : { [value]:next }
      const patch = { preferences, expectedVersion:current.version }
      // The first preference write materializes the implicit playlist. Preserve its queue.
      if (!current.version) {
        patch.status = current.status
        if (current.status === 'active') {
          const pending = row => !['completed','external_completed'].includes(row.status)
          if (catalogLessons?.length) patch.addItems = catalogLessons.filter(pending).map(({ workId,atomId }) => ({ workId,atomId }))
          else patch.addWorkIds = catalogWorks.filter(pending).map(w => w.workId)
        }
      }
      const { playlist } = await api.patch(id,patch,sid)
      t.preferences = playlist.preferences
      if (s.stage !== t || s.drawer || s.tutor) return
      if (video) {
        el.textContent = next === 'continuous_manual_stop' ? '播放模式：连续连播' : '播放模式：单集精学'
        return
      }
      return render()
    }
    case 'page':
      if (t.page + +value >= t.pages.length) return finish()
      t.pickEnd = false
      t.selection = t.lookup = null
      t.page += +value
      return render()
    case 'sentence': return playPage(dispatch,+value)
    case 'explainPhrase': return explainPhrase(openDrawer)
    case 'coachFollowup': return ask(undefined,t.coachPrompt)
    case 'addToDeck': case 'removeFromDeck': return toggleReaderDeck(action)
    case 'word': case 'pickEnd': case 'expand': case 'related': case 'dragWords':
    case 'mark': case 'revoke': case 'dismiss': return lookup(action,value)
    case 'option':
      selectOption(u?.variant ?? r?.q ?? activeExercise().questions[activeExercise().questionIndex],el)
      if (!u) {
        const stage = activeExercise()
        const draft = r?.q ? r.singleDraft : stage.drafts[stage.questionIndex]
        draft.ids = [...el.closest('.question').querySelectorAll('.quiz-option[aria-pressed=true]')].map(b => b.dataset.value)
        if (!r?.q && !stage.set) byId('quizProgress').innerHTML = quizProgress(stage)
      }
      return
    case 'hint': {
      t.drafts[t.questionIndex].assisted = true
      const hint = document.querySelector('#hint')
      hint.hidden = !hint.hidden
      return
    }
    case 'answer': {
      const q = t.questions[t.questionIndex]
      if (scorable(q) && !t.drafts[t.questionIndex].ids.length) return toast('请先选择答案')
      if (t.questionIndex+1 === t.questions.length) {
        const missing = t.questions.findIndex((row,i) => scorable(row) && !t.drafts[i].ids.length)
        if (missing >= 0) return actions.goItem(missing)
        t.results = t.questions.flatMap((row,i) => {
          const d = t.drafts[i]
          return scorable(row) ? [{ ...answer(row,d.ids),assisted:!!d.assisted,attemptId:crypto.randomUUID() }] : []
        })
        return complete()
      }
      t.questionIndex++
      render()
      return
    }
    case 'skipQuiz': return complete(true)
    case 'finish': return complete()
    case 'openTutor':
      if (s.stageKind === 'review' && s.reviewTab === 'deck' && currentDeckItem()) return actions.deckAskAi()
      return ask(undefined,value)
    case 'sendTutor': return tutor.sendTurn(byId('tutorInput').value.trim())
    case 'traces':
      if (!s.debugDrawerEnabled || s.displayMode === 'tv') return
      await tutor.connect(u)
      const traces = await api.traces(u.sessionId)
      if (u === s.tutor && s.displayMode !== 'tv') openDrawer('debug','Debug Traces',`<pre>${esc(JSON.stringify(traces,null,2))}</pre>`)
      return
    case 'parent':
      await api.humanPass({ conceptId:u.target.conceptId, skillDimension:u.target.skillDimension, confirmedBy:'parent' },u.subjectId)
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
    case 'openMathStage': return openMath()
    case 'mathNextStep':
      if (m.step === 1 || m.step === 3) { m.step++; render() }
      return
    case 'checkMathAnswer':
      m.correct = Number(m.value) === 24
      if (m.correct) m.step = 3
      else {
        m.hinted = m.showHint = true
        toast('得数还差一点，先看分步提示再试试')
      }
      return render()
    case 'toggleMathHint': m.hinted = true; m.showHint = !m.showHint; return render()
    case 'slip': m.slip = !m.slip; return render()
    case 'checkMathVariant':
      m.solved = Number(m.variantVal) === 23
      m.feedback = m.solved ? '答对了 · 23 本' : '试试 3 × 6 + 5'
      return render()
  }
}

const pending = new Set()
const latestOnly = new Set(['category', 'word', 'expand', 'dragWords', 'related', 'replayMedia', 'sentence'])
async function dispatch(action,value,el) {
  if (!latestOnly.has(action) && pending.has(action)) return
  if (['exitStage','saveAnswer','confirmPhotoGrade','answer','skipQuiz','finish','page','finishVideo','ended','rate','verified','recall','pass','practice','skip',
    'switchReviewTab','openDeck','review','startReviewSelected','deckAdd','deckRate','deckMarkMastered','deckDelete','deckResume','deckSaveMeaning',
    'addToDeck','removeFromDeck','mark','revoke','atlasRate','atlasSingle','atlasReset','atlasMark','atlasTest','atlasPass','atlasAll','atlasRetryWrong','atlasReopenQuiz','atlasTier','atlasPage']
      .some(key => pending.has(key)) && action !== 'replayMedia') return
  if (s.stageKind === 'reader' && ['exitStage','page','pref','openTutor'].includes(action)) pauseReader()
  if (s.stageKind === 'reader' && (action === 'page' || action === 'pref')) {
    tutor.unlockAudio(byId('reader-audio') ?? undefined)
  }
  pending.add(action)
  try { await act(action,value,el) }
  catch (error) { if (error.name !== 'AbortError') toast(error.message) }
  finally { pending.delete(action) }
}
document.addEventListener('input',e => {
  if (e.target.id === 'atlasScopeSearch') {
    const query = e.target.value.trim().toLowerCase()
    for (const section of document.querySelectorAll('.atlas-scope-popover section')) {
      for (const row of section.querySelectorAll('.atlas-family')) row.hidden = !row.textContent.toLowerCase().includes(query)
      section.hidden = !section.querySelector('.atlas-family:not([hidden])')
    }
  }
  if (e.target.id === 'atlasSearch' || e.target.id === 'atlasWords') searchAtlas(e.target)
  if (e.target.id === 'catalogSearch') searchCatalog(e.target.value)
  if (e.target.id === 'deckSearch') searchDeck(e.target.value)
  if (e.target.id === 'response') activeExercise().drafts[activeExercise().questionIndex].text = e.target.value
  if (e.target.id === 'queueSearch') actions.queueFilter(undefined,e.target.value)
  if (e.target.id === 'mathAnswerInput') s.math.value = e.target.value
  if (e.target.id === 'mathVariantInput') {
    s.math.variantVal = e.target.value
    byId('mathVariantFeedback').textContent = ''
  }
})
document.addEventListener('focusin',e => {
  const stop = e.target.closest?.('.metro-stop')
  if (stop) highlightAtlas(stop)
})
document.addEventListener('pointerdown',e => {
  const button = e.target.closest('[data-action=voiceAnswer]')
  if (!button || !e.isPrimary || e.button !== 0 || activeExercise().recorder?.state === 'recording') return
  const timer = setTimeout(() => {
    if (!button.isConnected) return
    button.dataset.held = 'true'
    dispatch('voiceAnswer','',button)
  },350)
  const end = () => {
    clearTimeout(timer)
    if (button.dataset.held) {
      if (activeExercise()?.recorder?.state === 'recording') activeExercise().recorder.stop()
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
  const scope = byId('atlasScope')
  if (scope?.open && (!scope.contains(e.target) || e.target.closest('[data-action=atlasSeries]'))) scope.open = false
  if (s.catalogSearchHits !== null && !e.target.closest?.('.catalog-search-wrap')) clearCatalogSearchDropdown()
  if (e.target.matches('.confirm-backdrop')) return closeConfirm()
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
  if (e.target.id === 'dialogue') dispatch('sendTutor')
})
document.addEventListener('change',e => {
  if (e.target.id === 'deckAddSubject') byId('deckAddWord').placeholder = addPlaceholder(e.target.value)
  if (e.target.id === 'queueUnit') actions.queueFilter(e.target.value,undefined)
  if (e.target.id === 'advisorSubject') dispatch('advisorSubject')
  if (e.target.id === 'handwriting' && e.target.files.length) dispatch('checkWriting','',e.target)
  if (e.target.id === 'file' && e.target.files.length) tutor.upload(e.target.files[0]).catch(error => toast(error.message))
})
window.addEventListener('pagehide',() => {
  savePosition()
  if (s.stageKind === 'reader') pauseReader()
})
document.documentElement.dataset.display = s.displayMode
document.addEventListener('keydown',e => {
  if (e.key === 'Escape' && s.catalogSearchHits !== null) {
    clearCatalogSearchDropdown()
    return
  }
  if (e.key === 'Escape' && byId('atlasScope')?.open) {
    const scope = byId('atlasScope')
    scope.open = false
    scope.querySelector('summary').focus()
    return
  }
  if (s.atlasScan?.quiz && e.key.toLowerCase() === 'r' && !e.target.matches('input,textarea')) dispatch('replayMedia')
  if (e.key === 'Enter' && !e.isComposing && ['deckAddWord','deckAddMeaning','deckEditMeaning'].includes(e.target.id)) {
    e.preventDefault()
    if (!e.repeat) dispatch(e.target.id === 'deckEditMeaning' ? 'deckSaveMeaning' : 'deckAdd')
    return
  }
  if (e.key === 'Enter' && !e.isComposing && e.target.id === 'advisorInput' && !e.shiftKey) {
    e.preventDefault()
    if (!e.repeat) dispatch('advisorSend')
    return
  }
  if (e.key === 'Enter' && !e.isComposing && e.target.id === 'tutorInput') {
    e.preventDefault()
    if (!e.repeat) dispatch('sendTutor')
  }
  if (e.key.toLowerCase() === 'f' && fullscreenViews[s.stageKind] && !s.drawer && !lightbox.firstChild &&
      !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && !e.target.matches('input,textarea,select,[contenteditable=true]')) {
    e.preventDefault()
    if (!e.repeat) dispatch('fullscreen',fullscreenViews[s.stageKind])
  }
  if (e.key === ' ' && e.target.matches('.word-token')) {
    e.preventDefault()
    if (!e.repeat) e.target.click()
  }
  const echo = document.querySelector('#keyEcho')
  if (echo && !e.target.matches?.('input,textarea')) echo.textContent = e.key
})
window.addEventListener('hashchange',navigate)
navigate()
