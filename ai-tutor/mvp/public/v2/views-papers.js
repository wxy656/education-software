import { api } from './api.js'
import { state as s, subjectIds } from './state.js'
import { btn, byId, esc, fmtPct, pills, resourceThumb, safeHref, spaceCode, spaceConfig, spacePills, toast, zoomableImg } from './dom.js'

import { capture } from './tutor.js'
import { icon } from './icons.js'

const tags = { basic:'基础 B', standard:'标准 S', extension:'拓展 E', official_st:'官方 ST', comprehensive:'综合卷', starters_mock:'模拟卷' }
const modes = { listening:'听力', objective:'选择', matching:'配对', asr_speech:'口述', ai_oral_retell:'口语', structured_writing:'书写' }

export const modalities = counts => Object.entries(counts ?? {}).filter(([,n]) => n)
  .map(([id]) => esc(modes[id] ?? id)).join(' / ')

export async function loadPapers({ seriesId, unitId } = {}) {
  const ids = subjectIds()
  const series = (await Promise.all(ids.map(async subjectId => {
    const data = await api.papers(subjectId)
    return data.series.map(row => ({ ...row,subjectId }))
  }))).flat()
  if (seriesId !== undefined) s.assessSeriesId = seriesId
  if (unitId !== undefined) s.assessUnitFilter = unitId
  return { series }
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

function paperRow(paper) {
  const a = paper.attemptSummary
  const status = a?.status ?? 'unstarted'
  const badge = status === 'completed' ? `<span class="tag tag-mastered">已完成 · 正确率 ${esc(fmtPct(a.accuracy))}</span>` :
    status === 'in_progress' ? `<span class="tag tag-review">进行中 · ${esc(a.answeredItems)}/${esc(paper.itemCount)} 题</span>` :
      '<span class="tag">未作答</span>'
  const url = safeHref(paper.printableUrl)
  return `<div class="paper-row paper-row--${esc(status)} focus-row" tabindex="0">
    <div class="stack-sm paper-copy"><div class="row"><strong>${esc(paper.title)}</strong>
      <span class="tag tag-space">${esc(tags[paper.paperTag] ?? paper.paperTag)}</span>${badge}</div>
      <div class="meta-line">共 ${esc(paper.itemCount)} 题 · 题型：${modalities(paper.modalityCounts)}</div>
    </div>
    <div class="row">${btn('openQuizSet',status === 'in_progress' ? '继续电子作答' : '电子作答',paper.setId,'primary btn-sm')}
      <div class="paper-offline-actions">${url && url !== '#' ? `<a class="btn btn-outline btn-sm" target="_blank" rel="noopener" href="${url}">打印纸卷</a>` : ''}
      ${btn('openPhotoGrade','拍卷批改',paper.setId,'outline btn-sm','camera')}</div></div></div>`
}

const completed = paper => paper.attemptSummary?.status === 'completed'

function seriesCard(row,activeSeries) {
  const papers = row.units.flatMap(u => u.papers)
  const total = papers.length, done = papers.filter(completed).length
  return `<button type="button" class="series-card-btn focus-row" data-action="selectAssessSeries" data-value="${esc(row.seriesId)}" aria-pressed="${row === activeSeries}">
    ${resourceThumb(row,'paper')}
    <div class="series-card-copy">
      <div class="row"><strong>${esc(row.title)}</strong>${s.spaceId === 'all' ? `<span class="tag tag-space">${esc(spaceCode(row.subjectId))}</span>` : ''}</div>
      <span class="meta-line">已完成 ${done} / ${total} 套</span>
      <div class="progress-bar"><i style="width:${esc(fmtPct(done / (total || 1)))}"></i></div>
    </div></button>`
}

function seriesView({ units,currentUnitId },unitId) {
  const totalPapers = units.reduce((n,u) => n + u.papers.length,0)
  const effectiveUnit = unitId ?? s.assessUnitFilter ?? ''
  const choices = units.map(u => [u.unitId,unitCode(u) + (u.unitId === currentUnitId ? ' · 当前在学' : '')])
  const status = s.assessStatusFilter ?? 'all'
  const sections = units.filter(u => !effectiveUnit || u.unitId === effectiveUnit).map(u => {
    const papers = u.papers.filter(p => status === 'all' || completed(p) === (status === 'completed'))
    if (!papers.length) return ''
    return `<details class="unit-section"${effectiveUnit ? ' open' : ''}>
      <summary class="unit-section-head"><strong>${esc(unitHeading(u))}</strong>
        <span class="row"><span class="muted">已完成 ${u.papers.filter(completed).length} / ${u.papers.length} 套</span>${icon('chevronDown')}</span></summary>
      ${papers.map(paperRow).join('')}</details>`
  }).join('')
  return `<div class="assess-filters">
    ${units.length > 1 || effectiveUnit ? pills('selectUnit',[['','全部单元 ('+totalPapers+')'],...choices],effectiveUnit,'单元筛选','unit-pills') : ''}
    ${pills('setAssessStatusFilter',[['all','全部'],['pending','未完成'],['completed','已完成']],status,'作答状态筛选','status-pills')}
    </div>${sections || '<div class="panel panel-pad muted">当前筛选下暂无匹配试卷。</div>'}`
}

export function papersView({ series, seriesId, unitId }) {
  const all = s.spaceId === 'all'
  const selected = all ? s.assessSpaceFilter : s.spaceId
  const visibleSeries = series.filter(row => selected === 'all' || (row.subjectId ?? s.spaceId) === selected)
  const activeSeries = visibleSeries.find(row => row.seriesId === (seriesId || s.assessSeriesId)) ?? visibleSeries[0]
  return `<div class="stack"><div class="row-between"><div><div class="eyebrow">${all ? '全部空间总览' : esc(spaceConfig(s.spaceId).label)+'空间'} · 能力检验场</div>
    <h1>测评与试卷</h1></div><span class="muted">支持在线交互作答，或打印纸卷后拍照核对入库</span></div>
    ${all ? spacePills('setAssessSpaceFilter',subjectIds(),selected) : ''}
    ${activeSeries ? `<div class="series-switcher" role="group" aria-label="试卷系列切换">
      ${visibleSeries.map(row => seriesCard(row,activeSeries)).join('')}</div>
      ${seriesView(activeSeries,unitId)}` : '<div class="panel panel-pad muted">当前筛选下暂无单元试卷。</div>'}</div>`
}

const grades = { correct:'✓ 正确 (1)', wrong:'× 错题 (2)', unanswered:'— 未答 (3)' }

export function photoGradeDrawerView(g = {}) {
  const { items, uploads = [], activeIdx = 0, selectedImageIndex = 0 } = g
  const steps = `<div class="grade-steps"><span class="grade-step ${items ? 'is-done' : 'is-active'}">① 上传/拍摄已完成纸卷</span>
    <span class="muted">→</span><span class="grade-step ${items ? 'is-active' : ''}">② 核对识别结果并入库</span></div>`
  if (g.loading) return `${steps}<div class="grade-upload-zone" role="status" aria-busy="true">${esc(g.loading)}</div>`
  if (!items) return `${steps}<div class="panel panel-pad stack-sm"><h3>上传已完成的纸卷</h3>
    <label class="grade-upload-zone">${icon('camera')}<strong>选择或拍摄纸卷照片</strong>
      <span class="muted">JPG / PNG / WEBP · 1–12 张 · 选择后自动开始 AI 分析</span>
      <input id="gradeImages" type="file" accept="image/*" multiple></label>
    <div>${btn('skipGradeUpload','跳过拍图，直接人工逐题核对','','outline btn-sm')}</div></div>`
  const cur = items[activeIdx], image = uploads[selectedImageIndex]
  return `${steps}${btn('gradeBackToUpload','← 返回重传','','ghost btn-sm grade-return')}
    <div class="grade-split">
      <div class="grade-sheet-preview">${image ? `<div class="row-between"><strong>已上传纸卷影像</strong>
        <span class="muted">${esc(uploads.length)} 张图片 · 点击放大</span></div>${zoomableImg(image.url,image.name)}
        ${uploads.length > 1 ? `<div class="grade-thumbs">${uploads.map((u,i) =>
          `<button type="button" data-action="selectGradeImage" data-value="${esc(i)}" aria-pressed="${selectedImageIndex === i}"><img src="${esc(u.url)}" alt="第 ${esc(i+1)} 张纸卷"></button>`
        ).join('')}</div>` : ''}` : '<strong>人工逐题核对模式</strong><p class="muted">请根据纸卷逐题登记结果。</p>'}</div>
      <div class="stack-sm">
        <div class="row-between"><span class="eyebrow">逐题核对（快捷键 1 / 2 / 3）</span>${esc(activeIdx+1)} / ${esc(items.length)}</div>
        <p class="muted">${esc(g.summaryZh)} 未答题将保留已有记录。</p>
        <div class="row">${items.map((it,i) => btn('selectGradeItem',it.itemKey,i,
          (i === activeIdx ? 'primary' : it.status === 'correct' ? 'success' : it.status === 'wrong' ? 'soft' : 'outline')+' btn-sm')).join('')}</div>
        <div class="grade-card"><strong>第 ${esc(cur.itemKey)} 题 · ${esc(cur.prompt)}</strong>
          <div class="muted">参考答案：<strong>${esc(cur.expectedAnswer ?? '—')}</strong></div>
          <div class="muted">识别作答：${esc(cur.detectedAnswer ?? '—')}</div>
          ${cur.errorReasonZh ? `<div>${esc(cur.errorReasonZh)}</div>` : ''}
          <div class="grade-tri-btns">${Object.entries(grades).map(([key,label]) =>
            `<button type="button" class="btn btn-outline" data-action="setGradeStatus" data-grade="${esc(key)}" data-value="${esc(key)}" aria-pressed="${cur.status === key}">${esc(label)}</button>`
          ).join('')}</div>
        </div>
        <div class="row-between">${btn('allCorrect','全部标为正确','','outline btn-sm')}
          ${btn('confirmPhotoGrade','确认批改并同步图谱','','primary','check')}</div>
      </div></div>`
}

export async function readPhotos(files) {
  if (!files.length || files.length > 12) throw Error('请选择 1–12 张照片')
  if (files.some(f => !(f.type.startsWith('image/') || (f.type === '' && /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name))))) throw Error('请选择照片')
  const photos = []
  let size = 0
  for (const file of files) {
    const photo = await readPhoto(file)
    size += photo.length
    if (size >= 15*1024*1024-1024) throw Error('照片总量过大，请减少照片后重试')
    photos.push(photo)
  }
  return photos
}

