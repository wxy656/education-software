import { state as s, subjectIds } from './state.js'
import { api } from './api.js'
import { btn, esc, byId, tabs, options, check, checked, materialGenreLabel, skillLabel, statusLabel, fmtPct,
  deckLabel, formChips, subtypeLabel, evidenceSourceLabel, timelineKindLabel, fmtDateTime,
  toast, spacePills, pills, spaceConfig, spaceCode, resourceThumb } from './dom.js'
import { icon } from './icons.js'
import { playbackDefault } from './views-stages.js'
import { loadLearn } from './views-home.js'
import { advisorActions, advisorPanel } from './advisor.js'
import { atlasView, loadAtlas } from './views-atlas.js'

const learnLink = { label:'去学习 →', action:'goLearnTab' }
const groups = ['active','paused','available']
const cards = lists => [...lists.active,...lists.paused,...lists.available]
const key = w => w.atomId ?? w.workId
const catalog = d => d.catalogLessons?.length ? d.catalogLessons : d.catalogWorks
const isDone = w => ['completed','external_completed'].includes(w.status)
const subjectOf = el => el?.closest('[data-subject-id]')?.dataset.subjectId ?? s.subjectId

export async function loadManage(subTab = s.planSubTab) {
  const ids = subjectIds()
  if (subTab === 'insights' || subTab === 'V09') {
    if (s.insightsMode === 'atlas') return loadAtlas()
    const spaces = await Promise.all(ids.map(async subjectId => {
      const data = await api.analytics(s.analyticsWindow,subjectId)
      const gapIds = new Set(data.decisionCards.gapConceptIds)
      for (const r of data.conceptMatrix.rows) if (r.hasGap) gapIds.add(r.conceptId)
      return { ...data, subjectId, gapIds:[...gapIds] }
    }))
    return { spaces }
  }
  const results = await Promise.all(ids.map(id => api.playlists({ track:s.scheduleTrack },id)))
  const lists = Object.fromEntries(groups.map(group => [group,results.flatMap((result,i) =>
    result[group].map(row => ({ ...row,subjectId:ids[i] })))]))
  return { lists }
}

export function planView() {
  const active = s.planSubTab === 'schedule' ? 'schedule' : s.insightsMode
  const entries = [['schedule','学习计划'],['atlas','知识图鉴'],['diagnostics','跨资料诊断']]
  return `<div class="stack"><nav class="plan-subnav" aria-label="规划与图谱">${entries.map(([id,label]) =>
    `<button data-action="${id === 'schedule' ? 'switchPlanSub' : 'atlasMode'}" data-value="${id}"
      data-focus-id="plan:${id}" ${active === id ? 'aria-current="page"' : ''}>${label}</button>`).join('')}</nav>
    ${active === 'atlas' ? atlasView() : active === 'schedule'
      ? `<header><h1>学习计划</h1><div class="muted">管理在学资料、待学队列与 AI 排课建议</div></header>${scheduleSubView()}`
      : `<header><h1>跨资料诊断</h1><div class="muted">横向对照各套资料目标、掌握证据与薄弱卡点</div></header>${insightsSubView()}`}</div>`
}
export { planView as manageView }

const visibleSpaces = () => s.manage.spaces.filter(sp => s.spaceId !== 'all' ||
  s.insightsSpaceFilter === 'all' || sp.subjectId === s.insightsSpaceFilter)

function conceptHeading(item, label) {
  const type = subtypeLabel(item.subtype)
  return `<div class="row"><strong>${esc(item.displayText)}</strong>${type ? `<span class="tag">${esc(type)}</span>` : ''}</div>
    ${formChips(item.surfaceForms,label)}<div class="muted">${esc(item.meaningBrief)}</div>`
}

export function matrixBlock({ subjectId,conceptMatrix }) {
  const { dims,rows } = conceptMatrix
  const filtered = rows.filter(row => s.insightsStatusFilter === 'all' || Object.values(row.dimStates).includes(s.insightsStatusFilter))
  const marks = { mastered:'✓',unstable:'!',unknown:'·',na:'—' }
  const cell = (st = 'na') => `<td class="dim-cell"><span class="dim-square dim-square--${esc(st)}"
    title="${esc(st === 'na' ? '不适用' : statusLabel(st))}">${esc(marks[st])}</span></td>`
  return `<section class="stack-sm" data-subject-id="${esc(subjectId)}">
    ${s.spaceId === 'all' ? `<div class="row"><span class="tag tag-space">${esc(spaceCode(subjectId))}</span><h3>${esc(spaceConfig(subjectId).label)} · 能力点阵</h3></div>` : ''}
    <div class="matrix-wrap"><table class="matrix-table">
      <thead><tr><th>知识点 / 能力节点</th>${dims.map(d => `<th class="dim-cell">${esc(skillLabel(d))}</th>`).join('')}<th>操作</th></tr></thead>
      <tbody>${filtered.map(row => `<tr class="matrix-row focus-row" tabindex="0" data-action="openNodeDrawer" data-value="${esc(row.conceptId)}">
        <td>${conceptHeading(row)}
          <div class="matrix-meta">关联 ${esc(row.seriesCount)} 套资料 · 最近更新 ${esc(row.lastUpdatedAt?.slice(0,10) ?? '暂无')}</div></td>
        ${dims.map(d => cell(row.dimStates[d])).join('')}
        <td><span class="btn btn-ghost btn-sm">证据与复核 ${icon('arrowRight')}</span></td></tr>`).join('') ||
        `<tr><td class="muted" colspan="${esc(dims.length+2)}">当前筛选下暂无匹配知识点</td></tr>`}</tbody>
    </table></div></section>`
}

