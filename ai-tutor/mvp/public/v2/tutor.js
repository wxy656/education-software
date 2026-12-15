import { state as s } from './state.js'
import { btn, esc, toast, zoomableImg } from './dom.js'
import { api } from './api.js'
import { question, scorable, answer } from './questions.js'

const el = id => document.getElementById(id)
let speech, speechRun = 0
export function stopSpeech() {
  speechRun++
  window.speechSynthesis?.cancel()
  if (speech) {
    speech.pause()
    URL.revokeObjectURL(speech.src)
    speech = null
  }
}
export async function speak(text, onEnd) {
  stopSpeech()
  const run = speechRun
  function finished() {
    if (run !== speechRun) return
    stopSpeech()
    onEnd?.()
  }
  try {
    const blob = await api.speak(text)
    if (run !== speechRun) return
    speech = new Audio(URL.createObjectURL(blob))
    speech.onended = finished
    await speech.play()
  } catch (error) {
    if (run !== speechRun) return
    if (!window.speechSynthesis) throw error
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = /[一-龥]/.test(text) ? 'zh-CN' : 'en-US'
    utterance.onend = finished
    speechSynthesis.speak(utterance)
  }
}

function capture(source) {
  const width = source.videoWidth || source.width
  const height = source.videoHeight || source.height
  const scale = Math.min(1, 1440 / Math.max(width,height))
  const canvas = document.createElement('canvas')
  canvas.width = width * scale
  canvas.height = height * scale
  canvas.getContext('2d').drawImage(source,0,0,canvas.width,canvas.height)
  return canvas.toDataURL('image/jpeg',0.85)
}

export function startTutor(route) {
  if (route) {
    const { workId, atomId, checkinId, mode, focusIds, excerpt } = route
    s.tutor = { returnView:s.view, history:[], controller:new AbortController(),
      workId, atomId, checkinId, mode, focusIds, excerpt:excerpt || (mode === 'homework_photo'
        ? '请拍摄或上传题目，再告诉我哪里需要帮助。' : mode === 'live' ? '可以用语音和我对话。' : '') }
    return
  }
  const t = s.stage
  const player = el('player')
  if (player) {
    player.pause()
    t.paused = true
  }
  const context = t?.completion?.coachingContext
  const focus = context?.focusConceptIds[0]
  const q = context ? t.questions.find(x => x.conceptIds.includes(focus))
    : s.view === 'V06B' && !t.completion ? t.questions[t.questionIndex] : null
  const review = s.review?.batch[s.review.index]
  const conceptId = focus ?? q?.conceptIds[0]
  const target = review ?? (conceptId ? {
    conceptId,
    skillDimension:q?.skillDimensionIds?.[0] ?? t.work.skillDimensionIds?.[0] ?? 'decoding_reading'
  } : null)
  const page = s.view === 'V05' && t.pages[t.page]
  const excerpt = [t?.work.title, page?.text, q?.prompt, review?.displayText,
    context && JSON.stringify(context), player && '播放至第 ' + Math.floor(player.currentTime) + ' 秒',
    s.view === 'MATH' && '4 排各 5 把椅子，另有 4 把，求总数。'].filter(Boolean).join('\n')
  s.tutor = { returnView:s.view, context, target, excerpt, history:[], controller:new AbortController(),
    workId:t?.work.workId, atomId:q?.atomId ?? t?.segments[t.segment]?.atomId ?? t?.mediaItems[0]?.atomId,
    photo:player?.videoWidth ? capture(player) : undefined,
    variant:t?.questions.find(x => x !== q && scorable(x) && x.conceptIds.includes(target?.conceptId)) }
}

