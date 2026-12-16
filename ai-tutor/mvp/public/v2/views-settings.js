import { state as s, persist } from './state.js'
import { api } from './api.js'
import { byId, btn, esc, check, options, toast, zoomableImg } from './dom.js'
import { icon } from './icons.js'
import { modalities } from './views-papers.js'

const subjects = { english:'英语', math:'数学', classical_poetry:'古诗文' }
const categories = { members:'学习者档案', pipeline:'资源导入', banks:'题包与试卷审校', providers:'模型与设备检测', debug:'开发调试日志' }
const providers = { llm:'LLM', vision:'Vision', asr:'ASR', tts:'TTS', realtime:'Realtime' }

function memberForm(m = {}) {
  return `<div class="member-form stack-sm"><div class="row"><label>姓名 <input name="displayName" value="${esc(m.displayName)}"></label>
    <label>角色 <input name="role" value="${esc(m.role ?? 'learner')}"></label></div>
    <div class="row">${Object.entries(subjects).map(([id,label]) => check('enabledSubjects',id,label,!m.learnerId || m.enabledSubjects?.includes(id))).join('')}</div>
    ${btn('saveMember',m.learnerId ? '保存成员' : '创建成员',m.learnerId,'primary')}</div>`
}

function pipeline({ importableSeries, jobs }) {
  return `<section class="panel panel-pad stack"><h2>可导入资料</h2>${importableSeries.map(c =>
    `<div class="settings-item">${esc(c.title)}${btn('importSeries','导入资源包',c.seriesId)}</div>`).join('') || '暂无可导入资料'}</section>
    <section class="panel panel-pad stack"><div class="row-between"><h2>最近任务</h2>${btn('category','刷新','pipeline')}</div>
    ${jobs.map(j => `<details class="panel-pad"><summary>${esc(j.startedAt)} · ${esc(j.status)} · 任务详情</summary>
      <p class="muted">${esc(j.jobId)} · ${esc(j.model ?? j.semanticMode)} ${esc(j.finishedAt)}</p>
      <pre>${esc([j.error,j.logs].filter(Boolean).join('\n'))}</pre></details>`).join('') || '暂无任务'}</section>`
}

function bankView(bank) {
  const media = path => bank.reviewMediaPrefix + path.split('/').map(encodeURIComponent).join('/')
  return `<details class="unit-section"><summary class="unit-section-head"><strong>${esc(bank.title)}</strong>
    <span class="row"><span class="tag">${esc(bank.questions.length)} 题</span>${icon('chevronDown')}</span></summary>
    <div class="stack panel-pad">${bank.questions.map((q,i) =>
      `<article class="panel panel-pad stack">${check('keep',q.id,'保留第 '+(i+1)+' 题',true)}<strong>${esc(q.stem)}</strong>
        ${q.stemImage ? zoomableImg(media(q.stemImage),'题目配图') : ''}
        ${q.stemAudio ? `<audio controls src="${esc(media(q.stemAudio))}"></audio>` : ''}
        ${q.options.map(o => `<div class="row">${q.correctOptionIds.includes(o.id) ? '✓ ' : ''}${esc(o.text)}
          ${o.image ? zoomableImg(media(o.image),'选项图') : ''}${o.audio ? `<audio controls src="${esc(media(o.audio))}"></audio>` : ''}</div>`).join('')}</article>`).join('')}
      <div>${btn('publish','发布保留的题目',bank.bankId,'primary')}</div></div></details>`
}

function providerView(data) {
  const field = (key,label,value) => `<label>${esc(label)}<input name="${esc(key)}" value="${esc(value)}"></label>`
  return `<label>语义模式 <select id="semantic">${options([['rule','规则'],['llm','LLM']],data.semanticMode)}</select></label>
    <section class="provider-grid">${Object.entries(providers).map(([id,label]) => {
      const p = data[id], tts = id === 'tts'
      const choices = [['openai','OpenAI'],['doubao','豆包']]
      if (tts) choices.unshift(['auto','自动'])
      return `<article class="panel panel-pad stack-sm provider" id="${esc(id)}"><h2>${esc(label)} · ${p.ready ? '已就绪' : '待配置'}</h2>
        ${id === 'llm' ? '' : `<label>厂商<select name="provider">${options(choices,p.provider)}</select></label>`}
        ${tts ? `<label>合成模式<select name="mode">${options([['auto','自动'],['remote','远端'],['browser','浏览器']],p.mode)}</select></label>${field('voice','音色',p.voice)}` : ''}
        ${field('model','模型',p.model)}${field('baseUrl','服务地址',p.baseUrl)}${field('apiKeyEnv','密钥环境变量',p.apiKeyEnv)}
        <label>密钥<input type="password" autocomplete="new-password" name="apiKey" placeholder="${p.hasApiKey ? '已配置，留空保留' : '未配置'}"></label>
        ${check('clearApiKey','yes','清除保存的密钥')}</article>`
    }).join('')}</section>${btn('saveProviders','保存服务配置','','primary')}
    <section class="panel panel-pad stack"><h2>客厅设备自检</h2><div class="row"><input id="sample" value="你好，欢迎回到学习空间">
    ${btn('previewVoice','音色试听') }${btn('beep','播放提示音') }${btn('testMic','检查麦克风')}</div>
    <div>键盘回显 · <output id="keyEcho">请按键</output></div></section>`
}

