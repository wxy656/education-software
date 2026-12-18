import { icon } from './icons.js'
import { esc, toast, btn, zoomableImg } from './dom.js'

export function scorable(q) {
  return (q.modality || (q.conceptIds?.length && (q.skillDimension || q.skillDimensionIds?.length))) &&
    q.options?.length && q.correctOptionIds?.length &&
    q.correctOptionIds.every(id => q.options.some(o => o.optionId === id))
}

export function question(q,d = {}) {
  return `<section class="stack question">
    ${q.passage ? `<div class="panel panel-pad">${esc(q.passage)}</div>` : ''}
    ${q.instruction ? esc(q.instruction) : ''}
    <h2>${esc(q.atomType === 'golden_audio_clip' && !q.options?.length ? '听一听，回想当时的场景。' : q.prompt ?? q.sourceAnchor?.quote)}</h2>
    ${q.imageUrl ? zoomableImg(q.imageUrl,'题图','prompt-zoom') : ''}
    ${q.audioUrl ? `<audio id="questionAudio" controls src="${esc(q.audioUrl)}"></audio>` : ''}
    ${q.modality === 'listening' ? btn('replayMedia','重听 (R)','','primary btn-lg','volume') : ''}
    ${q.modality === 'objective' && q.audioScript ? btn('speak','🔊 听发音 (R)',q.audioScript) : ''}
    ${controls(q,d)}</section>`
}

function optionWithZoom(src, button) {
  if (!src) return button
  return `<div class="option-wrap">${button}
    <button type="button" class="btn btn-outline btn-sm option-zoom" data-action="zoom" data-value="${esc(src)}"
      data-caption="选项图片" aria-label="放大查看选项图片">${icon('zoomIn')}</button></div>`
}

function controls(q,d) {
  if (q.modality === 'matching') return matcher(q.matchingPairs,d)
  if (['asr_speech','ai_oral_retell'].includes(q.modality)) return speech(q,d)
  if (q.modality === 'structured_writing' && d.atlas) return textInput(d)
  if (q.modality === 'structured_writing') return `${textInput(d)}
    <input hidden type="file" id="handwriting" accept="image/*" capture="environment">
    ${btn('handwriting','拍手写答案核对')}<output id="handwritingResult"></output>`
  return `<span class="tag tag-space">${scorable(q) ? (q.correctOptionIds.length > 1 ? '多选' : '单选') : '自主练习 · 不计分'}</span>
    ${(q.options ?? []).map((o,i) => `<div class="row">
      ${optionWithZoom(o.imageUrl,`<button ${scorable(q) ? '' : 'disabled'} class="quiz-option" aria-pressed="${d.ids?.includes(o.optionId) ? 'true' : 'false'}" data-action="option" data-focus-id="option-${esc(i)}"
        data-value="${esc(o.optionId)}"><span class="option-key">${esc(String.fromCharCode(65+i))}</span>
        ${esc(o.text)}${o.imageUrl ? `<img src="${esc(o.imageUrl)}" alt="选项图">` : ''}</button>`)}
      ${o.audioUrl ? `<audio controls src="${esc(o.audioUrl)}"></audio>` : ''}</div>`).join('')}
  `
}

export function selectOption(q, el) {
  const selected = el.getAttribute('aria-pressed') === 'true'
  if (q.correctOptionIds.length === 1) {
    for (const other of el.closest('.question').querySelectorAll('.quiz-option')) other.setAttribute('aria-pressed','false')
  }
  el.setAttribute('aria-pressed', String(!selected))
}

export function answer(q) {
  const ids = [...document.querySelectorAll(':is(#app:not([inert]), #tutorVariantArea) .quiz-option[aria-pressed=true]')].map(el => el.dataset.value)
  if (!ids.length) return toast('请先选择答案')
  const { conceptIds, interactionFormId, verificationAspect, sourceAnchor } = q
  return { questionId: q.atomId ?? q.itemId, conceptIds, interactionFormId, verificationAspect, sourceAnchor,
    skillDimension: q.skillDimension ?? q.skillDimensionIds[0],
    isCorrect: ids.length === q.correctOptionIds.length && ids.every(id => q.correctOptionIds.includes(id)) }
}

