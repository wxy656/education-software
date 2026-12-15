import { api } from './api.js'
import { state as s } from './state.js'
import { btn, byId, esc, fmtPct, options, safeHref, tabs, toast } from './dom.js'

const tags = { basic:'基础 B', standard:'标准 S', extension:'拓展 E', official_st:'官方 ST', comprehensive:'综合卷', starters_mock:'模拟卷' }
const modes = { listening:'听力', objective:'选择', matching:'配对', asr_speech:'口述', ai_oral_retell:'口语', structured_writing:'书写' }
export const modalities = counts => Object.entries(modes).filter(([id]) => counts?.[id])
  .map(([,label]) => `<span class="badge">${esc(label)}</span>`).join(' ')

export async function loadPapers({ seriesId, unitId } = {}) {
  const { series } = await api.papers()
  const active = series.find(c => c.seriesId === seriesId) ?? series[0]
  return { series, seriesId:active?.seriesId, unitId:unitId ? active?.units.find(u => u.unitId === unitId)?.unitId : undefined }
}

function paperCard(p) {
  const a = p.attemptSummary
  const status = a?.status === 'completed' ? '已完成 · '+fmtPct(a.accuracy) : a?.status === 'in_progress' ? '进行中' : '未做'
  return `<article class="card stack">
    <div class="row-between"><strong>${esc(p.title)}</strong><span class="badge badge-blue">${esc(tags[p.paperTag] ?? p.paperTag)}</span></div>
    <div class="row">${esc(p.itemCount)} 题 ${modalities(p.modalityCounts)}</div>
    <span class="muted">${esc(status)}</span>
    ${btn('openSet','开始电子整卷刷题',p.setId,'primary')}
    ${btn('openPhotoGrade','线下做完 · 拍照批改',p.setId)}
    ${p.printableUrl ? `<a target="_blank" rel="noopener" href="${safeHref(p.printableUrl)}" data-focus-id="print:${esc(p.setId)}">打印纸质版</a>` : ''}</article>`
}

function unitSummary(unit) {
  const completed = unit.papers.filter(p => p.attemptSummary?.status === 'completed')
  const scores = completed.map(p => p.attemptSummary.accuracy).filter(Number.isFinite)
  const average = scores.length && fmtPct(scores.reduce((a,b) => a+b,0)/scores.length)
  return `<span class="row-between"><span>已完成 ${esc(completed.length)} / ${esc(unit.papers.length)} 套</span>
    ${scores.length ? `<span>平均正确率 ${esc(average)}</span>` : ''}</span>
    <progress aria-label="单元完成进度" value="${esc(completed.length)}" max="${esc(unit.papers.length || 1)}"></progress>`
}

function unitCode(unit) {
  const fromId = unit.unitId?.match(/_u(\d+)$/i)
  if (fromId) return 'U'+fromId[1]
  if (/prea1/i.test(unit.unitId ?? '')) return 'Pre-A1'
  const fromTitle = unit.unitTitle?.match(/^(?:unit|u)\s*(\d+)/i)
  return fromTitle ? 'U'+fromTitle[1] : (unit.unitTitle ?? '').split(/[:：·]/)[0].trim()
}

function unitHeading(unit) {
  const code = unitCode(unit)
  const title = unit.unitTitle ?? code
  if (/^U(\d+)$/.test(code) && !/^(?:unit|u)\s*\d+/i.test(title)) return 'Unit '+code.slice(1)+' · '+title
  return title
}

function unitDirectory(active) {
  return `<div class="unit-grid">${active.units.map(u => `
    <button type="button" class="card unit-card stack" data-action="selectUnit" data-value="${esc(u.unitId)}">
      <span class="row-between"><strong>${esc(unitHeading(u))}</strong>
        ${u.unitId === active.currentUnitId ? '<span class="badge badge-blue">当前在学</span>' : ''}</span>
      <span class="muted">${esc(u.papers.length)} 套 · 共 ${esc(u.papers.reduce((n,p) => n+p.itemCount,0))} 题</span>
      ${unitSummary(u)}
    </button>`).join('')}</div>`
}

function unitView(active, unit) {
  return `<section id="selectedUnit" class="paper-unit stack">
    <div class="row-between">${btn('selectUnit','← 全部单元','','ghost')}<h2>${esc(unitHeading(unit))}</h2>
      <div class="unit-summary">${unitSummary(unit)}</div></div>
    <nav class="unit-pills" aria-label="切换单元">${active.units.map(u =>
      btn('selectUnit',unitCode(u),u.unitId,u === unit ? 'primary btn-sm' : 'outline btn-sm')).join('')}</nav>
    <div class="paper-grid">${unit.papers.map(paperCard).join('')}</div></section>`
}

export function papersView({ series, seriesId, unitId }) {
  const active = series.find(c => c.seriesId === seriesId) ?? series[0]
  const unit = unitId && active?.units.find(u => u.unitId === unitId)
  return `<div class="row-between"><h1>试卷与刷题</h1>${btn('back','返回学科首页','','ghost')}</div>
    ${tabs('paperSeries',Object.fromEntries(series.map(c => [c.seriesId,c.title])),active?.seriesId)}
    ${unit ? unitView(active,unit) : active?.units.length ? unitDirectory(active) : '当前学科暂无电子试卷'}`
}