function seriesTable(seriesSummary) {
  return `<details class="catalog-tree"><summary>按资料横向进度汇总 ${icon('chevronDown')}</summary>
    <div class="matrix-wrap"><table class="matrix-table"><thead><tr><th>资料</th><th>当前进度</th><th>期间完成</th><th>小测覆盖</th><th>独立正确率</th><th>已完成试卷</th><th>试卷正确率</th><th>薄弱项</th></tr></thead>
    <tbody>${seriesSummary.map(c => `<tr>${[c.title,c.cursorTitle ?? c.cursorWorkId,c.periodCompletions,fmtPct(c.quizCoverage),fmtPct(c.independentAccuracy),c.completedPaperCount,fmtPct(c.paperAccuracy),c.activeGapCount]
      .map(v => `<td>${esc(v ?? '—')}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>`
}

export function insightsSubView() {
  const spaces = visibleSpaces()
  const active = spaces.reduce((n,sp) => n + sp.activeMaterialCount,0)
  const gaps = spaces.reduce((n,sp) => n + sp.gapIds.length,0)
  const scores = spaces.map(sp => sp.independentAccuracy).filter(Number.isFinite)
  const accuracy = scores.length ? scores.reduce((a,b) => a+b,0)/scores.length : null
  const source = spaces.find(sp => sp.insight)
  const i = source?.insight
  const insight = i ? `发现 ${i.gapCandidateCount} 处跨资料能力断层：「${i.displayText}」在《${i.masteredSeriesTitle ?? '资料'}》${skillLabel(i.masteredDim)}已掌握，但在《${i.gapSeriesTitle ?? '资料'}》${skillLabel(i.gapDim)}仍需巩固。` :
    `已汇总 ${spaces.reduce((n,sp) => n+sp.conceptMatrix.rows.length,0)} 个知识点的跨资料证据，持续记录不同能力维度的掌握变化。`
  return `<div class="stack">
    <div class="row-between">${tabs('setAnalyticsWindow',{'7d':'近 7 天','30d':'近 30 天',all:'全部记录'},s.analyticsWindow)}
      ${gaps ? btn('targeted',`针对 ${gaps} 项短板生成专项练`,'','primary btn-sm','spark') : ''}</div>
    ${s.spaceId === 'all' ? spacePills('setInsightsSpaceFilter',subjectIds(),s.insightsSpaceFilter) : ''}
    <div class="kpi-strip">
      <div class="kpi-cell"><span class="muted">在学资料数</span><strong>${esc(active)} 套</strong></div>
      <div class="kpi-cell"><span class="muted">独立作答正确率${scores.length > 1 ? '（空间均值）' : ''}</span><strong>${esc(fmtPct(accuracy))}</strong></div>
      <div class="kpi-cell"><span class="muted">跨资料待巩固知识点</span><strong>${esc(gaps)} 项</strong></div>
    </div>
    <div class="insight-banner" data-subject-id="${esc(source?.subjectId)}">
      <div class="stack-sm"><strong>跨资料能力断层洞察</strong><p>${esc(insight)}</p></div>
      ${i ? `<div class="insight-actions">${btn('openNodeDrawer','查看该节点证据',i.conceptId,'outline btn-sm')}
        ${btn('targeted','针对短板专项练',source.subjectId,'primary btn-sm')}</div>` : ''}</div>
    <div class="stack-sm"><h2>知识点掌握矩阵</h2><p class="muted">汇总正式练习、复习和标记的卡点，按能力维度展示掌握情况。</p></div>
    ${pills('setInsightsStatusFilter',[['all','全部'],['mastered','✓ 已掌握'],['unstable','! 需巩固'],['unknown','· 待验证']],s.insightsStatusFilter,'掌握状态筛选','legend-filter')}
    ${spaces.map(matrixBlock).join('')}
    <div class="meta-line">点击任意知识点行，可查看跨资料证据时间线并进行人工复核确认过关。</div>
    ${seriesTable(spaces.flatMap(sp => sp.seriesSummary))}</div>`
}

function lifecycleBadge(status,priority) {
  if (status === 'paused') return '<span class="tag tag-review">已挂起</span>'
  if (status === 'active') return `<span class="tag tag-space">在学中${priority ? ' · 主线' : ''}</span>`
  return '<span class="tag">未在学</span>'
}

function trackRow(m,idx,group) {
  const { seriesId:id, status, remainingCount:n } = m
  const active = status === 'active', available = status === 'available'
  const choose = available || (group === 'paused' && !n)
  const subtitle = active ? `当前起点：${esc(m.currentLesson?.title ?? m.currentWork?.title ?? '暂无待学项')} · 待学 ${esc(n)} 项`
    : available ? '未加入在学队列 · 点击按需选课加入' : `${group === 'all' ? '已挂起 · ' : ''}已排待学 ${esc(n)} 项`
  return `<div class="track-row focus-row${active && m.nextPriority ? ' track-row--priority' : ''}${id === s.pulseSeriesId ? ' is-flash' : ''}" tabindex="0" data-subject-id="${esc(m.subjectId)}">
    <div class="row track-copy">${group === 'active' ? `<span class="track-seq">${idx+1}</span>` : ''}
      ${s.spaceId === 'all' ? `<span class="tag tag-space track-space-tag">${esc(spaceCode(m.subjectId))}</span>` : ''}
      <div class="track-material">${resourceThumb(m)}<div><div class="row"><strong>${esc(m.title)}</strong>
        <span class="tag">${esc(materialGenreLabel(m.genre))}</span>
        ${group !== 'active' ? lifecycleBadge(status,m.nextPriority) : m.nextPriority ? '<span class="tag tag-space">当前优先</span>' : ''}</div>
        <div class="muted">${subtitle}</div>
      </div></div></div>
    <div class="row">${btn('openQueueEditor',choose ? '选课加入队列' : '编排课节',id,choose ? 'primary btn-sm' : 'outline btn-sm')}
      ${active ? btn('toggleSeriesPriority',m.nextPriority ? '取消优先' : '置顶优先',id,'ghost btn-sm') : ''}
      ${group === 'active' ? btn('toggleSeriesLifecycle','挂起',id,'ghost btn-sm') : ''}
      ${status === 'paused' && n > 0 ? btn('toggleSeriesLifecycle','恢复在学',id,'ghost btn-sm') : ''}
      ${group === 'active' && m.extensionSuggestion ? btn('extendSeries','顺延追加',id,'outline btn-sm') : ''}</div></div>`
}

export function scheduleSubView() {
  const { lists } = s.manage
  const allCards = cards(lists)
  const group = s.scheduleGroup === 'available' ? 'all' : s.scheduleGroup
  const rows = group === 'all' ? allCards : lists[group]
  const labels = { active:`在学队列 (${lists.active.length})`,paused:`已挂起 (${lists.paused.length})`,all:`全部资料 (${allCards.length})` }
  return `<div class="planner-split"><div class="stack">
    <div class="stack-sm"><p class="muted">排在最前且标为「当前优先」的资料，将自动作为「今日学习」首屏主线</p>
      <div class="row-between${s.pulseScheduleTab === 'active' ? ' pulse-active-tab' : ''}">${tabs('setScheduleGroup',labels,group)}${btn('openOfflineCheckin','登记线下进度','','outline btn-sm','book')}</div></div>
    ${rows.length ? `<div class="track-list">${rows.map((m,i) => trackRow(m,i,group)).join('')}</div>` :
      '<div class="panel panel-pad muted">当前分组下暂无资料。</div>'}
    </div>${advisorPanel()}</div>`
}

const ref = ({ workId,atomId }) => ({ workId,atomId })
const pending = rows => rows.filter(w => !isDone(w))
function prepare(d) {
  const p = d.playlist
  const counts = new Map()
  d.rows = new Map(catalog(d).map((w,i) => {
    const unit = w.unitId?.match(/(?:^|_)u(\d+)$/i)?.[1]
    const n = (counts.get(w.unitId) ?? 0) + 1
    counts.set(w.unitId,n)
    const prefix = unit ? 'U'+unit : w.unitId === 'pu1_prea1' ? 'Pre-A1' : ''
    const badge = prefix ? prefix+' · '+String(n).padStart(2,'0')
      : (d.series.genre === 'authentic_video' ? 'E' : '#')+String(i+1).padStart(2,'0')
    const unitTitle = w.unitId === 'pu1_prea1' ? 'Pre-A1 综合测评' : unit
      ? ['Unit '+unit,w.unitTitle?.replace(/^Unit\s*\d+\s*[·:：-]?\s*/i,'')].filter(Boolean).join(' · ') : w.unitTitle
    return [key(w),{ ...w,unitTitle,badge,prefix:prefix || badge }]
  }))
  d.ids = !p.version && p.status === 'active' ? pending(catalog(d)).map(key) : p.items.map(key)
  d.cursor = p.cursorAtomId ?? p.cursorWorkId ?? d.ids[0]
  d.statusFilter = 'all'
  d.mobilePane = d.ids.length ? 'queue' : 'catalog'
  d.flashId = null
  d.unit = ''
  d.query = ''
  d.dirty = false
  return d
}

function unitsOf(d) {
  const map = new Map()
  for (const row of d.rows.values()) {
    if (row.unitId && !map.has(row.unitId)) map.set(row.unitId, row.unitTitle || row.unitId)
  }
  return [...map]
}

function externalControl(w,id) {
  if (w.status === 'completed') return btn('toggleExternal','✓ 已完成 · 标回未学',id,'soft btn-sm')
  const marked = w.status === 'external_completed'
  return `<button type="button" class="btn btn-sm ext-toggle${marked ? ' is-marked' : ''}" aria-pressed="${marked}" data-action="toggleExternal" data-value="${esc(id)}"
    title="${marked ? '已标记线下已学，点击可取消' : '点击标记为线下已学'}">${marked ? '✓ 线下已学 · 取消' : '○ 线下已学'}</button>`
}

const currentTag = '<span class="tag tag-review">当前起点</span>'
function catalogPaneList(d) {
  const query = d.query.trim().toLowerCase()
  const groups = new Map()
  const positions = new Map(d.ids.map((id,i) => [id,i+1]))
  let i = 0
  for (const [id,w] of d.rows) {
    const start = Math.floor(i++/20)*20
    if (d.unit && d.unit !== w.unitId) continue
    if (d.statusFilter !== 'all' && isDone(w) !== (d.statusFilter === 'done')) continue
    if (query && !`${w.title} ${w.unitTitle ?? ''} ${id}`.toLowerCase().includes(query)) continue
    const group = w.unitId ?? start
    if (!groups.has(group)) groups.set(group,{ title:w.unitTitle || w.unitId || `第 ${start+1}–${Math.min(start+20,d.rows.size)} 项`,rows:[] })
    const pos = positions.get(id)
    groups.get(group).rows.push(`<div class="catalog-item-row" data-item-id="${esc(id)}">
      <div class="queue-title"><span class="catalog-number">${w.badge}</span><strong>${esc(w.title)}</strong><div class="meta-line">
        ${w.atomId ? (w.lessonRole === 'ab_walkthrough' ? 'AB 讲评' : '正文主课') : ''}${id === d.cursor ? currentTag : ''}</div></div>
      <div class="catalog-item-ops">${d.series.genre === 'chapter_book'
        ? btn('openOfflineCheckin','打卡',w.workId,'ghost btn-sm') + btn('launchWork','阅读',w.workId,'ghost btn-sm')
        : btn(w.lessonId ? 'launchLesson' : 'launchWork','打开',w.lessonId ?? w.workId,'ghost btn-sm')}
        ${externalControl(w,id)}
        ${pos ? `<button type="button" class="btn btn-ghost btn-sm in-queue-chip" data-action="locateInQueue" data-value="${esc(id)}" title="点击在左侧待学队列中定位">✓ 队列 #${pos}</button>`
          : btn('addWork','+ 加入队列',id,'soft btn-sm')}</div></div>`)
  }
  return [...groups].map(([group,{ title,rows }]) =>
    `<details class="catalog-group" data-group="${esc(group)}"${query || d.unit || d.statusFilter !== 'all' ? ' open' : ''}>
      <summary class="row-between"><span>${esc(title)} · ${rows.length} 项</span>${icon('chevronDown')}</summary>${rows.join('')}</details>`
  ).join('') || '<p class="muted panel-pad">没有匹配的条目。</p>'
}

function queueView(d) {
  if (!d.ids.length) return '<div class="panel-pad muted">待学队列为空。请在右侧「完整资料目录」中按需点击「+ 加入队列」。</div>'
  return d.ids.map((id,i) => {
    const w = d.rows.get(id), current = id === d.cursor
    return `<div class="queue-row${current ? ' is-current' : ''}${id === d.flashId ? ' is-flash' : ''}" data-queue-id="${esc(id)}">
      <div class="queue-meta"><span class="track-seq">${i+1}</span>
        <div class="queue-title">${w ? `<span class="catalog-number">${w.prefix}</span>` : ''}<strong>${esc(w?.title ?? id)}</strong>
          ${current ? currentTag : ''}${w && isDone(w) ? `<span class="tag tag-mastered">${statusLabel(w.status)}</span>` : ''}</div></div>
      <div class="row queue-ops">
        ${i > 0 ? btn('top','置顶',id,'outline btn-sm') + btn('up','上移',id,'ghost btn-sm') : ''}
        ${i+1 < d.ids.length ? btn('down','下移',id,'ghost btn-sm') : ''}
        ${btn('jump',current ? '当前起点' : '设起点',id,current ? 'primary btn-sm' : 'outline btn-sm')}
        ${btn('removeWork','移出',id,'ghost btn-sm')}</div></div>`
  }).join('')
}

export function queuePatch(d) {
  const { playlist:p, ids,cursor,rows } = d
  const old = p.items.map(key)
  const added = ids.filter(id => !old.includes(id)), removed = old.filter(id => !ids.includes(id))
  const jump = cursor && cursor !== (p.cursorAtomId ?? p.cursorWorkId) ? rows.get(cursor) : null
  const item = id => ref(rows.get(id) ?? p.items.find(i => key(i) === id))
  return { jumpToWorkId:jump?.workId, jumpToAtomId:jump?.atomId,
    ...(d.catalogLessons?.length ? { addItems:added.map(item),removeItems:removed.map(item),reorderItems:ids.map(item) }
      : { addWorkIds:added,removeWorkIds:removed,reorderWorkIds:ids }) }
}

function readPreferences() {
  const prefs = checked('prefs')
  return { autoPlayAudio:prefs.includes('autoPlayAudio'), showChineseGloss:prefs.includes('showChineseGloss'), videoPlaybackMode:byId('playback').value }
}

const progress = d => `已学 ${[...d.rows.values()].filter(isDone).length} / ${d.rows.size}`
const queueTitle = d => `当前待学队列 (${d.ids.length})`
const mobileTitle = d => `待学队列 (${d.ids.length})`
const dirtyLabel = d => d.dirty ? '队列有未保存修改' : `共 ${d.ids.length} 项在队列中 · 已同步`
const unitPaper = d => d.unit ? btn('unitLibrary','本单元试卷',d.unit,'outline btn-sm') : ''
const activateHint = d => d.playlist.status !== 'active' && d.ids.length
  ? `<div class="queue-activate-hint">保存后将把这 ${d.ids.length} 项加入「在学队列」并开始跟踪进度。</div>` : ''

export function editorView(d) {
  if (!d.rows) prepare(d)
  const p = d.playlist.preferences ?? {}
  const units = unitsOf(d)
  return `<div class="split-toolbar row-between">
      <div class="track-material">${resourceThumb(d.series,'track')}<div><strong>${esc(d.series.title)}</strong>
        <div class="row"><span class="tag">${esc(materialGenreLabel(d.series.genre))}</span>${lifecycleBadge(d.playlist.status)}</div></div></div>
      <div class="row">${check('prefs','autoPlayAudio','自动朗读',p.autoPlayAudio)}${check('prefs','showChineseGloss','中文释义',p.showChineseGloss)}
        <select id="playback" aria-label="播放模式">${options([['continuous_manual_stop','连续播放 · 手动停止'],['episode_intensive','单集精学']],p.videoPlaybackMode ?? playbackDefault(d.series))}</select></div>
      <div class="split-mobile-tabs" id="queueMobileTabs">${tabs('queueMobilePane',{ queue:mobileTitle(d),catalog:'完整目录' },d.mobilePane)}</div>
    </div>
    <div class="catalog-queue-split" data-mobile-pane="${esc(d.mobilePane)}">
      <section class="queue-pane" id="queuePane">
        <div class="pane-head stack-sm">
          <div class="row-between"><strong id="queuePaneTitle">${queueTitle(d)}</strong><span class="muted">按序推进 · 点「设起点」调整起始课</span></div>
          <div id="queueActivateHint">${activateHint(d)}</div>
        </div>
        <div class="pane-scroll" id="queue">${queueView(d)}</div>
      </section>
      <section class="catalog-pane" id="catalogPane">
        <div class="pane-head stack-sm">
          <div class="row-between"><strong>完整资料目录</strong><span id="catalogProgress" class="muted">${progress(d)}</span></div>
          <div class="row"><input id="queueSearch" type="search" placeholder="筛选课名 / 书名…" value="${esc(d.query)}" aria-label="筛选课节">
            ${units.length > 1 ? `<select id="queueUnit" aria-label="按单元筛选">${options([['','全部单元'],...units],d.unit)}</select>
              <span id="unitPaper">${unitPaper(d)}</span>` : ''}
            <div id="catalogStatusFilters">${pills('queueStatusFilter',[['all','全部'],['pending','未学'],['done','已学']],d.statusFilter,'学习状态')}</div></div>
        </div>
        <div class="pane-scroll" id="catalogList">${catalogPaneList(d)}</div>
      </section>
    </div>
    <footer class="drawer-foot row-between"><span id="queueDirty" class="muted">${dirtyLabel(d)}</span>
      <div class="row">${btn('closeDrawer','关闭','','ghost')}${btn('saveList','保存待学队列','','primary')}</div></footer>`
}

const polarity = { positive_signal:'正向表现',hesitation_or_hint:'犹豫/卡壳',confirmed_gap:'确认薄弱' }

function timelineCard(e) {
  const data = e.data ?? {}
  const surface = e.surfaceForm ?? data.surfaceText
  const series = e.seriesTitle || (e.seriesId && '关联资料')
  const work = e.workTitle || (e.workId && '原文')
  const details = [series,work,statusLabel(data.status),polarity[data.polarity]]
  if (e.kind === 'exercise_set' && data.totalItems != null) details.push(data.answeredItems+' / '+data.totalItems+' 题',fmtPct(data.accuracy))
  const summary = details.filter(Boolean).join(' · ')
  return `<article class="panel panel-pad stack-sm">
    <small>${esc([fmtDateTime(e.at),timelineKindLabel(e.kind)].filter(Boolean).join(' · '))}</small>
    ${summary ? `<strong>${esc(summary)}</strong>` : ''}
    ${surface ? `<div class="deck-context">词形：${esc(surface)}</div>` : ''}
    <div class="row">${e.workId ? btn('launchWork','打开原文',e.workId) : ''}${btn('nodeTutor','问助教',e.workId)}</div></article>`
}

export function nodeView(node) {
  const pools = { paused_by_human:'家长暂停', graduated:'已过关', review_queue:'待复习' }
  return `<div class="stack" data-subject-id="${esc(node.subjectId)}">
    <div class="stack-sm"><div class="eyebrow">跨资料能力证据</div>${conceptHeading(node,'常见变形')}
      <div>${node.inMemoryDeck ? btn('nodeToggleDeck','已在重点速记本 ✓','','soft','check')
        : btn('nodeToggleDeck','+ 加入'+deckLabel(node.subjectId),'','outline','book')}</div></div>
    <div class="settings-group">${node.dimensions.map(({ skillDimension, teachingObjective:t, masteryEvidence:m, reviewState:r }) =>
      `<div class="settings-item"><div><strong>${esc(skillLabel(skillDimension))} · ${esc(statusLabel(m.status))}</strong>
        <div class="muted">${t.required ? '必学' : '拓展'} ${esc((t.requiredBySeriesTitles ?? t.requiredBySeriesIds).join('、'))} · ${esc(pools[r.pool] ?? r.pool)}</div>
        <div class="meta-line">${esc(m.sources?.map(evidenceSourceLabel).join('、'))}</div></div>
        ${btn('humanPass',r.suppressedByHumanOverride ? '撤销复核过关' : '人工复核确认过关',skillDimension,
          r.suppressedByHumanOverride ? 'soft btn-sm' : 'outline btn-sm','shield')}
      </div>`).join('')}</div>
    <h3>跨资料证据时间线 (${esc(node.timeline.length)})</h3>${node.timeline.map(timelineCard).join('') || '<p class="muted">暂无该知识点的历史记录</p>'}</div>`
}

export function manageActions({ render, openDrawer, closeDrawer, ask }) {
  let draft, node, pulseTimer
  async function reloadData() {
    if (s.mainTab === 'learn') {
      if (s.spaceId === 'all') s.home = await loadLearn()
      else s.subject = await loadLearn()
    } else s.manage = await loadManage()
  }
  async function refresh() {
    await reloadData()
    render()
  }
  async function goSchedule(focus) {
    s.mainTab = 'plan'
    s.planSubTab = 'schedule'
    s.focusAdvisorInput = focus
    s.manage = await loadManage()
    s.scheduleGroup = 'all'
    render()
    if (focus) byId('advisorInput')?.focus()
    s.focusAdvisorInput = false
  }
  async function mutate(id,action,el) {
    const sid = subjectOf(el)
    const rows = s.mainTab === 'learn' ? s.subject.activeMaterials : cards(s.manage.lists)
    const c = rows.find(row => row.seriesId === id && (!row.subjectId || row.subjectId === sid))
    if (c.status === 'available' || (action === 'lifecycle' && !c.remainingCount)) return editList(id,sid)
    const patch = { expectedVersion:c.version }
    try {
      if (action === 'extend') await api.extend(id,patch,sid)
      else {
        patch.status = action === 'lifecycle' ? (c.status === 'active' ? 'paused' : 'active') : c.status
        if (action !== 'lifecycle') patch.nextPriority = action === 'priority' && c.nextPriority ? null : {}
        if (!c.version && c.status === 'active') {
          const data = await api.playlist(id,sid)
          Object.assign(patch,queuePatch(prepare(data)))
        }
        await api.patch(id,patch,sid)
        if (patch.nextPriority) toast('已设为今日学习主线',learnLink)
        if (action === 'lifecycle' && patch.status === 'active') toast('已加入在学队列',learnLink)
      }
    } catch (error) {
      if (error.status !== 409) throw error
      toast('待学队列已更新，请重新确认')
    }
    closeDrawer?.()
    await refresh()
  }
  async function editList(id,sid) {
    draft = prepare(await api.playlist(id,sid))
    openDrawer('queue_editor','资料目录与队列编排 · '+draft.series.title,editorView(draft),true)
  }
  function selectTab(container,value) {
    for (const b of byId(container).querySelectorAll('button')) b.setAttribute('aria-pressed',b.dataset.value === value)
  }
  function queueMobilePane(pane) {
    draft.mobilePane = pane
    byId('queuePane').parentElement.dataset.mobilePane = pane
    selectTab('queueMobileTabs',pane)
  }
  function syncDrawer(focusId,{ scrollToId } = {}) {
    const list = byId('catalogList'), queue = byId('queue'), title = byId('queuePaneTitle')
    const open = new Set([...list.querySelectorAll('details[open]')].map(g => g.dataset.group))
    list.innerHTML = catalogPaneList(draft)
    for (const g of list.querySelectorAll('details')) g.open = open.has(g.dataset.group)
    byId('catalogProgress').textContent = progress(draft)
    queue.innerHTML = queueView(draft)
    if (title.textContent !== queueTitle(draft)) {
      title.textContent = queueTitle(draft)
      title.classList.add('is-pulsing')
      setTimeout(() => title.classList.remove('is-pulsing'),500)
    }
    byId('queueActivateHint').innerHTML = activateHint(draft)
    byId('queueDirty').textContent = dirtyLabel(draft)
    byId('queueMobileTabs').querySelector('[data-value="queue"]').textContent = mobileTitle(draft)
    if (focusId) queue.querySelector(`[data-queue-id="${CSS.escape(focusId)}"] button`)?.focus()
    if (scrollToId) queue.querySelector(`[data-queue-id="${CSS.escape(scrollToId)}"]`)?.scrollIntoView({ behavior:globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',block:'nearest' })
  }
  function changeQueue(id,action) {
    const ids = draft.ids, index = ids.indexOf(id)
    if (action === 'jump') draft.cursor = id
    else if (action === 'top') {
      ids.unshift(...ids.splice(index,1))
      draft.cursor = id
    } else if (action === 'removeWork') {
      ids.splice(index,1)
      if (draft.cursor === id) draft.cursor = ids[0]
    } else ids.splice(index + (action === 'up' ? -1 : 1),0,...ids.splice(index,1))
    draft.dirty = true
    draft.flashId = action === 'removeWork' ? null : id
    syncDrawer(draft.flashId)
  }
  async function toggleExternal(current,id) {
    const row = current.rows.get(id)
    const resetCompleted = row.status === 'completed'
    const completed = !isDone(row)
    await api.external({ workId:row.workId,atomIds:row.atomId ? [row.atomId] : undefined,completed,...(resetCompleted && { resetCompleted }) })
    row.status = completed ? 'external_completed' : 'not_started'
    const { playlist:latest } = await api.playlist(current.series.seriesId,current.playlist.subjectId)
    // The server can advance the saved cursor. Keep the draft starting point intact.
    current.playlist.version = latest.version
    current.playlist.cursorWorkId = latest.cursorWorkId
    current.playlist.cursorAtomId = latest.cursorAtomId
    if (current === draft && byId('queue')) syncDrawer()
    toast(resetCompleted ? '已标回未学，可重新加入队列观看' : completed ? '已标记为线下已学' : '已取消线下已学标记')
    await reloadData()
  }
  async function showNode(id,sid) {
    node = { ...await api.tristate(id,sid),subjectId:sid }
    openDrawer('knowledge_node',node.displayText ?? id,nodeView(node))
  }
  async function targeted(sid) {
    const spaces = visibleSpaces().filter(sp => sp.gapIds.length && (!sid || sp.subjectId === sid))
    if (spaces.length > 1) return openDrawer('practice_space','选择专项练习空间',spaces.map(sp =>
      btn('targeted',spaceConfig(sp.subjectId).label+' · '+sp.gapIds.length+' 项短板',sp.subjectId)).join(''))
    const [sp] = spaces
    try {
      const result = await api.practice({ conceptIds:sp.gapIds },sp.subjectId)
      location.assign('/practice/?'+new URLSearchParams({ bankId:result.bankId }))
    } catch (error) {
      if (error.status !== 404) throw error
      toast('当前薄弱项暂无可用练习题')
    }
  }
  return {
    ...advisorActions(refresh),
    goPlanAvailable:() => goSchedule(false), goPlanAdvisor:() => goSchedule(true),
    switchPlanSub(value) { s.planSubTab = value; return refresh() },
    setScheduleGroup(group) { s.scheduleGroup = group; render() },
    setAnalyticsWindow(value) { s.analyticsWindow = value; return refresh() },
    setInsightsSpaceFilter(value) { s.insightsSpaceFilter = value; render() },
    setInsightsStatusFilter(value) { s.insightsStatusFilter = value; render() },
    targeted, openNodeDrawer:(id,el) => showNode(id,subjectOf(el)),
    async nodeToggleDeck() {
      const target = node
      if (target.inMemoryDeck) {
        await api.deleteDeck(target.canonicalKey,target.subjectId)
        target.inMemoryDeck = false
        toast('已移出重点速记本')
      } else {
        const { item } = await api.addDeck({ surfaceText:target.displayText,conceptId:target.conceptId,
          meaningBrief:target.meaningBrief,source:'graph_add' },target.subjectId)
        target.canonicalKey = item.canonicalKey
        target.inMemoryDeck = true
        toast('已加入'+deckLabel(target.subjectId)+'：'+item.headword)
      }
      if (node === target && s.drawer === 'knowledge_node') {
        openDrawer('knowledge_node',node.displayText,nodeView(node))
        document.querySelector('[data-action="nodeToggleDeck"]')?.focus()
      }
    },
    nodeTutor:workId => ask({ workId:workId || undefined,subjectId:node.subjectId,focusIds:[node.conceptId],excerpt:node.displayText }),
    async humanPass(skillDimension) {
      const { reviewState } = node.dimensions.find(d => d.skillDimension === skillDimension)
      await api.humanPass({ conceptId:node.conceptId, skillDimension, confirmedBy:'parent',
        action:reviewState.suppressedByHumanOverride ? 'revoke' : 'confirm' },node.subjectId)
      await refresh()
      await showNode(node.conceptId,node.subjectId)
    },
    toggleSeriesPriority:(id,el) => mutate(id,'priority',el),
    setMainline:(id,el) => mutate(id,'mainline',el),
    toggleSeriesLifecycle:(id,el) => mutate(id,'lifecycle',el),
    extendSeries:(id,el) => mutate(id,'extend',el),
    openQueueEditor:(id,el) => editList(id,subjectOf(el)),
    openCatalogDrawer:(id,el) => editList(id,subjectOf(el)),
    ...Object.fromEntries(['removeWork','jump','up','down','top'].map(k => [k,id => changeQueue(id,k)])),
    addWork(id) {
      if (draft.ids.includes(id)) return
      draft.ids.push(id)
      draft.cursor ??= id
      draft.dirty = true
      draft.flashId = id
      syncDrawer(null,{ scrollToId:id })
    },
    locateInQueue(id) {
      draft.flashId = id
      queueMobilePane('queue')
      syncDrawer(null,{ scrollToId:id })
    },
    queueMobilePane,
    queueStatusFilter(status) {
      draft.statusFilter = status
      selectTab('catalogStatusFilters',status)
      byId('catalogList').innerHTML = catalogPaneList(draft)
    },
    queueFilter(unit,query) {
      if (unit !== undefined) {
        draft.unit = unit
        byId('unitPaper').innerHTML = unitPaper(draft)
      }
      if (query !== undefined) draft.query = query
      byId('catalogList').innerHTML = catalogPaneList(draft)
    },
    async saveList() {
      const current = draft
      if (current.pendingToggle) await current.pendingToggle
      if (current !== draft || !byId('queue')) return
      const { playlist:p, series } = draft
      if (p.status === 'available' && !draft.ids.length) return toast('请先在右侧目录挑选至少 1 项加入队列')
      const nextStatus = draft.ids.length ? 'active' : p.status
      try {
        await api.patch(series.seriesId,{ expectedVersion:p.version, status:nextStatus,
          ...queuePatch(draft),preferences:readPreferences() },p.subjectId)
        s.pulseScheduleTab = nextStatus === 'active' ? 'active' : null
        s.pulseSeriesId = series.seriesId
        clearTimeout(pulseTimer)
        pulseTimer = setTimeout(() => { s.pulseScheduleTab = s.pulseSeriesId = null },1600)
        toast('待学队列已保存',nextStatus === 'active' ? learnLink : null)
      } catch (error) {
        if (error.status !== 409) throw error
        await editList(series.seriesId,p.subjectId)
        return toast('版本冲突，已加载最新待学队列，请重新确认')
      }
      closeDrawer?.()
      return refresh()
    },
    unitLibrary(unitId) {
      location.hash = 'assess?'+new URLSearchParams({ space:draft.playlist.subjectId,seriesId:draft.series.seriesId,unitId })
    },
    toggleExternal(id) {
      const current = draft
      return current.pendingToggle = toggleExternal(current,id).finally(() => { current.pendingToggle = null })
    }
  }
}
