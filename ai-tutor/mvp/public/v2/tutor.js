import { state as s } from './state.js'
import { btn, esc, thumbUrlFor, spaceConfig, toast, zoomableImg } from './dom.js'
import { api } from './api.js'
import { question, scorable, answer } from './questions.js'

const el = id => document.getElementById(id)
let speechAudio, speechUrl, speechRun = 0
const unlocked = new WeakSet()
export function unlockAudio(audio = speechAudio ??= new Audio()) {
  if (unlocked.has(audio)) return
  unlocked.add(audio)
  const src = audio.src
  const muted = audio.muted
  if (!src) audio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA='
  else audio.muted = true
  audio.play().catch(error => {
    if (error.name === 'NotAllowedError') unlocked.delete(audio)
  })
  audio.pause()
  if (src) audio.muted = muted
}
export function stopSpeech() {
  speechRun++
  window.speechSynthesis?.cancel()
  if (speechUrl) {
    speechAudio.onended = null
    speechAudio.pause()
    URL.revokeObjectURL(speechUrl)
    speechUrl = null
  }
}
export async function speak(text, onEnd) {
  stopSpeech()
  unlockAudio()
  const run = speechRun
  function finished() {
    if (run !== speechRun) return
    stopSpeech()
    onEnd?.()
  }
  try {
    const blob = await api.speak(text)
    if (run !== speechRun) return
    speechUrl = URL.createObjectURL(blob)
    speechAudio.src = speechUrl
    speechAudio.onended = finished
    await speechAudio.play()
  } catch (error) {
    if (run !== speechRun) return
    if (!window.speechSynthesis) throw error
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = /[一-龥]/.test(text) ? 'zh-CN' : 'en-US'
    utterance.onend = finished
    speechSynthesis.speak(utterance)
  }
}

export function capture(source) {
  const width = source.videoWidth || source.width
  const height = source.videoHeight || source.height
  const scale = Math.min(1, 1440 / Math.max(width,height))
  const canvas = document.createElement('canvas')
  canvas.width = width * scale
  canvas.height = height * scale
  canvas.getContext('2d').drawImage(source,0,0,canvas.width,canvas.height)
  return canvas.toDataURL('image/jpeg',0.85)
}

export function openTutorDrawer(openDrawer, routeOrOpts = {}) {
  const opts = typeof routeOrOpts === 'string' ? { prompt:routeOrOpts } : routeOrOpts
  const t = s.stage, kind = s.stageKind
  const review = s.reviewTab === 'course' ? s.review?.batch[s.review.index] : null
  const player = el('player')
  player?.pause()
  let photo
  if (player?.videoWidth) {
    try { photo = capture(player) } catch { toast('无法截取当前画面，可上传图片') }
  }
  const context = t?.completion?.coachingContext
  const focus = context?.focusConceptIds?.[0]
  const q = review ? s.review.q : context ? t.questions?.find(x => x.conceptIds?.includes(focus))
    : kind === 'quiz' && !t.completion ? t.questions[t.questionIndex] : null
  const conceptId = focus ?? q?.conceptIds?.[0]
  const atlas = opts.mode === 'atlas' || t?.set?.setId.startsWith('atlas-quiz:')
  const target = atlas ? null : review ?? (conceptId ? { conceptId,skillDimension:q?.skillDimension ?? q?.skillDimensionIds?.[0] ?? 'decoding_reading' } : null)
  const page = kind === 'reader' ? t.pages[t.page] : null
  const subjectId = opts.subjectId ?? review?.subjectId ?? t?.work?.subjectId ?? t?.series?.subjectId ?? s.subjectId
  const excerpt = [opts.excerpt,t?.work?.title,page?.text || page?.sentences?.map(line => line.text).join(' '),q?.prompt,review?.displayText,context?.focusConceptIds?.length && '卡点：'+context.focusConceptIds.join('、'),
    page && '第 '+page.pageNumber+' 页', player && '播放至第 ' + Math.floor(player.currentTime) + ' 秒',
    kind === 'math' && '4 排各 5 把椅子，另有 4 把，求总数。'+(s.math.step === 4 ? '变式：3 层各放 6 本书，另有 5 本。' : '')]
    .filter(Boolean).join('\n') || spaceConfig(subjectId).label+' · '+(opts.workId ?? '学习空间')
  const u = s.tutor = { mode:opts.mode,checkinId:opts.checkinId,subjectId,context,target,excerpt,photo,history:[],controller:new AbortController(),
    thumb:photo ?? page?.imageRelPath ?? q?.imageUrl ?? (kind === 'math' ? '/v2/thumbs/math-chairs.webp' :
      thumbUrlFor({ subjectId,seriesId:t?.work?.seriesId ?? review?.source?.seriesId })),
    focusIds:Array.isArray(opts.focusIds) ? opts.focusIds : context?.focusConceptIds ?? (conceptId ? [conceptId] : undefined),
    atlas, atlasNode:opts.atlasNode, atlasItems:opts.atlasItems, atlasScopeLabel:opts.atlasScopeLabel, atlasTurns:0,
    workId:atlas ? undefined : opts.workId ?? review?.source?.workId ?? t?.work?.workId,
    atomId:opts.atomId ?? q?.atomId ?? t?.segments?.[t.segment]?.atomId ?? t?.mediaItems?.[0]?.atomId,
    variant:t?.questions?.find(x => x !== q && scorable(x) && x.conceptIds?.includes(target?.conceptId)) }
  openDrawer('ai_copilot','AI 助手',tutorView(u))
  el('tutorInput')?.focus({ preventScroll:true })
  if (opts.prompt) return sendTurn(opts.prompt,true)
}