async function readPhoto(file) {
  if (!globalThis.document?.createElement) return new Promise((resolve,reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  const image = new Image()
  const url = URL.createObjectURL(file)
  try {
    image.src = url
    await image.decode()
    return capture(image)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function expectedAnswer(q) {
  return q.answerKey ?? q.acceptedAnswers?.[0] ?? q.correctOptionIds?.join(', ') ?? q.expectedSpeechTexts?.[0] ??
    q.matchingPairs?.map(p => (p.leftText ?? p.leftId)+' → '+(p.rightText ?? p.rightId)).join('、') ??
    q.oralRubric?.targetKeywords?.join('、')
}

export function closePhotoGrade() {
  const g = s.gradeDraft
  if (!g) return
  g.events.abort()
  g.observer.disconnect()
  for (const u of g.uploads) URL.revokeObjectURL(u.url)
  s.gradeDraft = null
}

export function paperActions({ render,openDrawer,closeDrawer }) {
  async function show(params) {
    s.papers = await loadPapers(params)
    s.mainTab = 'assess'
    s.layer = 'L1'
    s.review = s.stage = s.stageKind = null
    render()
  }
  function draw() {
    const g = s.gradeDraft
    const panel = byId('drawer-root').querySelector('.grade-body')
    if (panel) {
      panel.innerHTML = photoGradeDrawerView(g)
    } else {
      openDrawer('photo_grade','拍卷批改 · '+g.title,`<div class="grade-body stack">${photoGradeDrawerView(g)}</div>`,true)
    }
    const input = byId('gradeImages')
    if (input) input.onchange = () => {
      if (input.files.length) analyzePhotos([...input.files]).catch(error => toast(error.message))
    }
  }
  function setGradeStatus(status) {
    const g = s.gradeDraft
    if (!g?.items || g.loading) return
    g.items[g.activeIdx].status = status
    g.activeIdx = Math.min(g.items.length - 1,g.activeIdx + 1)
    draw()
  }
  function openPhotoGrade(setId) {
    closePhotoGrade()
    const paper = s.papers.series.flatMap(row => row.units.flatMap(u => u.papers)).find(p => p.setId === setId)
    const events = new AbortController()
    const root = byId('drawer-root')
    const observer = new MutationObserver(() => {
      if (!root.querySelector('.grade-steps')) closePhotoGrade()
    })
    s.gradeDraft = { setId,title:paper?.title ?? setId,activeIdx:0,selectedImageIndex:0,uploads:[],events,observer }
    observer.observe(root,{ childList:true })
    document.addEventListener('keydown',e => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || !/^[123]$/.test(e.key) ||
        !document.querySelector('.grade-tri-btns') || byId('lightbox-root')?.childElementCount) return
      e.preventDefault()
      setGradeStatus(Object.keys(grades)[Number(e.key)-1])
    },{ signal:events.signal })
    draw()
  }
  async function analyzePhotos(files) {
    const g = s.gradeDraft
    g.loading = files ? 'AI 正在分析纸卷，请稍候…' : '正在加载试卷…'
    draw()
    try {
      const photos = files && await readPhotos(files)
      if (s.gradeDraft !== g) return
      const [{ set },result] = await Promise.all([api.exerciseSet(g.setId),photos && api.photoAnalyze(g.setId,{ photos })])
      if (s.gradeDraft !== g) return
      const detected = new Map(result?.items.map(i => [i.itemKey,i]))
      g.items = set.sections.flatMap(section => section.items.map(q => ({
        itemKey:q.itemKey, prompt:q.prompt, status:'unanswered', expectedAnswer:expectedAnswer(q), ...detected.get(q.itemKey)
      })))
      g.summaryZh = result?.summaryZh
      g.photoRefs = result?.photoRefs
      if (files) g.uploads = files.map(file => ({ name:file.name,url:URL.createObjectURL(file) }))
    } finally {
      g.loading = ''
      if (s.gradeDraft === g) draw()
    }
  }
  return {
    papers:() => show(), unitPapers:show,
    openPhotoGrade, closePhotoGrade, setGradeStatus,
    skipGradeUpload:() => analyzePhotos(),
    gradeBackToUpload:() => openPhotoGrade(s.gradeDraft.setId),
    selectGradeImage(value) { s.gradeDraft.selectedImageIndex = Number(value); draw() },
    selectGradeItem(value) { s.gradeDraft.activeIdx = Number(value); draw() },
    allCorrect() {
      for (const item of s.gradeDraft.items) item.status = 'correct'
      draw()
    },
    async confirmPhotoGrade() {
      const g = s.gradeDraft
      if (g.loading) return
      g.loading = '正在同步批改结果…'
      draw()
      try {
        const items = g.items.map(({ prompt,...item }) => item)
        await api.photoConfirm(g.setId,{ items,photoRefs:g.photoRefs })
      } catch (error) {
        g.loading = ''
        if (s.gradeDraft === g) draw()
        throw error
      }
      if (s.gradeDraft !== g) return
      closePhotoGrade()
      closeDrawer?.()
      toast('已保存批改结果')
      await show()
    }
  }
}
