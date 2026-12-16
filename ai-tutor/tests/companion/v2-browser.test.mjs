import assert from 'node:assert/strict'
import test from 'node:test'
import { nearestIndex, shortcut } from '../../mvp/public/v2/focus-controller.js'
import { api, stream } from '../../mvp/public/v2/api.js'
import { question, scorable, scoreItem } from '../../mvp/public/v2/questions.js'

test('TV navigation uses geometry before document order and respects drawer shortcuts', () => {
  const rects = [[80,80],[0,0],[0,80],[80,0]].map(([left,top]) => ({ left,top,width:40,height:40 }))
  assert.equal(nearestIndex(rects,0,'ArrowLeft'),2)
  assert.equal(nearestIndex(rects,0,'ArrowUp'),3)
  assert.equal(nearestIndex(rects,1,'ArrowDown'),2)
  assert.equal(nearestIndex(rects,1,'ArrowRight'),3)
  assert.equal(nearestIndex([{},{}],0,'ArrowRight'),1)
  assert.equal(shortcut('Escape','V04',true),'close')
  assert.equal(shortcut('Escape','V04',false),'pause')
  assert.equal(shortcut('S','V03',false),'skip')
  assert.equal(shortcut('a','V02',true),undefined)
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
import { libraryView, editorView, queuePatch, analyticsView, nodeView } from '../../mvp/public/v2/views-manage.js'
import { settingsView } from '../../mvp/public/v2/views-settings.js'
import { proposalView } from '../../mvp/public/v2/advisor.js'
import { playbackDefault } from '../../mvp/public/v2/views-stages.js'

test('V08–V10 escape lesson, analytics, settings and proposal data', () => {
  const x = '"><img src=x onerror=alert(1)>'
  const series = [{ seriesId:x, title:x, genre:x, status:'active' }]
  const lists = { active:series, paused:[], available:[] }
  const draft = { series:series[0],playlist:{ items:[],status:'active' },
    catalogLessons:['a','b'].map(atomId => ({ atomId,workId:x,unitTitle:x,unitId:x,title:x,status:'pending' })) }
  const editor = editorView(draft)
  assert.match(editor,/校外已学/)
  assert.match(editor,/查看本单元试卷/)
  draft.ids.reverse()
  draft.cursor = 'b'
  assert.deepEqual(queuePatch(draft).reorderItems,[{ workId:x,atomId:'b' },{ workId:x,atomId:'a' }])
  assert.equal(queuePatch(draft).jumpToAtomId,'b')
  const html = [
    libraryView({ lists,tracks:[x] }), editor,
    proposalView({ changes:[{ seriesId:x, added:[{ title:x }] }],issues:[],valid:true }),
    analyticsView({ window:'7d',decisionCards:{ items:[{ displayText:x,conceptId:x }] },seriesSummary:[{ title:x,completedPaperCount:3,paperAccuracy:0.88 }] }),
    nodeView({ dimensions:[], timeline:[{ at:x,kind:'exercise_set',workId:x,data:{ setId:x } }] })
  ]
  assert.match(html[3],/已完成试卷.*试卷正确率[\s\S]*<td>3<\/td><td>88%/)
  for (const [category,data] of Object.entries({
    members:{ members:[{ displayName:x }] }, pipeline:{ importableSeries:series,jobs:[] },
    banks:{ papers:{ series:[{ units:[{ papers:[{ title:x,setId:x }] }] }] },preview:{ setId:x,sections:[{ title:x,items:[] }] } },
    providers:Object.fromEntries(['llm','asr','vision','realtime','tts'].map(id => [id,{ model:x }]))
  })) {
    state.settings = { category,data }
    html.push(settingsView())
  }
  for (const view of html) {
    assert.match(view,/&lt;img/)
    assert.doesNotMatch(view,/<img|onclick\s*=/i)
  }
  state.settings = { category:'debug' }
  state.displayMode = 'tv'
  assert.doesNotMatch(settingsView(),/debugToggle|lookupTrace/)
  state.displayMode = 'desktop'
  assert.match(settingsView(),/debugToggle/)
})

test('hash routing decodes context and handles invalid routes', () => {
  for (const view of ['V01','V02','V03','V04','V05','V06A','V06B','V07','V08','V09','V10','MATH']) {
    assert.equal(parseRoute('#'+view.toLowerCase()).view,view)
  }
  assert.equal(parseRoute('#v06').view,'V06B')
  assert.equal(parseRoute('#v11').view,'V10')
  assert.equal(shortcut('R','V06B',false),'replay')
  assert.deepEqual(parseRoute('#v07?workId=a%2Fb&mode=live&atomId=x&checkinId=1'),{
    view:'V07',params:{ workId:'a/b',mode:'live',atomId:'x',checkinId:'1' }
  })
  assert.equal(parseRoute('#math').view,'MATH')
  assert.equal(parseRoute('#v12').view,'V01')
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

import { topbar, subjectHome, paperDrawerView, catalog } from '../../mvp/public/v2/views-home.js'
import { papersView, photoGradeDrawerView } from '../../mvp/public/v2/views-papers.js'
import { loadSet } from '../../mvp/public/v2/exercises.js'
import { pauseReader } from '../../mvp/public/v2/reader.js'
import { loadStage, playPage, quizView, readerView, videoView } from '../../mvp/public/v2/views-stages.js'

const unsafe = '"><script>alert(1)</script>'
function escaped(html) {
  assert.match(html,/&lt;script&gt;/)
  assert.doesNotMatch(html,/<script>|onclick\s*=/i)
}

test('V02 launches individual lessons and checks in on the book card', () => {
  const focusMaterial = { seriesId:'PU',genre:'structured_textbook',currentLesson:{ lessonId:'aj42',title:unsafe },remainingCount:4 }
  state.view = 'V02'
  state.home = { learner:{ displayName:unsafe } }
  state.subject = { subjectProfile:{ label:'英语' },focusMaterial,reviewSummary:{},ungradedWorksheetCount:5,
    activeMaterials:[focusMaterial,{ genre:'chapter_book',cursorWorkId:'fly' }] }
  escaped(topbar())
  assert.match(topbar(),/试卷与刷题/)
  assert.doesNotMatch(topbar(),/规划与管理\s*[（(]/)
  const html = subjectHome()
  escaped(html)
  assert.match(html,/待学 4 课/)
  assert.match(html,/launchLesson" data-value="aj42"/)
  assert.match(html,/launch" data-value="fly"[^>]*>[\s\S]*?开始学习<\/button>/)
  assert.match(html,/paperDrawer" data-value="fly"[^>]*>纸质书 · 记进度<\/button>/)
  state.subject.activeMaterials[1].completedCount = 1
  assert.match(subjectHome(),/launch" data-value="fly"[^>]*>[\s\S]*?继续学习<\/button>/)
  escaped(paperDrawerView({ work:{ title:unsafe },concepts:[{ conceptId:unsafe,displayText:unsafe }] }))
})

test('V04 provides a loading status, playback scrubber and fullscreen control', () => {
  const html = videoView({ work:{ title:unsafe },preferences:{},segment:0,segments:[{ mediaUrl:unsafe }] })
  escaped(html)
  assert.match(html,/id="videoLoading" class="video-loading" role="status">正在准备高清画面…/)
  assert.match(html,/type="range" id="videoSeek" min="0" max="100" step="0.1" value="0" aria-label="播放进度"/)
  assert.match(html,/data-action="fullscreen" data-value="video"[\s\S]*全屏 \(F\)/)
})

test('V05 opens a paper chapter with media on its cover and counts only story pages', async t => {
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
  assert.match(html,/data-action="fullscreen" data-value="reader"[\s\S]*全屏阅读 \(F\)/)
  state.stage.page = 1
  assert.match(readerView(state.stage),/第 1 页 \/ 共 1 页/)
  pages[0] = { ...page,isCover:true }
  state.stage.page = 0
  assert.match(readerView(state.stage),/>封面<\/span>/)
})

test('V05 waits for metadata, cancels stale seeks and plays once at the requested millisecond', t => {
  const previous = state.stage
  const starts = []
  const audio = Object.assign(new EventTarget(),{ readyState:0,currentTime:0,pause() {},play() { starts.push(this.currentTime) } })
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
  assert.deepEqual(starts,[])
  audio.readyState = 1
  audio.dispatchEvent(new Event('loadedmetadata'))
  audio.dispatchEvent(new Event('loadedmetadata'))
  assert.deepEqual(starts,[15.678])
  playPage()
  assert.deepEqual(starts,[15.678,12.345])
})

test('V06A groups papers, escapes review values and disallows executable print links', () => {
  const p = { setId:unsafe,title:unsafe,paperTag:'basic',itemCount:4,printableUrl:'javascript:alert(1)',
    modalityCounts:{ listening:1 },attemptSummary:{ status:'completed',accuracy:0.88 } }
  const series = [{ seriesId:'pu',title:'PU1',currentUnitId:'u7',units:[
    { unitId:'u7',unitTitle:'Unit 7',papers:[p] },
    { unitId:'u8',unitTitle:'Unit 8',papers:[{ ...p,title:'Other paper' }] }
  ] }]
  const directory = papersView({ series })
  assert.match(directory,/unit-grid[\s\S]*selectUnit" data-value="u7"[\s\S]*当前在学[\s\S]*共 4 题[\s\S]*已完成 1 \/ 1 套[\s\S]*平均正确率 88%/)
  assert.doesNotMatch(directory,/openSet|paper-grid/)
  const html = papersView({ series,unitId:'u7' })
  assert.match(html,/← 全部单元[\s\S]*unit-pills[\s\S]*U8[\s\S]*paper-grid/)
  assert.doesNotMatch(html,/Other paper/)
  escaped(html)
  assert.match(html,/PU1[\s\S]*Unit 7[\s\S]*基础 B[\s\S]*听力[\s\S]*已完成 · 88%/)
  assert.doesNotMatch(html,/javascript:|打卡|记进度|登记/)
  assert.match(html,/openSet[\s\S]*openPhotoGrade[\s\S]*打印纸质版/)
  assert.match(photoGradeDrawerView(),/multiple[\s\S]*直接核对题号/)
  const review = photoGradeDrawerView({ items:[{ status:'wrong',itemKey:unsafe,expectedAnswer:unsafe,errorReasonZh:unsafe,detectedAnswer:unsafe }] })
  escaped(review)
  assert.match(review,/全部 \(1\)[\s\S]*错题 \(1\)[\s\S]*未答 \(0\)[\s\S]*全部标为正确[\s\S]*drawer-foot/)
  assert.match(review,/正确.*错题.*未答[\s\S]*确认入库/)
})

test('V06B renders six modalities safely and grades every pair and normalized writing', () => {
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

test('V06B resumes after photo answers and retains lesson continuation', async t => {
  const sections = ['1','2'].map(sectionNo => ({ sectionNo,title:unsafe,items:[{ sectionNo,itemKey:sectionNo,prompt:unsafe }] }))
  t.mock.method(api,'exerciseSet',async () => ({ set:{ sections,title:unsafe },attempt:{ itemOutcomes:{ 1:{} } } }))
  await loadSet('x',{ nextItem:{ lessonId:'aj43' } })
  const html = quizView(state.stage)
  escaped(html)
  assert.match(html,/总进度 1 \/ 2 题[\s\S]*\(1\/1\)[\s\S]*\(0\/1\)/)
  assert.match(html,/goItem" data-value="1"/)
  assert.doesNotMatch(html,/goItem" data-value="0"/)
  state.stage.completion = { outcome:'passed_silently' }
  assert.match(quizView(state.stage),/下一课/)
})

test('V2.3 API encodes ids and supplies exercise POST bodies', async t => {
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
    const stage = { lesson:{ lessonId:'aj/42' },work:{ workId:'book' },set:{ setId:'a:b' } }
    const papers = { seriesId:'PU',unitId:'7' }
    for (const [view,hash] of Object.entries({ V04:'#v04?lessonId=aj%2F42',V05:'#v05?workId=book',
      V06A:'#v06a?seriesId=PU&unitId=7',V06B:'#v06b?setId=a%3Ab',V09:'#v09',V10:'#v10' })) {
      syncHash({ view,stage,papers })
      assert.equal(location.hash,hash)
    }
  } finally {
    delete globalThis.history
    delete globalThis.location
  }
})

test('coaching is optional and cannot replace the paper return or queue extension', () => {
  const stage = { completion:{ outcome:'needs_ai_coaching',coachingContext:{ focusConceptIds:[unsafe] } },
    work:{ title:unsafe }, set:{ setKind:'unit_paper' }, extensionSuggestion:{} }
  const html = quizView(stage)
  escaped(html)
  assert.match(html,/返回试卷库[\s\S]*AI 助教讲练[\s\S]*确认过关/)
  stage.set.setKind = 'lesson_practice'
  assert.match(quizView(stage),/顺延追加下一批/)
  stage.nextItem = { lessonId:'aj43' }
  assert.match(quizView(stage),/继续下一项/)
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

test('V05 renders sentence translations, playback modes and contextual phrase actions', () => {
  const tokens = ['a','big','cat'].map((text,tokenIndex) => ({ text,tokenIndex,sentenceIndex:3,isWord:true }))
  const page = { tokens,pageNumber:1,imageRelPath:unsafe,sentences:[{ sentenceIndex:3,text:'a big cat',translationZh:'一只大猫' }] }
  const t = { work:{ title:unsafe },page:0,pages:[page],marks:new Map(),preferences:{ autoPlayAudio:true,showChineseGloss:true },
    concepts:[{ displayText:'cat',meaningBrief:'猫咪' }],selection:{ start:1,end:1,sentenceIndex:3 },
    lookup:{ meaningBrief:'大的',relatedPhrases:[{ phrase:'big cat',glossZh:unsafe }] } }
  const html = readerView(t)
  escaped(html)
  assert.match(html,/问 AI 老师[\s\S]*单页停顿[\s\S]*auto_turn" aria-pressed="true">自动连读翻页[\s\S]*本页循环复读/)
  assert.match(html,/zoom-trigger[\s\S]*reader-sent" data-sentence-index="3"[\s\S]*sentence" data-value="3"[\s\S]*reader-zh-line" data-sentence-index="3">一只大猫/)
  assert.doesNotMatch(html,/猫咪/)
  assert.match(html,/is-selected[\s\S]*big · 大的[\s\S]*加上前词[\s\S]*加上后词[\s\S]*big cat[\s\S]*explainPhrase[\s\S]*听发音[\s\S]*没读顺[\s\S]*收起/)
  t.preferences.readerPlaybackMode = 'manual'
  delete page.sentences[0].translationZh
  assert.match(readerView(t),/manual" aria-pressed="true"[\s\S]*猫咪/)
})

test('V08 tabs, dual-tab queue drawer, V02 catalog accordion and V09 cursorTitle avoid flat lists', () => {
  const lists = {
    active: [{ seriesId:'pu1', title:'Power Up 1', genre:'structured_textbook', remainingCount:62, currentLesson:{ title:'42--p82.mp4' } }],
    paused: [{ seriesId:'p1', title:'Paused Course', genre:'authentic_video', remainingCount:5 }],
    available: [{ seriesId:'a1', title:'Available Course', genre:'graded_reader', remainingCount:10 }]
  }
  const activeHtml = libraryView({ lists, tracks:['structured_textbook'], track:'', group:'active' })
  assert.match(activeHtml,/在学 \(1\)[\s\S]*暂停挂起 \(1\)[\s\S]*可用资料库 \(1\)/)
  assert.match(activeHtml,/Power Up 1/)
  assert.doesNotMatch(activeHtml,/Paused Course|Available Course/)

  const draft = {
    series:{ seriesId:'pu1', title:'Power Up 1', genre:'structured_textbook' },
    playlist:{ items:[{ workId:'u7', atomId:'a1' }], status:'active', version:1, cursorAtomId:'a1' },
    catalogLessons:[
      { atomId:'a1', lessonId:'a1', workId:'u7', unitId:'u7', unitTitle:'Unit 7', title:'42--p82.mp4', status:'pending' },
      { atomId:'a2', lessonId:'a2', workId:'u8', unitId:'u8', unitTitle:'Unit 8', title:'48--p94.mp4', status:'pending' }
    ]
  }
  const ed = editorView(draft)
  assert.match(ed,/当前待学队列 \(1\)[\s\S]*资料目录 · 可添加 \(1\)/)
  assert.match(ed,/queueUnit[\s\S]*drawer-foot[\s\S]*保存待学队列/)
  assert.doesNotMatch(ed,/48--p94\.mp4/)

  const catHtml = catalog(draft)
  assert.match(catHtml,/<details class="catalog-group" open>[\s\S]*Unit 7[\s\S]*<details class="catalog-group">[\s\S]*Unit 8/)

  const anHtml = analyticsView({ window:'7d', decisionCards:{ gapCount:0, items:[] },
    seriesSummary:[{ title:'Power Up 1', cursorWorkId:'pu1_u7', cursorTitle:'42--p82.mp4', periodCompletions:2, completedPaperCount:1, paperAccuracy:0.8, activeGapCount:0 }] })
  assert.match(anHtml,/42--p82\.mp4/)
  assert.doesNotMatch(anHtml,/pu1_u7/)
})