export function tutorView(u) {
  const asks = { video:['讲讲当前画面','解释刚才的对白'],reader:['带我精读本页','用简单英文举例'],
    math:['帮我检查列式','给我分步提示'],quiz:['给我一点提示','这题考什么？'],review:['帮我回忆这个知识点','换个例子考考我'] }
  const prompts = u.subjectId === 'classical_poetry' ? ['解释诗句的意思','带我背诵'] : asks[s.stageKind] ?? asks[u.subjectId] ?? ['带我复习','帮我理解这道题']
  return `<div class="tutor-context-card"><img class="tutor-context-thumb" src="${esc(u.thumb ?? thumbUrlFor(u))}" alt="当前学习内容缩略图">
      <div class="tutor-context-copy">${esc(u.excerpt)}</div></div>
    <div class="tutor-quick-asks">${prompts.map(p => btn('say',p,p,'outline btn-sm')).join('')}</div>
    <div class="panel panel-pad stack-sm" id="tutorBoardArea"></div>
    <video id="camera" autoplay playsinline muted hidden></video>
    <div id="photo" ${u.photo ? '' : 'hidden'}>${u.photo ? zoomableImg(u.photo,'提问画面') : ''}</div>
    <div class="row">${btn('camera','打开相机','','outline btn-sm','camera')}${btn('upload','上传照片')}
      <input type="file" id="file" accept="image/*" hidden>${btn('clearPhoto','清除画面','','ghost')}</div>
    <div id="chat" role="log"></div>
    <div id="tutorVariantArea">${u.variant ? btn('showVariant','做一道变式题') : btn('requestVariant','请出一道变式题')}</div>
    <div class="row">${btn('readReply','朗读回复','','ghost','volume')}
      ${u.target ? btn('parent','确认本项过关','','outline btn-sm','shield') : ''}
      ${s.debugDrawerEnabled && s.displayMode !== 'tv' ? btn('traces','Debug Traces') : ''}</div>
    ${u.mode === 'atlas' && u.atlasItems?.length ? `<div class="stack-sm atlas-oral-gate">
      <small class="muted" id="atlasOralHint">请先完成至少 1 轮回答后再启用点亮（范围：${esc(u.atlasScopeLabel)}）</small>
      <div class="row"><button class="btn btn-soft" data-action="atlasPass" data-value="reviewed" data-focus-id="atlasPass:reviewed" disabled>✓ 抽查通过 · 点亮（${u.atlasItems.length}项）</button>
      <button class="btn btn-outline" data-action="atlasPass" data-value="needs_work" data-focus-id="atlasPass:needs_work" disabled>◐ 标为需巩固</button></div></div>` : ''}
    <form class="drawer-foot row" id="dialogue"><input id="tutorInput" aria-label="问题" placeholder="哪里没弄懂？">
      ${btn('mic','语音输入','','outline btn-sm','mic')}<button type="submit" class="btn btn-primary" data-focus-id="send">发送</button></form>`
}

