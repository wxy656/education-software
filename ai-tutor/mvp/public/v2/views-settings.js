import { state as s, persist } from './state.js'
import { api } from './api.js'
import { byId, btn, esc, check, options, tabs, toast, zoomableImg } from './dom.js'

import { modalities } from './views-papers.js'

const subjects = { english:'英语', math:'数学', classical_poetry:'古诗文' }
const categories = { members:'家庭成员', pipeline:'资源导入', banks:'题包与试卷审校', providers:'服务与设备', debug:'开发调试' }
const providers = { llm:'LLM', vision:'Vision', asr:'ASR', tts:'TTS', realtime:'Realtime' }

function memberForm(m = {}) {
  return `<div class="card stack"><div class="row"><label>姓名 <input name="displayName" value="${esc(m.displayName)}"></label>
    <label>角色 <input name="role" value="${esc(m.role ?? 'learner')}"></label></div>
    <div class="row">${Object.entries(subjects).map(([id,label]) => check('enabledSubjects',id,label,!m.learnerId || m.enabledSubjects.includes(id))).join('')}</div>
    ${btn('saveMember',m.learnerId ? '保存成员' : '创建成员',m.learnerId,'primary')}</div>`
}

function pipeline({ importableSeries, jobs }) {
  return `<section class="card stack"><h2>可导入资料</h2>${importableSeries.map(c =>
    `<div class="row-between">${esc(c.title)}${btn('importSeries','开始导入',c.seriesId)}</div>`).join('') || '暂无可导入资料'}</section>
    <section class="card stack"><div class="row-between"><h2>最近任务</h2>${btn('category','刷新','pipeline')}</div>
    ${jobs.map(j => `<details><summary>${esc(j.startedAt)} · ${esc(j.status)}</summary><pre>${esc(j.error || j.logs)}</pre></details>`).join('') || '暂无任务'}</section>`
}

function bankView(bank) {
  const media = path => bank.reviewMediaPrefix + path.split('/').map(encodeURIComponent).join('/')
  return `<section class="card stack"><h2>${esc(bank.title)}</h2>${bank.questions.map((q,i) =>
    `<article class="card stack">${check('keep',q.id,'保留第 '+(i+1)+' 题',true)}<strong>${esc(q.stem)}</strong>
      ${q.stemImage ? zoomableImg(media(q.stemImage),'题目配图') : ''}
      ${q.stemAudio ? `<audio controls src="${esc(media(q.stemAudio))}"></audio>` : ''}
      ${q.options.map(o => `<div class="row">${q.correctOptionIds.includes(o.id) ? '✓ ' : ''}${esc(o.text)}
        ${o.image ? zoomableImg(media(o.image),'选项图') : ''}${o.audio ? `<audio controls src="${esc(media(o.audio))}"></audio>` : ''}</div>`).join('')}</article>`).join('')}
    ${btn('publish','发布保留的题目',bank.bankId,'primary')}</section>`
}

function providerView(data) {
  const field = (key,label,value) => `<label>${esc(label)}<input name="${esc(key)}" value="${esc(value)}"></label>`
  return `<label>语义模式 <select id="semantic">${options([['rule','规则'],['llm','LLM']],data.semanticMode)}</select></label>
    <section class="grid-3">${Object.entries(providers).map(([id,label]) => {
      const p = data[id], tts = id === 'tts'
      const choices = [['openai','OpenAI'],['doubao','豆包']]
      if (tts) choices.unshift(['auto','自动'])
      return `<article class="card stack provider" id="${esc(id)}"><h2>${esc(label)} · ${p.ready ? '已就绪' : '待配置'}</h2>
        ${id === 'llm' ? '' : `<label>厂商<select name="provider">${options(choices,p.provider)}</select></label>`}
        ${tts ? `<label>合成模式<select name="mode">${options([['auto','自动'],['remote','远端'],['browser','浏览器']],p.mode)}</select></label>${field('voice','音色',p.voice)}` : ''}
        ${field('model','模型',p.model)}${field('baseUrl','服务地址',p.baseUrl)}${field('apiKeyEnv','密钥环境变量',p.apiKeyEnv)}
        <label>密钥<input type="password" autocomplete="new-password" name="apiKey" placeholder="${p.hasApiKey ? '已配置，留空保留' : '未配置'}"></label>
        ${check('clearApiKey','yes','清除保存的密钥')}</article>`
    }).join('')}</section>${btn('saveProviders','保存服务配置','','primary')}
    <section class="card stack"><h2>客厅设备自检</h2><div class="row"><input id="sample" value="你好，欢迎回到学习空间">
    ${btn('previewVoice','音色试听') }${btn('beep','播放提示音') }${btn('testMic','检查麦克风')}</div>
    <div>键盘回显 · <output id="keyEcho">请按键</output></div></section>`
}

function debugView() {
  if (s.displayMode === 'tv') return '大屏模式下调试功能已停用'
  return `<section class="card stack">${btn('debugToggle',s.debugDrawerEnabled ? '关闭调试' : '开启调试')}
    ${s.debugDrawerEnabled ? `<div class="row"><input id="sessionId" placeholder="Session ID">${btn('lookupTrace','查询 Session Trace')}</div><pre id="trace"></pre>` : ''}</section>`
}

