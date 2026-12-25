import assert from 'node:assert/strict'
import test from 'node:test'
import { nearestIndex, shortcut } from '../../mvp/public/v2/focus-controller.js'
import { api, stream } from '../../mvp/public/v2/api.js'
import { question, scorable, scoreItem, answer, selectOption } from '../../mvp/public/v2/questions.js'

test('TV navigation uses geometry before document order and respects drawer shortcuts', () => {
  const rects = [[80,80],[0,0],[0,80],[80,0]].map(([left,top]) => ({ left,top,width:40,height:40 }))
  assert.equal(nearestIndex(rects,0,'ArrowLeft'),2)
  assert.equal(nearestIndex(rects,0,'ArrowUp'),3)
  assert.equal(nearestIndex(rects,1,'ArrowDown'),2)
  assert.equal(nearestIndex(rects,1,'ArrowRight'),3)
  assert.equal(nearestIndex([{},{}],0,'ArrowRight'),1)
  assert.equal(shortcut('Escape','L2','video',true),'closeDrawer')
  assert.equal(shortcut('Escape','L2','video'),'exitStage')
  assert.equal(shortcut('Escape','L1'),undefined)
  for (const [kind,action] of Object.entries({review:'skip',video:'rewind',math:'mathNextStep'})) {
    assert.equal(shortcut('S','L2',kind),action)
    assert.equal(shortcut('r','L2',kind),'replayMedia')
  }
  assert.equal(shortcut('a','L1',null,true),undefined)
  assert.equal(shortcut('A','L1'),'openTutor')
  assert.equal(shortcut('T','L1',null,true),'tv')
})

test('quiz content is escaped and a clip without an answer key cannot produce a score', () => {
  const clip = { atomType:'golden_audio_clip',conceptIds:['a'],skillDimensionIds:['listening_comprehension'] }
  assert.ok(!scorable(clip))
  assert.match(question(clip),/不计分/)
  const q = { ...clip,prompt:'<script>',options:[{ optionId:'" autofocus="true',text:'<img>' }],correctOptionIds:['" autofocus="true'] }
  assert.ok(scorable(q))
  assert.doesNotMatch(question(q),/<script>|<img>| autofocus="true"/)
})

test('companion SSE handles split records and HTTP errors retain their status', async t => {
  const events = []
  const chunks = ['data: {"type":"del','ta","text":"词"}\r\n\r','\ndata: {"type":"complete"}\n\n']
  const fetch = t.mock.method(globalThis,'fetch',async () => new Response(
    new ReadableStream({ start(controller) {
      chunks.forEach(c => controller.enqueue(new TextEncoder().encode(c)))
      controller.close()
    } }), { headers:{ 'content-type':'text/event-stream' } }))
  await stream('/test',{},event => events.push(event))
  assert.deepEqual(events,[{ type:'delta',text:'词' },{ type:'complete' }])
  for (const status of [409,503]) {
    fetch.mock.mockImplementation(async () => Response.json({ error:'test' },{ status }))
    await assert.rejects(api.members(),{ status })
  }
})

import { createFocusController } from '../../mvp/public/v2/focus-controller.js'
import { state } from '../../mvp/public/v2/state.js'
import { parseRoute, syncHash } from '../../mvp/public/v2/router.js'
import { planView, editorView, queuePatch, insightsSubView, nodeView } from '../../mvp/public/v2/views-manage.js'
import { settingsView } from '../../mvp/public/v2/views-settings.js'
import { proposalView, advisorPanel, openAdvisorDrawer, pauseAdvisor, sanitizeAdvisorContext } from '../../mvp/public/v2/advisor.js'
import { catalogView, referenceDetailView, searchCatalog, clearCatalogSearchDropdown, resetCatalogState } from '../../mvp/public/v2/views-catalog.js'
import { playbackDefault } from '../../mvp/public/v2/views-stages.js'

test('Planning and settings escape lesson, analytics, settings and proposal data', () => {
  const x = '"><img src=x onerror=alert(1)>'
  const series = [{ seriesId:x, title:x, genre:x, status:'active' }]
  const lists = { active:series, paused:[], available:[] }
  const draft = { series:series[0],playlist:{ items:[],status:'active' },
    catalogLessons:['a','b'].map(atomId => ({ atomId,workId:x,unitTitle:x,unitId:atomId,title:x,status:'pending' })) }
  const editor = editorView(draft)
  assert.match(editor,/data-mobile-pane="queue"[\s\S]*id="queuePane"[\s\S]*id="catalogPane"/)
  assert.equal(editor.match(/<details class="catalog-group"/g).length,2)
  assert.doesNotMatch(editor,/<details class="catalog-group"[^>]*\sopen\b/)
  assert.match(editor,/线下已学/)
  draft.unit = 'a'
  assert.match(editorView(draft),/本单元试卷[\s\S]*<details class="catalog-group" data-group="a" open>/)
  draft.ids.reverse()
  draft.cursor = 'b'
  assert.deepEqual(queuePatch(draft).reorderItems,[{ workId:x,atomId:'b' },{ workId:x,atomId:'a' }])
  assert.equal(queuePatch(draft).jumpToAtomId,'b')
  state.manage = { lists }
  state.planSubTab = 'schedule'
  const schedule = planView()
  assert.match(schedule,/plan-subnav[^]*?aria-current="page">学习计划[^]*?知识图鉴[^]*?跨资料诊断<\/button><\/nav>[^]*?<h1>学习计划<\/h1>/)
  assert.doesNotMatch(schedule,/planner-split/)
  assert.match(schedule,/openOfflineCheckin[\s\S]*登记线下进度[\s\S]*openAdvisorDrawer[\s\S]*AI 规划顾问/)
  assert.match(advisorPanel(),/advisorInput[\s\S]*advisorLog[\s\S]*proposal/)
  state.manage = { spaces:[{ activeMaterialCount:1, gapIds:[x],conceptMatrix:{ dims:['reading'],rows:[
    { conceptId:x,displayText:x,dimStates:{ reading:'unstable' } }] },seriesSummary:[{ title:x,completedPaperCount:3,paperAccuracy:0.88 }] }] }
  Object.assign(state,{ planSubTab:'insights',insightsMode:'diagnostics' })
  assert.match(planView(),/aria-current="page">跨资料诊断[^]*?<h1>跨资料诊断<\/h1>/)
  Object.assign(state,{ planSubTab:'schedule',insightsMode:'atlas' })
  const html = [
    schedule, editor,
    proposalView({ changes:[{ seriesId:x, added:[{ title:x }] }],issues:[],valid:true }),
    insightsSubView(),
    nodeView({ dimensions:[], timeline:[{ at:x,kind:'exercise_set',workId:x,data:{ setId:x } }] })
  ]
  assert.match(html[3],/insight-banner[\s\S]*matrix-table[\s\S]*dim-square--unstable[\s\S]*已完成试卷.*试卷正确率[\s\S]*<td>3<\/td><td>88%/)
  for (const [category,data] of Object.entries({
    members:{ members:[{ displayName:x }] }, pipeline:{ importableSeries:series,jobs:[] },
    banks:{ papers:{ series:[{ units:[{ papers:[{ title:x,setId:x }] }] }] },preview:{ setId:x,sections:[{ title:x,items:[] }] } },
    providers:Object.fromEntries(['llm','asr','vision','realtime','tts'].map(id => [id,{ model:x }]))
  })) {
    state.settings = { category,data }
    const view = settingsView()
    assert.match(view,/settings-layout[\s\S]*settings-nav[\s\S]*学习者档案[\s\S]*资源导入[\s\S]*审校[\s\S]*模型与设备检测[\s\S]*开发调试日志[\s\S]*settings-group/)
    if (category === 'banks') {
      assert.match(view,/<details class="unit-section" open>[\s\S]*<details class="catalog-group" open>/)
      delete data.preview
      assert.match(settingsView(),/<details class="unit-section">[\s\S]*<details class="catalog-group">/)
    }
    if (category === 'providers') assert.match(view,/provider-grid[\s\S]*Realtime[\s\S]*keyEcho/)
    html.push(view)
  }
  for (const view of html) {
    assert.match(view,/&lt;img/)
    assert.doesNotMatch(view,/<img src=x|onclick\s*=/i)
  }
  state.settings = { category:'debug' }
  state.displayMode = 'tv'
  assert.doesNotMatch(settingsView(),/debugToggle|lookupTrace/)
  state.displayMode = 'desktop'
  assert.match(settingsView(),/debugToggle/)
})

test('hash routing decodes context and handles invalid routes', () => {
  const paths = ['learn','learn','stage/review','stage/video','stage/reader','stage/quiz','learn','plan','plan','settings','settings']
  paths.forEach((path,i) => {
    const route = parseRoute('#v'+String(i+1).padStart(2,'0'))
    const canonical = parseRoute('#'+path)
    for (const key of ['mainTab','layer','stageKind']) assert.equal(route[key],canonical[key])
  })
  assert.equal(parseRoute('#v01').space,'all')
  assert.equal(parseRoute('#v08').sub,'schedule')
  assert.equal(parseRoute('#v06a').mainTab,'assess')
  assert.equal(parseRoute('#v06b').stageKind,'quiz')
  assert.equal(parseRoute('#settings?category=banks').category,'banks')
  assert.equal(parseRoute('#v07?workId=a%2Fb').params.workId,'a/b')
  assert.ok(parseRoute('#v07').openTutor)
  assert.equal(parseRoute('#math').stageKind,'math')
  assert.equal(parseRoute('#v12').mainTab,'learn')
  assert.equal(playbackDefault({ genre:'authentic_video' }),'continuous_manual_stop')
})

test('null focus and restoring without an opener are safe', () => {
  let keydown
  globalThis.document = { activeElement:null, addEventListener:(_,fn) => keydown = fn, removeEventListener() {},
    querySelector:() => null, querySelectorAll:() => [] }
  Object.assign(globalThis,{ scrollX:0, scrollY:0, scrollTo() {} })
  try {
    const controller = createFocusController(state,() => {})
    controller.restoreOpener()
    keydown({ key:'Enter' })
    controller.saveOpener()
    controller.restoreOpener()
    controller.restoreOpener()
    controller.destroy()
  } finally {
    for (const name of ['document','scrollX','scrollY','scrollTo']) delete globalThis[name]
  }
})

test('API omits empty query values and empty member IDs but preserves false and zero', async t => {
  const calls = []
  t.mock.method(globalThis,'fetch',async (url,init) => {
    calls.push([url,init.body])
    return Response.json({})
  })
  await api.playlists({ track:null,status:'',unused:undefined,flag:false,count:0 })
  await api.home()
  await api.paper({ workId:'a' })
  assert.deepEqual(calls,[['/api/v2/subjects/english/playlists?flag=false&count=0',undefined],
    ['/api/v2/home',undefined],['/api/v2/offline/paper-checkin','{"workId":"a"}']])
})

import { renderHeader as topbar, renderLearnView as subjectHome, seriesIntro, offlineCheckinDrawerView as paperDrawerView, renderMobileTabbar, spaceSwitcherView, memberSwitcherView, prioritySwitcherView } from '../../mvp/public/v2/views-home.js'
import { papersView, photoGradeDrawerView } from '../../mvp/public/v2/views-papers.js'
import { loadSet } from '../../mvp/public/v2/exercises.js'
import { pauseReader } from '../../mvp/public/v2/reader.js'
import { loadStage, playPage, quizView, readerView, videoView } from '../../mvp/public/v2/views-stages.js'

const unsafe = '"><script>alert(1)</script>'
function escaped(html) {
  assert.match(html,/&lt;script&gt;/)
  assert.doesNotMatch(html,/<script>|onclick\s*=/i)
}