function stageEvent(u,event) {
  if (s.tutor !== u) return
  const { card, clip, item } = event
  if (event.type === 'blackboard') {
    el('tutorBoardArea').innerHTML = `<strong>${esc(card.title)}</strong><p>${esc(card.body)}</p>
      ${card.imageUrl ? zoomableImg(card.imageUrl,'讲解图') : ''}
      ${(card.options ?? []).map(o => btn('say',o.text,o.text)).join('')}`
  } else if (event.type === 'audio_clip') {
    el('tutorBoardArea').innerHTML = `${esc(clip.quote)}<audio controls src="${esc(clip.audioUrl)}"></audio>`
  } else if (event.type === 'practice_item' && scorable(item)) {
    u.variant = item
    showVariant()
  } else if (event.type === 'suggest_resume') toast(event.reason || '可以继续学习了')
}

export function showVariant() {
  el('tutorVariantArea').innerHTML = question(s.tutor.variant) + btn('followup','核对变式题','','primary')
}

export async function checkVariant() {
  const u = s.tutor
  const result = answer(u.variant)
  if (!result) return
  if (u.atlas) {
    el('tutorVariantArea').textContent = result.isCorrect ? '答对了' : '还需要练习'
    return
  }
  await connect(u)
  await api.followup({ ...result, sessionId:u.sessionId, atomId:u.variant.atomId, assisted:true })
  if (s.tutor === u) el('tutorVariantArea').textContent = result.isCorrect ? '答对了 · 已记录辅导后表现' : '还需要练习 · 已记录辅导后表现'
}

export async function connect(u,questionText) {
  if (u.sessionId) return
  u.kind = u.workId ? 'lesson_bound' : u.photo || u.mode === 'homework_photo' ? 'homework_photo' : 'free_ask'
  u.session ??= api.tutor({ subjectId:u.subjectId, sessionKind:u.kind, workId:u.workId, atomId:u.atomId,
    photoDataUrl:u.photo, questionText, checkinId:u.checkinId, activeFocusUnitKeys:u.focusIds ?? u.context?.focusConceptIds })
    .catch(error => { u.session = null; throw error })
  const session = await u.session
  if (u.sessionId) return
  u.controller.signal.throwIfAborted()
  u.sessionId = session.sessionId
  u.events = api.events(u.sessionId)
  u.events.onmessage = msg => stageEvent(u,JSON.parse(msg.data))
}

function bubble(role,text) {
  const node = document.createElement('div')
  node.className = 'bubble ' + role
  node.textContent = text
  el('chat').append(node)
  return node
}