function papersPreview(data) {
  const series = data.papers?.series ?? []
  if (!series.length) return ''
  return series.map(c => `<section class="stack"><h2>${esc(c.title)} · 电子试卷审校</h2>
    ${c.units.map(u => {
      const totalItems = u.papers.reduce((n,p) => n+p.itemCount,0)
      const open = u.papers.some(p => p.setId === data.preview?.setId)
      return `<details class="catalog-group"${open ? ' open' : ''}><summary class="row-between"><strong>${esc(u.unitTitle)}</strong>
        <span class="badge">${esc(u.papers.length)} 套 · ${esc(totalItems)} 题</span></summary>
        <div class="queue-list">${u.papers.map(p => `<div class="stack queue-item"><div class="row-between">
          <div><strong>${esc(p.title)}</strong> <span class="muted">${esc(p.itemCount)} 题</span></div>
          <div class="row">${modalities(p.modalityCounts)}${btn('previewSet','预览分节',p.setId,'outline btn-sm')}</div></div>
          ${data.preview?.setId === p.setId ? `<div class="stack preview-sections">${data.preview.sections.map(section =>
            `<div class="row-between"><span>${esc(section.title)} · ${esc(section.items.length)} 题</span>
            <div class="row">${modalities(Object.fromEntries(section.items.map(i => [i.modality,1])))}</div></div>`).join('')}</div>` : ''}</div>`).join('')}</div></details>`
    }).join('')}</section>`).join('')
}

export function settingsView() {
  const { category,data } = s.settings
  const body = {
    members:() => data.members.map(memberForm).join('') + '<h2>添加成员</h2>' + memberForm(),
    pipeline:() => pipeline(data),
    banks:() => papersPreview(data) + (data.banks ?? (data.practice ? [data.practice] : [])).map(bankView).join('') || '暂无可审核题库',
    providers:() => providerView(data),
    debug:debugView
  }
  return '<h1>设置与资源维护</h1>' + tabs('category',categories,category) + body[category]()
}

export function settingsActions(render) {
  let loadSeq = 0
  async function category(category = 'members') {
    const seq = ++loadSeq
    let data
    if (category === 'members') data = await api.members()
    if (category === 'pipeline') {
      const [{ importableSeries },{ jobs }] = await Promise.all([api.pipeline('series'),api.pipeline('jobs')])
      data = { importableSeries,jobs }
    }
    if (category === 'banks') {
      const [overview,papers] = await Promise.all([api.overview(),api.papers().catch(error => {
        if (error.status !== 503) throw error
      })])
      data = { ...overview,papers }
    }
    if (category === 'providers') data = await api.providers()
    if (seq !== loadSeq) return
    s.settings = { category,data }
    render('V10')
  }
  return {
    category,
    async previewSet(id) {
      const data = s.settings.data
      const { set } = await api.exerciseSet(id)
      if (s.view !== 'V10' || data !== s.settings.data) return
      data.preview = set
      render()
    },
    async saveMember(id,el) {
      const card = el.closest('div.card')
      const enabledSubjects = [...card.querySelectorAll(':checked')].map(x => x.value)
      const displayName = card.querySelector('[name=displayName]').value.trim()
      if (!displayName || !enabledSubjects.length) return toast('请填写姓名并选择学科')
      await api.saveMember({ learnerId:id || undefined, displayName, role:card.querySelector('[name=role]').value.trim(), enabledSubjects })
      toast('成员已保存')
      return category()
    },
    async importSeries(id) {
      await api.pipeline('import','POST',{ seriesIds:[id] })
      return category('pipeline')
    },
    async publish(bankId,el) {
      const keepQuestionIds = [...el.closest('section').querySelectorAll(':checked')].map(x => x.value)
      if (!keepQuestionIds.length) return toast('请至少保留一道题')
      await api.publishBank({ bankId,keepQuestionIds })
      toast('题库已发布')
      return category('banks')
    },
    async saveProviders() {
      const patch = { semanticMode:byId('semantic').value }
      for (const id of Object.keys(providers)) {
        const fields = {}
        for (const el of byId(id).querySelectorAll('input,select')) {
          if (el.type === 'checkbox') {
            if (el.checked) fields.clearApiKey = true
          } else if (el.value !== (s.settings.data[id][el.name] ?? '')) fields[el.name] = el.value.trim()
        }
        if (Object.keys(fields).length) patch[id] = fields
      }
      s.settings.data = await api.saveProviders(patch)
      toast('配置已保存')
      render()
    },
    async previewVoice() {
      const audio = new Audio(URL.createObjectURL(await api.preview(byId('sample').value)))
      audio.onended = audio.onerror = () => URL.revokeObjectURL(audio.src)
      await audio.play()
    },
    beep() {
      const ctx = new AudioContext(), tone = ctx.createOscillator(), gain = ctx.createGain()
      gain.gain.value = 0.08
      tone.connect(gain).connect(ctx.destination)
      tone.onended = () => ctx.close()
      tone.start()
      tone.stop(ctx.currentTime + 0.3)
    },
    async testMic() {
      const stream = await navigator.mediaDevices.getUserMedia({ audio:true })
      stream.getTracks().forEach(t => t.stop())
      toast('麦克风可用')
    },
    debugToggle() {
      if (s.displayMode === 'tv') return
      persist('debugDrawerEnabled',!s.debugDrawerEnabled)
      render()
    },
    async lookupTrace() {
      const panel = byId('trace')
      if (panel && s.displayMode !== 'tv' && s.debugDrawerEnabled)
        panel.textContent = JSON.stringify(await api.traces(byId('sessionId').value.trim()),null,2)
    }
  }
}