test('Digital desk launches individual lessons and checks in on the book card', () => {
  const focusMaterial = { seriesId:'PU',title:'Power Up',genre:'structured_textbook',currentLesson:{ lessonId:'aj42',title:unsafe },remainingCount:4,completedCount:0 }
  state.layer = 'L1'
  state.home = { subjects:[],learner:{ displayName:unsafe,enabledSubjects:['english'] } }
  state.subject = { subjectProfile:{ label:'英语' },focusMaterial,reviewSummary:{},ungradedWorksheetCount:5,
    activeMaterials:[focusMaterial,{ genre:'chapter_book',cursorWorkId:'fly' },
      { seriesId:'raz',genre:'graded_reader',cursorWorkId:'book',completedCount:0,remainingCount:1 }] }
  escaped(topbar())
  assert.match(topbar(),/测评与试卷/)
  assert.match(renderMobileTabbar(),/switchTab/)
  const html = subjectHome()
  escaped(html)
  assert.equal(html.match(/data-action="openSeriesIntro" data-value="PU"/g).length,2)
  assert.equal(html.match(/data-action="openSeriesIntro" data-value="raz"/g).length,2)
  assert.match(html,/开始播放[\s\S]*开始阅读/)
  assert.match(seriesIntro('PU'),/封面插图[\s\S]*Power Up[\s\S]*剩余 4 项[\s\S]*学习模式[\s\S]*开始播放[\s\S]*编排本套课节[\s\S]*移出队列/)
  focusMaterial.completedCount = state.subject.activeMaterials[2].completedCount = 1
  assert.match(subjectHome(),/继续播放[\s\S]*继续阅读/)
  assert.match(html,/shelf-item" data-subject-id="english"[\s\S]*目录与编排/)
  assert.match(html,/desk-grid[\s\S]*launchLesson" data-value="aj42"/)
  assert.match(html,/openOfflineCheckin" data-value="fly"[\s\S]*launchWork" data-value="fly"[\s\S]*电子阅读/)
  state.spaceId = 'all'
  state.home.subjects = [{ subjectId:'english',focusMaterial,pendingReviewCount:3 }]
  assert.match(subjectHome(),/今日学习总览[\s\S]*overview-row[\s\S]*直接续学/)
  state.spaceId = 'english'
  escaped(paperDrawerView({ work:{ title:unsafe },concepts:[{ conceptId:unsafe,displayText:unsafe }] }))
})

test('Video stage provides a loading status, playback scrubber and fullscreen control', () => {
  const html = videoView({ work:{ title:unsafe },preferences:{},segment:0,segments:[{ mediaUrl:unsafe,subtitleUrl:unsafe }] })
  escaped(html)
  assert.match(html,/id="videoLoading" class="video-loading" role="status">正在加载高清课程画面…/)
  assert.match(html,/type="range" id="videoSeek" min="0" max="100" step="0.1" value="0" aria-label="播放进度"/)
  assert.match(html,/video-stage[\s\S]*track kind="subtitles"[\s\S]*带着当前画面问 AI[\s\S]*本课闭环/)
  state.layer = 'L2'
  state.stageKind = 'video'
  assert.match(topbar(),/fullscreen[\s\S]*全屏/)
  state.layer = 'L1'
  state.stageKind = null
})

test('Reader opens a paper chapter with media on its cover and counts only story pages', async t => {
  const previous = state.stage
  t.after(() => { state.stage = previous })
  const page = { tokens:[],sentences:[],imageRelPath:'fly.jpg' }
  const pages = [{ ...page,pageNumber:0 },{ ...page,pageNumber:1 }]
  t.mock.method(api,'reader',async () => ({ pack:{ pages },stuckMarks:[] }))
  const mediaItem = { mediaKind:'audio' }
  assert.equal(await loadStage('fly',{ work:{ title:'Fly Guy' },lesson:{ lessonRole:'paper_chapter' },
    mediaItem,mediaItems:[mediaItem],preferences:{},hasReaderPack:true,quizItems:[] }),'V05')
  const html = readerView(state.stage)
  assert.match(html,/>封面<\/span>/)
  assert.match(html,/data-caption="封面".*alt="封面"/)
  assert.match(html,/reader-surface[\s\S]*reader-spread/)
  state.stage.page = 1
  assert.match(readerView(state.stage),/第 1 \/ 共 1 页/)
  pages[0] = { ...page,isCover:true }
  state.stage.page = 0
  assert.match(readerView(state.stage),/>封面<\/span>/)
})

test('Reader waits for metadata, cancels stale seeks and plays once at the requested millisecond', t => {
  const previous = state.stage
  const starts = []
  const audio = Object.assign(new EventTarget(),{ src:'book.mp3',muted:false,readyState:0,currentTime:0,pause() {},async play() {
    if (this.muted) assert.equal(this.src,'book.mp3')
    starts.push(this.muted ? 'unlock' : this.currentTime)
  } })
  globalThis.window = {}
  globalThis.document = { getElementById:() => audio,querySelectorAll:() => [] }
  t.after(() => {
    pauseReader()
    state.stage = previous
    delete globalThis.document
    delete globalThis.window
  })
  state.stage = { page:0,pages:[{ audioStartMs:12345,audioEndMs:20000,sentences:[{ sentenceIndex:1,startMs:15678,endMs:17200 }] }] }
  playPage()
  playPage(undefined,1)
  assert.equal(audio.currentTime,0)
  assert.deepEqual(starts,['unlock'])
  assert.equal(audio.src,'book.mp3')
  assert.equal(audio.muted,false)
  audio.readyState = 1
  audio.dispatchEvent(new Event('loadedmetadata'))
  audio.dispatchEvent(new Event('loadedmetadata'))
  assert.deepEqual(starts,['unlock',15.678])
  playPage()
  assert.deepEqual(starts,['unlock',15.678,12.345])
})

test('Paper list groups papers, escapes review values and disallows executable print links', () => {
  const p = { setId:unsafe,title:unsafe,paperTag:'basic',itemCount:4,printableUrl:'javascript:alert(1)',
    modalityCounts:{ listening:1 },attemptSummary:{ status:'completed',accuracy:0.88 } }
  const series = [{ seriesId:'pu',title:'PU1',currentUnitId:'u7',units:[
    { unitId:'u7',unitTitle:'Unit 7',papers:[p] },
    { unitId:'u8',unitTitle:'Unit 8',papers:[{ ...p,title:'Other paper' }] }
  ] },{ seriesId:'second',title:'第二系列',currentUnitId:'u2',units:[
    { unitId:'u1',unitTitle:'Unit 1',papers:Array(10).fill(p) },
    { unitId:'u2',unitTitle:'Unit 2',papers:[{ ...p,title:'单元测评',attemptSummary:null }] }
  ] }]
  const directory = papersView({ series })
  assert.match(directory,/series-switcher[\s\S]*selectAssessSeries[\s\S]*setAssessStatusFilter/)
  assert.equal(directory.match(/resource-thumb--paper/g).length,2)
  assert.doesNotMatch(directory.slice(directory.indexOf('paper-row')),/resource-thumb/)
  assert.doesNotMatch(directory,/单元测评|setAssessSpaceFilter|<h3>英语/)
  const second = papersView({ series,seriesId:'second' })
  assert.match(second,/data-value="second" aria-pressed="true"[\s\S]*全部单元 \(11\)[\s\S]*单元测评/)
  assert.equal(second.match(/<details class="unit-section">/g).length,2)
  assert.doesNotMatch(second,/<details class="unit-section" open/)
  assert.match(second,/paper-row--completed/)
  assert.match(directory,/unit-section[\s\S]*paper-row--completed[\s\S]*共 4 题/)
  state.assessStatusFilter = 'pending'
  const empty = papersView({ series,unitId:'u7' })
  state.assessStatusFilter = 'all'
  assert.match(empty,/当前筛选下暂无匹配试卷。/)
  assert.doesNotMatch(empty,/unit-section|paper-row/)
  const html = papersView({ series,unitId:'u7' })
  assert.match(html,/<details class="unit-section" open>/)
  assert.match(html,/unit-pills[\s\S]*U8[\s\S]*paper-row/)
  assert.doesNotMatch(html,/Other paper/)
  escaped(html)
  assert.match(html,/PU1[\s\S]*Unit 7[\s\S]*基础 B[\s\S]*已完成 · 正确率 88%[\s\S]*听力/)
  assert.doesNotMatch(html,/javascript:|打印纸卷</)
  assert.match(html,/openQuizSet[\s\S]*openPhotoGrade/)
  assert.match(photoGradeDrawerView(),/multiple[\s\S]*直接人工逐题核对/)
  const review = photoGradeDrawerView({ items:[{ status:'wrong',itemKey:unsafe,expectedAnswer:unsafe,errorReasonZh:unsafe,detectedAnswer:unsafe }] })
  escaped(review)
  assert.match(review,/grade-split[\s\S]*grade-tri-btns[\s\S]*全部标为正确[\s\S]*确认批改并同步图谱/)
})

test('Quiz renders six modalities safely and grades every pair and normalized writing', () => {
  const matchingPairs = [{ leftId:'a',rightId:'b',leftText:unsafe },{ leftId:'c',rightId:'d',rightText:unsafe }]
  for (const [modality,marker] of Object.entries({ listening:'重听',objective:'quiz-option',matching:'pair-right',
    asr_speech:'wordCard',ai_oral_retell:'口语复述',structured_writing:'handwriting' })) {
    const html = question({ modality,prompt:unsafe,imageUrl:unsafe,audioUrl:unsafe,matchingPairs,
      wordCards:[unsafe],oralRubric:{ targetKeywords:[unsafe] },options:[{ optionId:unsafe,text:unsafe }],correctOptionIds:[unsafe] },
      { text:unsafe,evaluation:{ transcript:unsafe,feedbackZh:unsafe,followUpHintZh:unsafe,diffTokens:[unsafe] } })
    escaped(html)
    assert.ok(html.includes(marker))
  }
  const q = { modality:'matching',matchingPairs }, pairs = new Map([['a','b']])
  assert.equal(scoreItem(q,{ pairs }),undefined)
  pairs.set('c','b')
  assert.equal(scoreItem(q,{ pairs }).isCorrect,false)
  pairs.set('c','d')
  assert.equal(scoreItem(q,{ pairs }).isCorrect,true)
  assert.equal(scoreItem({ modality:'structured_writing',answerKey:'a book' },{ text:' A   Book ' }).isCorrect,true)
})

test('Peppa questions without concepts keep answers across jumps and show scene explanations', async t => {
  const options = [{optionId:'a',text:'Scene 1',sceneSummary:'跳泥坑'},{optionId:'b',text:'Scene 2',sceneSummary:'洗澡'}]
  const quizItems = ['one','two'].map(atomId => ({ atomId,atomType:'golden_audio_clip',prompt:'Which scene?',
    conceptIds:[],options,correctOptionIds:['a'],explanation:'听动词 jump' }))
  await loadStage('peppa',{ work:{title:'Peppa'},series:{genre:'authentic_video'},preferences:{},mediaItems:[],quizItems })
  const stage = state.stage
  assert.ok(scorable(quizItems[0]))
  assert.match(quizView(stage),/随堂检验 · 第 1 \/ 2 题[\s\S]*progress-bar[\s\S]*item-index[\s\S]*下一题/)
  assert.doesNotMatch(quizView(stage),/disabled|继续 · 不计分/)
  globalThis.document = { querySelector:() => null }
  t.after(() => { delete globalThis.document })
  const buttons = options.map(o => ({ id:o.optionId,closest:() => ({ querySelectorAll:() => buttons }),
    getAttribute(){ return this.pressed },setAttribute(_,value){ this.pressed = value } }))
  selectOption(quizItems[0],buttons[1])
  stage.drafts[0].ids = buttons.filter(b => b.pressed === 'true').map(b => b.id)
  const actions = exerciseActions(() => {})
  actions.goItem('1')
  assert.match(quizView(stage),/✓ 1[\s\S]*提交本节小测/)
  stage.drafts[1].ids = ['a']
  actions.goItem('0')
  assert.match(quizView(stage),/aria-pressed="true"[^>]*data-value="b"/)
  stage.results = quizItems.map((q,i) => answer(q,stage.drafts[i].ids))
  stage.completion = { conceptLabels:{} }
  stage.nextItem = { workId:'next' }
  const html = quizView(stage)
  assert.match(html,/50%[\s\S]*答题结果与答案解析[\s\S]*答错[\s\S]*你的作答：Scene 2 · 洗澡[\s\S]*正确答案：Scene 1 · 跳泥坑[\s\S]*答案解析：听动词 jump[\s\S]*<details>[\s\S]*继续下一集/)
  assert.doesNotMatch(html,/en:|已更新知识点/)
})

test('lesson summary uses readable concepts, submitted options and the original confirmation target', async t => {
  const id = 'en:grammar:tense', missing = 'en:lexeme:unknown'
  const item = { itemKey:'a',prompt:'Choose a verb',audioScript:'She walks.',sourceAnchor:{quote:'单数主语用 walks'},
    options:[{ optionId:'1',text:'walk' },{ optionId:'2',text:'walks' }],correctOptionIds:['2'],
    conceptIds:[id,missing],skillDimensionIds:['grammar'] }
  t.mock.method(api,'exerciseSet',async () => ({ conceptLabels:{[id]:'一般现在时'},
    set:{title:'Practice',setKind:'lesson_practice',sections:[{items:[item]}]} }))
  await loadSet('practice',{nextItem:{lessonId:'next'}})
  state.stage.completion = { attempt:{totalItems:1,correctItems:0,accuracy:0,
    itemOutcomes:{a:{isCorrect:false,learnerResponse:'1',conceptIds:item.conceptIds}}},
    coachingContext:{focusConceptIds:[missing,id]} }
  const html = quizView(state.stage)
  assert.match(html,/She walks\.[\s\S]*你的作答：walk<[^]*正确答案：walks<[^]*答案解析：单数主语用 walks/)
  assert.match(html,/已更新知识点：一般现在时[\s\S]*继续下一课[\s\S]*确认过关 · 一般现在时/)
  assert.doesNotMatch(html,/en:/)
  const pass = t.mock.method(api,'humanPass',async () => {})
  await exerciseActions().confirmConcept('1',{})
  assert.equal(pass.mock.calls[0].arguments[0].conceptId,id)
})

test('Quiz resumes after photo answers and retains lesson continuation', async t => {
  const sections = ['1','2'].map(sectionNo => ({ sectionNo,title:unsafe,items:[{ sectionNo,itemKey:sectionNo,prompt:unsafe }] }))
  t.mock.method(api,'exerciseSet',async () => ({ set:{ sections,title:unsafe },attempt:{ itemOutcomes:{ 1:{} } } }))
  await loadSet('x',{ nextItem:{ lessonId:'aj43' } })
  const html = quizView(state.stage)
  escaped(html)
  assert.match(html,/\(1\/1\)[\s\S]*\(0\/1\)[\s\S]*进度 1 \/ 2 题/)
  assert.match(html,/goItem" data-value="1"/)
  assert.doesNotMatch(html,/goItem" data-value="0"/)
  state.stage.completion = { outcome:'passed_silently',conceptLabels:{} }
  assert.match(quizView(state.stage),/继续下一课/)
})

test('V3 exercise API encodes ids and supplies exercise POST bodies', async t => {
  const calls = []
  t.mock.method(globalThis,'fetch',async (url,init) => {
    calls.push([url,init.method,init.body])
    return Response.json({})
  })
  await api.lesson('a/b')
  await api.papers()
  await api.exerciseSet('a/b')
  for (const key of ['evaluateSpeech','submitOnline','photoAnalyze','photoConfirm']) await api[key]('a/b',{ itemKey:'x' })
  const base = '/api/v2/exercise-sets/a%2Fb'
  assert.deepEqual(calls,[['/api/v2/lessons/a%2Fb','GET',undefined],['/api/v2/subjects/english/papers','GET',undefined],
    [base,'GET',undefined],...['evaluate-speech','submit-online','photo-grade/analyze','photo-grade/confirm']
      .map(path => [base+'/'+path,'POST','{"itemKey":"x"}'])])
  for (const key of ['worksheets','worksheet','grade']) assert.ok(!(key in api))
})

test('syncHash emits only the active view context and normalizes legacy settings', () => {
  globalThis.location = { hash:'#v11' }
  globalThis.history = { replaceState:(_,__,hash) => { location.hash = hash } }
  try {
    const assess = { layer:'L1',mainTab:'assess',spaceId:'english',assessSeriesId:'series:pu',assessUnitFilter:'u7' }
    assert.deepEqual(parseRoute(syncHash(assess)).params,{ space:'english',seriesId:'series:pu',unitId:'u7' })
    assert.equal(syncHash({ ...assess,assessSeriesId:'',assessUnitFilter:'' }),'#assess?space=english')
    const stage = { lesson:{ lessonId:'aj/42' },work:{ workId:'book' },set:{ setId:'a:b' } }
    for (const [stageKind,hash] of Object.entries({ video:'#stage/video?lessonId=aj%2F42',reader:'#stage/reader?workId=book',
      quiz:'#stage/quiz?setId=a%3Ab',settings:'#settings?category=banks' })) {
      syncHash({ layer:'L2',stageKind,stage,settings:{ category:'banks' } })
      assert.equal(location.hash,hash)
    }
  } finally {
    delete globalThis.history
    delete globalThis.location
  }
})

test('coaching is optional and cannot replace the paper return or queue extension', () => {
  const stage = { completion:{ outcome:'needs_ai_coaching',conceptLabels:{ 'en:grammar:tense':'一般现在时' },
    coachingContext:{ focusConceptIds:['en:grammar:tense','en:lexeme:missing'] } },
    work:{ title:unsafe }, set:{ setKind:'unit_paper' }, extensionSuggestion:{} }
  state.returnTab = 'assess'
  const html = quizView(stage)
  escaped(html)
  assert.match(html,/返回测评与试卷[\s\S]*针对卡点问 AI 助手[\s\S]*确认过关/)
  stage.set.setKind = 'lesson_practice'
  assert.match(quizView(stage),/顺延追加下一批/)
  stage.nextItem = { lessonId:'aj43' }
  assert.match(quizView(stage),/继续下一课/)
  assert.match(quizView(stage),/确认过关 · 一般现在时/)
  assert.doesNotMatch(quizView(stage),/en:/)
})

test('question and matching images zoom independently of answer buttons', () => {
  for (const q of [
    { modality:'objective',options:[{ optionId:'x',imageUrl:unsafe }],correctOptionIds:['x'] },
    { modality:'matching',matchingPairs:[{ leftId:'x',rightId:'y',leftImageRelPath:'left.png' }] }
  ]) {
    const html = question({ ...q,imageUrl:unsafe })
    escaped(html)
    assert.match(html,/zoom-trigger prompt-zoom[\s\S]*option-wrap[\s\S]*quiz-option[\s\S]*<\/button>\s*<button[^>]*option-zoom[^>]*data-action="zoom"/)
    assert.doesNotMatch(html,/<button\b(?:(?!<\/button>)[\s\S])*<button\b/)
  }
})

test('Reader renders sentence translations, playback modes and contextual phrase actions', () => {
  const tokens = ['a','big','cat'].map((text,tokenIndex) => ({ text,tokenIndex,sentenceIndex:3,isWord:true }))
  const page = { tokens,pageNumber:1,imageRelPath:unsafe,sentences:[{ sentenceIndex:3,text:'a big cat',translationZh:'一只大猫' }] }
  const t = { work:{ title:unsafe },page:0,pages:[page],marks:new Map(),preferences:{ autoPlayAudio:true,showChineseGloss:true },
    concepts:[{ displayText:'cat',meaningBrief:'猫咪' }],selection:{ start:1,end:1,sentenceIndex:3 },
    lookup:{ meaningBrief:'大的',relatedPhrases:[{ phrase:'big cat',glossZh:unsafe }] } }
  const html = readerView(t)
  escaped(html)
  assert.match(html,/seg-control[\s\S]*单页停顿[\s\S]*aria-pressed="true" data-action="pref" data-value="auto_turn"[^>]*>自动连读翻页[\s\S]*本页循环复读/)
  assert.match(html,/zoom-trigger[\s\S]*reader-sent" data-sentence-index="3"[\s\S]*sentence" data-value="3"[\s\S]*reader-zh-line" data-sentence-index="3">一只大猫/)
  assert.doesNotMatch(html,/猫咪/)
  assert.match(html,/is-selected[\s\S]*big · 大的[\s\S]*加上前词[\s\S]*加上后词[\s\S]*big cat[\s\S]*explainPhrase[\s\S]*听发音[\s\S]*没读顺[\s\S]*收起/)
  t.preferences.readerPlaybackMode = 'manual'
  delete page.sentences[0].translationZh
  assert.match(readerView(t),/aria-pressed="true" data-action="pref" data-value="manual"[\s\S]*猫咪/)
})

test('Schedule tabs render 3 WeRead tabs without 挂起 copy and normalize legacy group keys', t => {
  t.after(() => { state.scheduleGroup = 'active' })
  const lists = {
    active:[{ seriesId:'pu1',status:'active',title:'Power Up 1',genre:'structured_textbook',nextPriority:{},remainingCount:62,catalogTotalCount:72,catalogCompletedCount:10,catalogProgressRatio:10/72 }],
    paused:[{ seriesId:'p1',status:'paused',title:'Paused Course',genre:'graded_reader',remainingCount:5,catalogTotalCount:20,catalogCompletedCount:8,catalogProgressRatio:0.4 }],
    available:[{ seriesId:'a1',status:'available',title:'Available Course',genre:'graded_reader',remainingCount:10,catalogTotalCount:10,catalogCompletedCount:0,catalogProgressRatio:0 }],
    completed:[{ seriesId:'c1',status:'active',title:'Done Book',genre:'graded_reader',remainingCount:0,catalogTotalCount:12,catalogCompletedCount:12,catalogProgressRatio:1,isCatalogCompleted:true,isArchivedCompleted:true,referenceAlignmentSummary:{ stageLabel:'Pre-A1 进阶 · R2' } }],
  }
  state.manage = { lists }
  state.catalogData = null
  state.planSubTab = 'schedule'
  state.scheduleGroup = 'active'
  const active = planView()
  assert.match(active,/在学队列 \(1\)[\s\S]*选课与资料库[\s\S]*已学完 \(1\)/)
  assert.match(active,/登记线下进度[\s\S]*AI 规划顾问/)
  assert.match(active,/Power Up 1[\s\S]*14% · 10\/72[\s\S]*编排课节[\s\S]*取消优先[\s\S]*confirmQueueToggle" data-value="pu1"[^>]*>移出队列/)
  assert.doesNotMatch(active,/已挂起|挂起|恢复在学|完整目录树|catalog-tree|Paused Course|Available Course/)

  state.scheduleGroup = 'all'
  const all = planView()
  assert.match(all,/catalog-ribbon--active[\s\S]*Power Up 1[\s\S]*✓ 已加入[\s\S]*Paused Course[\s\S]*40%[\s\S]*\+ 加入队列[\s\S]*Available Course[\s\S]*0%[\s\S]*\+ 加入队列/)
  assert.doesNotMatch(all,/已挂起|挂起|恢复在学|在学中|未加入|openQueueEditor/)
  state.scheduleGroup = 'available'
  assert.equal(planView(),all)
  state.scheduleGroup = 'paused'
  assert.equal(planView(),all)

  state.scheduleGroup = 'completed'
  const completed = planView()
  assert.match(completed,/Done Book[\s\S]*Pre-A1 进阶 · R2[\s\S]*progress-bar--done[\s\S]*100% · 已学 12 \/ 12 项[\s\S]*openReopenEditor" data-value="c1"[^>]*>再刷一轮/)
  assert.doesNotMatch(completed,/已挂起|挂起|恢复在学/)

  state.manage = { lists:{ ...lists,completed:[] } }
  assert.match(planView(),/暂无已学完资料，整套目录学满 100% 后会自动归档到这里/)
})

test('catalog numbers stay tied to the original unit or episode after filtering', () => {
  const draft = { series:{genre:'structured_textbook'},playlist:{items:[],status:'active'},
    catalogLessons:['pu1_u0','pu1_u1','pu1_u1','pu1_prea1'].map((unitId,i) => ({
      unitId,unitTitle:i ? 'Our new school' : 'Starter Unit',workId:unitId,atomId:String(i),title:'Lesson '+i })) }
  assert.match(editorView(draft),/Unit 0 · Starter Unit[\s\S]*Unit 1 · Our new school[\s\S]*Pre-A1 综合测评/)
  draft.query = 'Lesson 2'
  assert.match(editorView(draft),/>U1<[^]*U1 · 02/)
  for (const [genre,prefix] of [['authentic_video','E02'],['graded_reader','#02'],['chapter_book','#02']]) {
    const html = editorView({ series:{genre},playlist:{items:[],status:'active'},catalogWorks:[{workId:'a'},{workId:'b'}] })
    assert.equal(html.split('>'+prefix+'<').length,3)
  }
})

test('Split editor keeps completed lessons selectable and syncs queue positions and versions', async t => {
  const draft = {
    series:{ seriesId:'pu1',title:'Power Up 1',genre:'structured_textbook' },
    playlist:{ subjectId:'english',items:[],status:'available',version:0 },
    catalogLessons:[
      { atomId:'a1',lessonId:'l1',workId:'u7',unitId:'u7',title:'Lesson 1',status:'external_completed' },
      { atomId:'a2',lessonId:'l2',workId:'u8',unitId:'u8',title:'Lesson 2',status:'completed' }
    ]
  }
  const nodes = {}
  const node = id => nodes[id] ??= { querySelectorAll:() => [],querySelector:() => null,
    classList:{ add(){},remove(){} },parentElement:{ dataset:{} },value:'episode_intensive' }
  node('queueMobileTabs').querySelector = () => node('mobileCount')
  globalThis.document = { getElementById:node,getElementsByName:() => [] }
  globalThis.CSS = { escape:id => id }
  state.mainTab = 'plan'
  state.planSubTab = 'schedule'
  t.after(() => { delete globalThis.document; delete globalThis.CSS; state.mainTab = 'learn' })
  let version = 0, patch
  t.mock.method(api,'playlist',async () => version ? { playlist:{ version } } : draft)
  t.mock.method(api,'playlists',async () => ({ active:[],available:[],paused:[] }))
  t.mock.method(api,'patch',async (_,body) => { patch = body })
  const external = t.mock.method(api,'external',async () => { version++ })
  const actions = manageActions({ render(){},openDrawer(name,title,html,wide) {
    assert.equal(name,'queue_editor')
    assert.equal(wide,true)
    assert.match(title,/资料目录与队列编排/)
    assert.match(html,/id="queueMobileTabs"[\s\S]*data-value="queue"[\s\S]*data-value="catalog"/)
    assert.match(html,/data-mobile-pane="catalog"[\s\S]*本套待学队列 \(0\)[\s\S]*待学队列为空。请在右侧「本套全部课节」[\s\S]*id="catalogPane"[\s\S]*本套全部课节/)
    assert.doesNotMatch(html,/当前待学队列|完整资料目录|已挂起/)
    assert.doesNotMatch(html.slice(html.indexOf('catalog-queue-split')),/resource-thumb/)
    assert.match(html,/✓ 线下已学 · 取消[\s\S]*\+ 加入队列[\s\S]*✓ 已完成 · 标回未学[\s\S]*\+ 加入队列/)
  } })
  await actions.openCatalogDrawer('pu1')
  await actions.saveList()
  assert.equal(patch,undefined)
  actions.addWork('a1')
  actions.addWork('a1')
  assert.match(nodes.catalogList.innerHTML,/✓ 队列 #1/)
  assert.match(nodes.queue.innerHTML,/is-current is-flash[\s\S]*Lesson 1/)
  assert.equal(nodes.mobileCount.textContent,'待学队列 (1)')
  await actions.toggleExternal('a1')
  assert.deepEqual(external.mock.calls[0].arguments[0],{ workId:'u7',atomIds:['a1'],completed:false })
  assert.equal(draft.rows.get('a1').status,'not_started')
  await actions.toggleExternal('a1')
  assert.equal(external.mock.calls[1].arguments[0].completed,true)
  assert.equal(draft.rows.get('a1').status,'external_completed')
  await actions.toggleExternal('a2')
  assert.deepEqual(external.mock.calls[2].arguments[0],{ workId:'u8',atomIds:['a2'],completed:false,resetCompleted:true })
  assert.equal(draft.rows.get('a2').status,'not_started')
  actions.addWork('a2')
  actions.jump('a2')
  actions.top('a2')
  assert.deepEqual(draft.ids,['a2','a1'])
  assert.match(nodes.catalogList.innerHTML,/✓ 队列 #2/)
  actions.queueFilter('u8','Lesson')
  assert.doesNotMatch(nodes.catalogList.innerHTML,/Lesson 1/)
  assert.match(nodes.unitPaper.innerHTML,/本单元试卷/)
  await Promise.all([actions.toggleExternal('a1'),actions.saveList()])
  assert.equal(patch.expectedVersion,4)
  assert.equal(patch.jumpToAtomId,'a2')
  assert.equal(patch.status,'active')
  assert.deepEqual(patch.addItems.map(w => w.atomId),['a2','a1'])
})

test('Insights show the cursor title instead of an internal id', () => {
  state.manage = { spaces:[{ activeMaterialCount:1,gapIds:[],conceptMatrix:{ dims:[],rows:[] },
    seriesSummary:[{ title:'Power Up 1', cursorWorkId:'pu1_u7', cursorTitle:'42--p82.mp4', periodCompletions:2, completedPaperCount:1, paperAccuracy:0.8, activeGapCount:0 }] }] }
  const anHtml = insightsSubView()
  assert.match(anHtml,/42--p82\.mp4/)
  assert.doesNotMatch(anHtml,/pu1_u7/)
})

import { readFileSync, readdirSync } from 'node:fs'
import { safeHref, thumbUrlFor, resourceThumb } from '../../mvp/public/v2/dom.js'
import { mathView, loadLesson } from '../../mvp/public/v2/views-stages.js'
import { coachView } from '../../mvp/public/v2/reader.js'
import { record, stopSpeech, openTutorDrawer, closeTutor, connect } from '../../mvp/public/v2/tutor.js'
import { loadReview, reviewView, advanceReview } from '../../mvp/public/v2/views-review.js'
import { deckActions, loadDeck, deckSpeech, searchDeck } from '../../mvp/public/v2/deck.js'
import { manageActions } from '../../mvp/public/v2/views-manage.js'
import { bookActions } from '../../mvp/public/v2/views-home.js'
import { settingsActions } from '../../mvp/public/v2/views-settings.js'
import { readPhotos, paperActions } from '../../mvp/public/v2/views-papers.js'
import { exerciseActions } from '../../mvp/public/v2/exercises.js'
import { atlasActions, atlasView, atlasNodeView, atlasScanView, atlasReplayView } from '../../mvp/public/v2/views-atlas.js'

test('all emitted actions resolve to shell cases or registered feature actions', () => {
  const root = new URL('../../mvp/public/v2/',import.meta.url)
  const source = file => readFileSync(new URL(file,root),'utf8')
  const handlers = new Set([...source('app.js').matchAll(/case '([^']+)'/g)].map(m => m[1]))
  for (const factory of [deckActions,manageActions,bookActions,paperActions,settingsActions,exerciseActions,atlasActions])
    for (const key of Object.keys(factory({}))) handlers.add(key)
  const emitted = new Set(['mark','revoke','launchWork','launchLesson','pair-left','pair-right','goLearnTab'])
  for (const file of readdirSync(root).filter(f => f.endsWith('.js'))) {
    for (const match of source(file).matchAll(/(?:data-action=|(?:btn|tabs|pills|spacePills)\()['"]([\w-]+)['"]/g)) emitted.add(match[1])
  }
  assert.ok(emitted.size > 100)
  assert.deepEqual([...emitted].filter(key => !handlers.has(key)),[])
})

test('thumbnail selection, URL validation and L1 switchers escape supplied content', () => {
  for (const href of [null,undefined,'',{},'javascript:alert(1)']) assert.equal(safeHref(href),'#')
  assert.equal(safeHref('/print?a=1&b=2'),'/print?a=1&amp;b=2')
  assert.equal(thumbUrlFor({seriesId:'series:pu1'},'paper'),'/v2/thumbs/paper-pu1.webp')
  assert.match(thumbUrlFor({seriesId:'series:flyguy'}),/series-flyguy/)
  assert.match(thumbUrlFor({subjectId:'math'}),/space-math/)
  escaped(resourceThumb({title:unsafe,thumbnailUrl:unsafe},'review'))
  state.members = [{ displayName:unsafe,learnerId:unsafe }]
  state.home = { learner:{ enabledSubjects:[unsafe] },subjects:[] }
  state.subject = { activeMaterials:[{ title:unsafe,seriesId:unsafe }] }
  for (const view of [memberSwitcherView,spaceSwitcherView,prioritySwitcherView]) escaped(view())
  state.manage = null
  escaped(proposalView({ changes:[{seriesId:unsafe}] }))
})

test('reader poetry, coach and quiz summaries use contextual layouts and escaped content', () => {
  const page = { sentences:[],tokens:[],text:unsafe,pageNumber:1 }
  const t = { work:{subjectId:'classical_poetry'},page:0,pages:[page],preferences:{} }
  escaped(readerView(t))
  assert.match(readerView(t),/译文夹注[\s\S]*poetry-scroll[\s\S]*背诵与诗意核对/)
  t.work.subjectId = 'english'
  assert.match(readerView(t),/reader-spread--single/)
  const coach = coachView({ examples:[unsafe],kidPrompt:unsafe,parentHintZh:unsafe })
  escaped(coach)
  assert.match(coach,/panel panel-pad[\s\S]*coachFollowup/)
  const quiz = { questions:[{prompt:unsafe,atomId:'a'}],drafts:[{ids:[]}],questionIndex:0 }
  escaped(quizView(quiz))
  assert.match(quizView(quiz),/随堂检验[\s\S]*查看提示[\s\S]*speech-feedback[\s\S]*跳过检测/)
  state.returnTab = 'plan'
  quiz.completion = { syncedConceptNames:[unsafe],conceptLabels:{} }
  quiz.results = [{questionId:'a',isCorrect:false},{questionId:'b',isCorrect:true}]
  quiz.work = {}
  escaped(quizView(quiz))
  assert.match(quizView(quiz),/50%[\s\S]*1 \/ 2[\s\S]*跨资料能力联动[\s\S]*返回规划与图谱/)
})

test('math track unlocks verification and transfer in order', () => {
  const first = mathView({ step:1 })
  assert.match(first,/math-workbench[\s\S]*math-chairs.webp[\s\S]*math-steps-track[\s\S]*自主试算/)
  assert.doesNotMatch(first,/mathAnswerInput|mathVariantInput/)
  const verify = mathView({ step:2,value:unsafe })
  escaped(verify)
  assert.match(verify,/mathAnswerInput[\s\S]*分步提示[\s\S]*纯计算偶错/)
  assert.match(mathView({ step:3,correct:true }),/对照数量关系[\s\S]*理解了/)
  assert.match(mathView({ step:4,correct:true }),/mathVariantInput[\s\S]*mathVariantFeedback[\s\S]*类似题/)
})

test('cross-space review routes evidence and graduation to the source subject', async t => {
  state.home = { learner:{enabledSubjects:['english','math']} }
  state.spaceId = 'all'
  const calls = []
  globalThis.document = {getElementById:() => ({})}
  t.mock.timers.enable({apis:['setTimeout']})
  t.after(() => { delete globalThis.document; state.spaceId = 'english'; state.review = null })
  t.mock.method(api,'batch',async (minutes,sid) => {
    calls.push([minutes,sid])
    return { reviewQueue:[{}],pendingSpotChecks:[],deferredCount:1,
      batch:[{ conceptId:'c',skillDimension:'reading',source:{title:unsafe},displayText:unsafe,imageUrl:'/word.webp',meaningBrief:unsafe,state:{unpromptedStreakCount:2} }] }
  })
  t.mock.method(api,'submit',async (body,sid) => { calls.push([body.evidenceSource,sid]); return { mastery:{ status:'mastered' } } })
  t.mock.method(api,'humanPass',async (body,sid) => { calls.push([body.confirmedBy,sid]) })
  await loadReview(3)
  escaped(reviewView())
  assert.match(reviewView(),/到期复习 2[\s\S]*review-progress[\s\S]*2\/3[\s\S]*review-flash-content[\s\S]*独立想起来了/)
  assert.doesNotMatch(reviewView(),/resource-thumb|封面插图|word.webp/)
  state.review.flipped = true
  assert.doesNotMatch(reviewView(),/resource-thumb|封面插图/)
  assert.match(reviewView(),/prompt-zoom[\s\S]*word\.webp/)
  assert.match(reviewView(),/记住了[\s\S]*还需再练/)
  await advanceReview('pass')
  assert.match(reviewView(),/确认毕业[\s\S]*取消/)
  await advanceReview('pass','cancel')
  assert.match(reviewView(),/人工复核毕业/)
  await advanceReview('pass')
  await advanceReview('skip')
  assert.equal(state.review.index,0)
  assert.doesNotMatch(reviewView(),/确认毕业|word.webp/)
  await advanceReview('rate','yes')
  await advanceReview('pass')
  assert.equal(api.humanPass.mock.callCount(),0)
  await advanceReview('pass','confirm')
  assert.match(reviewView(),/本轮巩固完成[\s\S]*剩余 2 项/)
  assert.deepEqual(calls,[[3,'english'],[3,'math'],['self_rating','math'],['parent','english']])
  api.batch.mock.mockImplementation(async () => ({ batch:[{estimatedSeconds:100},{estimatedSeconds:60}] }))
  await loadReview(3)
  assert.equal(state.review.batch.length,2)
  assert.equal(state.review.deferredCount,2)
  api.batch.mock.mockImplementation(async (minutes,sid) => { calls.push([minutes,sid]); return { batch:[{}] } })
  state.spaceId = 'math'
  await loadReview(5)
  assert.equal(state.review.batch.length,1)
  assert.deepEqual(calls.at(-1),[5,'math'])
  await advanceReview('skip')
  assert.match(reviewView(),/本轮巩固完成[\s\S]*剩余 1 项/)
})

test('Copilot captures stage context, connects once, and releases streams on close', async t => {
  state.stageKind = 'reader'
  state.stage = {work:{ title:unsafe,workId:'book' },pages:[{text:unsafe,imageRelPath:unsafe}],page:0}
  globalThis.document = {getElementById:() => null}
  globalThis.window = {}
  t.after(() => { delete globalThis.window; delete globalThis.document; state.stageKind = state.stage = null })
  let closed = false
  const events = { close(){ closed = true } }
  const session = t.mock.method(api,'tutor',async () => ({ sessionId:'sid' }))
  t.mock.method(api,'events',() => events)
  openTutorDrawer((name,title,html) => {
    assert.equal(name,'ai_copilot')
    escaped(html)
    for (const token of ['tutor-context-card','tutor-quick-asks','tutorBoardArea','camera','photo','chat','tutorVariantArea','dialogue','tutorInput'])
      assert.ok(html.includes(token))
  })
  const u = state.tutor
  await Promise.all([connect(u),connect(u)])
  assert.equal(session.mock.callCount(),1)
  assert.equal(session.mock.calls[0].arguments[0].workId,'book')
  closeTutor()
  assert.ok(closed && u.controller.signal.aborted)
  assert.equal(state.tutor,null)
})

test('RAZ practice replaces legacy quiz and textbook work resolves its lesson', async t => {
  const data = {work:{workId:'w'},preferences:{},mediaItems:[],quizItems:[{}],series:{genre:'graded_reader'}}
  t.mock.method(api,'work',async () => data)
  t.mock.method(api,'lesson',async lessonId => ({ ...data,lesson:{lessonId},practiceSet:{setId:'p'},mediaItem:{mediaKind:'video'} }))
  t.mock.method(api,'playlist',async () => ({ catalogLessons:[{workId:'w',lessonId:'lesson'}] }))
  await loadStage('w')
  assert.equal(state.stage.questions.length,0)
  data.series.genre = 'structured_textbook'
  await loadStage('w')
  assert.equal(state.stage.lesson.lessonId,'lesson')
  assert.equal(await loadLesson('lesson'),'V04')
})

test('shell opens legacy Copilot over learn, closes cleanly and returns from a paper to assess', async t => {
  const learner = { learnerId:'student',displayName:'Student',enabledSubjects:['english'] }
  const listenerMap = {}
  const listeners = new Proxy(listenerMap,{
    get(target,name) {
      return event => {
        let stopped = false
        const wrapped = { stopImmediatePropagation(){ stopped = true },preventDefault(){},...event }
        for (const fn of target[name] ?? []) {
          fn(wrapped)
          if (stopped) break
        }
      }
    }
  })
  const root = {dataset:{}}
  const app = {}, drawer = {replaceChildren(){ this.innerHTML = '' }}, confirmRoot = {replaceChildren(){ this.innerHTML = '' }}
  const elements = {'#app':app,'#drawer-root':drawer,'#confirm-root':confirmRoot,'#lightbox-root':{}}
  const globals = {
    ResizeObserver:class { disconnect() {} observe() {} },
    location:{ hash:'#v07?workId=book' },history:{replaceState:(_,__,hash) => { location.hash = hash }},
    scrollX:0,scrollY:0,scrollTo(){},
    window:{ addEventListener(){},scrollTo(){} },
    document:{ documentElement:root,addEventListener:(name,fn) => { (listenerMap[name] ??= []).push(fn) },
      querySelector:selector => elements[selector] ?? null,querySelectorAll:() => [],getElementById:() => null }
  }
  const previous = { ...state }
  Object.assign(globalThis,globals)
  t.after(() => {
    for (const name in globals) delete globalThis[name]
    Object.assign(state,previous)
    state.spaceId = previous.spaceId
  })
  t.mock.method(api,'members',async () => ({ members:[learner],activeLearnerId:'student' }))
  t.mock.method(api,'home',async () => ({ learner,subjects:[] }))
  t.mock.method(api,'subjectHome',async () => ({ activeMaterials:[] }))
  t.mock.method(api,'playlists',async () => ({ active:[],paused:[],available:[] }))
  t.mock.method(api,'papers',async () => ({ series:['first','second'].map(seriesId => ({
    seriesId,title:seriesId,units:[{ unitId:'u1',unitTitle:'Unit 1',papers:[
      { setId:'paper',title:'待作答试卷' },{ setId:'done',title:'已作答试卷',attemptSummary:{status:'completed'} }
    ] }]
  })) }))
  t.mock.method(api,'exerciseSet',async setId => ({ set:{setId,title:'Paper',sections:[{title:'Unit',items:[{ itemKey:'q',prompt:'Question' }]}]} }))
  const tick = () => new Promise(resolve => setImmediate(resolve))
  async function click(action,value) {
    listeners.click({target:{matches:() => false,closest:() => ({dataset:{action,value}})}})
    await tick()
  }
  await import('../../mvp/public/v2/app.js')
  await tick()
  assert.equal(state.drawer,'ai_copilot')
  assert.equal(app.inert,true)
  assert.match(drawer.innerHTML,/tutorInput/)
  assert.equal(state.tutor.workId,'book')
  await click('closeDrawer')
  // Real shell confirm modal: opens in #confirm-root, Escape cancels without PATCH, confirmModalAccept runs PATCH
  const shellSeries = { seriesId:'series:shell_test',subjectId:'english',title:'Shell Book',genre:'graded_reader',status:'available',version:1,remainingCount:5,catalogTotalCount:5,catalogCompletedCount:0,catalogProgressRatio:0 }
  state.manage = { lists:{ active:[],paused:[],available:[shellSeries],completed:[],library:[shellSeries] } }
  const shellPatches = []
  t.mock.method(api,'patch',async (id,body,sid) => { shellPatches.push([id,body,sid]); return { playlist:{ version:2 } } })
  await click('confirmQueueToggle','series:shell_test')
  assert.match(confirmRoot.innerHTML,/confirm-dialog[\s\S]*加入在学队列[\s\S]*Shell Book[\s\S]*confirmModalCancel[\s\S]*confirmModalAccept/)
  assert.equal(app.inert,true)
  listeners.keydown({ key:'Escape' })
  assert.equal(confirmRoot.innerHTML,'')
  assert.equal(state.confirm,null)
  assert.equal(shellPatches.length,0)
  await click('confirmQueueToggle','series:shell_test')
  await click('confirmModalAccept','')
  assert.equal(confirmRoot.innerHTML,'')
  assert.deepEqual(shellPatches,[['series:shell_test',{ status:'active',expectedVersion:1 },'english']])
  const scope = { open:true,contains:() => false,querySelector:() => ({ focus() {} }) }
  document.getElementById = id => id === 'atlasScope' ? scope : null
  listeners.keydown({ key:'Escape' })
  assert.equal(scope.open,false)
  // #advisorInput: Shift+Enter keeps default newline, plain Enter sends
  let shiftPrevented = false, enterPrevented = false
  listeners.keydown({ key:'Enter',shiftKey:true,target:{ id:'advisorInput',matches:() => true },preventDefault(){ shiftPrevented = true } })
  assert.equal(shiftPrevented,false)
  listeners.keydown({ key:'Enter',shiftKey:false,target:{ id:'advisorInput',matches:() => true },preventDefault(){ enterPrevented = true } })
  assert.equal(enterPrevented,true)
  scope.open = true
  listeners.click({ target:{ matches:() => false,closest:() => null } })
  assert.equal(scope.open,false)
  const rows = [{ textContent:'Peppa Pig Season 1' },{ textContent:'Power Up Level 1' }]
  const section = { querySelectorAll:() => rows,querySelector:() => rows.find(r => !r.hidden) }
  document.querySelectorAll = selector => selector === '.atlas-scope-popover section' ? [section] : []
  listeners.input({ target:{ id:'atlasScopeSearch',value:'peppa' } })
  assert.deepEqual(rows.map(r => r.hidden),[false,true])
  listeners.input({ target:{ id:'atlasScopeSearch',value:'raz' } })
  assert.equal(section.hidden,true)
  assert.equal(state.tutor,null)
  assert.equal(app.inert,false)
  assert.match(app.innerHTML,/main-container[\s\S]*mobile-tabbar/)
  await click('switchTab','assess')
  await click('selectUnit','u1')
  await click('setAssessStatusFilter','pending')
  assert.doesNotMatch(app.innerHTML,/已作答试卷/)
  await click('selectAssessSeries','second')
  assert.match(app.innerHTML,/data-value="second" aria-pressed="true"[\s\S]*已作答试卷/)
  assert.equal(location.hash,'#assess?space=english&seriesId=second')
  await click('setAssessStatusFilter','completed')
  assert.doesNotMatch(app.innerHTML,/待作答试卷/)
  await click('setAssessStatusFilter','all')
  await click('openQuizSet','paper')
  assert.equal(state.returnTab,'assess')
  assert.match(location.hash,/^#stage\/quiz.*setId=paper/)
  assert.match(app.innerHTML,/暂存并退出/)
  await click('exitStage')
  assert.equal(location.hash,'#assess?space=english&seriesId=second')
  assert.equal(root.dataset.space,'english')
  assert.equal(root.dataset.display,'desktop')
  globalThis.Audio = class { async play() {} pause() {} }
  t.after(() => { delete globalThis.Audio })
  const speech = t.mock.method(api,'speak',async () => new Blob(['audio']))
  t.mock.method(api,'batch',async () => ({ batch:[{ displayText:'cat',meaningBrief:'小猫',skillDimension:'reading' }] }))
  await click('review','3')
  await click('replayMedia')
  assert.deepEqual(speech.mock.calls[0].arguments,['cat'])
  assert.equal(state.review.flipped,false)
  assert.doesNotMatch(app.innerHTML,/小猫/)
  stopSpeech()
})

test('partial online progress only sends scored answers without completing the paper', async t => {
  const outcome = { itemKey:'first',isCorrect:true,learnerResponse:'A' }
  state.stage = { set:{setId:'paper'},results:new Map([['first',outcome]]) }
  const submit = t.mock.method(api,'submitOnline',async () => ({}))
  await exerciseActions().saveProgress()
  assert.deepEqual(submit.mock.calls[0].arguments,['paper',{ outcomes:[outcome],markCompleted:false }])
})

import { deckLabel, fmtDateTime } from '../../mvp/public/v2/dom.js'
import { lookupCard, lookup, toggleReaderDeck } from '../../mvp/public/v2/reader.js'
import { matrixBlock } from '../../mvp/public/v2/views-manage.js'

test('deck labels, deep links and home counts follow the selected subjects', t => {
  assert.deepEqual(['english','math','classical_poetry','all'].map(deckLabel),
    ['重点速记本（生词本）','重点速记本（公式概念本）','重点速记本（名句实词本）','重点速记本'])
  const previous = { ...state }
  t.after(() => { Object.assign(state,previous); delete globalThis.location; delete globalThis.history })
  globalThis.location = { hash:'' }
  globalThis.history = { replaceState:(_,__,hash) => { location.hash = hash } }
  Object.assign(state,{ layer:'L2',stageKind:'review',reviewTab:'deck',spaceId:'english',
    home:{ learner:{ enabledSubjects:['english','math'] },subjects:[
      { subjectId:'english',memoryDeck:{ dueCount:2,totalCount:3 } },
      { subjectId:'math',memoryDeck:{ dueCount:4,totalCount:7 } }
    ] },subject:{ activeMaterials:[] } })
  assert.equal(parseRoute(syncHash(state)).reviewTab,'deck')
  assert.match(topbar(),/重点速记本（生词本）/)
  state.reviewTab = 'course'
  assert.doesNotMatch(syncHash(state),/tab=deck/)
  assert.match(subjectHome(),/重点速记本（生词本）待背 2 项 · 共 3 项[\s\S]*data-action="openDeck"/)
  state.spaceId = 'all'
  assert.match(subjectHome(),/重点速记本待背 6 项 · 共 10 项/)
  assert.match(paperDrawerView({ work:{ subjectId:'math' } }),/公式概念本[\s\S]*id="offlineDeckWords"/)
})

const deckWord = { subjectId:'english',canonicalKey:'look',headword:'look',meaningBrief:'看',status:'new',
  linkedConceptIds:['lexeme:look'],streakCount:1,forms:[
    { surface:'looked',workId:'w',workTitle:'Double It',sentence:'She looked inside.' },
    { surface:'looks',sentence:unsafe }
  ] }

test('deck study, rating, list counts, editing, and live search use canonical items', async t => {
  const previous = { ...state }, list = {}, search = { selectionStart:2 }
  t.after(() => { Object.assign(state,previous); delete globalThis.document })
  globalThis.document = { querySelector:() => null,getElementById:id => ({ deckList:list,deckSearch:search,
    deckEditMeaning:{ value:unsafe,focus() {} } })[id] }
  Object.assign(state,{ reviewTab:'deck',spaceId:'english' })
  const data = [{ ...deckWord },{ ...deckWord,headword:'fly',canonicalKey:'fly',forms:[],status:'mastered',masteredBy:'manual' },
    { ...deckWord,headword:'read',canonicalKey:'read',forms:[],status:'learning',nextReviewAt:'2999-01-01T00:00:00Z' }]
  t.mock.method(api,'deck',async () => ({ items:data,config:{ enableAudio:true } }))
  t.mock.method(api,'reviewDeck',async (key,body,sid) => {
    assert.deepEqual([key,body,sid],['look',{ rating:'known' },'english'])
    return { item:{ ...deckWord,status:'learning',nextReviewAt:'2999-01-01T00:00:00Z' } }
  })
  t.mock.method(api,'patchDeck',async (key,body,sid) => {
    assert.deepEqual([key,body,sid],['look',{ meaningBrief:unsafe },'english'])
    return { item:{ ...data[0],...body } }
  })
  const actions = deckActions({ render() {},ask:opts => opts })
  await loadDeck()
  const front = reviewView()
  for (const label of ['课程综合巩固','重点速记本（生词本）','开始背诵 (1)','词表管理 (3)','标为已会','移出速记本',
    '跨天连对 1/3','<h1>look</h1>','遇到变形','looked','looks','《Double It》 She looked inside.','看背面释义','deckFlip','replayMedia','deckAskAi','deckSkip'])
    assert.ok(front.includes(label),label)
  assert.equal(deckSpeech(),'look')
  assert.equal(state.deck.flipped,false)
  assert.deepEqual(actions.deckAskAi(),{ subjectId:'english',workId:'w',focusIds:['lexeme:look'],excerpt:'look' })
  actions.deckFlip()
  const back = reviewView()
  escaped(back)
  assert.match(back,/data-value="known"[^>]*>认识[\s\S]*data-value="fuzzy"[^>]*>模糊[\s\S]*data-value="unknown"[^>]*>不认识/)
  await actions.deckRate('known')
  assert.match(reviewView(),/今日待背已全部完成！共掌握 1 项，巩固中 2 项/)
  actions.switchDeckMode('list')
  const html = reviewView()
  for (const label of ['全部 (3)','今日待背 (0)','巩固中 (2)','已会 (1)','deckSearch','deckAddWord','deckAddMeaning','+ 添加',
    '标为已会','已会 · 手动','恢复待背','编辑释义','移出','来源：《Double It》']) assert.ok(html.includes(label),label)
  actions.setDeckStatusFilter('mastered')
  assert.doesNotMatch(reviewView(),/deckMarkMastered/)
  actions.setDeckStatusFilter('learning')
  searchDeck('LOOKED')
  assert.match(list.innerHTML,/>look</)
  assert.doesNotMatch(list.innerHTML,/>read</)
  assert.equal(search.selectionStart,2)
  actions.deckEditMeaning(JSON.stringify(['english','look']))
  assert.match(reviewView(),/id="deckEditMeaning"[\s\S]*保存[\s\S]*取消/)
  await actions.deckSaveMeaning()
  escaped(reviewView())
})

import { btn } from '../../mvp/public/v2/dom.js'

test('touch hints wrap only escaped trailing shortcuts', () => {
  for (const key of 'FRS') {
    const html = btn('test','<img> ('+key+')')
    assert.ok(html.includes('&lt;img&gt;<span class="kbd-hint"> ('+key+')</span>'))
  }
  assert.doesNotMatch(btn('test','(S) text'),/kbd-hint/)
})

test('transcription supplies a MIME header even for untyped blobs', async t => {
  const headers = []
  t.mock.method(globalThis,'fetch',async (_,options) => {
    headers.push(options.headers['Content-Type'])
    return Response.json({ text:'ok' })
  })
  await api.transcribe(new Blob(['a']))
  await api.transcribe(new Blob(['b'],{ type:'audio/webm' }))
  assert.deepEqual(headers,['audio/mp4','audio/webm'])
})

test('speech unlocks before fetching and reuses one audio element', async t => {
  const { speak,stopSpeech } = await import('../../mvp/public/v2/tutor.js?speech-test')
  const events = []
  globalThis.window = {}
  globalThis.Audio = class {
    constructor() { events.push('new') }
    async play() { events.push(this.src.split(':')[0]) }
    pause() { events.push('pause') }
  }
  t.after(() => { stopSpeech(); delete globalThis.Audio; delete globalThis.window })
  const revoke = t.mock.method(URL,'revokeObjectURL')
  t.mock.method(api,'speak',async () => { events.push('fetch'); return new Blob(['audio']) })
  const first = speak('first')
  assert.deepEqual(events,['new','data','pause','fetch'])
  await first
  await speak('second')
  assert.deepEqual(events,['new','data','pause','fetch','blob','pause','fetch','blob'])
  assert.equal(revoke.mock.callCount(),1)
})

test('tap to start and stop records Safari audio even without a recorder MIME', async t => {
  const button = { dataset:{},textContent:'口述' }, input = { isConnected:true }, u = {}
  Object.defineProperty(navigator,'mediaDevices',{ configurable:true,value:{
    getUserMedia:async () => ({ getTracks:() => [] })
  } })
  globalThis.MediaRecorder = class {
    mimeType = ''
    start() { this.state = 'recording' }
    stop() { this.ondataavailable({ data:new Blob(['voice']) }); return this.onstop() }
  }
  t.after(() => { delete navigator.mediaDevices; delete globalThis.MediaRecorder })
  const transcribe = t.mock.method(api,'transcribe',async () => ({ text:'ok' }))
  await record(button,u,input)
  assert.equal(button.textContent,'停止录音')
  await record(button,u,input)
  assert.equal(transcribe.mock.calls[0].arguments[0].type,'audio/mp4')
  assert.equal(input.value,'ok')
  assert.equal(button.textContent,'口述')
})

test('album HEIC and untyped HEIF photos are resized before checking the total size', async t => {
  const jpeg = 'data:image/jpeg;base64,YQ=='
  globalThis.Image = class { width = 4000; height = 3000; async decode() {} }
  globalThis.document = { createElement:tag => {
    assert.equal(tag,'canvas')
    return {
      getContext:() => ({ drawImage(_,x,y,w,h) { assert.deepEqual([x,y,w,h],[0,0,1440,1080]) } }),
      toDataURL(type,quality) { assert.deepEqual([type,quality],['image/jpeg',0.85]); return jpeg }
    }
  } }
  t.after(() => { delete globalThis.Image; delete globalThis.document })
  t.mock.method(URL,'createObjectURL',file => 'blob:'+file.name)
  const revoke = t.mock.method(URL,'revokeObjectURL',() => {})
  assert.deepEqual(await readPhotos([{ type:'image/heic',name:'a.heic',size:20000000 },
    { type:'',name:'B.HEIF',size:18000000 }]),[jpeg,jpeg])
  assert.equal(revoke.mock.callCount(),2)
  await assert.rejects(readPhotos([{ type:'',name:'x.txt' }]),/请选择照片/)
})

test('pick end selects a phrase in the same sentence and exits', async t => {
  const old = { ...state }, popover = {}
  t.after(() => { Object.assign(state,old); delete globalThis.document })
  globalThis.document = { getElementById:() => popover,querySelectorAll:() => [] }
  state.stageKind = 'reader'
  const tokens = ['look','it','up'].map((text,tokenIndex) => ({ text,tokenIndex,isWord:true,sentenceIndex:0 }))
  const stage = state.stage = { work:{ workId:'w' },page:0,deckKeys:new Set(),marks:new Map(),
    pages:[{ tokens,sentences:[{ sentenceIndex:0,text:'look it up' }] }] }
  const calls = t.mock.method(api,'lookup',async () => ({}))
  await lookup('word','0')
  await lookup('pickEnd')
  assert.match(popover.innerHTML,/点同句另一个词/)
  await lookup('word','2')
  assert.deepEqual(stage.selection,{ start:0,end:2,sentenceIndex:0 })
  assert.equal(stage.pickEnd,false)
  assert.equal(calls.mock.calls[1].arguments[1].surfaceText,'look it up')
})

test('iPad home screen metadata references valid standalone app icons', () => {
  const read = file => readFileSync(new URL('../../mvp/public/v2/'+file,import.meta.url))
  const html = read('index.html').toString()
  for (const field of ['viewport-fit=cover','apple-mobile-web-app-capable" content="yes"',
    'name="mobile-web-app-capable" content="yes"','apple-mobile-web-app-status-bar-style" content="default"',
    'apple-mobile-web-app-title" content="AI 学习平台"','/v2/apple-touch-icon.png','/v2/manifest.webmanifest'])
    assert.ok(html.includes(field))
  const manifest = JSON.parse(read('manifest.webmanifest'))
  assert.equal(manifest.display,'standalone')
  assert.equal(manifest.start_url,'/')
  assert.ok(manifest.name && manifest.short_name)
  assert.equal(manifest.background_color,'#faf8f4')
  assert.equal(manifest.theme_color,'#faf8f4')
  for (const [file,size] of [['apple-touch-icon.png',180],['icon-512.png',512]]) {
    const png = read(file)
    assert.equal(png.toString('hex',0,8),'89504e470d0a1a0a')
    assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[size,size])
    assert.ok(manifest.icons.some(i => i.src === '/v2/'+file && i.sizes === size+'x'+size && i.type === 'image/png'))
  }
})

test('reader saves the sentence, toggles by canonical key and marks stuck words', async t => {
  const old = { ...state }, popover = { querySelector:() => null }
  t.after(() => { Object.assign(state,old); delete globalThis.document })
  t.mock.timers.enable({ apis:['setTimeout'] })
  globalThis.document = { getElementById:() => popover,querySelectorAll:() => [] }
  state.stageKind = 'reader'
  const stage = state.stage = { work:{ workId:'w',subjectId:'english' },page:0,deckKeys:new Set(),marks:new Map(),
    pages:[{ pageNumber:1,sentences:[{ sentenceIndex:0,text:'She looked inside.' }],
      tokens:[{ text:'looked',tokenIndex:1,sentenceIndex:0,isWord:true }] }] }
  t.mock.method(api,'lookup',async (_,body) => {
    assert.equal(body.sentenceText,'She looked inside.')
    return { conceptId:'c',meaningBrief:unsafe,relatedPhrases:[{ phrase:unsafe,glossZh:unsafe }],
      ...(body.explicitStuck && { signalLevel:'explicit_stuck',inMemoryDeck:true,deckCanonicalKey:'look' }) }
  })
  t.mock.method(api,'addDeck',async (body,sid) => {
    assert.deepEqual(body,{ surfaceText:'looked',conceptId:'c',sentence:'She looked inside.',workId:'w',source:'reader_add',meaningBrief:unsafe })
    assert.equal(sid,'english')
    return { item:deckWord }
  })
  t.mock.method(api,'deleteDeck',async (...args) => assert.deepEqual(args,['look','english']))
  await lookup('word','1')
  escaped(lookupCard(stage))
  assert.match(lookupCard(stage),/没读顺[\s\S]*\+ 生词本/)
  await toggleReaderDeck('addToDeck')
  assert.match(lookupCard(stage),/没读顺[\s\S]*已在生词本 ✓/)
  assert.equal(stage.lookup.deckHeadword,'look')
  await toggleReaderDeck('removeFromDeck')
  assert.match(lookupCard(stage),/\+ 生词本/)
  await lookup('mark')
  assert.deepEqual(stage.deckKeys,new Set(['look','looked']))
  assert.match(lookupCard(stage),/撤销标记[\s\S]*已在生词本 ✓/)
})

test('matrix and evidence drawer present translated titles, forms and dates safely', () => {
  const row = { conceptId:'c',displayText:'look',subtype:'lexeme',surfaceForms:['looked',unsafe],meaningBrief:'看',dimStates:{} }
  const matrix = matrixBlock({ subjectId:'english',conceptMatrix:{ dims:[],rows:[row] } })
  const node = { ...row,subjectId:'english',dimensions:[{ skillDimension:'meaning',reviewState:{ pool:'review_queue' },
    masteryEvidence:{ sources:['self_rating','validated_quiz'],status:'mastered' },
    teachingObjective:{ required:true,requiredBySeriesIds:['series:raw'],requiredBySeriesTitles:['Fly Guy'] } }],
    timeline:[{ at:'2026-06-01T02:30:00Z',kind:'lookup',surfaceForm:'looked',seriesId:'series:raw',
      seriesTitle:'Fly Guy',workTitle:'Double It',data:{ polarity:'hesitation_or_hint' } }] }
  const drawer = nodeView(node)
  for (const html of [matrix,drawer]) {
    escaped(html)
    assert.match(html,/look[\s\S]*词汇[\s\S]*变形：[\s\S]*deck-form-chip">looked/)
    assert.doesNotMatch(html,/series:|self_rating|lookup|T02:30:00Z|hesitation_or_hint/)
  }
  assert.match(drawer,/加入重点速记本（生词本）[\s\S]*Fly Guy[\s\S]*翻卡自评、独立作答[\s\S]*\d{4}-\d\d-\d\d \d\d:\d\d · 阅读查词[\s\S]*Double It · 犹豫\/卡壳[\s\S]*词形：looked/)
  assert.match(nodeView({ ...node,inMemoryDeck:true }),/已在重点速记本 ✓/)
  assert.equal(fmtDateTime('bad'),'')
  assert.equal(fmtDateTime(), '')
})

test('identical keys in two subjects stay independent across skip, mastery, resume and delete', async t => {
  const previous = { ...state }
  t.after(() => Object.assign(state,previous))
  Object.assign(state,{ spaceId:'all',reviewTab:'deck',home:{ learner:{ enabledSubjects:['english','math'] } } })
  t.mock.method(api,'deck',async (_,subjectId) => ({ config:{ enableAudio:subjectId === 'english' },
    items:[{ ...deckWord,subjectId,headword:subjectId === 'math' ? '观察' : 'look' }] }))
  const calls = []
  t.mock.method(api,'patchDeck',async (key,{ status },subjectId) => {
    calls.push([key,status,subjectId])
    return { item:{ ...deckWord,headword:'观察',status,subjectId } }
  })
  t.mock.method(api,'deleteDeck',async (key,sid) => { calls.push([key,'delete',sid]); return { deleted:true } })
  const actions = deckActions({ render() {} })
  await loadDeck()
  assert.match(reviewView(),/setDeckSpaceFilter/)
  state.deck.flipped = true
  actions.deckSkip()
  assert.match(reviewView(),/第 1 \/ 2 项[\s\S]*数学[\s\S]*观察[\s\S]*看背面释义/)
  assert.doesNotMatch(reviewView(),/replayMedia/)
  const key = JSON.stringify(['math','look'])
  await actions.deckMarkMastered(key)
  assert.match(reviewView(),/第 2 \/ 2 项[\s\S]*look/)
  actions.deckSkip()
  assert.match(reviewView(),/还有 1 项待背/)
  actions.switchDeckMode('list')
  assert.match(reviewView(),/deckAddSubject/)
  actions.setDeckSpaceFilter('math')
  await actions.deckResume(key)
  assert.match(reviewView(),/今日待背 \(1\)/)
  await actions.deckDelete(key)
  actions.switchDeckMode('study')
  assert.match(reviewView(),/重点速记本里还没有内容/)
  actions.setDeckSpaceFilter('all')
  assert.equal(deckSpeech(),'look')
  assert.deepEqual(calls,['mastered','learning','delete'].map(action => ['look',action,'math']))
})

test('offline check-in batches unique words and reports the canonical count', async t => {
  const fields = { offlinePctRange:{ value:'75' },offlineNote:{ value:'' },toast:{},
    offlineDeckWords:{ value:' looked，firefighter、looked  looks, looks ' } }
  globalThis.document = { getElementById:id => fields[id],getElementsByName:() => [] }
  t.mock.timers.enable({ apis:['setTimeout'] })
  t.after(() => { delete globalThis.document })
  t.mock.method(api,'work',async workId => ({ work:{ workId },series:{ subjectId:'english' } }))
  t.mock.method(api,'paper',async body => { assert.equal(body.workId,'w'); return {} })
  t.mock.method(api,'addDeckBatch',async (body,sid) => {
    assert.deepEqual(body,{ workId:'w',words:['looked','firefighter','looks'],source:'offline_checkin' })
    assert.equal(sid,'english')
    return { items:[{},{}] }
  })
  const actions = bookActions({ openDrawer() {} })
  await actions.openOfflineCheckin('w')
  await actions.saveOfflineCheckin('',{})
  assert.match(fields.toast.innerHTML,/生词本）：2 项/)
  fields.offlineDeckWords.value = '  '
  await actions.saveOfflineCheckin('',{})
  assert.equal(api.addDeckBatch.mock.callCount(),1)
})

test('evidence drawer adds the graph concept and removes the returned canonical key', async t => {
  const previous = state.drawer
  t.mock.timers.enable({ apis:['setTimeout'] })
  globalThis.document = { getElementById:() => ({}),querySelector:() => null }
  t.after(() => { state.drawer = previous; delete globalThis.document })
  let html
  const actions = manageActions({ openDrawer(name,_,view) { state.drawer = name; html = view } })
  t.mock.method(api,'tristate',async conceptId => ({ conceptId,displayText:'look',dimensions:[],timeline:[] }))
  t.mock.method(api,'addDeck',async (body,sid) => {
    assert.equal(sid,'english')
    assert.equal(body.conceptId,'c')
    assert.equal(body.source,'graph_add')
    return { item:deckWord }
  })
  t.mock.method(api,'deleteDeck',async (...args) => assert.deepEqual(args,['look','english']))
  await actions.openNodeDrawer('c',{ closest:() => ({ dataset:{ subjectId:'english' } }) })
  await actions.nodeToggleDeck()
  assert.match(html,/已在重点速记本 ✓/)
  await actions.nodeToggleDeck()
  assert.match(html,/加入重点速记本（生词本）/)
})

test('atlas routes push module and subgroup while retaining the single subject and scope', t => {
  const pushed = []
  globalThis.location = { hash:'' }
  globalThis.history = { replaceState:(_,__,url) => { location.hash = url },
    pushState:(_,__,url) => { pushed.push(url); location.hash = url } }
  t.after(() => { delete globalThis.history; delete globalThis.location })
  const s = { mainTab:'plan',layer:'L1',planSubTab:'insights',insightsMode:'atlas',atlasSeriesId:'all' }
  assert.equal(syncHash(s),'#plan?sub=insights')
  assert.equal(parseRoute(location.hash).view,'atlas')
  s.atlasModuleId = 'grammar'
  syncHash(s,{ push:true })
  s.atlasGroupId = 'verbs'
  syncHash(s,{ push:true })
  assert.deepEqual(pushed,['#plan?sub=insights&module=grammar','#plan?sub=insights&module=grammar&group=verbs'])
  Object.assign(s,{ spaceId:'all',atlasSubjectId:'english',atlasSeriesId:'book/1' })
  const route = parseRoute(syncHash(s))
  assert.deepEqual([route.sub,route.module,route.group,route.seriesId,route.atlasSubject],['insights','grammar','verbs','book/1','english'])
  s.insightsMode = 'diagnostics'
  assert.equal(parseRoute(syncHash(s)).view,'diagnostics')
  assert.doesNotMatch(location.hash,/module|group/)
})

test('atlas poster quotas, tracks, tiles, lanes, empty subjects and scoped module page', async t => {
  const previous = { ...state }
  t.after(() => { Object.assign(state,previous); state.spaceId = previous.spaceId })
  const progress = { totalCount:4,reviewedCount:2,needsWorkCount:1,reviewedRatio:.5,needsWorkRatio:.25 }
  const nodes = Array.from({ length:13 },(_,i) => ({ nodeId:'n'+i,title:i ? '主题'+i : '<script>',progress,
    conceptIds:['looseWord'],status:['reviewed','needs_work','unreviewed'][i%3] }))
  const lanes = [{ label:'请求与建议',nodeIds:nodes.map(n => n.nodeId) }]
  const modules = ['path_track','medallion_grid','capsule_stream','medallion_grid'].map((kind,i) => ({
    kind,moduleId:['grammar','vocab_clusters','pragmatics','phonics'][i],title:'模块'+i,totalNodeCount:13,progress,
    nodes:i === 3 ? nodes.map(n => ({ ...n,title:'魔法 e · i_e → /aɪ/',shortSymbol:'i_e' })) : nodes,
    lanes,edges:[{ fromNodeId:'n0',toNodeId:'n5',kind:'interchange' }] }))
  const a = { subjectLabel:'英语',round:{ roundNumber:1 },scopes:[{ scopeKey:'all',label:'全部英语' }],modules,progress }
  Object.assign(state,{ spaceId:'english',atlasData:a,atlasModuleId:'',atlasQuery:'',atlasStatusFilter:'all',
    planSubTab:'insights',insightsMode:'atlas',atlasSeriesId:'all' })
  assert.match(planView(),/plan-subnav[^]*?学习计划[^]*?aria-current="page">知识图鉴[^]*?跨资料诊断[^]*?<h1>英语 · 知识图鉴<\/h1>/)
  assert.equal(planView().match(/英语 · 知识图鉴/g).length,1)
  assert.match(planView(),/atlas-scope-bar[^]*?来源：全部英语/)
  const html = atlasView()
  assert.equal(html.match(/atlas-station /g).length,12)
  assert.equal(html.match(/atlas-topic-card /g).length,10)
  assert.equal(html.match(/atlas-phonics-tile /g).length,10)
  assert.match(html,/atlas-topic-card[^]*?topic-progress[^]*?width:50%[^]*?width:25%[^]*?atlas-phonics-tile[^]*?<b>i_e<\/b>[^]*?\/aɪ\//)
  assert.equal(html.match(/atlas-capsule /g).length,10)
  assert.match(html,/A32 32[\s\S]*atlas-station reviewed[\s\S]*atlas-station needs_work/)
  assert.match(html,/stroke-dasharray="4 4"/)
  assert.match(html,/stroke-dasharray="50 100"[\s\S]*stroke-dashoffset="-50" stroke-dasharray="25 100"/)
  assert.match(html,/请求与建议[\s\S]*atlas-capsule/)
  assert.match(html,/展开完整全图 ↗ · 共 13 词簇/)
  assert.match(html,/&lt;script&gt;/)
  assert.doesNotMatch(html,/looseWord|<script>|atlas-medallion|Unit 1/)
  state.atlasModuleId = 'grammar'
  state.atlasModuleData = { ...modules[0],activeScope:a.scopes[0],subgroups:[{ groupId:'verbs',title:'动词' }] }
  const full = atlasView()
  assert.match(full,/知识图鉴 \/ 模块0[^]*?atlas-scope-bar/)
  assert.match(full,/← 返回知识图鉴[\s\S]*专题测验[\s\S]*动词[\s\S]*未复习[\s\S]*atlasSearch/)
  assert.equal(full.match(/atlas-station /g).length,13)
  const familyKey = 'family:peppa_pig'
  const family = { familyKey,familyLabel:'Peppa Pig',genre:'authentic_video' }
  a.scopes.push({ scopeKey:'pu1',familyKey:'family:power_up',familyLabel:'Power Up',subLabel:'Level 1',genre:'structured_textbook' },
    { ...family,scopeKey:familyKey,subLabel:'全部季',seriesIds:['s1','s2'] },
    ...['s1','s2'].map((scopeKey,i) => ({ ...family,scopeKey,subLabel:'Season '+(i+1) })))
  assert.match(atlasView(),/atlas-scope-popover[^]*?atlasScopeSearch[^]*?体系主课[^]*?Power Up[^]*?Level 1[^]*?视听动画[^]*?Peppa Pig/)
  Object.assign(globalThis,{ window:{ scrollTo() {} },location:{ hash:'' },history:{ pushState() {} } })
  t.after(() => { delete globalThis.window; delete globalThis.location; delete globalThis.history })
  const actions = atlasActions({ closeDrawer() {},switchTab:tab => assert.equal(tab,'plan') })
  actions.atlasSeries(familyKey)
  assert.match(atlasView(),/全部季[^]*?Season 1[^]*?Season 2/)
  actions.atlasSeries('s1')
  assert.equal(state.atlasModuleId,'grammar')
  assert.match(atlasView(),/atlasSeries:s1" aria-pressed="true"/)
  assert.match(atlasView(),/来源：Peppa Pig · Season 1[^]*?切回全部/)
  state.atlasModuleId = 'vocab_clusters'
  state.atlasModuleData = { ...modules[1],activeScope:a.scopes[3] }
  assert.equal(atlasView().match(/atlas-topic-card /g).length,13)
  globalThis.document = { querySelectorAll:() => [] }
  t.after(() => { delete globalThis.document })
  const fetchNode = t.mock.method(api,'atlasNode',async () => ({
    ...nodes[1],moduleId:'vocab_clusters',items:[{ conceptId:'dog',displayText:'dog',meaningBrief:'狗' }],
    vocabPagination:{ page:1,totalCount:1 },traps:[],replayAnchors:[]
  }))
  let drawer
  await atlasActions({ openDrawer:(_,title,body) => { drawer = body } }).atlasOpen('n1')
  assert.deepEqual(fetchNode.mock.calls[0].arguments[1],{ seriesId:'s1' })
  assert.match(drawer,/atlasWords[^]*?dog/)
  assert.doesNotMatch(drawer,/atlasTier/)
  state.atlasModuleId = 'grammar'
  state.atlasModuleData = { ...modules[0],activeScope:a.scopes[3] }
  state.atlasQuery = '主题12'
  assert.equal(atlasView().match(/atlas-station /g).length,1)
  state.atlasModuleId = ''
  state.planSubTab = 'schedule'
  actions.atlasMode('diagnostics')
  assert.deepEqual([state.planSubTab,state.insightsMode],['insights','diagnostics'])
  actions.atlasMode('atlas')
  for (const sid of ['math','classical_poetry']) {
    state.spaceId = sid
    a.subjectLabel = sid
    assert.ok(planView().includes('<h1>'+sid+' · 知识图鉴</h1>'))
    a.progress = { ...progress,totalCount:0 }
    a.modules = modules.map(m => ({ ...m,nodes:[],totalNodeCount:0,hiddenByGenre:false,emptyHint:'暂无资料' }))
    assert.equal(atlasView().match(/atlas-empty/g).length,4)
    assert.doesNotMatch(atlasView(),/atlasOpen|展开完整全图/)
    assert.doesNotMatch(atlasView(),/→ 开启新一轮/)
  }
})

test('atlas node, scan and read-only replay keep escaped details separate from lesson controls', () => {
  const item = { conceptId:'cat',displayText:'cat',meaningBrief:'猫',examples:['A <cat>'],ordinaryClue:'曾查词' }
  const traps = [{ description:'拼写',exampleWrong:'kat',exampleRight:'cat' }]
  const anchor = { kind:'video',label:'整节录播未分段 · 课文',unsegmented:true,mediaUrl:'/v',subtitleUrl:'/sub' }
  const html = atlasNodeView({ items:[item],traps,ordinarySummaryClue:'曾查词',childGroupId:'animals',
    progress:{ reviewedRatio:0,needsWorkRatio:0 },replayAnchors:[anchor],paperBookHint:'纸质教材参考：<学生用书> 第 24 页' })
  assert.match(html,/<p class="atlas-clue"><svg class="icon".*?<\/svg> 纸质教材参考：&lt;学生用书&gt; 第 24 页<\/p>/)
  assert.match(html,/快速过卡[\s\S]*刷题检验[\s\S]*AI 语音抽查[\s\S]*进入子簇全屏页/)
  assert.match(html,/平时参考线索[\s\S]*易错雷区[\s\S]*kat[\s\S]*A &lt;cat&gt;[\s\S]*atlas-replay-weak[^]*?整节录播未分段/)
  assert.equal(html.match(/data-action="atlasMark"/g).length,3)
  const scan = { cards:[{ item,traps }],index:0,node:true }
  assert.match(atlasScanView(scan),/第 1 \/ 1 项[\s\S]*看释义与例句/)
  assert.doesNotMatch(atlasScanView(scan),/猫/)
  assert.match(atlasScanView({ ...scan,back:true }),/猫[\s\S]*kat[\s\S]*原地测 1 题/)
  assert.match(atlasReplayView({ anchor }),/返回知识点详情[\s\S]*<video controls playsinline[\s\S]*<track/)
  assert.match(atlasReplayView({ anchor }),/本讲解课为整节录播，暂未按知识点分段/)
  const pdf = { kind:'reader_page',label:'绘本第 4 页 · Book',pageNumber:4,mediaUrl:'/book',quote:'<quote>' }
  assert.match(atlasReplayView({ anchor:pdf }),/暂未在本绘本正文定位到精确页[\s\S]*&lt;quote&gt;/)
  assert.doesNotMatch(atlasReplayView({ anchor:pdf }),/<iframe|book#page=4/)
  assert.match(atlasReplayView({ anchor:pdf,page:{ imageRelPath:'/page',sentences:[{ text:'Hi' }] } }),/<img[\s\S]*Hi[\s\S]*朗读/)
  assert.match(atlasReplayView({ anchor:{ kind:'audio_clip',audioUrl:'/clip' } }),/<audio/)
  assert.doesNotMatch(html,/launchWork|launchLesson|finishVideo/)
})

test('atlas word sources open a reader or paper reference and return to the expanded word', async t => {
  const previous = { ...state }
  globalThis.window = {}
  t.after(() => { delete globalThis.window; Object.assign(state,previous) })
  const item = { conceptId:'cat',displayText:'cat',meaningBrief:'猫',examples:[],trapIds:[],
    sourceSeries:[{ seriesId:'raz',title:'RAZ',count:1 },{ seriesId:'pu1',title:'PU1',count:1 }] }
  const book = { title:'Cats',replayAnchor:{ kind:'reader_page',workId:'a',label:'Cats',quote:'A cat.',conceptId:'cat' } }
  const paper = { title:'Unit 1',paperBookHint:'学生用书 第 4 页',quote:'A CAT <runs>.' }
  const node = { moduleId:'vocab_clusters',title:'动物',items:[item],traps:[],replayAnchors:[book.replayAnchor],
    progress:{ reviewedRatio:0,needsWorkRatio:0 },vocabPagination:{ page:1,totalCount:1 } }
  Object.assign(state,{ drawer:'atlas_node',atlasSubjectId:'english',atlasNode:node,atlasWord:'cat' })
  t.mock.method(api,'atlasConceptSources',async (id,series,sid) => {
    assert.deepEqual([id,sid],['cat','english'])
    return { ...item,seriesTitle:series,entries:[series==='raz'?book:paper],lockedCount:0 }
  })
  t.mock.method(api,'reader',async () => ({ pack:{ pages:[{ text:'A cat.',sentences:[] }] } }))
  let html = atlasNodeView(node)
  assert.doesNotMatch(html,/旧课回看/)
  assert.match(html,/data-action="atlasSources" data-value="cat\|raz"[^>]*>RAZ <small>1处/)
  for (const moduleId of ['phonics','pragmatics'])
    assert.doesNotMatch(atlasNodeView({ ...node,moduleId,items:[item,item] }),/旧课回看/)
  const actions = atlasActions({ openDrawer:(_,title,body) => { html = body } })
  for (const series of ['raz','pu1']) {
    await actions.atlasSources('cat|'+series)
    assert.match(html,/返回知识点详情[^]*data-action="atlasSourceDetail"/)
    await actions.atlasSourceDetail('0')
    assert.match(html,/返回课节列表[^]*返回知识点详情/)
    assert.match(html,series==='raz' ? /<mark>A cat\.<\/mark>/ : /学生用书 第 4 页[^]*<mark>CAT<\/mark> &lt;runs&gt;[^]*朗读/)
    actions.atlasSourcesBack()
    assert.match(html,/atlasSourceDetail/)
    await actions.atlasDetail()
    assert.match(html,/word-detail[^]*atlasSources/)
    assert.equal(state.atlasSources,null)
    assert.equal(state.atlasReplay,null)
  }
})

test('atlas replay bounds clips and locates reader sentences before falling back to PDF pages', async t => {
  const previous = { ...state }
  const video = { readyState:0,currentTime:0,pause() { this.paused = true },play() { this.paused = false; this.onplay() } }
  globalThis.window = {}
  globalThis.document = { getElementById:id => id === 'atlasVideo' ? video : null }
  t.after(() => { delete globalThis.document; delete globalThis.window; Object.assign(state,previous) })
  const clip = { kind:'video',label:'片段 00:33–00:40 · Peppa',mediaUrl:'/movie',startMs:33000,endMs:40000 }
  const book = { kind:'reader_page',workId:'a',pageNumber:4,label:'绘本第 4 页 · Cat',quote:'THE cat, runs!',conceptId:'cat' }
  const page = (n,text) => ({ pageNumber:n,pdfPage:n,text:'Hello. '+text,
    sentences:[{ sentenceIndex:0,text:'Hello.' },{ sentenceIndex:1,text }],
    tokens:[{ sentenceIndex:1,conceptId:'cat',text:'cat' }] })
  const pages = [page(4,'A cat.'),page(5,'The cat runs.')]
  t.mock.method(api,'reader',async () => ({ pack:{ pages } }))
  Object.assign(state,{ drawer:'atlas_node',atlasNode:{ items:[{ conceptId:'cat',displayText:'cat' }],replayAnchors:[clip,book] } })
  let html
  const actions = atlasActions({ openDrawer:(_,title,body) => { html = body } })
  await actions.atlasReplay(0)
  assert.match(html,/id="atlasVideo"[^]*?重播本片段[^]*?继续看后续片段/)
  video.onloadedmetadata()
  assert.equal(video.currentTime,33)
  video.currentTime = 40
  video.ontimeupdate()
  assert.equal(video.paused,true)
  actions.atlasClip('continue')
  video.ontimeupdate()
  assert.deepEqual([video.currentTime,video.paused],[40,false])
  actions.atlasClip('repeat')
  assert.equal(video.currentTime,33)
  await actions.atlasReplay(1)
  assert.match(html,/绘本第 5 页[^]*?<mark>The cat runs\.<\/mark>/)
  assert.doesNotMatch(html,/<mark>Hello/)
  book.quote = 'Look, the cat runs away!'
  await actions.atlasReplay(1)
  assert.match(html,/<mark>The cat runs\.<\/mark>/)
  book.quote = 'Hello. The cat runs.'
  await actions.atlasReplay(1)
  assert.match(html,/<mark>The cat runs\.<\/mark>/)
  book.quote = 'Different text'
  pages[0].tokens = []
  await actions.atlasReplay(1)
  assert.match(html,/<mark>The cat runs\.<\/mark>/)
  delete pages[1].tokens[0].conceptId
  await actions.atlasReplay(1)
  assert.match(html,/<mark>The cat runs\.<\/mark>/)
  pages[1].tokens = []
  await actions.atlasReplay(1)
  assert.match(html,/A cat\./)
  assert.doesNotMatch(html,/<mark>/)
  book.pageNumber = 9
  await actions.atlasReplay(1)
  assert.match(html,/暂未在本绘本正文定位到精确页/)
})

test('atlas quiz offers pronunciation and a separate settlement', () => {
  assert.match(question({ modality:'objective',audioScript:'cat' }),/听发音<span class="kbd-hint"> \(R\)<\/span>/)
  const html = quizView({ completion:{ isAtlasQuiz:true,attempt:{ correctItems:1,totalItems:2,accuracy:.5 },
    marks:[{ status:'reviewed' },{ status:'needs_work' }] } })
  assert.match(html,/本轮图鉴刷题检验完成[\s\S]*50%[\s\S]*答对 1 \/ 2 题[\s\S]*已点亮 1 项 · 需巩固 1 项[\s\S]*返回知识图鉴/)
  assert.doesNotMatch(html,/跨资料能力联动已同步|confirmConcept/)
})

test('atlas scan writes scoped marks, grades one question in place and keeps replay off the lesson stage', async t => {
  const previous = { ...state }
  const poster = { isConnected:true }
  globalThis.window = {}
  globalThis.document = { querySelector:() => poster,getElementById:() => null }
  t.after(() => {
    delete globalThis.document
    delete globalThis.window
    Object.assign(state,previous)
    state.spaceId = previous.spaceId
  })
  const items = ['cat','dog'].map(conceptId => ({ conceptId,displayText:conceptId,examples:[] }))
  const anchor = { kind:'reader_page',label:'绘本第 7 页 · Book',pageNumber:7,workId:'book',mediaUrl:'/pdf' }
  const node = { nodeId:'animals',moduleId:'vocab_clusters',conceptIds:['cat','dog'],reviewedConceptIds:[],items,traps:[],replayAnchors:[anchor] }
  const breaks = { lesson:123 }
  Object.assign(state,{ spaceId:'english',atlasSubjectId:'english',atlasSeriesId:'raz',atlasModuleId:'',
    atlasNode:node,stage:null,drawer:'atlas_node',breakpoints:breaks })
  const marks = t.mock.method(api,'atlasMarks',async () => ({ marks:[{ conceptId:'cat',status:'needs_work' }],
    scopeProgress:{ totalCount:2,reviewedCount:0,needsWorkCount:1,unreviewedCount:1,reviewedRatio:0,needsWorkRatio:.5 },
    moduleProgress:{ totalCount:2,reviewedCount:0,needsWorkCount:1,unreviewedCount:1,reviewedRatio:0,needsWorkRatio:.5 },
    nodeProgress:{ totalCount:2,reviewedCount:0,needsWorkCount:1,unreviewedCount:1,reviewedRatio:0,needsWorkRatio:.5 },
    nodeStatus:'needs_work' }))
  const complete = t.mock.method(api,'complete',async () => ({}))
  t.mock.method(api,'atlas',async () => ({ subjectLabel:'英语',scopes:[],round:{ roundNumber:1 },modules:[],
    progress:{ reviewedRatio:0,needsWorkRatio:0 } }))
  t.mock.method(api,'reader',async () => ({ pack:{ pages:[{ pdfPage:7,sentences:[{ text:'Read only' }] }] } }))
  const make = t.mock.method(api,'atlasQuiz',async () => ({ available:true,set:{ setId:'atlas-quiz:one' } }))
  t.mock.method(api,'exerciseSet',async setId => ({ set:{ setId,sections:[{ items:[{ itemKey:'1',modality:'objective',
    prompt:'Pick one',options:[{ optionId:'a',text:'A' }],correctOptionIds:['a'] }] }] } }))
  const submit = t.mock.method(api,'submitOnline',async () => ({ attempt:{ correctItems:1 } }))
  let html
  const actions = atlasActions({ openDrawer:(_,title,body) => { html = body } })
  await actions.atlasReplay(0)
  assert.match(html,/Read only/)
  await actions.atlasStart('node')
  actions.atlasFlip()
  await actions.atlasRate('needs_work')
  assert.deepEqual(marks.mock.calls[0].arguments,[{ seriesId:'raz',scopeKey:'raz',moduleId:'vocab_clusters',nodeId:'animals',marks:[
    { conceptId:'cat',status:'needs_work',markSource:'quick_scan' }] },'english'])
  assert.match(html,/第 2 \/ 2 项/)
  actions.atlasFlip()
  await actions.atlasSingle()
  assert.deepEqual(make.mock.calls[0].arguments,[{ seriesId:'raz',nodeId:'animals',conceptIds:['dog'],maxItems:1 },'english'])
  assert.match(html,/Pick one/)
  state.atlasScan.quiz.drafts[0].ids = ['a']
  await exerciseActions(null,null,actions.atlasShowCard,actions.atlasScored).saveAnswer()
  assert.equal(submit.mock.calls[0].arguments[1].outcomes[0].isCorrect,true)
  assert.match(html,/过卡完成/)
  assert.equal(state.stage,null)
  assert.deepEqual(state.breakpoints,{ lesson:123 })
  assert.equal(complete.mock.callCount(),0)
})

test('R3 metro radial map, overlays, collapsible traps, platforms, word wall, oral gate and wrong-item review', () => {
  const previous = { ...state }
  try {
    const progress = { totalCount:3,reviewedCount:1,needsWorkCount:1,unreviewedCount:1,reviewedRatio:1/3,needsWorkRatio:1/3 }
    const metroModule = {
      kind:'metro_radial',moduleId:'grammar',title:'语法进阶地铁线',totalNodeCount:2,progress,
      activeScope:{ scopeKey:'all',label:'全部英语' },
      nodes:[
        { nodeId:'grammar:be_verb',moduleId:'grammar',title:'be 动词',tier:'core',zone:1,platformCount:3,colorToken:'#334155',
          coords:{ angleDeg:0,ring:.35 },relatedNodeIds:['grammar:there_is_are'],hasOrdinaryClue:true,hasOrdinaryMistake:true,
          conceptIds:['c1','c2'],reviewedConceptIds:['c1'],progress,status:'needs_work' },
        { nodeId:'grammar:future_will',moduleId:'grammar',title:'一般将来时',tier:'extension',zone:2,platformCount:1,colorToken:'#2563eb',
          coords:{ angleDeg:0,ring:2.65 },relatedNodeIds:[],hasOrdinaryClue:false,hasOrdinaryMistake:false,
          conceptIds:['c3'],reviewedConceptIds:[],progress,status:'unreviewed' },
      ],
      overlays:[{ overlayId:'pu1_u0',kind:'unit',label:'PU1 U0',nodeIds:['grammar:be_verb'] }],
    }
    Object.assign(state,{ spaceId:'english',atlasSubjectId:'english',atlasModuleId:'grammar',atlasModuleData:metroModule,
      atlasData:{ subjectLabel:'英语',round:{ roundNumber:1 },scopes:[{ scopeKey:'all',label:'全部英语' }],modules:[metroModule],progress },
      atlasOverlay:'pu1_u0',atlasStatusFilter:'all',atlasMistakes:false,atlasQuery:'',atlasZoom:1 })
    const full = atlasView()
    assert.match(full,/class="metro"[\s\S]*Zone 1[\s\S]*metro-stop .*on-route[\s\S]*metro-stop .*extension off-route/)
    assert.match(full,/⚡ 快速过卡 \(2\)/)
    assert.match(full,/✍️ 专题测验 \(2\)/)

    const grammarDetail = atlasNodeView({
      nodeId:'grammar:prepositions_place',moduleId:'grammar',title:'方位介词 & 特征介词',progress,
      conceptIds:['p1','p2'],reviewedConceptIds:[],items:[],
      traps:[
        { trapId:'t1',description:'普通易错',exampleWrong:'in desk',exampleRight:'on the desk',triggeredHistorically:false },
        { trapId:'t2',description:'曾踩坑易错',exampleWrong:'between A',exampleRight:'between A and B',triggeredHistorically:true },
      ],
      platforms:[{
        platformId:'prepositions_place:B',code:'B',title:'进阶方位介词',formula:'in front of / between … and … / behind',
        status:'unreviewed',progress,sourceSeriesLabels:['Power Up 1'],replayAnchors:[],
        items:[{ conceptId:'p2',displayText:'进阶方位介词',meaningBrief:'位置表达',examples:['The cat is behind the box.'],status:'unreviewed',trapIds:['t2'] }],
      }],
      relatedNodes:[{ nodeId:'grammar:there_is_are',title:'There is / There are',status:'unreviewed',progress }],
      replayAnchors:[],paperBookHint:'纸质教材参考：Power Up 1 学生用书 第 96 页',
    })
    assert.match(grammarDetail,/<details class="atlas-traps"><summary[^>]*>⚠ 易错雷区 · 共 2 条（含 1 条平时曾错）<\/summary>[\s\S]*平时曾错[\s\S]*普通易错/)
    assert.match(grammarDetail,/B 台[\s\S]*进阶方位介词[\s\S]*易混 \/ 关联对比站[\s\S]*There is \/ There are/)

    const vocabDetail = atlasNodeView({
      nodeId:'vocab_clusters:school_classroom',moduleId:'vocab_clusters',title:'校园学习',progress,
      conceptIds:['v1'],reviewedConceptIds:[],traps:[],replayAnchors:[],
      vocabPagination:{ tier:'all',page:1,pageSize:30,totalCount:1,coreCount:1,extensionCount:0,q:'' },
      items:[{ conceptId:'v1',syllabusTier:'core',displayText:'crayon',meaningBrief:'蜡笔',examples:['a red crayon'],status:'reviewed',trapIds:[] }],
    })
    assert.doesNotMatch(vocabDetail,/atlasTier|主线核心词|拓展词/)
    assert.match(vocabDetail,/atlasWords[^]*?word-wall[^]*?crayon[^]*?核心[^]*?蜡笔/)

    const wrongHtml = quizView({
      questions:[{ itemKey:'1',prompt:'听音选义：crayon',options:[{ optionId:'A',text:'尺子' },{ optionId:'B',text:'蜡笔' }],correctOptionIds:['B'] }],
      drafts:[{ ids:['A'] }],
      completion:{ isAtlasQuiz:true,attempt:{ correctItems:0,totalItems:1,accuracy:0,itemOutcomes:{ 1:{ isCorrect:false,selectedOptionIds:['A'] } } },
        marks:[{ status:'needs_work' }],coachingContext:{ focusConceptIds:['v1'] } },
    })
    assert.match(wrongHtml,/错题对照清单（1 题）[\s\S]*✗ 你的答案：尺子[\s\S]*✓ 正确答案：蜡笔[\s\S]*只重练本批错题[\s\S]*针对错题问 AI/)

    const expiredHtml = quizView({ expiredAtlasQuiz:true })
    assert.match(expiredHtml,/本轮图鉴小测验已失效[\s\S]*返回知识图鉴/)
  } finally {
    Object.assign(state,previous)
    state.spaceId = previous.spaceId
  }
})

test('dom.js genre fallback covers avoid series-pu1.webp for unknown English series while keeping known covers', () => {
  assert.equal(thumbUrlFor({ seriesId:'series:pu1' }),'/v2/thumbs/series-pu1.webp')
  assert.equal(thumbUrlFor({ seriesId:'series:raz_f' }),'/v2/thumbs/series-raz-f.webp')
  assert.equal(thumbUrlFor({ seriesId:'series:flyguy' }),'/v2/thumbs/series-flyguy.webp')
  assert.equal(thumbUrlFor({ seriesId:'series:peppa_s1' }),'/v2/thumbs/series-peppa-s1.webp')
  assert.equal(thumbUrlFor({ seriesId:'series:peppa_s2' }),'/v2/thumbs/series-peppa-s2.webp')
  assert.equal(thumbUrlFor({ seriesId:'series:pu1' },'paper'),'/v2/thumbs/paper-pu1.webp')
  assert.equal(thumbUrlFor({ subjectId:'math' }),'/v2/thumbs/space-math.webp')
  assert.equal(thumbUrlFor({ subjectId:'classical_poetry' }),'/v2/thumbs/space-poetry.webp')

  const genres = ['structured_textbook','graded_reader','chapter_book','authentic_video']
  const urls = genres.map(genre => thumbUrlFor({ seriesId:'series:new_'+genre, subjectId:'english', genre }))
  for (const url of urls) {
    assert.match(url,/^data:image\/svg\+xml;charset=utf-8,/)
    assert.doesNotMatch(url,/series-pu1/)
  }
  assert.equal(new Set(urls).size,4)
  const unknownEn = thumbUrlFor({ seriesId:'series:custom_en', subjectId:'english' })
  assert.match(unknownEn,/^data:image\/svg\+xml;charset=utf-8,/)
  assert.doesNotMatch(unknownEn,/series-pu1/)
})

test('V08 stage catalog renders WeRead minimal cards, corner ribbons, unified track wall, 3-way filter, family strip, detail drawer and search', async t => {
  const previous = { ...state }
  t.after(() => {
    resetCatalogState()
    Object.assign(state,previous)
    state.spaceId = previous.spaceId
  })

  const makeRef = (i, group = 'graded_reader') => ({
    nodeId:`ref_${i}`,entityType:'Resource',title:`Ref Book ${i}`,series:`Ref ${i}`,aliases:[],
    category:'graded_reader',roleTag:'',filterGroup:group,modality:'reading',modalityShift:0,
    objectiveRangeLabel:'160–420L',alignedRangeLabel:'160–420L',metricSource:'official',levels:[],mountScore:0.8,
    allStageGroupIds:['stage_r2'],crossStageLabels:[],
  })

  const sampleCatalog = {
    supported:true,
    subjectId:'english',
    defaultStageGroup:'stage_r2',
    activeStageGroup:'stage_r2',
    nextStageGroupId:'stage_r3',
    nextStageLabel:'A1 · R3',
    applyModalityShift:true,
    stageGroups:[
      { id:'stage_r1',label:'Pre-A1 启蒙 · R1',subLabel:'0–160L',trackAAnchorIds:['CEFR_PRE_A1'],trackBAnchorIds:['R1'],localCount:1,referenceCount:5,isCurrentFocus:false },
      { id:'stage_r2',label:'Pre-A1 进阶 · R2',subLabel:'160–420L',trackAAnchorIds:['CEFR_PRE_A1'],trackBAnchorIds:['R2'],localCount:3,referenceCount:8,isCurrentFocus:true },
      { id:'stage_r3',label:'A1 · R3',subLabel:'420–540L',trackAAnchorIds:['CEFR_A1'],trackBAnchorIds:['R3'],localCount:1,referenceCount:6,isCurrentFocus:false },
    ],
    tracks:[
      {
        trackId:'main_course',label:'体系主课',filterOptions:[],
        localGroups:[{
          kind:'series',
          series:{ seriesId:'series:pu1',title:'Power Up 1',genre:'structured_textbook',status:'active',remainingCount:12,catalogTotalCount:40,catalogCompletedCount:16,catalogProgressRatio:0.4 },
          crossStageLabels:['R1','R2'],
          alignmentSummary:{ stageGroupId:'stage_r2',stageLabel:'Pre-A1 进阶 · R2',bandPosition:null,bandLevels:['1'] },
        }],
        nextStageLocalGroups:[{
          kind:'series',
          series:{ seriesId:'series:pu2',title:'Power Up 2',genre:'structured_textbook',status:'available',remainingCount:40,catalogTotalCount:40,catalogCompletedCount:0,catalogProgressRatio:0 },
          crossStageLabels:[],
          alignmentSummary:{ stageGroupId:'stage_r3',stageLabel:'A1 · R3',bandPosition:null,bandLevels:['2'] },
        }],
        referenceItems:[{
          nodeId:'cambridge_starters',entityType:'Resource',title:'Pre A1 Starters',series:'Cambridge YLE',aliases:[],
          category:'exam',roleTag:'考级标尺',filterGroup:null,modality:null,modalityShift:0,
          objectiveRangeLabel:'Pre-A1',alignedRangeLabel:'Pre-A1',metricSource:'official',levels:[],mountScore:1,
          allStageGroupIds:['stage_r1','stage_r2'],crossStageLabels:['R1','R2'],
        }],
        nextStageReferenceItems:[],
      },
      {
        trackId:'reading',label:'分级与桥梁阅读',
        filterOptions:[{ id:'graded_reader',label:'分级读物' },{ id:'bridge_and_books',label:'桥梁与原版书' }],
        localGroups:[
          {
            kind:'series',
            series:{ seriesId:'series:raz_k',title:'RAZ K',genre:'graded_reader',status:'paused',remainingCount:5,catalogTotalCount:20,catalogCompletedCount:7,catalogProgressRatio:0.35 },
            crossStageLabels:[],
            alignmentSummary:{ stageGroupId:'stage_r2',stageLabel:'Pre-A1 进阶 · R2',bandPosition:'low',bandLevels:['K','L','M','N','O','P'] },
          },
          {
            kind:'series',
            series:{ seriesId:'series:raz_f',title:'RAZ F',genre:'graded_reader',status:'active',remainingCount:0,catalogTotalCount:10,catalogCompletedCount:10,catalogProgressRatio:1,isCatalogCompleted:true,isArchivedCompleted:true },
            crossStageLabels:[],
            alignmentSummary:{ stageGroupId:'stage_r2',stageLabel:'Pre-A1 进阶 · R2',bandPosition:null,bandLevels:['D','E','F','G'] },
          },
        ],
        nextStageLocalGroups:[],
        referenceItems:[
          {
            nodeId:'raz_grade1_early',entityType:'Resource',title:'Reading A-Z · D–G',series:'Reading A-Z',aliases:['RAZ'],
            category:'graded_reader',roleTag:'',filterGroup:'graded_reader',modality:'reading',modalityShift:0,
            objectiveRangeLabel:'160–420L',alignedRangeLabel:'160–420L',metricSource:'official',levels:['D','E','F','G'],mountScore:0.9,
            allStageGroupIds:['stage_r2'],crossStageLabels:[],
            localCoverage:{ matched:1,total:4 },
            subUnits:[
              { key:'D',label:'D',kind:'level',status:'missing',actionTarget:{ nodeId:'raz_grade1_early',targetLevel:'D' } },
              { key:'E',label:'E',kind:'level',status:'missing',actionTarget:{ nodeId:'raz_grade1_early',targetLevel:'E' } },
              { key:'F',label:'F',kind:'level',localSeriesId:'series:raz_f',status:'local',actionTarget:{ nodeId:'raz_grade1_early',targetLevel:'F' } },
              { key:'G',label:'G',kind:'level',status:'missing',actionTarget:{ nodeId:'raz_grade1_early',targetLevel:'G' } },
            ],
          },
          makeRef(2,'graded_reader'),
          makeRef(3,'bridge_and_books'),
          makeRef(4,'bridge_and_books'),
          makeRef(5,'graded_reader'),
        ],
        nextStageReferenceItems:[{
          nodeId:'ip_magic_tree_house',entityType:'Work',title:'Magic Tree House',series:'Magic Tree House',aliases:['神奇树屋'],
          category:'chapter_book',roleTag:'',filterGroup:'bridge_and_books',modality:'reading',modalityShift:0,
          objectiveRangeLabel:'450–580L',alignedRangeLabel:'450–580L',metricSource:'official',levels:[],mountScore:0.85,
          allStageGroupIds:['stage_r3'],crossStageLabels:[],
        }],
      },
      {
        trackId:'audiovisual',label:'原版视听动画',
        filterOptions:[{ id:'graded_animation',label:'分级动画' },{ id:'commercial_video',label:'商业 IP 与视频' },{ id:'audio_only',label:'纯音频' }],
        localGroups:[{
          kind:'family',familyKey:'ip_peppa_pig',title:'Peppa Pig',referenceNodeId:'ip_peppa_pig',
          primarySeries:{ seriesId:'series:peppa_s1',title:'Peppa S1',genre:'authentic_video',status:'active',remainingCount:10,catalogTotalCount:52,catalogCompletedCount:26,catalogProgressRatio:0.5 },
          seasons:[
            { seriesId:'series:peppa_s1',title:'Peppa Pig S1',genre:'authentic_video',status:'active',remainingCount:10,catalogTotalCount:52,catalogCompletedCount:26,catalogProgressRatio:0.5 },
            { seriesId:'series:peppa_s2',title:'Peppa Pig S2',genre:'authentic_video',status:'available',remainingCount:52,catalogTotalCount:52,catalogCompletedCount:0,catalogProgressRatio:0 },
          ],
          activeCount:1,totalCount:2,catalogTotalCount:104,catalogCompletedCount:26,catalogProgressRatio:0.25,isAllCompleted:false,crossStageLabels:[],
          alignmentSummary:{ stageGroupId:'stage_r2',stageLabel:'Pre-A1 进阶 · R2',modality:'audiovisual',modalityShift:100,objectiveRangeLabel:'250–450L',alignedRangeLabel:'150–350L' },
        }],
        nextStageLocalGroups:[],
        referenceItems:[{
          nodeId:'ip_bluey',entityType:'Work',title:'Bluey',series:'Bluey',aliases:['布鲁伊'],
          category:'animation',roleTag:'',filterGroup:'commercial_video',modality:'audiovisual',modalityShift:100,
          objectiveRangeLabel:'350–480L',alignedRangeLabel:'250–380L',metricSource:'estimated_media',levels:[],mountScore:0.8,
          allStageGroupIds:['stage_r2'],crossStageLabels:[],
        }],
        nextStageReferenceItems:[],
      },
    ],
    unmappedLocal:[{ seriesId:'series:custom',title:'自定义绘本',genre:'graded_reader',status:'available',remainingCount:3,catalogTotalCount:3,catalogCompletedCount:0,catalogProgressRatio:0 }],
  }

  Object.assign(state,{
    spaceId:'english',planSubTab:'schedule',scheduleGroup:'all',
    home:{ learner:{ enabledSubjects:['english','math'] },subjects:[] },
    manage:{ lists:{ active:[],completed:[],paused:[],available:[],library:[] } },
    catalogData:sampleCatalog,catalogStage:'stage_r2',catalogApplyShift:true,catalogSourceFilter:'all',catalogIncludeNext:true,
    catalogExpandedFamilies:{},catalogExpandedRefs:{},catalogTrackFilters:{ reading:'all',audiovisual:'all' },
  })

  const html = planView()
  assert.match(html,/Pre-A1 进阶 · R2[\s\S]*当前[\s\S]*3/)
  assert.match(html,/data-action="catalogSourceFilter" data-value="all"[\s\S]*全部[\s\S]*仅看本地[\s\S]*仅看未入库/)
  assert.match(html,/动画按高半档对齐[\s\S]*含下一档衔接[\s\S]*帮我选课/)
  // Minimal WeRead local cards: ribbons, real progress bars, single buttons, NO old badges/编排/挂起
  assert.match(html,/catalog-card--in-queue" data-series-id="series:pu1"[\s\S]*catalog-ribbon--active[^>]*>✓<\/span>[\s\S]*Power Up 1[\s\S]*40%[\s\S]*跨 R1–R2[\s\S]*confirmQueueToggle"[\s\S]*✓ 已加入/)
  assert.match(html,/data-series-id="series:raz_k"[\s\S]*RAZ K[\s\S]*35%[\s\S]*K–P 起步级[\s\S]*confirmQueueToggle" data-value="series:raz_k"[^>]*>\+ 加入队列/)
  assert.match(html,/catalog-card--completed" data-series-id="series:raz_f"[\s\S]*catalog-ribbon--completed[^>]*>✓ 已学完<\/span>[\s\S]*100%[\s\S]*openReopenEditor" data-value="series:raz_f"[^>]*>再刷一轮/)
  assert.match(html,/catalog-card--family catalog-card--in-queue" data-family-key="ip_peppa_pig"[\s\S]*catalog-ribbon--active[^>]*>1\/2<\/span>[\s\S]*25%[\s\S]*展开分季 ▾/)
  assert.doesNotMatch(html,/已挂起|挂起|恢复在学|在学中|未加入|openQueueEditor|\+ 选课/)
  assert.doesNotMatch(html,/catalog-family-panel/)

  // Unified card wall: local cards + top 3 featured refs inside same .catalog-grid, remaining 2 refs collapsed
  assert.match(html,/Reading A-Z · D–G[\s\S]*Ref Book 2[\s\S]*Ref Book 3/)
  assert.doesNotMatch(html,/Ref Book 4|Ref Book 5/)
  assert.match(html,/展开本轨其余 2 套图谱参考 ▾/)
  // Reference card visual parity: 118px+ visual header with 未入库 + scale, full-width title below, NO progress/加入队列
  assert.match(html,/catalog-ref-card" data-ref-node-id="ip_bluey"[\s\S]*catalog-ref-visual[\s\S]*未入库[\s\S]*原 350–480L → 折合 250–380L[\s\S]*catalog-ref-title[\s\S]*Bluey/)
  assert.match(html,/下一档衔接（A1 · R3）[\s\S]*Power Up 2/)
  assert.match(html,/未定级 \/ 自定义本地资料 \(1\)[\s\S]*自定义绘本[\s\S]*\+ 加入队列/)

  // Expand Peppa family inline strip (NOT a global drawer)
  let drawerName = null, drawerHtml = ''
  const actions = manageActions({ render(){},openDrawer(name,_,body){ drawerName = name; drawerHtml = body },closeDrawer(){} })
  actions.catalogToggleFamily('ip_peppa_pig')
  const withFamily = planView()
  assert.equal(drawerName,null)
  assert.match(withFamily,/catalog-family-panel[\s\S]*openSeriesIntro" data-value="series:peppa_s1"[\s\S]*50%[\s\S]*✓ 已加入[\s\S]*Peppa Pig S2[\s\S]*0%[\s\S]*\+ 加入队列/)

  // Expand remaining refs for reading: reveals Ref Book 4/5 & sub-filters; Track 1 NEVER has sub-filters
  actions.catalogToggleRefs('reading')
  const withRefs = planView()
  assert.match(withRefs,/分级与桥梁阅读分类筛选[\s\S]*Ref Book 4[\s\S]*Ref Book 5[\s\S]*收起本轨其余图谱参考 ▴/)
  assert.doesNotMatch(withRefs,/体系主课分类筛选/)
  assert.match(withRefs,/Pre A1 Starters[\s\S]*考级标尺/)
  assert.match(withRefs,/Reading A-Z · D–G[\s\S]*已入库 1\/4[\s\S]*sub-pill--local[^>]*>✓ F 已入库[\s\S]*sub-pill--more[^>]*>\+1/)
  assert.match(withRefs,/下一档衔接（A1 · R3）[\s\S]*Magic Tree House/)

  // 3-way source filter: 'local' hides refs & expand button; 'missing' hides locals and immediately expands all refs + sub-filters
  state.catalogSourceFilter = 'local'
  const localOnlyHtml = planView()
  assert.match(localOnlyHtml,/Power Up 1[\s\S]*RAZ K/)
  assert.doesNotMatch(localOnlyHtml,/catalog-ref-card|展开本轨其余|Bluey|Pre A1 Starters/)

  state.catalogSourceFilter = 'missing'
  const missingOnlyHtml = planView()
  assert.doesNotMatch(missingOnlyHtml,/data-series-id="series:pu1"|data-series-id="series:raz_k"|data-family-key="ip_peppa_pig"/)
  assert.match(missingOnlyHtml,/分级与桥梁阅读分类筛选[\s\S]*Ref Book 4[\s\S]*Ref Book 5[\s\S]*Bluey/)
  assert.doesNotMatch(missingOnlyHtml,/体系主课分类筛选/)
  state.catalogSourceFilter = 'all'

  // When a track has 0 local cards, top 4 featured refs are shown by default
  const emptyLocalCatalog = {
    ...sampleCatalog,
    tracks:[{ ...sampleCatalog.tracks[1], localGroups:[] }],
  }
  state.catalogData = emptyLocalCatalog
  state.catalogExpandedRefs = {}
  const fourFeaturedHtml = planView()
  assert.match(fourFeaturedHtml,/Ref Book 4[\s\S]*展开本轨其余 1 套图谱参考 ▾/)
  assert.doesNotMatch(fourFeaturedHtml,/Ref Book 5/)
  state.catalogData = sampleCatalog

  // Reference detail drawer for missing sub-unit G & estimated_media note for Bluey (NO 挂起 label!)
  actions.catalogOpenRefDetail(JSON.stringify({ trackId:'reading',nodeId:'raz_grade1_early',targetLevel:'G' }))
  assert.equal(drawerName,'reference_detail')
  assert.match(drawerHtml,/尚未入库 · 仅作选材参考[\s\S]*当前查看单级：<strong>G<\/strong>[\s\S]*定位本地卡片[\s\S]*单级下载 \/ 上传导入（即将支持）[\s\S]*问 AI 顾问是否适合现在加/)
  assert.doesNotMatch(drawerHtml,/加入队列|挂起/)
  assert.match(drawerHtml,/<details class="ref-local-collapse">\s*<summary class="ref-local-summary">[\s\S]*对照：本阶段本地已有 4 套配套[\s\S]*<em>已学完<\/em>/)

  actions.catalogOpenRefDetail(JSON.stringify({ trackId:'audiovisual',nodeId:'ip_bluey' }))
  assert.match(drawerHtml,/客观难度坐标[\s\S]*350–480L[\s\S]*当前视图对齐坐标[\s\S]*250–380L[\s\S]*估算区间/)

  const emptyLocalDetail = referenceDetailView({
    item:sampleCatalog.tracks[2].referenceItems[0],
    track:sampleCatalog.tracks[2],
    data:{ ...sampleCatalog,tracks:sampleCatalog.tracks.map(tr => ({ ...tr,localGroups:[] })) },
  })
  assert.match(emptyLocalDetail,/class="ref-local-empty muted">对照：本阶段（Pre-A1 进阶 · R2）暂未入库本地配套材料。/)
  assert.doesNotMatch(emptyLocalDetail,/ref-local-collapse/)

  // Search hit for missing item switches stage, resets catalogSourceFilter from 'local' -> 'all', expands refs, highlights target
  const stageCalls = []
  t.mock.method(api,'stageCatalog',async params => {
    stageCalls.push(params)
    return { ...sampleCatalog,activeStageGroup:params.stageGroup ?? 'stage_r3' }
  })
  state.catalogSearchHits = {
    supported:true,subjectId:'english',query:'西游',applyModalityShift:true,
    results:[{
      nodeId:'lf5_journey',parentNodeId:'lf_5',entityType:'Work',title:'Journey to the West',series:'Little Fox',aliases:['西游记'],
      matchedStageGroups:['stage_r3'],primaryStageGroup:'stage_r3',trackId:'audiovisual',localSeriesIds:[],
      modality:'audiovisual',modalityShift:100,objectiveRangeLabel:'550–700L',alignedRangeLabel:'450–600L',
    }],
  }
  state.catalogSourceFilter = 'local'
  await actions.catalogSearchHit('0')
  assert.equal(state.catalogStage,'stage_r3')
  assert.equal(state.catalogSourceFilter,'all')
  assert.equal(state.catalogExpandedRefs.audiovisual,true)
  assert.equal(state.catalogHighlightId,'lf_5')
  assert.equal(state.catalogSearchHits,null)
  assert.equal(stageCalls[0].stageGroup,'stage_r3')
  clearCatalogSearchDropdown()

  // [全部] hides the single-stage source filter & toggles
  state.catalogData = { ...sampleCatalog,activeStageGroup:'all' }
  const allStageHtml = planView()
  assert.doesNotMatch(allStageHtml,/catalogSourceFilter|动画按高半档对齐|含下一档衔接/)
  assert.match(allStageHtml,/catalogSearch[\s\S]*帮我选课/)

  // supported: false (math) falls back cleanly to WeRead local cards in .catalog-grid (NO 挂起 / 编排)
  state.catalogData = { supported:false,subjectId:'math',stageGroups:[],tracks:[],unmappedLocal:[
    { seriesId:'math_1',subjectId:'math',title:'二年级思维课',genre:'structured_textbook',status:'available',remainingCount:8,catalogTotalCount:8,catalogCompletedCount:0,catalogProgressRatio:0 },
  ] }
  const mathFallback = planView()
  assert.match(mathFallback,/catalog-fallback[\s\S]*catalog-grid[\s\S]*二年级思维课[\s\S]*\+ 加入队列/)
  assert.doesNotMatch(mathFallback,/catalog-stage-bar|catalog-track|已挂起|选课加入队列/)

  // spaceId === 'all' shows single-select subject switcher pills
  state.spaceId = 'all'
  state.catalogSubjectId = 'english'
  state.catalogData = sampleCatalog
  const allSpaceHtml = planView()
  assert.match(allSpaceHtml,/catalog-subject-pills[\s\S]*catalogSelectSubject" data-value="english"[^>]*aria-pressed="true"[\s\S]*catalogSelectSubject" data-value="math"/)
})

test('Centered confirm modal gates quick join/remove, universal seriesIntro works for non-active/completed cards, and queue editor handles reopen & empty-queue safeguard', async t => {
  const previous = { ...state }
  const nodes = {}
  const node = id => nodes[id] ??= { querySelectorAll:() => [],querySelector:() => null,
    classList:{ add(){},remove(){} },parentElement:{ dataset:{} },value:'episode_intensive',innerHTML:'',textContent:'' }
  node('queueMobileTabs').querySelector = () => node('mobileCount')
  globalThis.document = { getElementById:node,getElementsByName:() => [] }
  globalThis.CSS = { escape:id => id }
  t.mock.timers.enable({ apis:['setTimeout'] })
  t.after(() => {
    delete globalThis.document
    delete globalThis.CSS
    Object.assign(state,previous)
    state.spaceId = previous.spaceId
  })

  const activeSeries = { seriesId:'series:pu1',subjectId:'english',title:'Power Up 1',genre:'structured_textbook',status:'active',version:3,remainingCount:10,completedCount:5,catalogTotalCount:20,catalogCompletedCount:5,catalogProgressRatio:0.25 }
  const pausedSeries = { seriesId:'series:raz_k',subjectId:'english',title:'RAZ K',genre:'graded_reader',status:'paused',version:2,remainingCount:4,completedCount:6,catalogTotalCount:20,catalogCompletedCount:7,catalogProgressRatio:0.35 }
  const newSeries = { seriesId:'series:flyguy',subjectId:'english',title:'Fly Guy',genre:'chapter_book',status:'available',version:0,remainingCount:15,completedCount:0,catalogTotalCount:15,catalogCompletedCount:0,catalogProgressRatio:0 }
  const doneSeries = { seriesId:'series:raz_f',subjectId:'english',title:'RAZ F',genre:'graded_reader',status:'active',version:4,remainingCount:0,completedCount:10,catalogTotalCount:10,catalogCompletedCount:10,catalogProgressRatio:1,isCatalogCompleted:true,isArchivedCompleted:true }

  Object.assign(state,{
    spaceId:'english',mainTab:'plan',planSubTab:'schedule',scheduleGroup:'all',
    home:{ learner:{ displayName:'小雨',enabledSubjects:['english'] },subjects:[] },
    subject:{ activeMaterials:[activeSeries] },
    manage:{ lists:{ active:[activeSeries],paused:[pausedSeries],available:[newSeries],completed:[doneSeries],library:[activeSeries,pausedSeries,newSeries] } },
    catalogData:null,
  })

  // Universal seriesIntro works for paused, available, completed and active series
  const pausedIntro = seriesIntro('series:raz_k','english')
  assert.match(pausedIntro,/data-subject-id="english"[\s\S]*RAZ K[\s\S]*已学 7 \/ 20 项 · 35%[\s\S]*\+ 加入队列[\s\S]*编排本套课节/)
  const doneIntro = seriesIntro('series:raz_f','english')
  assert.match(doneIntro,/RAZ F[\s\S]*已学 10 \/ 10 项 · 100%[\s\S]*再刷一轮/)
  assert.doesNotMatch(doneIntro,/移出队列|\+ 加入队列/)

  // Confirm modal: cancel does NOT call api.patch; confirm DOES call api.patch with expected payload
  const patches = []
  t.mock.method(api,'patch',async (id,body,sid) => { patches.push([id,body,sid]); return { playlist:{ version:(body.expectedVersion ?? 0)+1 } } })
  t.mock.method(api,'playlists',async () => ({ active:[activeSeries],paused:[pausedSeries],available:[newSeries],completed:[doneSeries] }))
  t.mock.method(api,'stageCatalog',async () => ({ supported:false,unmappedLocal:[] }))

  const confirms = []
  const actions = manageActions({
    render(){},openDrawer(){},closeDrawer(){},
    openConfirm(opts){ confirms.push(opts) },
  })

  // 1) Join 0% new series: cancel -> 0 patches; confirm -> status:'active' + toast shortcut
  actions.confirmQueueToggle('series:flyguy')
  assert.equal(confirms.at(-1).title,'加入在学队列')
  assert.match(confirms.at(-1).hint,/将从未学第 1 课开始排入书桌/)
  assert.equal(patches.length,0)
  await confirms.at(-1).onConfirm()
  assert.deepEqual(patches.at(-1),['series:flyguy',{ status:'active',expectedVersion:0 },'english'])
  assert.match(nodes.toast.innerHTML,/已加入在学队列[\s\S]*openQueueEditor[\s\S]*去编排课节 →/)

  // 2) Join >0% paused series: hint mentions preserved progress %
  actions.confirmQueueToggle('series:raz_k')
  assert.match(confirms.at(-1).hint,/保留此前进度（35%）/)
  await confirms.at(-1).onConfirm()
  assert.deepEqual(patches.at(-1),['series:raz_k',{ status:'active',expectedVersion:2 },'english'])

  // 3) Remove active series: hint mentions preserved progress %; confirm -> status:'paused'
  actions.confirmQueueToggle('series:pu1')
  assert.equal(confirms.at(-1).title,'移出在学队列')
  assert.match(confirms.at(-1).hint,/当前进度（25%）/)
  await confirms.at(-1).onConfirm()
  assert.deepEqual(patches.at(-1),['series:pu1',{ status:'paused',expectedVersion:3 },'english'])

  // 4) Queue editor genre-specific right pane titles
  for (const [genre,expected] of [
    ['structured_textbook','本套全部课节'],
    ['graded_reader','本套全部书目'],
    ['authentic_video','本套全部剧集'],
    ['chapter_book','本套全部章节'],
    ['custom_other','本套全部条目'],
  ]) {
    const html = editorView({ series:{ title:'T',genre },playlist:{ status:'paused',items:[] },catalogWorks:[{ workId:'w1',title:'Item 1',status:'not_started' }] })
    assert.match(html,new RegExp(`本套待学队列 \\(0\\)[\\s\\S]*${expected}`))
    assert.doesNotMatch(html,/完整资料目录|当前待学队列|已挂起/)
  }

  // 5) Reopen editor (再刷一轮): opens empty, addAllReopen marks items in requeued so addWorkIds includes already-completed items
  const completedDraft = {
    series:{ seriesId:'series:raz_f',title:'RAZ F',genre:'graded_reader' },
    playlist:{ subjectId:'english',status:'active',version:4,items:[{ workId:'w1',status:'completed' },{ workId:'w2',status:'completed' }] },
    catalogWorks:[
      { workId:'w1',title:'Book 1',status:'completed' },
      { workId:'w2',title:'Book 2',status:'completed' },
    ],
  }
  t.mock.method(api,'playlist',async () => completedDraft)
  let reopenHtml = ''
  const editorActions = manageActions({ render(){},openDrawer(_,__,html){ reopenHtml = html },closeDrawer(){} })
  await editorActions.openReopenEditor('series:raz_f')
  assert.match(reopenHtml,/本套待学队列 \(0\)[\s\S]*addAllReopen[\s\S]*\+ 全套加入重刷[\s\S]*本套全部书目/)
  editorActions.addAllReopen()
  await editorActions.saveList()
  assert.equal(patches.at(-1)[0],'series:raz_f')
  assert.equal(patches.at(-1)[1].status,'active')
  assert.deepEqual(patches.at(-1)[1].addWorkIds,['w1','w2'])

  // 6) Empty-queue safeguard: active + uncompleted saved with 0 items -> status:'paused'
  const uncompletedActiveDraft = {
    series:{ seriesId:'series:pu1',title:'Power Up 1',genre:'structured_textbook' },
    playlist:{ subjectId:'english',status:'active',version:5,items:[{ workId:'u1',atomId:'a1',status:'pending' }] },
    catalogLessons:[
      { workId:'u1',atomId:'a1',title:'L1',status:'not_started' },
      { workId:'u1',atomId:'a2',title:'L2',status:'completed' },
    ],
  }
  api.playlist.mock.mockImplementation(async () => uncompletedActiveDraft)
  await editorActions.openQueueEditor('series:pu1')
  editorActions.removeWork('a1')
  await editorActions.saveList()
  assert.equal(patches.at(-1)[0],'series:pu1')
  assert.equal(patches.at(-1)[1].status,'paused')
  assert.match(nodes.toast.innerHTML,/待学队列已清空，已移回资料库并保留已学进度/)

  // 7) Empty-queue safeguard: active + all rows completed saved with 0 items -> stays active (archived)
  const allDoneActiveDraft = {
    series:{ seriesId:'series:raz_f',title:'RAZ F',genre:'graded_reader' },
    playlist:{ subjectId:'english',status:'active',version:6,items:[{ workId:'w1',status:'completed' }] },
    catalogWorks:[{ workId:'w1',title:'Book 1',status:'completed' }],
  }
  api.playlist.mock.mockImplementation(async () => allDoneActiveDraft)
  await editorActions.openQueueEditor('series:raz_f')
  editorActions.removeWork('w1')
  await editorActions.saveList()
  assert.equal(patches.at(-1)[1].status,'active')
  assert.match(nodes.toast.innerHTML,/整套已全部学完，已归档至「已学完」/)
})

test('Advisor drawer renders context banner, sanitizes payload, and preserves proposal across drawer close', async t => {
  const previous = { ...state }
  const fields = { advisorInput:{ value:'',focus(){} },advisorLog:{},proposal:{},advisorContextBanner:{} }
  globalThis.document = { getElementById:id => fields[id] ?? null }
  t.after(() => {
    delete globalThis.document
    Object.assign(state,previous)
    state.spaceId = previous.spaceId
  })

  assert.deepEqual(
    sanitizeAdvisorContext({
      source:'reference_detail',selectedStageGroup:'stage_r3',stageLabel:'A1 · R3',
      focusReferenceNodeId:'lf_5',focusTargetLevel:'5',focusTitle:'西游记',
      completedSeriesId:'',applyModalityShift:true,badKey:'nope',
    }),
    { source:'reference_detail',selectedStageGroup:'stage_r3',focusReferenceNodeId:'lf_5',focusTargetLevel:'5',applyModalityShift:true },
  )

  state.spaceId = 'english'
  state.home = { learner:{ enabledSubjects:['english'] },subjects:[] }
  state.manage = { lists:{ active:[],paused:[],available:[] } }

  let openedHtml = ''
  openAdvisorDrawer((name,title,html) => {
    assert.equal(name,'advisor')
    assert.equal(title,'AI 规划顾问')
    openedHtml = html
  },{
    subjectId:'english',
    context:{ source:'stage_catalog',selectedStageGroup:'stage_r3',stageLabel:'A1 · R3',focusReferenceNodeId:'lf_5',focusTitle:'西游记',applyModalityShift:true },
    starterPrompt:'《西游记》现在适合看吗？',
  })
  assert.match(openedHtml,/advisor-context-banner[\s\S]*当前阶段：A1 · R3[\s\S]*关注参考：西游记[\s\S]*视听高半档对齐[\s\S]*clearAdvisorContext/)
  assert.match(openedHtml,/class="advisor-composer"[\s\S]*<textarea id="advisorInput" rows="4"[\s\S]*Enter 发送，Shift\+Enter 换行[\s\S]*<\/textarea>[\s\S]*advisor-composer-actions[\s\S]*advisorMic[\s\S]*advisorSend/)
  assert.doesNotMatch(openedHtml,/<input[^>]*id="advisorInput"/)
  assert.equal(fields.advisorInput.value,'《西游记》现在适合看吗？')

  const sentBodies = []
  t.mock.method(api,'advisor',async (body,receive) => {
    sentBodies.push(body)
    receive({ type:'complete',text:'建议先从本地动画开始。' })
  })
  t.mock.method(api,'proposal',async () => ({
    preview:{ valid:true,basePlaylistVersions:{},changes:[{ seriesId:'series:peppa_s2',baseVersion:1,added:[{ workId:'e1',title:'Ep 1' }] }],issues:[] },
  }))
  const actions = manageActions({ render(){},openDrawer(){},closeDrawer(){} })
  await actions.advisorSend()
  assert.deepEqual(sentBodies[0].context,{ source:'stage_catalog',selectedStageGroup:'stage_r3',focusReferenceNodeId:'lf_5',applyModalityShift:true })
  assert.ok(state.advisorState.proposal?.valid)

  // Closing drawer via pauseAdvisor aborts controller without wiping existing proposal
  const prevSignal = state.advisorState.controller.signal
  pauseAdvisor()
  assert.equal(prevSignal.aborted,true)
  assert.equal(state.advisorState.controller.signal.aborted,false)
  assert.ok(state.advisorState.proposal?.valid)
  assert.match(advisorPanel(),/排课变更预览单[\s\S]*Ep 1/)

  // Status operations in proposalView use WeRead terminology without 挂起
  const statusProposal = proposalView({
    valid:true,
    issues:[],
    changes:[{
      seriesId:'series:peppa_s2',
      baseVersion:2,
      operations:[
        { op:'status',status:'active' },
        { op:'status',status:'paused' },
        { op:'status',status:'available' },
      ],
    }],
  })
  assert.match(statusProposal,/加入在学队列[\s\S]*移出队列（放回资料库）[\s\S]*放回资料库/)
  assert.doesNotMatch(statusProposal,/挂起/)
})

test('Light entry points render stage alignment in V02 seriesIntro and completion bar on V02 and V04/V05', () => {
  const previous = { ...state }
  try {
    const summary = {
      referenceNodeId:'ip_peppa_pig',entityType:'Work',parentNodeId:null,
      stageGroupId:'stage_r2',stageLabel:'Pre-A1 进阶 · R2',allStageGroupIds:['stage_r2'],
      modality:'audiovisual',modalityShift:100,objectiveRangeLabel:'250–450L',alignedRangeLabel:'150–350L',
      matchedSpecificLevel:null,bandPosition:null,bandLevels:[],nextStageGroupId:'stage_r3',nextNodeId:null,nextNodeLabel:'A1 · R3',metricSource:'estimated_media',
    }
    const doneFocus = {
      seriesId:'series:peppa_s1',subjectId:'english',title:'Peppa Pig S1',genre:'authentic_video',
      completedCount:52,remainingCount:0,extensionSuggestion:null,referenceAlignmentSummary:summary,
    }
    const extendableShelf = {
      seriesId:'series:raz_f',subjectId:'english',title:'RAZ F',genre:'graded_reader',
      completedCount:10,remainingCount:0,extensionSuggestion:{ count:5 },referenceAlignmentSummary:summary,
    }
    state.layer = 'L1'
    state.spaceId = 'english'
    state.home = { learner:{ displayName:'小雨',enabledSubjects:['english'] },subjects:[] }
    state.subject = { focusMaterial:doneFocus,activeMaterials:[doneFocus,extendableShelf],reviewSummary:{} }

    const introHtml = seriesIntro('series:peppa_s1')
    assert.match(introHtml,/阶段定位：Pre-A1 进阶 · R2（250–450L · 视听高半档对齐）[\s\S]*openCatalogStage[\s\S]*查看同阶段选课 \/ 下一站 ▸/)

    const homeHtml = subjectHome()
    // Completed series without extensionSuggestion shows completion bar
    assert.match(homeHtml,/completion-next-bar[\s\S]*整套已学完[\s\S]*查看下一站选课[\s\S]*问 AI 下一站接什么/)
    // Series with extensionSuggestion keeps 顺延追加下一批 and does not emit a second completion bar
    assert.equal(homeHtml.match(/completion-next-bar/g).length,1)
    assert.match(homeHtml,/顺延追加下一批/)

    // V04/V05 completion summary
    const stageDone = {
      work:{ seriesId:'series:peppa_s1',subjectId:'english',title:'Ep 52' },
      series:{ seriesId:'series:peppa_s1',subjectId:'english',title:'Peppa Pig S1',genre:'authentic_video',referenceAlignmentSummary:summary },
      completion:{ outcome:'passed_silently',conceptLabels:{} },
      nextItem:null,extensionSuggestion:null,
    }
    const doneSummary = quizView(stageDone)
    assert.match(doneSummary,/整套目录已全部学完[\s\S]*查看下一站选课[\s\S]*问 AI 下一站接什么/)

    const extSummary = quizView({ ...stageDone,extensionSuggestion:{ count:5 } })
    assert.match(extSummary,/顺延追加下一批/)
    assert.doesNotMatch(extSummary,/整套目录已全部学完/)
  } finally {
    Object.assign(state,previous)
    state.spaceId = previous.spaceId
  }
})
