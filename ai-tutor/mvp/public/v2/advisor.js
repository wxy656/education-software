import { state as s, subjectIds } from './state.js'
import { api } from './api.js'
import { byId, btn, esc, options, spaceConfig, toast } from './dom.js'
import { icon } from './icons.js'
import { record, stopRecording } from './tutor.js'

const ALLOWED_CONTEXT_STRINGS = [
  'source', 'selectedStageGroup', 'focusReferenceNodeId', 'focusTargetLevel', 'completedSeriesId'
]

let refreshCallback = () => {}

export function sanitizeAdvisorContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined
  const parsed = {}
  for (const key of ALLOWED_CONTEXT_STRINGS) {
    if (typeof ctx[key] === 'string' && ctx[key].trim()) parsed[key] = ctx[key].trim()
  }
  if (typeof ctx.applyModalityShift === 'boolean') parsed.applyModalityShift = ctx.applyModalityShift
  return Object.keys(parsed).length ? parsed : undefined
}

export function pauseAdvisor() {
  const a = s.advisorState
  if (!a) return
  a.controller.abort()
  stopRecording(a)
  a.busy = false
  a.controller = new AbortController()
}

export function closeAdvisor() {
  const a = s.advisorState
  if (!a) return
  a.controller.abort()
  stopRecording(a)
  s.advisorState = null
}

function session(sid = s.subjectId) {
  const targetSid = sid || s.subjectId
  const a = s.advisorState
  if (a?.learnerId === s.learnerId && a.subjectId === targetSid) return a
  closeAdvisor()
  const key = 'v2:advisor:' + JSON.stringify([s.learnerId,targetSid])
  const sessionId = globalThis.localStorage?.getItem(key) || crypto.randomUUID()
  globalThis.localStorage?.setItem(key,sessionId)
  return s.advisorState = { sessionId,learnerId:s.learnerId,subjectId:targetSid,controller:new AbortController(),reply:'' }
}

export function advisorContextBanner(ctx = s.advisorContext) {
  if (!ctx) return ''
  const chips = []
  if (ctx.stageLabel || ctx.selectedStageGroup) {
    chips.push(`当前阶段：${ctx.stageLabel || ctx.selectedStageGroup}`)
  }
  if (ctx.focusTitle || ctx.focusReferenceNodeId) {
    const target = [ctx.focusTitle || ctx.focusReferenceNodeId, ctx.focusTargetLevel].filter(Boolean).join(' · ')
    chips.push(`关注参考：${target}`)
  }
  if (ctx.completedTitle || ctx.completedSeriesId) {
    chips.push(`刚学完：${ctx.completedTitle || ctx.completedSeriesId}`)
  }
  if (typeof ctx.applyModalityShift === 'boolean' && (ctx.source === 'stage_catalog' || ctx.source === 'reference_detail')) {
    chips.push(ctx.applyModalityShift ? '视听高半档对齐' : '客观蓝思平齐')
  }
  if (!chips.length) return ''
  return `<div class="advisor-context-banner" role="status">
    <div class="row">${chips.map(c => `<span class="tag tag-space">${esc(c)}</span>`).join('')}</div>
    ${btn('clearAdvisorContext','清除上下文','','ghost btn-sm','close')}
  </div>`
}

export function proposalView({ changes, issues, valid }) {
  const line = (label,text,cls) => `<div class="diff-line"><span class="diff-op diff-op--${esc(cls)}">${esc(label)}</span><span>${esc(text)}</span></div>`
  return `<div class="diff-card"><strong>排课变更预览单</strong>${(changes ?? []).map(c => {
    const title = Object.values(s.manage?.lists ?? {}).flat().find(m => m.seriesId === c.seriesId)?.title ?? c.seriesId
    return `<div class="row-between"><strong>${esc(title)}</strong><span class="tag">版本 v${esc(c.baseVersion)}</span></div>
      ${(c.added ?? []).map(w => line('+ 新增',w.title ?? w.workId,'add')).join('')}
      ${(c.removed ?? []).map(w => line('− 移除',w.title ?? w.workId,'remove')).join('')}
      ${(c.operations ?? []).map(op => {
        if (op.op === 'add' || op.op === 'remove') return ''
        if (op.op === 'status') {
          if (op.status === 'active') return line('状态', '加入在学队列', 'add')
          if (op.status === 'paused') return line('状态', '移出队列（放回资料库）', 'remove')
          if (op.status === 'available') return line('状态', '放回资料库', 'prio')
        }
        if (op.op === 'priority') return line('↑ 优先',op.nextPriority ? '设为当前主线' : '取消优先','prio')
        if (op.op === 'jump') return line('起点',op.atomId ?? op.workId,'prio')
        if (op.op === 'reorder') return line('新顺序',(op.workIds ?? (op.items ?? []).map(item => item.atomId ?? item.workId)).join(' → '),'prio')
        return line('调整',JSON.stringify(op),'prio')
      }).join('')}`
  }).join('')}
    ${(issues ?? []).map(i => `<p>${esc(i.seriesId)} · ${esc(i.message)}</p>`).join('')}
    <div class="row">${valid && changes?.length ? btn('applyAdvisorPlan','确认应用此方案','','primary btn-sm','check') : ''}
      ${btn('clearAdvisorPlan','忽略','','ghost btn-sm')}</div></div>`
}