function debugView() {
  if (s.displayMode === 'tv') return '大屏模式下调试功能已停用'
  return `<section class="panel panel-pad stack">${btn('debugToggle',s.debugDrawerEnabled ? '关闭调试' : '开启调试')}
    ${s.debugDrawerEnabled ? `<div class="row"><input id="sessionId" placeholder="Session ID">${btn('lookupTrace','查询 Session Trace')}</div><pre id="trace"></pre>` : ''}</section>`
}

function papersPreview(data) {
  const series = data.papers?.series ?? []
  if (!series.length) return ''
  const hasPreview = u => data.preview && u.papers.some(p => p.setId === data.preview.setId)
  return series.map(c => {
    const seriesOpen = c.units.some(hasPreview)
    return `<details class="unit-section"${seriesOpen ? ' open' : ''}>
      <summary class="unit-section-head"><strong>${esc(c.title)} · 电子试卷审校</strong>
        <span class="row"><span class="tag">${esc(c.units.length)} 个单元</span>${icon('chevronDown')}</span></summary>
      ${c.units.map(u => {
        const totalItems = u.papers.reduce((n,p) => n+p.itemCount,0)
        const open = hasPreview(u)
        return `<details class="catalog-group"${open ? ' open' : ''}><summary class="row-between"><strong>${esc(u.unitTitle)}</strong>
          <span class="row"><span class="tag">${esc(u.papers.length)} 套 · ${esc(totalItems)} 题</span>${icon('chevronDown')}</span></summary>
          <div class="queue-list">${u.papers.map(p => `<div class="stack panel-pad"><div class="row-between">
            <div><strong>${esc(p.title)}</strong> <span class="muted">${esc(p.itemCount)} 题</span></div>
            <div class="row">${modalities(p.modalityCounts)}${btn('previewSet','预览分节',p.setId,'outline btn-sm')}</div></div>
            ${data.preview?.setId === p.setId ? `<div class="stack preview-sections">${data.preview.sections.map(section =>
              `<div class="row-between"><span>${esc(section.title)} · ${esc(section.items.length)} 题</span>
              <div class="row">${modalities(Object.fromEntries(section.items.map(i => [i.modality,1])))}</div></div>`).join('')}</div>` : ''}</div>`).join('')}</div></details>`
      }).join('')}</details>`
  }).join('')
}

export function settingsView() {
  const { category,data } = s.settings
  const body = {
    members:() => data.members.map(m => `<div class="settings-item">
      <details><summary>${esc(m.displayName)} · ${esc(m.role)} · 编辑</summary>${memberForm(m)}</details>
      ${m.learnerId === s.learnerId ? '<span class="tag tag-mastered">当前档案</span>' : btn('switchMember','切换学习者',m.learnerId)}</div>`).join('')
      + '<div class="panel-pad stack"><h3>添加学习者</h3>'+memberForm()+'</div>',
    pipeline:() => pipeline(data),
    banks:() => papersPreview(data) + (data.banks ?? (data.practice ? [data.practice] : [])).map(bankView).join('') || '暂无可审核题库',
    providers:() => providerView(data),
    debug:debugView
  }
  return `<div class="settings-layout"><nav class="settings-nav" aria-label="系统设置分类">
    ${Object.entries(categories).map(([key,label]) => `<button type="button" data-action="category" data-value="${key}"
      aria-current="${category === key}" ${key === 'debug' && s.displayMode === 'tv' ? 'disabled' : ''}>${label}</button>`).join('')}</nav>
    <div class="stack"><h2>${categories[category]}</h2><div class="settings-group stack${category === 'members' ? '' : ' settings-group--pad'}">${body[category]()}</div></div></div>`
}

export function settingsActions(render,refreshFamily) {
  let loadSeq = 0
  async function category(category = 'members') {
    if (!Object.hasOwn(categories,category)) category = 'members'
    const seq = ++loadSeq
    let data
    if (category === 'members') data = await api.members()
    if (category === 'pipeline') {
      const [{ importableSeries },{ jobs }] = await Promise.all([api.pipeline('series'),api.pipeline('jobs')])
      data = { importableSeries,jobs }
    }
    if (category === 'banks') {
      const [overview,...groups] = await Promise.all([api.overview(),...s.home.learner.enabledSubjects.map(id =>
        api.papers(id).catch(error => { if (error.status !== 503) throw error }))])
      data = { ...overview,papers:{ series:groups.flatMap(g => g?.series ?? []) } }
    }
    if (category === 'providers') data = await api.providers()
    if (seq !== loadSeq) return
    s.settings = { category,data }
    render('settings')
  }
  return {
    category,
    async previewSet(id) {
      const data = s.settings.data
      const { set } = await api.exerciseSet(id)
      if (s.stageKind !== 'settings' || data !== s.settings.data) return
      data.preview = set
      render()
    },
    async saveMember(id,el) {
      const card = el.closest('.member-form')
      const enabledSubjects = [...card.querySelectorAll(':checked')].map(x => x.value)
      const displayName = card.querySelector('[name=displayName]').value.trim()
      if (!displayName || !enabledSubjects.length) return toast('请填写姓名并选择学科')
      await api.saveMember({ learnerId:id || undefined, displayName, role:card.querySelector('[name=role]').value.trim(), enabledSubjects })
      await refreshFamily?.()
      toast('成员已保存')
      return category()
    },
    async importSeries(id) {
      await api.pipeline('import','POST',{ seriesIds:[id] })
      return category('pipeline')
    },
    async publish(bankId,el) {
      const keepQuestionIds = [...el.closest('.unit-section').querySelectorAll(':checked')].map(x => x.value)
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
