import { state as s } from './state.js'
import { api } from './api.js'
import { byId, btn, esc, toast } from './dom.js'
import { record, stopRecording } from './tutor.js'

let session
export function closeAdvisor() {
  session?.controller.abort()
  if (session) stopRecording(session)
}

export function proposalView({ changes, issues, valid }) {
  const names = works => works.map(w => w.title || w.workId).join('、')
  return changes.map(c => `<article class="card stack"><strong>${esc(c.seriesId)} · 版本 ${esc(c.baseVersion)}</strong>
    ${c.added.length ? `<div>新增 · ${esc(names(c.added))}</div>` : ''}
    ${c.removed?.length ? `<div>移除 · ${esc(names(c.removed))}</div>` : ''}
    ${(c.operations ?? []).map(op => {
      if (op.op === 'add' || op.op === 'remove') return ''
      const text = op.op === 'reorder' ? '新顺序 · ' + op.workIds.join(' → ')
        : op.op === 'priority' ? op.nextPriority ? '设为下次优先' : '取消优先'
        : op.op === 'jump' ? '跳至 · ' + op.workId : JSON.stringify(op)
      return `<div>${esc(text)}</div>`
    }).join('')}</article>`).join('') + issues.map(i => `<p>${esc(i.seriesId)} · ${esc(i.message)}</p>`).join('') +
    (valid && changes.length ? btn('applyPlan','确认应用方案','','primary') : '')
}

async function preview(a) {
  const panel = byId('proposal')
  panel.replaceChildren()
  try {
    const { preview } = await api.proposal(a.sessionId)
    a.expectedBaseVersions = preview.basePlaylistVersions
    panel.innerHTML = proposalView(preview)
  } catch (error) { if (error.status !== 404) throw error }
}

export function advisorActions(openDrawer,refresh) {
  return {
    advisor() {
      const key = 'v2:advisor:' + JSON.stringify([s.learnerId,s.subjectId])
      const sessionId = localStorage.getItem(key) || crypto.randomUUID()
      localStorage.setItem(key,sessionId)
      session = { sessionId, controller:new AbortController() }
      openDrawer('ai_advisor','AI 规划顾问',`<div id="advisorLog" role="log"></div>
        <textarea id="advice" rows="3" placeholder="希望怎样安排下一批学习？"></textarea>
        <div class="row">${btn('advisorMic','语音输入','','outline','mic')}${btn('advisorSend','发送','','accent')}</div>
        <div class="stack" id="proposal"></div>`)
      return preview(session)
    },
    advisorMic: (_,el) => record(el,session,byId('advice')),
    async advisorSend() {
      const a = session, input = byId('advice'), text = input.value.trim()
      if (!text) return
      const log = byId('advisorLog')
      const reply = document.createElement('div')
      log.insertAdjacentHTML('beforeend',`<div class="bubble user">${esc(text)}</div>`)
      log.append(reply)
      byId('proposal').replaceChildren()
      const clarificationResponse = a.requestId ? { requestId:a.requestId, answers:{ text } } : undefined
      a.requestId = null
      try {
        await api.advisor({ sessionId:a.sessionId, text, clarificationResponse },e => {
          if (e.type === 'error') throw new Error(e.message)
          if (e.type === 'delta') reply.textContent += e.text
          if (e.type === 'complete' && e.text) reply.textContent = e.text
          if (e.type === 'clarification') {
            a.requestId = e.requestId
            reply.after(...e.questions.map(q => q.question + ' ' + q.options.map(o => o.label).join(' / ')))
          }
          log.scrollTop = log.scrollHeight
        },a.controller.signal)
        if (input.value.trim() === text) input.value = ''
        if (a === session && input.isConnected && !a.requestId) await preview(a)
      } catch (error) {
        reply.textContent = error.status === 503 ? '规划顾问暂不可用，仍可通过“调整待学列表”手动排课。' : error.message
      }
    },
    async applyPlan() {
      const a = session
      try {
        await api.apply({ sessionId:a.sessionId, expectedBaseVersions:a.expectedBaseVersions })
        toast('方案已应用')
        return refresh()
      } catch (error) {
        if (error.status !== 409) throw error
        toast('待学列表已更新，请重新核对方案')
        if (!a.controller.signal.aborted) await preview(a)
      }
    }
  }
}