function photoFilters(items, filter) {
  return [['all','全部'],['wrong','错题'],['unanswered','未答']].map(([key,label]) => {
    const count = key === 'all' ? items.length : items.filter(i => i.status === key).length
    return btn('photoFilter',label+' ('+count+')',key,key === filter ? 'primary btn-sm' : 'outline btn-sm')
  }).join('')
}

const statuses = [['correct','正确'],['wrong','错题'],['unanswered','未答']]
export function photoGradeDrawerView({ items, summaryZh } = {}) {
  if (!items) return `<label>选择 1–12 张试卷照片（PNG、JPEG 或 WebP）
    <input id="photoGradeFiles" type="file" accept="image/*" multiple data-focus-id="photos"></label>
    ${btn('analyzePhotos','开始 AI 识图批改','','primary')}${btn('manualPhotos','跳过传图 · 直接核对题号')}`
  return `<p>${esc(summaryZh)} 请逐题核对，未答题将保留已有记录。</p>
    <div class="row-between"><div id="photoFilters" class="row">${photoFilters(items,'all')}</div>
      ${btn('allCorrect','全部标为正确','','outline btn-sm')}</div>
    <div class="table-wrap"><table><thead><tr><th>题号</th><th>参考答案</th><th>识别答案</th><th>错因</th><th>核对</th></tr></thead>
    <tbody>${items.map((i,n) => `<tr>${[i.itemKey,i.expectedAnswer,i.detectedAnswer,i.errorReasonZh].map(v => `<td>${esc(v ?? '—')}</td>`).join('')}
      <td><select data-photo-index="${esc(n)}" aria-label="第 ${esc(i.itemKey)} 题" data-focus-id="status:${esc(i.itemKey)}">${options(statuses,i.status)}</select></td></tr>`).join('')}</tbody></table></div>
    <footer class="drawer-foot">${btn('confirmPhotos','确认入库','','primary')}</footer>`
}

export async function readPhotos(files) {
  if (!files.length || files.length > 12) throw Error('请选择 1–12 张照片')
  if (files.some(f => !/^image\/(png|jpeg|webp)$/.test(f.type))) throw Error('请选择 PNG、JPEG 或 WebP 照片')
  if (files.reduce((n,f) => n+f.size,0) >= 15*1024*1024-1024) throw Error('照片总量过大，请压缩后重试')
  return Promise.all(files.map(f => new Promise((resolve,reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(f)
  })))
}

export function paperActions({ render,openDrawer }) {
  let draft
  async function show(params) {
    s.papers = await loadPapers(params)
    s.review = s.stage = null
    render('V06A')
    const unit = byId('selectedUnit')
    unit?.querySelector('button')?.focus({ preventScroll:true })
    unit?.scrollIntoView({ block:'start' })
  }
  function filterRows(filter = draft.filter ?? 'all') {
    draft.filter = filter
    byId('photoFilters').innerHTML = photoFilters(draft.items,filter)
    document.querySelectorAll('[data-photo-index]').forEach(select => {
      const { status } = draft.items[select.dataset.photoIndex]
      select.value = status
      select.closest('tr').hidden = filter !== 'all' && status !== filter
    })
  }
  function review(current, data) {
    if (draft !== current || s.drawer !== 'photoGrade') return
    Object.assign(current,data)
    openDrawer('photoGrade','逐题核对',photoGradeDrawerView(current))
    document.querySelector('.drawer-panel select')?.focus()
  }
  return {
    papers:() => show(), paperSeries:seriesId => show({ seriesId }),
    unitPapers:params => show(params),
    selectUnit(unitId) {
      s.papers.unitId = unitId || undefined
      render()
      const pill = document.querySelector('.unit-pills .btn-primary')
      pill?.scrollIntoView({ block:'nearest',inline:'nearest' })
      window.scrollTo(0,0)
    },
    photoFilter:filterRows,
    photoStatus(select) {
      draft.items[select.dataset.photoIndex].status = select.value
      filterRows()
    },
    allCorrect() {
      for (const item of draft.items) item.status = 'correct'
      filterRows('all')
    },
    openPhotoGrade(setId) {
      draft = { setId }
      openDrawer('photoGrade','线下做完 · 拍照批改',photoGradeDrawerView())
    },
    async analyzePhotos() {
      const current = draft
      const photos = await readPhotos([...byId('photoGradeFiles').files])
      review(current,await api.photoAnalyze(current.setId,{ photos }))
    },
    async manualPhotos() {
      const current = draft
      const { set } = await api.exerciseSet(current.setId)
      review(current,{ items:set.sections.flatMap(section => section.items.map(i => ({
        itemKey:i.itemKey, status:'correct', expectedAnswer:i.answerKey ?? i.acceptedAnswers?.[0] ?? i.correctOptionIds?.join(', ') ?? i.expectedSpeechTexts?.[0] ??
          i.matchingPairs?.map(p => (p.leftText ?? p.leftId)+' → '+(p.rightText ?? p.rightId)).join('、') ?? i.oralRubric?.targetKeywords.join('、')
      }))) })
    },
    async confirmPhotos() {
      const { items } = draft
      await api.photoConfirm(draft.setId,{ items,photoRefs:draft.photoRefs })
      toast('已保存批改结果')
      return show(s.papers)
    }
  }
}
