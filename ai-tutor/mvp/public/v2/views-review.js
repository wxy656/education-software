import { state, subjectIds } from './state.js'
import { api } from './api.js'
import { deckView } from './deck.js'
import { deckLabel, btn, tabs, zoomableImg, esc, skillLabel, statusLabel, toast } from './dom.js'
import { question, scorable, answer } from './questions.js'

export async function loadReview(minutes) {
  const groups = await Promise.all(subjectIds().map(async subjectId => {
    const data = await api.batch(minutes,subjectId)
    return { ...data,batch:data.batch.map(item => ({ ...item,subjectId })) }
  }))
  const merge = key => groups.flatMap(g => g[key] ?? [])
  // Interleave subjects within the single duration selected on the desk.
  let remaining = minutes * 60
  let deferredCount = groups.reduce((n,g) => n+(g.deferredCount ?? 0),0)
  const batch = []
  for (let i = 0; groups.some(g => i < g.batch.length); i++) {
    for (const group of groups) {
      const item = group.batch[i]
      if (!item) continue
      const cost = item.estimatedSeconds ?? 0
      if (cost > remaining) { deferredCount++; continue }
      remaining -= cost
      batch.push(item)
    }
  }
  state.review = { targetMinutes:minutes,index:0,batch,reviewQueue:merge('reviewQueue'),
    pendingSpotChecks:merge('pendingSpotChecks'),deferredCount }
  await prepareCard()
}

async function prepareCard() {
  const r = state.review
  const item = r.batch[r.index]
  r.flipped = r.assisted = r.confirmingPass = false
  r.singleDraft = {}
  r.q = null
  if (item?.source?.workId) {
    const { quizItems } = await api.work(item.source.workId).catch(error => {
      toast(error.message)
      return { quizItems:[] }
    })
    r.q = quizItems.find(q => scorable(q) && q.conceptIds.includes(item.conceptId) &&
      (q.skillDimension === item.skillDimension || q.skillDimensionIds?.includes(item.skillDimension)))
  }
}

export function reviewView() {
  const switcher = tabs('switchReviewTab',{ course:'课程综合巩固',deck:deckLabel(state.spaceId) },state.reviewTab)
  return `<div class="stack review-tabs">${switcher}${state.reviewTab === 'deck' ? deckView() : courseView()}</div>`
}

function courseView() {
  const r = state.review
  const x = r.batch[r.index]
  const header = `<div class="row-between"><div class="row">
    <span class="tag tag-review">到期复习 ${r.reviewQueue.length}</span><span class="tag">待抽查 ${r.pendingSpotChecks.length}</span></div>
    ${tabs('review',{3:'3 分钟',5:'5 分钟',10:'10 分钟'},String(r.targetMinutes))}</div>`
  if (!x) return `<div class="stack">${header}<section class="stage-wrap stack stage-summary"><h1>本轮巩固完成</h1>
    <p>剩余 ${esc(r.deferredCount)} 项已自动顺延至下次复习窗口</p>${btn('exitStage','返回今日学习','','primary')}</section></div>`
  const streak = Math.min(3,x.state?.unpromptedStreakCount ?? 0)
  return `<div class="stack">${header}<section class="stage-wrap stack">
    <div class="row-between"><div class="stack-sm"><span class="tag tag-space">第 ${r.index+1} / ${r.batch.length} 项 · 检验维度：${esc(skillLabel(x.skillDimension))}</span>
      <span class="review-source">来自《${esc(x.source?.title ?? x.source?.seriesId ?? '学习记录')}》</span></div>
      ${r.confirmingPass ? `<div class="row">${btn('pass','确认毕业','confirm','primary')}${btn('pass','取消','cancel')}</div>`
        : '<button type="button" class="review-human-link" data-action="pass">已完全掌握？人工复核毕业</button>'}</div>
    <div class="meta-line"><span class="review-progress">${[0,1,2].map(n => `<i class="${n < streak ? 'is-done' : ''}"></i>`).join('')}</span>
      独立回忆 ${esc(streak)}/3 · 每次间隔至少 24 小时</div>
    ${r.q ? question(r.q,r.singleDraft)+btn('practice','提交验证','','primary btn-lg') : flashcard(x,r.flipped)}
    <div class="row-between">${btn('replayMedia','重听 (R)','','outline','volume')}${btn('skip','跳过 (S)','','ghost')}</div>
    </section></div>`
}

function flashcard(x, flipped) {
  return `<div class="flash-box"><div class="review-flash-content">
    <h1>${esc(x.displayText)}</h1>
    ${flipped ? `<strong>${esc(x.meaningBrief ?? "暂无释义")}</strong>${x.imageUrl ? zoomableImg(x.imageUrl,x.displayText,"prompt-zoom") : ""}`
      : '<p class="muted">先尝试独立回忆，再核对背面释义。</p>'}</div></div>
    <div class="row-between"><div class="row">${flipped ? btn('rate','记住了','yes','success')+btn('rate','还需再练','no')
      : btn('recall','独立想起来了','yes','primary')+btn('flip','看背面释义')}</div>
    <div class="row">家长核验 ${btn('verified','正确','yes')}${btn('verified','需巩固','no')}</div></div>`
}

export async function advanceReview(action,value) {
  const r = state.review
  const { conceptId, skillDimension, subjectId } = r.batch[r.index]
  const target = { conceptId, skillDimension }
  if (action === 'skip') {
    if (r.index < r.batch.length - 1) {
      r.batch.push(...r.batch.splice(r.index,1))
      return prepareCard()
    }
    r.deferredCount++
  } else if (action === 'pass') {
    if (value !== 'confirm') {
      r.confirmingPass = value !== 'cancel'
      return
    }
    await api.humanPass({ ...target, confirmedBy:'parent' },subjectId)
    toast('已暂停本项复习提醒')
  } else {
    const practice = action === 'practice'
    const result = practice ? answer(r.q) : { isCorrect: value === 'yes' }
    if (!result) return
    const evidenceSource = { rate:'self_rating', recall:'unprompted_recall', verified:'human_verified', practice:r.assisted ? 'assisted_correct' : 'validated_quiz' }[action]
    const { mastery } = await api.submit({ ...result, ...target, evidenceSource, kind: practice ? 'practice' : 'flashcard' },subjectId)
    toast((practice ? (result.isCorrect ? '答对了 · ' : '还需练习 · ') : '') + statusLabel(mastery.status))
  }
  r.index++
  await prepareCard()
}
