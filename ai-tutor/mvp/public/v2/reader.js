import { icon } from './icons.js'
import { api } from './api.js'
import { state as s } from './state.js'
import { deckLabel, deckSubtitle, btn, tabs, byId, esc, safeHref, toast, zoomableImg } from './dom.js'
import { speak, stopSpeech, unlockAudio } from './tutor.js'

const modes = { manual:'单页停顿', auto_turn:'自动连读翻页', repeat_page:'本页循环复读' }
export const readerMode = prefs => prefs.readerPlaybackMode ?? (prefs.autoPlayAudio ? 'auto_turn' : 'manual')
const inRange = (token, range) => range && token.sentenceIndex === range.sentenceIndex &&
  token.tokenIndex >= range.start && token.tokenIndex <= range.end

function sentences(t, page) {
  const groups = new Map()
  for (const token of page.tokens) {
    const si = token.sentenceIndex
    if (!groups.has(si)) groups.set(si,[])
    groups.get(si).push(token)
  }
  if (!groups.size) for (const line of page.sentences) groups.set(line.sentenceIndex,[line])
  return [...groups].map(([si,tokens]) => {
    const words = tokens.map(token => {
      if (!token.isWord) return esc(token.text)
      const stuck = t.marks.has(token.text.toLowerCase())
      const selected = inRange(token,t.selection)
      return `<span role="button" tabindex="0" class="word-token${stuck ? ' is-stuck' : ''}${selected ? ' is-selected' : ''}" data-action="word"
        data-value="${esc(token.tokenIndex)}" data-focus-id="word-${esc(token.tokenIndex)}">${esc(token.text)}</span>`
    }).join('')
    return `<span class="reader-sent" data-sentence-index="${esc(si)}"><button type="button" class="sentence-play"
      aria-label="🔊 朗读本句" data-action="sentence" data-value="${esc(si)}">${icon('volume')}</button>${words}</span>`
  }).join(' ') || esc(page.text)
}

function translation(t,page) {
  const lines = page.sentences.filter(line => line.translationZh?.trim())
  if (lines.length) return lines.map(line =>
    `<p class="reader-zh-line" data-sentence-index="${esc(line.sentenceIndex)}">${esc(line.translationZh)}</p>`).join('')
  const ids = new Set(page.tokens.map(x => x.conceptId).filter(Boolean))
  const words = new Set(page.tokens.map(x => x.text.toLowerCase()))
  return esc((t.concepts ?? []).filter(c => (ids.has(c.conceptId) || words.has(c.displayText.toLowerCase())) && c.meaningBrief)
    .map(c => c.displayText + ' · ' + c.meaningBrief).join('　'))
}

const isCover = page => page.isCover || page.pageNumber === 0

export function readerView(t) {
  const page = t.pages[t.page]
  const storyCount = t.pages.filter(p => !isCover(p)).length
  const caption = isCover(page) ? '封面' : '第 ' + page.pageNumber + ' 页'
  const counter = isCover(page) ? caption : '第 ' + page.pageNumber + ' / 共 ' + storyCount + ' 页'
  const mode = readerMode(t.preferences), gloss = t.preferences.showChineseGloss
  const audio = t.reader?.pack.audioUrl ?? page.media?.audioUrl
  const poetry = (t.work?.subjectId ?? t.series?.subjectId ?? s.subjectId) === 'classical_poetry'
  const end = poetry ? '读完了 · 进入背诵与诗意核对' : '读完了 · 完成阅读小测'
  const layout = poetry ? 'poetry-scroll' : page.imageRelPath ? 'reader-spread' : 'reader-spread reader-spread--single'
  return `<section class="stack">
    <div class="row-between">${tabs('pref',modes,mode)}
      <div class="row">${btn('pref',(gloss ? '隐藏' : '显示')+(poetry ? '译文夹注' : '中文释义'),'showChineseGloss',gloss ? 'soft btn-sm' : 'outline btn-sm')}
      <span class="tag tag-space">${esc(counter)}</span></div></div>
    <article class="reader-surface"><div class="${layout}">
      ${page.imageRelPath ? zoomableImg(page.imageRelPath,caption,poetry ? 'poetry-media-thumb' : '') : ''}
      <div class="reader-text-col">
        ${page.media?.mediaUrl ? `<a href="${safeHref(page.media.mediaUrl)}" target="_blank" rel="noopener">打开原文</a>` : ''}
        <div class="reader-sentence">${sentences(t,page)}</div>
        ${gloss ? `<div class="reader-translation">${translation(t,page)}</div>` : ''}
        <div id="lookup">${t.selection ? lookupCard(t) : ''}</div>
        <div class="row">${audio ? `<audio id="reader-audio" preload="metadata" src="${esc(audio)}" controls></audio>` : ''}
          ${btn('replayMedia','朗读本页 (R)','','outline btn-sm','volume')}${btn('pauseReader','暂停','','ghost btn-sm','pause')}</div>
      </div></div></article>
    <div class="row-between">${t.page ? btn('page','上一页',-1) : '<button class="btn btn-outline" disabled>上一页</button>'}
      ${btn('page',t.page+1 === t.pages.length ? end : '下一页',1,'primary btn-lg','arrowRight')}</div></section>`
}

