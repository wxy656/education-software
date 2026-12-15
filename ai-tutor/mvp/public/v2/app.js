import { state as s, persist } from './state.js'
import { api } from './api.js'
import { esc, btn, toast } from './dom.js'
import { createFocusController } from './focus-controller.js'
import { topbar, members, familyHome, subjectHome, explore, catalog } from './views-home.js'
import { loadReview, reviewView, advanceReview } from './views-review.js'
import { loadStage, videoView, mountVideo, savePosition, readerView, playPage, lookup, quizView, mathView } from './views-stages.js'
import { selectOption, answer, scorable } from './questions.js'
import { parseRoute, syncHash } from './router.js'
import { manageView, loadManage, manageActions } from './views-manage.js'
import { settingsView, settingsActions } from './views-settings.js'
import { closeAdvisor } from './advisor.js'
import * as tutor from './tutor.js'

const app = document.querySelector('#app')
const drawer = document.querySelector('#drawer-root')
const focus = createFocusController(s, dispatch)
const player = () => document.querySelector('#player')
const views = {
  V01:familyHome, V02:subjectHome, V03:reviewView, V04:videoView, V05:readerView, V06:quizView,
  V08:manageView, V09:manageView, V10:manageView, V11:settingsView,
  V07:() => tutor.tutorView(s.tutor), MATH:() => mathView(s.math)
}

function openDrawer(name,title,html) {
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
  s.drawer = null
  drawer.replaceChildren()
  app.inert = false
  focus.restoreOpener()
}

function render(view = s.view) {
  closeDrawer()
  const changed = s.view !== view
  const id = !changed && document.activeElement?.dataset?.focusId
  tutor.stopSpeech()
  const old = player()
  if (old) {
    old.onpause = old.ontimeupdate = old.onended = old.onloadedmetadata = null
    old.pause()
  }
  document.querySelector('#reader-audio')?.pause()
  s.view = view
  app.innerHTML = topbar() + `<main class="main-container stack">${views[view](s.stage)}</main>`
  syncHash(s)
  if (changed) window.scrollTo(0,0)
  focus.restore(id)
  if (view === 'V04') mountVideo(continuous => dispatch('ended',continuous))
  if (view === 'V05' && s.stage.preferences.autoPlayAudio) dispatch('replay')
}