export async function sendTurn(text,isInit = false) {
  const u = s.tutor
  if (!text || !u || u.busy) return
  u.busy = true
  const send = el('dialogue').querySelector('.btn-primary')
  send.disabled = true
  el('tutorInput').value = ''
  bubble('user',text)
  const reply = bubble('assistant','正在思考…')
  let response = ''
  try {
    await connect(u,text)
    u.controller.signal.throwIfAborted()
    await api.turns({ sessionId:u.sessionId, mode:u.workId ? 'web_player' : 'camera', text,
      imageDataUrls:u.photo ? [u.photo] : [], history:u.history.slice(-10), lessonExcerpt:u.excerpt },
    event => {
      if (event.type === 'error') throw new Error(event.message)
      if (event.type === 'delta') response += event.text
      if (event.type === 'complete') response = event.state?.reply ?? event.reply ?? event.text ?? response
      reply.textContent = response
      reply.scrollIntoView({ block:'nearest' })
    },u.controller.signal)
    u.history.push({ role:'user',text },{ role:'assistant',text:response })
    if (!response) reply.remove()
    else if (!isInit && u.mode === 'atlas' && u.atlasItems?.length) {
      u.atlasTurns++
      for (const b of document.querySelectorAll('[data-action="atlasPass"]')) b.disabled = false
      const hint = el('atlasOralHint')
      if (hint) hint.textContent = `已完成 ${u.atlasTurns} 轮抽查 · 可点亮「${u.atlasScopeLabel}」`
    }
  } catch (error) {
    if (!u.controller.signal.aborted) {
      reply.textContent = error.message
      if (!el('tutorInput').value) el('tutorInput').value = text
    }
  } finally {
    send.disabled = false
    u.busy = false
  }
}

const stop = stream => stream?.getTracks().forEach(track => track.stop())
export function closeTutor() {
  const u = s.tutor
  if (!u) return
  stopSpeech()
  u.controller.abort()
  u.events?.close()
  stop(u.camera)
  stopRecording(u)
  s.tutor = null
}

export async function setPhoto(photo) {
  const u = s.tutor
  stop(u.camera)
  u.camera = null
  el('camera').hidden = true
  document.querySelector('[data-action=camera]').textContent = '打开相机'
  u.photo = photo
  el('photo').hidden = !photo
  el('photo').innerHTML = photo ? zoomableImg(photo,'提问画面') : ''
  if (photo && u.sessionId) await api.frame(u.sessionId,photo)
}

export async function upload(file) {
  const u = s.tutor
  const bitmap = await createImageBitmap(file)
  if (u === s.tutor) await setPhoto(capture(bitmap))
  bitmap.close()
}

export async function camera(button) {
  const u = s.tutor
  if (u.camera) {
    if (!el('camera').videoWidth) return toast('相机正在启动')
    return setPhoto(capture(el('camera')))
  }
  const stream = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:'environment' } })
  if (u !== s.tutor) return stop(stream)
  el('camera').srcObject = u.camera = stream
  el('camera').hidden = false
  button.textContent = '拍照'
}

export function stopRecording(u) {
  stop(u.recorder?.stream)
  u.recognition?.abort()
}

function browserVoice(u,error,input,accept) {
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition
  if (!Recognition) return toast(error.message)
  toast('使用浏览器识别，请再说一次')
  const recognition = u.recognition = new Recognition()
  recognition.lang = accept ? 'en-US' : 'zh-CN'
  recognition.onresult = e => { if (input.isConnected) setTranscript(input,e.results[0][0].transcript,accept) }
  recognition.onerror = e => toast(e.error)
  recognition.start()
}

function setTranscript(input,text,accept) {
  input.value = text
  if (accept) accept(text)
}

export async function record(button,u = s.tutor,input = el('tutorInput'),accept) {
  delete button.dataset.released
  const label = button.textContent
  if (u.recorder?.state === 'recording') return u.recorder.stop()
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio:true })
    if (!input.isConnected || button.dataset.released) return stop(stream)
    try { u.recorder = new MediaRecorder(stream) }
    catch (error) { stop(stream); throw error }
    const chunks = []
    u.recorder.ondataavailable = e => chunks.push(e.data)
    u.recorder.onstop = async () => {
      stop(stream)
      if (!input.isConnected) return
      button.textContent = label
      try {
        const mimeType = u.recorder.mimeType || chunks[0]?.type || 'audio/mp4'
        const data = await api.transcribe(new Blob(chunks,{ type:mimeType }))
        if (input.isConnected) setTranscript(input,data.text,accept)
      } catch (error) { if (input.isConnected) browserVoice(u,error,input,accept) }
    }
    u.recorder.start()
    button.textContent = '停止录音'
  } catch (error) { if (input.isConnected) browserVoice(u,error,input,accept) }
}