let timer, pendingSeek
function highlight(si) {
  for (const el of document.querySelectorAll('[data-sentence-index]'))
    el.classList.toggle('is-speaking',el.dataset.sentenceIndex === String(si))
}

export function pauseReader() {
  clearTimeout(timer)
  pendingSeek?.abort()
  pendingSeek = null
  const audio = byId('reader-audio')
  if (audio) {
    audio.onended = audio.ontimeupdate = audio.onpause = audio.onplay = null
    audio.pause()
  }
  stopSpeech()
  highlight()
}

let readerAudio
export function mountReader(dispatch) {
  const audio = byId('reader-audio')
  if (!audio) return
  readerAudio ??= audio
  if (readerAudio !== audio) {
    if (readerAudio.src !== audio.src) readerAudio.src = audio.src
    audio.replaceWith(readerAudio)
  }
  readerAudio.onplay = () => playPage(dispatch,undefined,true)
}

export function playPage(dispatch, index, resume = false) {
  const t = s.stage, page = t.pages[t.page]
  const audio = byId('reader-audio')
  const line = page.sentences.find(x => x.sentenceIndex === index)
  const start = line?.startMs ?? page.audioStartMs ?? 0
  const end = line?.endMs ?? page.audioEndMs
  if (!resume) pauseReader()
  else { clearTimeout(timer); stopSpeech() }
  for (const el of document.querySelectorAll('.reader-ready')) el.classList.remove('reader-ready')
  function finish() {
    pauseReader()
    mountReader(dispatch)
    if (index != null) return
    const mode = readerMode(t.preferences)
    if (mode === 'repeat_page') timer = setTimeout(() => dispatch('replayMedia'),600)
    else if (mode === 'auto_turn' && t.page+1 < t.pages.length) timer = setTimeout(() => dispatch('page','1'),800)
    else {
      if (mode === 'auto_turn') toast('本书已读完，点击「读完了」进入小测')
      else document.querySelector('[data-action=replayMedia]').classList.add('reader-ready')
      document.querySelector('[data-action=page][data-value="1"]').classList.add('reader-ready')
    }
  }
  if (isCover(page) && !page.text && !page.sentences.length && page.audioEndMs == null) return finish()
  if (!audio || (index != null && (line?.startMs == null || line.endMs == null))) {
    mountReader(dispatch)
    const lines = line ? [line] : page.sentences.length ? page.sentences : [page]
    function read(n) {
      highlight(lines[n].sentenceIndex)
      return speak(lines[n].text,() => n+1 < lines.length ? read(n+1).catch(error => toast(error.message)) : finish())
    }
    return read(0)
  }
  audio.onplay = null
  if (!resume) unlockAudio(audio)
  function startPlayback() {
    if (!resume || audio.currentTime*1000 < start || audio.currentTime*1000 >= end) audio.currentTime = start/1000
    audio.ontimeupdate = () => {
      const ms = audio.currentTime*1000
      if (ms >= end) return finish()
      highlight((line ?? page.sentences.find(x => x.startMs <= ms && ms < x.endMs))?.sentenceIndex)
    }
    audio.onended = finish
    audio.onpause = () => {
      if (audio.paused && !audio.ended) { clearTimeout(timer); highlight() }
    }
    audio.ontimeupdate()
    if (!resume) return audio.play()
  }
  if (audio.readyState >= 1) return startPlayback()
  pendingSeek = new AbortController()
  audio.addEventListener('loadedmetadata',() => {
    pendingSeek = null
    startPlayback()?.catch(error => { if (error.name !== 'AbortError') toast(error.message) })
  },{ once:true, signal:pendingSeek.signal })
  if (audio.networkState === 0) audio.load()
}

function selectionContext(t) {
  const page = t.pages[t.page], range = t.selection
  const words = page.tokens.filter(x => x.isWord && x.sentenceIndex === range.sentenceIndex)
  const first = words.findIndex(w => w.tokenIndex === range.start)
  const last = words.findIndex(w => w.tokenIndex === range.end)
  const phrase = words.slice(first,last+1).map(w => w.text).join(' ')
  const sentenceText = page.sentences.find(x => x.sentenceIndex === range.sentenceIndex)?.text ?? page.text
  return { words, first, last, phrase, sentenceText }
}

