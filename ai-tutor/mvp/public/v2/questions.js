import { esc, toast } from './dom.js'

export function scorable(q) {
  return q.conceptIds?.length && (q.skillDimension || q.skillDimensionIds?.length) &&
    q.options?.length && q.correctOptionIds?.length &&
    q.correctOptionIds.every(id => q.options.some(o => o.optionId === id))
}

export function question(q) {
  return `<section class="stack question">
    ${q.passage ? `<div class="reader-page">${esc(q.passage)}</div>` : ''}
    <h2>${esc(q.atomType === 'golden_audio_clip' && !q.options?.length ? '听一听，回想当时的场景。' : q.prompt ?? q.sourceAnchor?.quote)}</h2>
    ${q.imageUrl ? `<img class="prompt" src="${esc(q.imageUrl)}" alt="题图">` : ''}
    ${q.audioUrl ? `<audio controls src="${esc(q.audioUrl)}"></audio>` : ''}
    <span class="muted">${scorable(q) ? (q.correctOptionIds.length > 1 ? '多选' : '单选') : '自主练习 · 不计分'}</span>
    ${(q.options ?? []).map((o,i) => `<div class="row">
      <button ${scorable(q) ? '' : 'disabled'} class="quiz-option" aria-pressed="false" data-action="option" data-focus-id="option-${esc(i)}"
        data-value="${esc(o.optionId)}"><span class="option-key">${esc(String.fromCharCode(65+i))}</span>
        ${esc(o.text)}${o.imageUrl ? `<img src="${esc(o.imageUrl)}" alt="选项图">` : ''}</button>
      ${o.audioUrl ? `<audio controls src="${esc(o.audioUrl)}"></audio>` : ''}</div>`).join('')}
  </section>`
}

export function selectOption(q, el) {
  const selected = el.getAttribute('aria-pressed') === 'true'
  if (q.correctOptionIds.length === 1) {
    for (const other of document.querySelectorAll('.quiz-option')) other.setAttribute('aria-pressed','false')
  }
  el.setAttribute('aria-pressed', String(!selected))
}

export function answer(q) {
  const ids = [...document.querySelectorAll('.quiz-option[aria-pressed=true]')].map(el => el.dataset.value)
  if (!ids.length) return toast('请先选择答案')
  const { conceptIds, interactionFormId, verificationAspect, sourceAnchor } = q
  return { questionId: q.atomId ?? q.itemId, conceptIds, interactionFormId, verificationAspect, sourceAnchor,
    skillDimension: q.skillDimension ?? q.skillDimensionIds[0],
    isCorrect: ids.length === q.correctOptionIds.length && ids.every(id => q.correctOptionIds.includes(id)) }
}
