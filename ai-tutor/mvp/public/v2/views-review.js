import { state } from './state.js'
import { api } from './api.js'
import { btn, esc, skillLabel, statusLabel, toast } from './dom.js'
import { question, scorable, answer } from './questions.js'

export async function loadReview(minutes) {
  const data = await api.batch(minutes)
  state.review = { ...data, index: 0 }
  await prepareCard()
}

async function prepareCard() {
  const r = state.review
  const item = r.batch[r.index]
  r.flipped = r.assisted = false
  r.q = null
  if (item?.source.workId) {
    const { quizItems } = await api.work(item.source.workId).catch(error => {
      toast(error.message)
      return { quizItems:[] }
    })
    r.q = quizItems.find(q => scorable(q) && q.conceptIds.includes(item.conceptId) &&
      q.skillDimensionIds.includes(item.skillDimension))
  }
}

export function reviewView() {
  const r = state.review
  const x = r.batch[r.index]
  const controls = `<div class="row-between"><h1>复习与巩固</h1><div class="row">
    ${btn('ask','问老师','','accent btn-sm','spark')}
    ${[3,5,10].map(m => btn('review',m+' 分钟',m,m === r.targetMinutes ? 'primary' : 'outline')).join('')}</div></div>
    <div class="card row-between"><span>到期复习 · ${esc(r.reviewQueue.length)}</span>
    <span>待抽查 · ${esc(r.pendingSpotChecks.length)}</span><span>已接触素材 · ${esc(r.exposedMaterialPool.length)}</span></div>`
  if (!x) return controls + `<section class="stage-shell stack"><h2>本轮已完成</h2>
    <span class="muted">留待下次 ${esc(r.deferredCount)} 项</span>${btn('back','返回学科首页','','primary')}</section>`
  return controls + `<section class="stage-shell stack">
    <div class="row-between"><span class="badge badge-violet">${esc(r.index+1)} / ${esc(r.batch.length)} · ${esc(skillLabel(x.skillDimension))}</span>
    <span class="muted">${esc(x.source.title)} · ${esc(statusLabel(x.state?.status ?? 'unknown'))}</span></div>
    <div>无提示回忆 ${esc(x.state?.unpromptedStreakCount ?? 0)} / 3 · 每次间隔至少 24 小时</div>
    ${r.q ? question(r.q) + btn('practice','提交小测','','primary') : flashcard(x,r.flipped)}
    <div class="row">${btn('skip','跳过 (S)','','ghost')}${btn('pass','家长确认本项过关','','outline','shield')}</div>
    </section>`
}

function flashcard(x, flipped) {
  return `<div class="flash stack"><h1>${esc(x.displayText)}</h1>
    ${flipped ? `<strong>${esc(x.meaningBrief ?? '暂无释义')}</strong>` : '<span class="muted">试着独立读出，再说出意思。</span>'}
    <div class="row">${btn('replay','重听 (R)','','outline','volume')}
    ${flipped ? '' : btn('flip','查看释义','','primary')}</div></div>
    ${flipped ? `<div class="row">自评 ${btn('rate','记得','yes')}${btn('rate','没记住','no')}</div>`
      : `<div class="row">无提示回忆 ${btn('recall','独立想起','yes')}${btn('recall','没想起','no')}</div>`}
    <div class="row">家长核验 ${btn('verified','正确','yes')}${btn('verified','需巩固','no')}</div>`
}

export async function advanceReview(action,value) {
  const r = state.review
  const { conceptId, skillDimension } = r.batch[r.index]
  const target = { conceptId, skillDimension }
  if (action === 'pass') {
    await api.humanPass({ ...target, confirmedBy:'parent' })
    toast('已暂停本项复习提醒')
  } else if (action !== 'skip') {
    const practice = action === 'practice'
    const result = practice ? answer(r.q) : { isCorrect: value === 'yes' }
    if (!result) return
    const evidenceSource = { rate:'self_rating', recall:'unprompted_recall', verified:'human_verified', practice:r.assisted ? 'assisted_correct' : 'validated_quiz' }[action]
    const { mastery } = await api.submit({ ...result, ...target, evidenceSource, kind: practice ? 'practice' : 'flashcard' })
    toast((practice ? (result.isCorrect ? '答对了 · ' : '还需练习 · ') : '') + statusLabel(mastery.status))
  }
  r.index++
  await prepareCard()
}