async function loadFamily(learnerId = s.learnerId) {
  const { members, activeLearnerId } = await api.members()
  s.members = members
  const learner = members.find(m => m.learnerId === learnerId) ?? members.find(m => m.learnerId === activeLearnerId)
  persist('learnerId',learner.learnerId)
  s.home = { learner, subjects:[] }
  s.stage = s.review = s.subject = null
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

async function launch(id) {
  const view = await loadStage(id)
  render(view)
}

function ask(route,prompt) {
  if (s.view === 'V07' || !s.home) return
  savePosition()
  if (s.view === 'MATH') s.math.helped = true
  if (s.view === 'V06' && !s.stage.completion) s.stage.assisted = true
  if (s.view === 'V03') {
    s.review.flipped = true
    s.review.assisted = true
  }
  tutor.startTutor(route)
  render('V07')
  if (prompt) return tutor.sendTurn(prompt)
  if (s.tutor.context) tutor.sendTurn('请从刚才的卡点开始，一步一步带我想。')
}

async function complete(skippedQuiz = false, continuous = false) {
  const t = s.stage
  const explicitStuckConceptIds = [...new Set([...t.marks.values()].map(m => m.conceptId).filter(Boolean))]
  t.completion = await api.complete({ workId:t.work.workId, seriesId:t.work.seriesId,
    atomId:t.segments[t.segment]?.atomId ?? t.mediaItems[0]?.atomId,
    quizResults:t.results.filter(Boolean), skippedQuiz, explicitStuckConceptIds })
  if (continuous && t.completion.nextItem) return launch(t.completion.nextItem.workId)
  render('V06')
  if (t.completion.outcome === 'needs_ai_coaching') ask()
}

function finish(continuous = false) {
  if (!continuous && s.stage.questions.length) return render('V06')
  return complete(continuous,continuous)
}

async function manage(view = 'V08',workId) {
  s.manage = await loadManage(view,workId)
  s.stage = s.review = null
  render(view)
}

const actions = { ...manageActions({ render,openDrawer,ask }), ...settingsActions(render) }

async function navigate() {
  const { view,params } = parseRoute(location.hash)
  savePosition()
  if (s.tutor) tutor.closeTutor()
  closeDrawer()
  tutor.stopSpeech()
  app.textContent = '正在加载学习空间…'
  try {
    await loadFamily(params.learnerId)
    if (view === 'V01') return render(view)
    if (view === 'V11') return await actions.category()
    const { workId,subjectId } = params
    if (subjectId || view === 'MATH') persist('subjectId',subjectId || 'math')
    s.subject = await api.subjectHome()
    s.view = 'V02'
    if (view === 'V03') await loadReview(Number(params.minutes) || 10)
    if (['V04','V05','V06'].includes(view)) {
      const id = workId || s.subject.focusMaterial?.cursorWorkId
      if (!id) return render('V02')
      const stage = await loadStage(id)
      return render(view === 'V06' || (view === 'V04' && s.stage.segments.length) ||
        (view === 'V05' && s.stage.pages.length) ? view : stage)
    }
    if (view === 'V07') return ask(params)
    if (['V08','V09','V10'].includes(view)) return await manage(view,workId)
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
  if (s.view === 'V11' && s.settings.category === 'debug') return render()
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
      if (s.view === 'V02' || s.view === 'V11') return family()
      savePosition()
      return subject(s.subjectId)
    case 'settings': return actions.category()
    case 'members': return openDrawer('members','切换成员',members())
    case 'member': persist('learnerId',value); return family()
    case 'subject': return subject(value)
    case 'manage': return manage(value || 'V08')
    case 'paper': return manage('V09',value)
    case 'explore': return openDrawer('free_explore','自由探索',explore(await api.playlists()))
    case 'catalog': {
      const data = await api.playlist(value)
      return openDrawer('catalog',data.series.title,catalog(data))
    }
    case 'extend': {
      const { playlist } = await api.extend(value)
      const next = playlist.items.find(item => item.status === 'pending')
      return next ? launch(next.workId) : subject(s.subjectId)
    }
    case 'launch': return launch(value)
    case 'review': await loadReview(+value); return render('V03')
    case 'flip': r.flipped = true; return render()
    case 'rate': case 'verified': case 'recall': case 'practice': case 'skip': case 'pass':
      if (!r.batch[r.index]) return
      await advanceReview(action,value)
      return render()
    case 'speak': return tutor.speak(value)
    case 'replay':
      if (video) { video.currentTime = 0; return video.play() }
      if (s.view === 'V05') return playPage(tutor.speak)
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
    case 'finishVideo': return finish()
    case 'ended':
      if (t.segment + 1 < t.segments.length) { t.segment++; return render() }
      return finish(value)
    case 'pref': {
      const next = value === 'videoPlaybackMode'
        ? t.preferences[value] === 'continuous_manual_stop' ? 'episode_intensive' : 'continuous_manual_stop'
        : !t.preferences[value]
      const id = t.work.seriesId
      const { playlist:current, catalogWorks } = await api.playlist(id)
      const patch = { preferences:{ [value]:next }, expectedVersion:current.version }
      // The first preference write materializes the implicit playlist. Preserve its queue.
      if (!current.version) {
        patch.status = current.status
        if (current.status === 'active') patch.addWorkIds = catalogWorks.filter(w => w.status === 'pending').map(w => w.workId)
      }
      const { playlist } = await api.patch(id,patch)
      t.preferences = playlist.preferences
      if (video) {
        el.textContent = next === 'continuous_manual_stop' ? '连续播放 · 手动停止' : '单集精学'
        return
      }
      return render()
    }
    case 'page':
      if (t.page + +value >= t.pages.length) return finish()
      t.page += +value
      return render()
    case 'sentence': return playPage(tutor.speak,+value)
    case 'word': case 'mark': case 'revoke': return lookup(action,value)
    case 'dismiss':
      document.querySelector('#lookup').replaceChildren()
      document.querySelector('[data-focus-id="word-'+CSS.escape(value)+'"]').focus()
      return
    case 'option': return selectOption(u?.variant ?? r?.q ?? t.questions[t.questionIndex],el)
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
const latestOnly = new Set(['category', 'track', 'filterSheets', 'period'])
async function dispatch(action,value,el) {
  if (!latestOnly.has(action) && pending.has(action)) return
  if (['answer','skipQuiz','finish','page','finishVideo','ended','rate','verified','recall','pass','practice','skip']
      .some(key => pending.has(key)) && action !== 'replay') return
  pending.add(action)
  try { await act(action,value,el) }
  catch (error) { if (error.name !== 'AbortError') toast(error.message) }
  finally { pending.delete(action) }
}
document.addEventListener('click',e => {
  if (e.target.matches('.drawer-backdrop')) return closeDrawer()
  const el = e.target.closest('[data-action]')
  if (el) dispatch(el.dataset.action,el.dataset.value,el)
})
document.addEventListener('submit',e => {
  e.preventDefault()
  tutor.sendTurn(document.querySelector('#message').value.trim())
})
document.addEventListener('change',e => {
  if (['book','paperWork','externalBook'].includes(e.target.id)) dispatch(e.target.id,e.target.value,e.target)
  if (e.target.id === 'file' && e.target.files.length) tutor.upload(e.target.files[0]).catch(error => toast(error.message))
})
window.addEventListener('pagehide',savePosition)
document.documentElement.dataset.display = s.displayMode
document.addEventListener('keydown',e => {
  const echo = document.querySelector('#keyEcho')
  if (echo && !e.target.matches?.('input,textarea')) echo.textContent = e.key
})
window.addEventListener('hashchange',navigate)
navigate()