const readerSubject = t => t.work?.subjectId ?? t.series?.subjectId ?? s.subjectId

export function lookupCard(t) {
  const { words, first, last, phrase } = selectionContext(t)
  const result = t.lookup ?? {}
  const inDeck = !!result.inMemoryDeck || t.deckKeys?.has(phrase.toLowerCase())
  const short = deckSubtitle(readerSubject(t)) || '速记本'
  const stuck = t.marks.has(phrase.toLowerCase())
  const level = stuck ? '已标记' : result.signalLevel === 'lookup_weak_signal' ? '多次查阅 · 尚未标记' : '快速查词'
  return `<div class="word-popover stack"><div class="row-between">
    <strong>${esc(phrase)} · ${esc(result.meaningBrief ?? (t.lookup ? '暂无释义' : '查询中…'))}</strong>
    <span class="muted">${esc(level)}</span></div>
    <div class="row">
      ${words.length > 1 ? btn('pickEnd',t.pickEnd ? '点同句另一个词 · 取消选取' : '选定终点词','','outline btn-sm') : ''}
      ${first > 0 ? btn('expand','← 加上前词',words[first-1].tokenIndex,'outline btn-sm') : ''}
      ${words[last+1] ? btn('expand','加上后词 →',words[last+1].tokenIndex,'outline btn-sm') : ''}
      ${(result.relatedPhrases ?? []).map(p => btn('related',p.phrase+' · '+p.glossZh,p.phrase,'outline btn-sm')).join('')}
    </div><div class="row">
      ${btn('explainPhrase','AI 老师用英文讲（举例造句）','','soft','spark')}
      ${btn('speak','听发音',phrase,'outline','volume')}
      ${btn(stuck ? 'revoke' : 'mark',stuck ? '撤销标记' : '没读顺','','outline')}
      ${!t.lookup ? '' : inDeck ? btn('removeFromDeck','已在'+short+' ✓',phrase,'soft','check')
        : btn('addToDeck','+ '+short,phrase,'outline','book')}
      ${btn('dismiss','收起',t.selection.start,'ghost')}</div></div>`
}

function refreshLookup(t) {
  const page = t.pages[t.page]
  for (const el of document.querySelectorAll('.word-token')) {
    const token = page.tokens.find(x => x.tokenIndex === +el.dataset.value)
    el.classList.toggle('is-selected',!!inRange(token,t.selection))
    el.classList.toggle('is-stuck',t.marks.has(token.text.toLowerCase()))
  }
  byId('lookup').innerHTML = t.selection ? lookupCard(t) : ''
}

export async function toggleReaderDeck(action) {
  const t = s.stage, range = t.selection, result = t.lookup
  const { phrase,sentenceText } = selectionContext(t)
  const sid = readerSubject(t), key = phrase.toLowerCase()
  if (action === 'removeFromDeck') {
    await api.deleteDeck(result.deckCanonicalKey ?? key,sid)
    t.deckKeys.delete(result.deckCanonicalKey)
    t.deckKeys.delete(key)
    Object.assign(result,{ inMemoryDeck:false,deckCanonicalKey:null,deckHeadword:null })
    toast('已移出重点速记本')
  } else {
    const { item } = await api.addDeck({ surfaceText:phrase,conceptId:result.conceptId,workId:t.work.workId,
      sentence:sentenceText,meaningBrief:result.meaningBrief,source:'reader_add' },sid)
    t.deckKeys.add(item.canonicalKey).add(key)
    Object.assign(result,{ inMemoryDeck:true,deckCanonicalKey:item.canonicalKey,deckHeadword:item.headword })
    toast('已加入'+deckLabel(sid)+'：'+item.headword)
  }
  if (s.stage === t && range === t.selection) {
    refreshLookup(t)
    byId('lookup').querySelector('[data-action="addToDeck"],[data-action="removeFromDeck"]')?.focus()
  }
}