export function tutorView(u) {
  return `<div class="row-between"><h1>AI 助教</h1><div class="row">
    ${u.target ? btn('parent','确认本项过关','','outline','shield') : ''}
    ${s.debugDrawerEnabled && s.displayMode !== 'tv' ? btn('traces','Debug Traces') : ''}
    ${btn('back','结束对话')}</div></div>
    <div class="tutor-grid"><section class="stage-shell stack">
    <div class="eyebrow">学习黑板</div><div id="board" class="reader-page">${esc(u.context ? '一起看看刚才的卡点' : u.excerpt || '输入问题，或拍下题目一起看。')}</div>
    <video id="camera" autoplay playsinline muted hidden></video>
    <div id="photo" ${u.photo ? '' : 'hidden'}>${u.photo ? zoomableImg(u.photo,'提问画面') : ''}</div>
    <div class="row">${btn('camera','打开相机','','outline','camera')}${btn('upload','上传照片')}
    <input type="file" id="file" accept="image/*" hidden>${btn('clearPhoto','清除画面','','ghost')}</div>
    <div id="followup">${u.variant ? btn('showVariant','做一道变式题') : btn('requestVariant','请出一道变式题')}</div>
    </section><section class="stage-shell stack">
    <div class="row-between"><strong>实时对话</strong>${btn('readReply','朗读回复','','ghost','volume')}</div>
    <div id="chat" role="log"></div>
    <form class="stack" id="dialogue"><textarea id="message" aria-label="问题" placeholder="哪里没弄懂？" rows="3"></textarea>
    <div class="row">${btn('mic','语音输入','','outline','mic')}<button class="btn btn-primary" data-focus-id="send">发送</button></div></form>
    </section></div>`
}

function stageEvent(u,event) {
  const { card, clip, item } = event
  if (event.type === 'blackboard') {
    el('board').innerHTML = `<strong>${esc(card.title)}</strong><p>${esc(card.body)}</p>
      ${card.imageUrl ? zoomableImg(card.imageUrl,'讲解图') : ''}
      ${(card.options ?? []).map(o => btn('say',o.text,o.text)).join('')}`
  } else if (event.type === 'audio_clip') {
    el('board').innerHTML = `${esc(clip.quote)}<audio controls src="${esc(clip.audioUrl)}"></audio>`
  } else if (event.type === 'practice_item' && scorable(item)) {
    u.variant = item
    showVariant()
  } else if (event.type === 'suggest_resume') toast(event.reason || '可以继续学习了')
}

export function showVariant() {
  el('followup').innerHTML = question(s.tutor.variant) + btn('followup','核对变式题','','primary')
}

export async function checkVariant() {
  const u = s.tutor
  const result = answer(u.variant)
  if (!result) return
  await connect(u)
  await api.followup({ ...result, sessionId:u.sessionId, atomId:u.variant.atomId, assisted:true })
  el('followup').textContent = result.isCorrect ? '答对了 · 已记录辅导后表现' : '还需要练习 · 已记录辅导后表现'
}

export async function connect(u,questionText) {
  if (u.sessionId) return
  u.kind = u.workId ? 'lesson_bound' : u.photo || u.mode === 'homework_photo' ? 'homework_photo' : 'free_ask'
  u.session ??= api.tutor({ sessionKind:u.kind, workId:u.workId, atomId:u.atomId,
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

export async function sendTurn(text) {
  const u = s.tutor
  if (!text || u.busy) return
  u.busy = true
  const send = el('dialogue').querySelector('.btn-primary')
  send.disabled = true
  el('message').value = ''
  bubble('user',text)
  const reply = bubble('assistant','正在思考…')
  let response = ''
  try {
    await connect(u,text)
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
  } catch (error) {
    if (!u.controller.signal.aborted) {
      reply.textContent = error.message
      if (!el('message').value) el('message').value = text
    }
  } finally {
    send.disabled = false
    u.busy = false
  }
}

const stop = stream => stream?.getTracks().forEach(track => track.stop())
export function closeTutor() {
  const u = s.tutor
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

export async function record(button,u = s.tutor,input = el('message'),accept) {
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
        const data = await api.transcribe(new Blob(chunks,{ type:u.recorder.mimeType }))
        if (input.isConnected) setTranscript(input,data.text,accept)
      } catch (error) { if (input.isConnected) browserVoice(u,error,input,accept) }
    }
    u.recorder.start()
    button.textContent = '停止录音'
  } catch (error) { if (input.isConnected) browserVoice(u,error,input,accept) }
}
