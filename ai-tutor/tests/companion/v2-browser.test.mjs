import assert from 'node:assert/strict'
import test from 'node:test'
import { nearestIndex, shortcut } from '../../mvp/public/v2/focus-controller.js'
import { api, stream } from '../../mvp/public/v2/api.js'
import { question, scorable } from '../../mvp/public/v2/questions.js'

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
import { parseRoute } from '../../mvp/public/v2/router.js'
import { libraryView, worksheetView, gradeView, analyticsView, nodeView } from '../../mvp/public/v2/views-manage.js'
import { settingsView } from '../../mvp/public/v2/views-settings.js'
import { proposalView } from '../../mvp/public/v2/advisor.js'
import { playbackDefault } from '../../mvp/public/v2/views-stages.js'

test('V08–V11 escape labels, values and proposal data and keep all-correct inside the drawer', () => {
  const x = '"><img src=x onerror=alert(1)>'
  const series = [{ seriesId:x, title:x, genre:x, status:'active' }]
  const lists = { active:series, paused:[], available:[] }
  const sheet = { worksheetId:x, title:x, items:[], conceptIds:[x], previewUrl:x, downloadUrl:x }
  const outer = worksheetView({ series, catalogWorks:[{ workId:x,title:x }], workId:x, concepts:[], worksheets:[sheet] })
  assert.doesNotMatch(outer,/全部正确|data-action="grade"/)
  assert.doesNotMatch(outer.replace(/data-action="filterSheets"[^>]+/g,''),/human_graded_all_correct/)
  assert.match(outer,/gradeSheet/)
  const inner = gradeView(sheet)
  for (const status of ['completed_ungraded','graded_with_errors','human_graded_all_correct']) assert.ok(inner.includes(status))
  const html = [
    libraryView({ lists,tracks:[x] }), outer, inner,
    proposalView({ changes:[{ seriesId:x, added:[{ title:x }] }],issues:[],valid:true }),
    analyticsView({ window:'7d',decisionCards:{ items:[{ displayText:x,conceptId:x }] },seriesSummary:[{ title:x }] }),
    nodeView({ dimensions:[], timeline:[{ at:x,workId:x,data:{ surfaceText:x } }] })
  ]
  for (const [category,data] of Object.entries({
    members:{ members:[{ displayName:x }] }, pipeline:{ importableSeries:series,jobs:[] },
    banks:{ practice:{ title:x,questions:[] } },
    providers:Object.fromEntries(['llm','asr','vision','realtime','tts'].map(id => [id,{ model:x }]))
  })) {
    state.settings = { category,data }
    html.push(settingsView())
  }
  for (const view of html) {
    assert.match(view,/&lt;img/)
    assert.doesNotMatch(view,/<img|onclick=/)
  }
  state.settings = { category:'debug' }
  state.displayMode = 'tv'
  assert.doesNotMatch(settingsView(),/debugToggle|lookupTrace/)
  state.displayMode = 'desktop'
  assert.match(settingsView(),/debugToggle/)
})

test('hash routing decodes context and handles invalid routes', () => {
  for (let i=1;i<=11;i++) {
    const view = 'v'+String(i).padStart(2,'0')
    assert.equal(parseRoute('#'+view).view,view.toUpperCase())
  }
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