export async function lookup(action,value) {
  const t = s.stage, page = t.pages[t.page]
  const previous = t.selection
  if (action === 'pickEnd') {
    t.pickEnd = !t.pickEnd
    return refreshLookup(t)
  }
  if (action === 'word' && t.pickEnd) action = 'expand'
  t.pickEnd = false
  if (action === 'dismiss') {
    t.selection = t.lookup = null
    refreshLookup(t)
    document.querySelector('[data-focus-id="word-'+CSS.escape(value)+'"]')?.focus()
    return
  }
  if (action === 'related') {
    const { words,first,last } = selectionContext(t)
    const parts = value.toLowerCase().split(/\s+/)
    const n = words.findIndex((w,i) => i <= first && i+parts.length > last &&
      parts.every((part,j) => words[i+j]?.text.toLowerCase() === part))
    if (n < 0) return toast('本句中没有这个短语')
    t.selection = { start:words[n].tokenIndex,end:words[n+parts.length-1].tokenIndex,sentenceIndex:previous.sentenceIndex }
  } else if (action === 'dragWords') t.selection = value
  else if (action === 'word' || action === 'expand') {
    const { tokenIndex:i, sentenceIndex } = page.tokens.find(x => x.tokenIndex === +value)
    t.selection = action === 'expand' && previous?.sentenceIndex === sentenceIndex
      ? { start:Math.min(previous.start,i),end:Math.max(previous.end,i),sentenceIndex }
      : { start:i,end:i,sentenceIndex }
  }
  const range = t.selection
  const { words,first,last,phrase,sentenceText } = selectionContext(t)
  if (range !== previous) {
    t.lookup = null
    refreshLookup(t)
  }
  const request = t.lookupRequest = Symbol()
  const result = await api.lookup(t.work.workId,{ surfaceText:phrase,conceptId:first === last ? words[first].conceptId : undefined,
    sentenceText,tokenIndex:range.start,pageNumber:page.pageNumber,explicitStuck:action === 'mark',revokeStuck:action === 'revoke' })
  if (s.stage !== t || range !== t.selection || page !== t.pages[t.page] || request !== t.lookupRequest) return
  const key = phrase.toLowerCase()
  if (result.inMemoryDeck) {
    t.deckKeys.add(result.deckCanonicalKey).add(key)
    if (action === 'mark') toast('已标记没读顺，并收入'+deckLabel(readerSubject(t)))
  } else t.deckKeys.delete(key)
  if (result.signalLevel === 'explicit_stuck') t.marks.set(key,result)
  if (action === 'revoke') t.marks.delete(key)
  t.lookup = result
  if (s.stageKind === 'reader') refreshLookup(t)
}

export function draggedWords(root,from,to) {
  // When dragging begins in token padding, the browser may leave its range collapsed.
  if (from && to && from !== to && from.closest('.reader-sent') === to.closest('.reader-sent')) {
    window.getSelection()?.removeAllRanges()
    const a = +from.dataset.value, b = +to.dataset.value
    return { start:Math.min(a,b),end:Math.max(a,b),sentenceIndex:+from.closest('.reader-sent').dataset.sentenceIndex }
  }
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return
  const words = [...root.querySelectorAll('.word-token')].filter(el => range.intersectsNode(el))
  if (words.length < 2) return
  const line = words[0].closest('.reader-sent')
  if (!line.contains(words.at(-1))) return
  selection.removeAllRanges()
  return { start:+words[0].dataset.value,end:+words.at(-1).dataset.value,sentenceIndex:+line.dataset.sentenceIndex }
}

export function coachView({ simpleEnglishExplain,examples,kidPrompt,parentHintZh }) {
  const listen = (text,label) => `<div class="row-between"><span lang="en">${esc(text)}</span>${btn('speak',label,text,'outline btn-sm','volume')}</div>`
  return `<section class="panel panel-pad stack-sm"><h3>Simple English Explanation</h3>${listen(simpleEnglishExplain,'听英文讲解')}</section>
    <section class="panel panel-pad stack-sm"><h3>Example Sentences</h3><ol class="stack">${examples.map(x => `<li>${listen(x,'听例句')}</li>`).join('')}</ol></section>
    <section class="panel panel-pad stack-sm"><h3>Try Saying It!</h3>${listen(kidPrompt,'听提问')}</section>
    <details class="parent-note"><summary>家长中文参考（点击展开）</summary><p>${esc(parentHintZh)}</p></details>
    <footer class="drawer-foot row">${btn('coachFollowup','继续向 AI 老师追问','','soft','spark')}${btn('closeDrawer','回到绘本继续读')}</footer>`
}

export async function explainPhrase(openDrawer) {
  const t = s.stage, page = t.pages[t.page]
  const { phrase,sentenceText } = selectionContext(t)
  openDrawer('reader_coach',phrase,'<p id="coach-loading" role="status">AI 老师正在准备讲解…</p>')
  const loading = byId('coach-loading')
  try {
    const result = await api.explainPhrase(t.work.workId,{ phrase,sentenceText,pageText:page.text,pageNumber:page.pageNumber })
    if (!loading.isConnected) return
    t.coachPrompt = `《${t.work.title}》第 ${page.pageNumber} 页：${sentenceText}\n${phrase} — ${result.simpleEnglishExplain}\n请接着用简单英文带我练习这个表达。`
    openDrawer('reader_coach',phrase,coachView(result))
  } catch (error) {
    if (loading.isConnected) loading.innerHTML = esc(error.message)+btn('explainPhrase','重试')
  }
}