function matcher(pairs,d) {
  function side(row,key,index) {
    const id = row[key+'Id'], left = key === 'left'
    const n = left ? index : pairs.findIndex(p => d.pairs?.get(p.leftId) === id)
    const paired = n >= 0 && d.pairs?.has(pairs[n].leftId)
    const path = row[key+'ImageRelPath']
    const src = path && '/api/companion/prepared-media/'+path.replace(/^prepared-media\//,'').split('/').map(encodeURIComponent).join('/')
    return optionWithZoom(src,`<button class="quiz-option" data-action="pair-${esc(key)}" data-value="${esc(id)}"
      data-focus-id="${esc(key+':'+id)}" aria-pressed="${left && d.left === id ? 'true' : 'false'}">
      ${src ? `<img src="${esc(src)}" alt="配对图">` : ''}${esc(row[key+'Text'] ?? id)}
      ${paired ? `<span class="tag tag-mastered">配对 ${esc(n+1)}</span>` : ''}</button>`)
  }
  return `先选左边，再选右边。重选左边可取消配对。
    <div class="matching"><div class="stack-sm">${pairs.map((p,i) => side(p,'left',i)).join('')}</div>
      <div class="stack-sm">${(d.rights ?? pairs).map((p,i) => side(p,'right',i)).join('')}</div></div>`
}

const textInput = d => `<label>你的答案 <input id="response" data-focus-id="response" autocomplete="off" value="${esc(d.text)}"></label>`
function speech(q,d) {
  const oral = q.modality === 'ai_oral_retell', r = d.evaluation
  const cards = d.cards ?? q.wordCards ?? []
  return `${oral ? `<p>提示词 · ${esc(q.oralRubric?.targetKeywords?.join('、'))}</p>` :
    `<div class="row">${cards.map((word,i) => d.used?.includes(i) ? '' : btn('wordCard',word,i)).join('')}${btn('resetWords','重新排列','','ghost')}</div>`}
    ${btn('voiceAnswer',oral ? '点一下开始口语复述 · 再点结束 · AI 老师听评' : '点一下开始口述 · 再点结束 (ASR)','','primary btn-lg','mic')}
    ${textInput(d)}${btn('evaluate',r ? '重新听评' : '核对口述')}
    ${r ? `<div class="speech-feedback stack" role="status">
      <strong>${r.passed ? '通过' : '再试试'} · ${esc(r.transcript)}</strong>
      ${oral ? `<p>${esc(r.feedbackZh)}</p>${esc(r.followUpHintZh)}` :
        `参考 · ${esc(r.expectedText)}<div class="row">${(r.diffTokens ?? []).map(w => `<span class="tag tag-review">${esc(w)}</span>`).join('')}</div>`}
    </div>` : ''}`
}

const normalize = text => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ')
export function scoreItem(q,d) {
  const itemKey = q.itemKey
  if (q.modality === 'matching') {
    if (!q.matchingPairs.every(p => d.pairs.has(p.leftId))) return
    return { itemKey, learnerResponse:JSON.stringify(Object.fromEntries(d.pairs)),
      isCorrect:q.matchingPairs.every(p => d.pairs.get(p.leftId) === p.rightId) }
  }
  if (q.modality === 'structured_writing') {
    if (!d.text?.trim()) return
    return { itemKey, learnerResponse:d.text, isCorrect:[...(q.acceptedAnswers ?? []),q.answerKey]
      .some(a => a && normalize(a) === normalize(d.text)) }
  }
  if (d.evaluation && d.text === d.evaluation.transcript) {
    const { transcript, passed, feedbackZh } = d.evaluation
    return { itemKey, transcript, isCorrect:passed, aiFeedback:feedbackZh }
  }
  if (d.ids?.length) return { itemKey, learnerResponse:d.ids.join(', '),
    isCorrect:d.ids.length === q.correctOptionIds.length && d.ids.every(id => q.correctOptionIds.includes(id)) }
}