export function advisorPanel() {
  const a = s.advisorState
  const current = a?.learnerId === s.learnerId && subjectIds().includes(a.subjectId) ? a : null
  const activeSid = current?.subjectId ?? (s.spaceId === 'all' ? (s.catalogSubjectId || s.subjectId) : s.subjectId)
  return `<aside class="advisor-panel">
    <div class="row-between"><div class="row">${icon('spark')}<strong>AI 规划顾问</strong></div><span class="tag tag-space">智能排课草案</span></div>
    <p class="muted">结合参考图谱坐标、本地库存与孩子近期学情，生成可视化排课变更预览单，确认后再同步队列。</p>
    <div id="advisorContextBanner">${advisorContextBanner(s.advisorContext)}</div>
    ${s.spaceId === 'all' ? `<select id="advisorSubject" aria-label="规划空间">${options(subjectIds().map(id =>
      [id,spaceConfig(id).label]),activeSid)}</select>` : ''}
    <div class="row">${['稳步推进新课','集中巩固薄弱项','每日 15 分钟轻量节奏'].map(goal =>
      btn('advisorPreset',goal,goal,'outline btn-sm')).join('')}</div>
    <div class="advisor-composer">
      <textarea id="advisorInput" rows="4" placeholder="输入选课问题或排课想法（Enter 发送，Shift+Enter 换行）…" aria-label="规划目标输入"></textarea>
      <div class="row-between advisor-composer-actions">
        ${btn('advisorMic','语音输入','','outline btn-sm','mic')}
        ${btn('advisorSend','生成草案','','primary btn-sm')}
      </div>
    </div>
    <div id="advisorLog" role="log" class="muted">${esc(current?.reply)}</div>
    <div id="proposal">${current?.proposal ? proposalView(current.proposal) : ''}</div></aside>`
}

function update(a) {
  if (s.advisorState !== a || !byId('advisorLog')) return
  byId('advisorLog').textContent = a.reply || (a.busy ? '正在生成草案…' : '')
  byId('proposal').innerHTML = a.proposal ? proposalView(a.proposal) : ''
}

async function preview(a) {
  try {
    const { preview } = await api.proposal(a.sessionId,a.subjectId)
    a.proposal = preview
  } catch (error) { if (error.status !== 404) throw error }
  update(a)
}

const currentSession = () => session(byId('advisorSubject')?.value ?? s.advisorState?.subjectId ?? (s.spaceId === 'all' ? s.catalogSubjectId : s.subjectId))

async function sendAdvisor(goal) {
  const a = currentSession(), input = byId('advisorInput')
  const text = goal || input?.value.trim()
  if (!text) return input?.focus()
  if (a.busy) return
  if (a.controller.signal.aborted) a.controller = new AbortController()
  const clarificationResponse = a.requestId ? { requestId:a.requestId, answers:{ text } } : undefined
  const context = sanitizeAdvisorContext(s.advisorContext)
  Object.assign(a,{ busy:true,requestId:null,proposal:null,reply:'' })
  update(a)
  try {
    await api.advisor({ sessionId:a.sessionId,text,clarificationResponse,...(context && { context }) },e => {
      if (e.type === 'error') throw new Error(e.message)
      if (e.type === 'delta') a.reply += e.text
      if (e.type === 'complete' && e.text) a.reply = e.text
      if (e.type === 'clarification') {
        a.requestId = e.requestId
        a.reply += e.questions.map(q => q.question+' '+q.options.map(o => o.label).join(' / ')).join('\n')
      }
      update(a)
    },a.controller.signal,a.subjectId)
    if (input && input.value.trim() === text) input.value = ''
    if (a === s.advisorState && !a.requestId) await preview(a)
  } catch (error) {
    if (error.name === 'AbortError') return
    a.reply = error.status === 503 ? '规划顾问暂不可用，仍可通过「编排课节」手动排课。' : error.message
  } finally { a.busy = false; update(a) }
}

export function openAdvisorDrawer(openDrawer, { subjectId, context, starterPrompt, autoSend } = {}) {
  if (context !== undefined) s.advisorContext = context
  const targetSid = subjectId || (s.spaceId === 'all' ? (s.catalogSubjectId || s.subjectId) : s.subjectId)
  if (targetSid) session(targetSid)
  openDrawer('advisor', 'AI 规划顾问', advisorPanel())
  const input = byId('advisorInput')
  if (starterPrompt && input) input.value = starterPrompt
  if (autoSend && starterPrompt) return sendAdvisor(starterPrompt)
  input?.focus()
}

export function advisorActions(refresh) {
  refreshCallback = refresh ?? (() => {})
  return {
    advisorPreset:sendAdvisor, advisorSend:() => sendAdvisor(),
    advisorMic:(_,el) => record(el,currentSession(),byId('advisorInput')),
    advisorSubject:() => preview(currentSession()),
    clearAdvisorContext() {
      s.advisorContext = null
      const el = byId('advisorContextBanner')
      if (el) el.innerHTML = ''
    },
    clearAdvisorPlan() { const a = currentSession(); a.proposal = null; update(a) },
    async applyAdvisorPlan() {
      const a = currentSession()
      if (!a.proposal?.valid || a.busy) return
      a.busy = true
      try {
        await api.apply({ sessionId:a.sessionId,expectedBaseVersions:a.proposal.basePlaylistVersions },a.subjectId)
        a.proposal = null
        toast('方案已应用')
        return refreshCallback()
      } catch (error) {
        if (error.status !== 409) throw error
        toast('待学列表已更新，请重新核对方案')
        await preview(a)
      } finally { a.busy = false; update(a) }
    }
  }
}
