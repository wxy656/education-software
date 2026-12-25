import { state as s, subjectIds } from './state.js'
import { api } from './api.js'
import { btn, esc, fmtPct, isArchivedCompleted, pills, realProgressRatio, resourceThumb, spaceConfig, tabs, toast } from './dom.js'
import { icon } from './icons.js'
import { openAdvisorDrawer } from './advisor.js'

let searchTimer
let searchSeq = 0
let highlightTimer

export function catalogSubjectId() {
  if (s.spaceId !== 'all') return s.spaceId
  const ids = subjectIds()
  if (s.catalogSubjectId && ids.includes(s.catalogSubjectId)) return s.catalogSubjectId
  return ids[0] ?? s.subjectId
}

export function resetCatalogState() {
  clearTimeout(searchTimer)
  clearTimeout(highlightTimer)
  Object.assign(s, {
    catalogSubjectId: '',
    catalogStage: '',
    catalogSourceFilter: 'all',
    catalogQuery: '',
    catalogSearchHits: null,
    catalogTrackFilters: { reading: 'all', audiovisual: 'all' },
    catalogExpandedFamilies: {},
    catalogExpandedRefs: {},
    catalogHighlightId: null,
    catalogData: null,
  })
}

export async function loadCatalog(sidOverride) {
  const sid = sidOverride ?? catalogSubjectId()
  s.catalogSubjectId = sid
  const data = await api.stageCatalog({
    stageGroup: s.catalogStage || undefined,
    applyModalityShift: s.catalogApplyShift,
    localOnly: s.catalogSourceFilter === 'local',
    includeNext: s.catalogIncludeNext,
  }, sid)
  s.catalogData = data
  if (data?.supported && data.activeStageGroup) s.catalogStage = data.activeStageGroup
  return data
}

function pickZhAlias(aliases = []) {
  return aliases.find(a => /[\u4e00-\u9fff]/.test(a) && a.length <= 14)
    ?? aliases.find(a => /[\u4e00-\u9fff]/.test(a))
    ?? ''
}

function bandStartBadge(summary) {
  if (summary?.bandPosition !== 'low' || !summary?.bandLevels?.length || summary.bandLevels.length <= 1) return ''
  const first = summary.bandLevels[0]
  const last = summary.bandLevels[summary.bandLevels.length - 1]
  return `<span class="tag tag-subtle">${esc(`${first}–${last} 起步级`)}</span>`
}

function rangeText(item) {
  const obj = item.objectiveRangeLabel
  const aligned = item.alignedRangeLabel
  if (item.modalityShift && obj && aligned && obj !== aligned) {
    return `原 ${obj} → 折合 ${aligned}`
  }
  return aligned || obj || ''
}

function modalityLabel(modality, shift) {
  if (modality === 'audiovisual') return shift > 0 ? `视听动画（高半档 -${shift}L）` : '视听动画（客观平齐）'
  if (modality === 'audio_only') return shift > 0 ? `纯音频（偏移 -${shift}L）` : '纯音频'
  if (modality === 'reading') return '裸眼阅读'
  return '体系主课'
}

function progressHtml(ratio, done = false) {
  const pct = fmtPct(ratio)
  return `<div class="catalog-progress">
    <div class="progress-bar${done ? ' progress-bar--done' : ''}"><i style="width:${esc(pct)}"></i></div>
    <span class="catalog-progress-pct">${esc(pct)}</span>
  </div>`
}

function singleToggleButton(m) {
  if (isArchivedCompleted(m)) return btn('openReopenEditor', '再刷一轮', m.seriesId, 'outline btn-sm')
  if (m.status === 'active') {
    return `<button type="button" class="btn btn-soft btn-sm catalog-btn-joined" data-action="confirmQueueToggle"
      data-value="${esc(m.seriesId)}" data-focus-id="confirmQueueToggle:${esc(m.seriesId)}" title="点击移出在学队列">✓ 已加入</button>`
  }
  return btn('confirmQueueToggle', '+ 加入队列', m.seriesId, 'primary btn-sm')
}

function positioningTag(group, summary) {
  const band = bandStartBadge(summary)
  if (band) return band
  if (group.crossStageLabels?.length) return `<span class="tag tag-subtle">跨 ${esc(group.crossStageLabels.join('–'))}</span>`
  return ''
}

function renderLocalSeriesCard(group, subjectId, { isNext = false } = {}) {
  const m = group.series
  const summary = group.alignmentSummary ?? m.referenceAlignmentSummary
  const archived = isArchivedCompleted(m)
  const inQueue = m.status === 'active' && !archived
  const ratio = realProgressRatio(m)
  const flash = s.catalogHighlightId === m.seriesId ? ' is-flash' : ''
  const stateCls = inQueue ? ' catalog-card--in-queue' : archived ? ' catalog-card--completed' : ''
  const ribbon = inQueue
    ? '<span class="catalog-ribbon catalog-ribbon--active" aria-label="已在学习队列">✓</span>'
    : archived
      ? '<span class="catalog-ribbon catalog-ribbon--completed" aria-label="已学完">✓ 已学完</span>'
      : ''
  const microTag = positioningTag(group, summary)
  const badgesHtml = [microTag, isNext ? '<span class="tag tag-next">下一档衔接</span>' : ''].filter(Boolean).join('')
  return `<article class="catalog-card${stateCls}${flash}" data-series-id="${esc(m.seriesId)}" data-subject-id="${esc(subjectId)}">
    ${ribbon}
    <button type="button" class="catalog-card-cover-btn" data-action="openSeriesIntro" data-value="${esc(m.seriesId)}" aria-label="${esc(m.title)} · 资料简介">
      <div class="catalog-card-cover">${resourceThumb(m, 'catalog')}</div>
    </button>
    <div class="catalog-card-body">
      <button type="button" class="catalog-card-title-btn" data-action="openSeriesIntro" data-value="${esc(m.seriesId)}">
        <strong class="catalog-card-title">${esc(m.title)}</strong>
      </button>
      ${progressHtml(ratio, archived)}
      ${badgesHtml ? `<div class="catalog-card-badges">${badgesHtml}</div>` : ''}
      <div class="catalog-card-actions">${singleToggleButton(m)}</div>
    </div>
  </article>`
}

function renderFamilyPanel(group, subjectId) {
  return `<div class="catalog-family-panel" data-family-panel="${esc(group.familyKey)}" data-subject-id="${esc(subjectId)}">
    <div class="row-between catalog-family-head">
      <strong>${esc(group.title)} · 分季选课（共 ${esc(group.totalCount)} 季）</strong>
      ${btn('catalogToggleFamily', '收起分季 ▴', group.familyKey, 'ghost btn-sm')}
    </div>
    <div class="catalog-season-list">${group.seasons.map(season => {
      const flash = s.catalogHighlightId === season.seriesId ? ' is-flash' : ''
      const archived = isArchivedCompleted(season)
      return `<div class="catalog-season-row${flash}" data-series-id="${esc(season.seriesId)}" data-subject-id="${esc(subjectId)}">
        <div class="catalog-season-info">
          <button type="button" class="series-title-trigger" data-action="openSeriesIntro" data-value="${esc(season.seriesId)}">
            <strong>${esc(season.title)}</strong>
          </button>
          ${progressHtml(realProgressRatio(season), archived)}
        </div>
        <div class="row">${singleToggleButton(season)}</div>
      </div>`
    }).join('')}</div>
  </div>`
}

function familyProgressRatio(group) {
  if (typeof group.catalogProgressRatio === 'number') return group.catalogProgressRatio
  if (group.catalogTotalCount > 0) return (group.catalogCompletedCount ?? 0) / group.catalogTotalCount
  const seasons = group.seasons ?? []
  return seasons.length ? seasons.reduce((sum, x) => sum + realProgressRatio(x), 0) / seasons.length : 0
}

function renderLocalGroup(group, subjectId, opts = {}) {
  if (group.kind !== 'family') return renderLocalSeriesCard(group, subjectId, opts)
  const expanded = !!s.catalogExpandedFamilies[group.familyKey]
  const flash = s.catalogHighlightId === group.familyKey || group.seasons.some(x => x.seriesId === s.catalogHighlightId) ? ' is-flash' : ''
  const totalCount = group.totalCount ?? group.seasons?.length ?? 0
  const activeCount = group.activeCount ?? group.seasons?.filter(x => x.status === 'active' && !isArchivedCompleted(x)).length ?? 0
  const allCompleted = Boolean(group.isAllCompleted ?? (totalCount > 0 && group.seasons.every(isArchivedCompleted)))
  const ribbon = allCompleted
    ? '<span class="catalog-ribbon catalog-ribbon--completed" aria-label="已学完">✓ 已学完</span>'
    : activeCount > 0 && activeCount < totalCount
      ? `<span class="catalog-ribbon catalog-ribbon--active" aria-label="${esc(`已有 ${activeCount}/${totalCount} 季在学习队列`)}">${esc(`${activeCount}/${totalCount}`)}</span>`
      : activeCount >= totalCount && totalCount > 0
        ? '<span class="catalog-ribbon catalog-ribbon--active" aria-label="已在学习队列">✓</span>'
        : ''
  const stateCls = allCompleted ? ' catalog-card--completed' : activeCount > 0 ? ' catalog-card--in-queue' : ''
  const microTag = positioningTag(group, group.alignmentSummary) || `<span class="tag tag-subtle">共 ${esc(totalCount)} 季</span>`
  const badgesHtml = [microTag, opts.isNext ? '<span class="tag tag-next">下一档衔接</span>' : ''].filter(Boolean).join('')
  return `<article class="catalog-card catalog-card--family${stateCls}${expanded ? ' is-expanded' : ''}${flash}" data-family-key="${esc(group.familyKey)}" data-subject-id="${esc(subjectId)}">
    ${ribbon}
    <button type="button" class="catalog-card-cover-btn" data-action="catalogToggleFamily" data-value="${esc(group.familyKey)}" aria-expanded="${expanded}" aria-label="${esc(group.title)} · 展开分季">
      <div class="catalog-card-cover">${resourceThumb(group.primarySeries, 'catalog')}</div>
    </button>
    <div class="catalog-card-body">
      <button type="button" class="catalog-card-title-btn" data-action="catalogToggleFamily" data-value="${esc(group.familyKey)}">
        <strong class="catalog-card-title">${esc(group.title)}</strong>
      </button>
      ${progressHtml(familyProgressRatio(group), allCompleted)}
      ${badgesHtml ? `<div class="catalog-card-badges">${badgesHtml}</div>` : ''}
      <div class="catalog-card-actions">
        <button type="button" class="btn btn-sm ${expanded ? 'btn-soft' : 'btn-outline'}"
          data-action="catalogToggleFamily" data-value="${esc(group.familyKey)}"
          data-focus-id="catalogToggleFamily:${esc(group.familyKey)}" aria-expanded="${expanded}">
          ${expanded ? '收起分季 ▴' : '展开分季 ▾'}
        </button>
      </div>
    </div>
  </article>${expanded ? renderFamilyPanel(group, subjectId) : ''}`
}

function refTargetValue(trackId, nodeId, extra = {}) {
  return JSON.stringify({ trackId, nodeId, ...extra })
}

function renderSubUnitPill(u, trackId, nodeId) {
  if (u.status === 'local' && u.localSeriesId) {
    return `<button type="button" class="sub-pill sub-pill--local" data-action="catalogLocateLocal"
      data-value="${esc(u.localSeriesId)}" title="点击定位上方本地卡片">✓ ${esc(u.label)} 已入库</button>`
  }
  const target = refTargetValue(trackId, nodeId, {
    ...(u.actionTarget?.targetLevel && { targetLevel: u.actionTarget.targetLevel }),
    ...(u.workId && { workId: u.workId }),
  })
  return `<button type="button" class="sub-pill sub-pill--missing" data-action="catalogOpenRefDetail"
    data-value="${esc(target)}" title="查看 ${esc(u.label)} 选材参考详情">${esc(u.label)}</button>`
}

function refVisualIcon(item, trackId) {
  if (item.modality === 'audio_only') return icon('volume')
  if (trackId === 'audiovisual') return icon('play')
  if (trackId === 'reading') return icon('book')
  return icon('layers')
}

function renderRefCard(item, trackId, { isNext = false } = {}) {
  const flash = s.catalogHighlightId === item.nodeId ? ' is-flash' : ''
  const zh = pickZhAlias(item.aliases)
  const showZh = zh && !item.title.includes(zh)
  const range = rangeText(item)
  const detailVal = refTargetValue(trackId, item.nodeId)
  const subUnits = item.subUnits ?? []
  const visibleUnits = subUnits.slice(0, 3)
  const moreCount = Math.max(0, subUnits.length - visibleUnits.length)
  const tagsHtml = [
    item.roleTag ? `<span class="tag tag-space">${esc(item.roleTag)}</span>` : '',
    item.modality === 'audio_only' ? '<span class="tag tag-review">纯音频</span>' : '',
    isNext ? '<span class="tag tag-next">下一档衔接</span>' : '',
    item.localCoverage ? `<span class="tag tag-subtle">已入库 ${esc(item.localCoverage.matched)}/${esc(item.localCoverage.total)}</span>` : '',
    item.crossStageLabels?.length ? `<span class="tag tag-subtle">跨 ${esc(item.crossStageLabels.join('–'))}</span>` : '',
  ].filter(Boolean).join('')

  return `<article class="catalog-ref-card${flash}" data-ref-node-id="${esc(item.nodeId)}">
    <button type="button" class="catalog-ref-visual" data-action="catalogOpenRefDetail" data-value="${esc(detailVal)}" aria-label="${esc(item.title)} · 未入库参考详情">
      <span class="catalog-ref-unstocked">未入库</span>
      <span class="catalog-ref-icon">${refVisualIcon(item, trackId)}</span>
      ${range ? `<span class="catalog-ref-scale">${esc(range)}</span>` : ''}
    </button>
    <div class="catalog-ref-body">
      <button type="button" class="catalog-ref-title" data-action="catalogOpenRefDetail" data-value="${esc(detailVal)}">
        <strong>${esc(item.title)}</strong>${showZh ? `<span class="muted"> · ${esc(zh)}</span>` : ''}
      </button>
      ${tagsHtml ? `<div class="catalog-card-badges">${tagsHtml}</div>` : ''}
      ${subUnits.length ? `<div class="sub-pill-row">
        ${visibleUnits.map(u => renderSubUnitPill(u, trackId, item.nodeId)).join('')}
        ${moreCount ? `<button type="button" class="sub-pill sub-pill--more" data-action="catalogOpenRefDetail" data-value="${esc(detailVal)}">+${esc(moreCount)}</button>` : ''}
      </div>` : `<div class="catalog-ref-foot">
        <button type="button" class="btn btn-ghost btn-sm" data-action="catalogOpenRefDetail" data-value="${esc(detailVal)}">查看详情 ▸</button>
      </div>`}
    </div>
  </article>`
}

function renderSubFilterPills(track, activeFilter) {
  if (!track.filterOptions?.length || track.trackId === 'main_course') return ''
  return `<div class="space-filter catalog-subfilters" role="group" aria-label="${esc(track.label)}分类筛选">
    ${[['all', '全部'], ...track.filterOptions.map(o => [o.id, o.label])].map(([id, label]) =>
      `<button type="button" class="btn btn-sm btn-outline" data-action="catalogTrackFilter"
        data-value="${esc(track.trackId + '|' + id)}" aria-pressed="${activeFilter === id}">${esc(label)}</button>`).join('')}
  </div>`
}

function renderTrack(track, index, data) {
  const isAll = data.activeStageGroup === 'all'
  const sourceFilter = isAll ? 'local' : s.catalogSourceFilter
  const localGroups = track.localGroups ?? []
  const allRefs = track.referenceItems ?? []
  const expanded = !!s.catalogExpandedRefs[track.trackId]
  const activeFilter = s.catalogTrackFilters?.[track.trackId] ?? 'all'
  const filterMatch = item => activeFilter === 'all' || item.filterGroup === activeFilter
  const filteredRefs = allRefs.filter(filterMatch)

  const featuredCount = localGroups.length > 0 ? 3 : 4
  const showLocals = sourceFilter !== 'missing'
  const showRefs = !isAll && sourceFilter !== 'local'
  const showSubFilters = showRefs && (sourceFilter === 'missing' || expanded)
  const visibleLocals = showLocals ? localGroups : []
  const visibleRefs = !showRefs ? []
    : (sourceFilter === 'missing' || expanded) ? filteredRefs
      : allRefs.slice(0, featuredCount)

  const nextLocals = (!isAll && s.catalogIncludeNext && showLocals) ? (track.nextStageLocalGroups ?? []) : []
  const nextAllRefs = (!isAll && s.catalogIncludeNext && showRefs) ? (track.nextStageReferenceItems ?? []) : []
  const nextFeaturedCount = nextLocals.length > 0 ? 3 : 4
  const nextRefs = !nextAllRefs.length ? []
    : (sourceFilter === 'missing' || expanded) ? nextAllRefs.filter(filterMatch)
      : nextAllRefs.slice(0, nextFeaturedCount)

  const remainingRefs = Math.max(0, allRefs.length - featuredCount)
    + (nextAllRefs.length ? Math.max(0, nextAllRefs.length - nextFeaturedCount) : 0)
  const showExpandBtn = showRefs && sourceFilter === 'all' && remainingRefs > 0

  const audioNote = track.trackId === 'audiovisual' && !isAll
    ? (s.catalogApplyShift ? ' · 视听高半档 (-100L)' : ' · 客观蓝思平齐 (0L)') : ''
  const headerMeta = isAll
    ? `本地 ${localGroups.length} 套`
    : `本地 ${localGroups.length} 套${allRefs.length ? ` · 图谱参考 ${allRefs.length} 套` : ''}${audioNote}`

  const mainCards = [
    ...visibleLocals.map(g => renderLocalGroup(g, data.subjectId)),
    ...visibleRefs.map(item => renderRefCard(item, track.trackId)),
  ].join('')

  const emptyMsg = sourceFilter === 'missing'
    ? '当前筛选下暂无未入库图谱参考。'
    : isAll
      ? `暂无已定级的${track.label}未学完资料`
      : `本地暂未入库本档${track.label}${!s.catalogIncludeNext ? '，可开启「含下一档衔接」查看' : ''}`

  return `<section class="catalog-track stack-sm" data-track-id="${esc(track.trackId)}" data-subject-id="${esc(data.subjectId)}">
    <div class="row-between"><h3>轨道 ${index + 1} · ${esc(track.label)}</h3><span class="muted">${esc(headerMeta)}</span></div>
    ${showSubFilters ? renderSubFilterPills(track, activeFilter) : ''}
    ${mainCards ? `<div class="catalog-grid">${mainCards}</div>`
      : (!(nextLocals.length || nextRefs.length) ? `<div class="catalog-empty-local muted">${esc(emptyMsg)}</div>` : '')}
    ${showExpandBtn ? `<button type="button" class="catalog-ref-toggle" data-action="catalogToggleRefs" data-value="${esc(track.trackId)}"
      data-focus-id="catalogToggleRefs:${esc(track.trackId)}" aria-expanded="${expanded}">
      ${expanded ? '收起本轨其余图谱参考 ▴' : `展开本轨其余 ${esc(remainingRefs)} 套图谱参考 ▾`}
    </button>` : ''}
    ${(nextLocals.length || nextRefs.length) ? `
      <div class="catalog-next-divider"><span>下一档衔接（${esc(data.nextStageLabel ?? '')}）</span></div>
      <div class="catalog-grid">
        ${nextLocals.map(g => renderLocalGroup(g, data.subjectId, { isNext: true })).join('')}
        ${nextRefs.map(item => renderRefCard(item, track.trackId, { isNext: true })).join('')}
      </div>` : ''}
  </section>`
}

export function searchHitsHtml() {
  const res = s.catalogSearchHits
  if (!res || !s.catalogQuery.trim()) return ''
  const stageMap = new Map((s.catalogData?.stageGroups ?? []).map(sg => [sg.id, sg.label]))
  if (!res.results?.length) return '<div class="catalog-search-empty muted">未找到匹配的图谱资料或作品</div>'
  return res.results.map((hit, i) => {
    const zh = pickZhAlias(hit.aliases)
    const label = [hit.title, hit.targetLevel].filter(Boolean).join(' · ')
    const sub = zh && !hit.title.includes(zh) ? ` (${zh})` : ''
    const stageLabel = stageMap.get(hit.primaryStageGroup) ?? hit.primaryStageGroup
    const range = rangeText(hit)
    const hasLocal = (hit.localSeriesIds?.length ?? 0) > 0
    return `<button type="button" class="catalog-search-hit" data-action="catalogSearchHit" data-value="${i}">
      <span class="catalog-search-hit-main"><strong>${esc(label)}</strong><span class="muted">${esc(sub)}</span></span>
      <span class="row">
        <span class="tag tag-subtle">${esc(stageLabel)}</span>
        ${range ? `<span class="muted">${esc(range)}</span>` : ''}
        ${hasLocal ? '<span class="tag tag-mastered">本地已有</span>' : ''}
      </span>
    </button>`
  }).join('')
}

function renderFlatLocalGrid(rows, subjectId) {
  if (!rows.length) return '<div class="panel panel-pad muted">当前空间下暂无资料。</div>'
  return `<div class="catalog-grid">${rows.map(m => renderLocalSeriesCard(
    { kind: 'series', series: m, crossStageLabels: [] },
    m.subjectId ?? subjectId,
  )).join('')}</div>`
}

export function catalogView(fallbackCards = []) {
  const activeSid = catalogSubjectId()
  const subjectBar = s.spaceId === 'all' && subjectIds().length > 1
    ? pills('catalogSelectSubject', subjectIds().map(id => [id, spaceConfig(id).label]), activeSid, '学科切换', 'catalog-subject-pills')
    : ''
  const data = s.catalogData
  if (!data || !data.supported) {
    const rows = data?.unmappedLocal ?? (s.spaceId === 'all' ? fallbackCards.filter(m => m.subjectId === activeSid) : fallbackCards)
    return `<div class="stack catalog-fallback" data-subject-id="${esc(activeSid)}">
      ${subjectBar}
      ${renderFlatLocalGrid(rows, activeSid)}
    </div>`
  }

  const isAll = data.activeStageGroup === 'all'
  return `<div class="stack catalog-workbench" data-subject-id="${esc(data.subjectId)}">
    ${subjectBar}
    <div class="catalog-stage-bar" role="group" aria-label="阶段筛选">
      <button type="button" class="catalog-stage-pill" data-action="catalogStage" data-value="all"
        data-focus-id="catalogStage:all" aria-pressed="${isAll}">
        <span>全部</span>
      </button>
      ${data.stageGroups.map(sg => `<button type="button" class="catalog-stage-pill${sg.isCurrentFocus ? ' is-focus' : ''}"
        data-action="catalogStage" data-value="${esc(sg.id)}" data-focus-id="catalogStage:${esc(sg.id)}"
        aria-pressed="${data.activeStageGroup === sg.id}" title="${esc(sg.subLabel)}">
        <span>${esc(sg.label)}</span>
        ${sg.isCurrentFocus ? '<span class="catalog-focus-dot">当前</span>' : ''}
        ${sg.localCount > 0 ? `<span class="catalog-stage-count">${esc(sg.localCount)}</span>` : ''}
      </button>`).join('')}
    </div>

    <div class="catalog-toolbar">
      <div class="catalog-search-wrap">
        <input type="search" id="catalogSearch" placeholder="搜书名 / 片名 / 级别查坐标，如 西游、树屋、RAZ K…"
          value="${esc(s.catalogQuery)}" aria-label="搜书名、片名或级别查坐标" autocomplete="off">
        <div id="catalogSearchDropdown" class="catalog-search-dropdown" aria-live="polite">${searchHitsHtml()}</div>
      </div>
      ${!isAll ? `<div class="catalog-toggles" role="group" aria-label="选课视图选项">
        ${tabs('catalogSourceFilter', { all: '全部', local: '仅看本地', missing: '仅看未入库' }, s.catalogSourceFilter)}
        <button type="button" class="catalog-toggle" data-action="catalogToggle" data-value="applyShift" aria-pressed="${s.catalogApplyShift}">
          ${s.catalogApplyShift ? '✓ ' : '○ '}动画按高半档对齐
        </button>
        <button type="button" class="catalog-toggle" data-action="catalogToggle" data-value="includeNext" aria-pressed="${s.catalogIncludeNext}">
          ${s.catalogIncludeNext ? '✓ ' : '○ '}含下一档衔接
        </button>
      </div>` : ''}
      <div class="catalog-toolbar-right">
        ${btn('catalogAskAdvisor', '✦ 帮我选课', '', 'soft btn-sm')}
      </div>
    </div>

    <div class="stack catalog-tracks">
      ${data.tracks.map((track, idx) => renderTrack(track, idx, data)).join('')}
    </div>

    ${data.unmappedLocal?.length ? `<details class="catalog-tree catalog-unmapped">
      <summary class="row-between"><span>未定级 / 自定义本地资料 (${esc(data.unmappedLocal.length)})</span>${icon('chevronDown')}</summary>
      <div class="panel-pad">${renderFlatLocalGrid(data.unmappedLocal, data.subjectId)}</div>
    </details>` : ''}
  </div>`
}

export function referenceDetailView({ item, track, data, targetLevel, workId }) {
  const targetSub = (item.subUnits ?? []).find(u =>
    (workId && u.workId === workId) || (targetLevel && u.actionTarget?.targetLevel === targetLevel))
  const zh = pickZhAlias(item.aliases)
  const stagePill = (data?.stageGroups ?? []).find(sg => sg.id === data.activeStageGroup)
  const stageLabel = stagePill?.label ?? data?.activeStageGroup ?? ''
  const sameStageLocal = (data?.tracks ?? []).flatMap(t =>
    (t.localGroups ?? []).map(g => ({
      trackLabel: t.label,
      title: g.kind === 'family' ? `${g.title}（${g.totalCount} 季）` : g.series.title,
      seriesId: g.kind === 'family' ? g.primarySeries.seriesId : g.series.seriesId,
      status: g.kind === 'family' ? (g.activeCount ? 'active' : g.primarySeries.status) : g.series.status,
      archived: g.kind === 'family' ? Boolean(g.isAllCompleted) : isArchivedCompleted(g.series),
    })))
  const focusNodeId = targetSub?.actionTarget?.nodeId ?? item.nodeId
  const focusTargetLevel = targetSub?.actionTarget?.targetLevel ?? targetLevel
  const focusTitle = targetSub
    ? (targetSub.kind === 'work' ? targetSub.label : `${item.series || item.title} ${targetSub.label}`)
    : item.title
  const advisorPayload = JSON.stringify({
    nodeId: focusNodeId,
    targetLevel: focusTargetLevel,
    title: focusTitle,
    stageGroupId: data?.activeStageGroup !== 'all' ? data?.activeStageGroup : undefined,
    stageLabel,
  })

  return `<div class="stack ref-detail">
    <div class="row">
      <span class="tag tag-review">尚未入库 · 仅作选材参考</span>
      ${track?.label ? `<span class="tag tag-space">${esc(track.label)}</span>` : ''}
      <span class="tag">${esc(modalityLabel(item.modality, item.modalityShift))}</span>
      ${item.roleTag ? `<span class="tag tag-subtle">${esc(item.roleTag)}</span>` : ''}
    </div>
    <div class="stack-sm">
      <h3>${esc(item.title)}${zh && !item.title.includes(zh) ? ` · ${esc(zh)}` : ''}</h3>
      ${targetSub ? `<div class="ref-target-highlight">当前查看${targetSub.kind === 'work' ? '子作品' : '单级'}：<strong>${esc(targetSub.label)}</strong></div>` : ''}
    </div>

    <section class="panel panel-pad stack-sm">
      <div class="row-between"><span class="muted">客观难度坐标</span><strong>${esc(item.objectiveRangeLabel || '—')}</strong></div>
      <div class="row-between"><span class="muted">当前视图对齐坐标</span><strong>${esc(item.alignedRangeLabel || item.objectiveRangeLabel || '—')}</strong></div>
      ${item.modalityShift ? `<div class="meta-line">已应用模态偏移 -${esc(item.modalityShift)}L（视听/音频相对裸眼阅读的等价折算）</div>` : ''}
      ${item.metricSource === 'estimated_media' ? '<div class="meta-line">注：商业视听/动画作品难度带为估算区间，仅供选材对照，并非官方蓝思评级。</div>' : ''}
    </section>

    ${item.subUnits?.length ? `<section class="stack-sm">
      <div class="row-between"><strong>系列单级 / 子作品清单</strong>
        <span class="muted">已入库 ${esc(item.localCoverage?.matched ?? 0)} / ${esc(item.localCoverage?.total ?? item.subUnits.length)}</span></div>
      <div class="ref-subunit-list">${item.subUnits.map(u => {
        const isCurrent = targetSub && u.key === targetSub.key
        const uPayload = JSON.stringify({
          nodeId: u.actionTarget?.nodeId ?? item.nodeId,
          targetLevel: u.actionTarget?.targetLevel,
          title: u.kind === 'work' ? u.label : `${item.series || item.title} ${u.label}`,
          stageGroupId: data?.activeStageGroup !== 'all' ? data?.activeStageGroup : undefined,
          stageLabel,
        })
        return `<div class="ref-subunit-row${isCurrent ? ' is-current' : ''}">
          <div class="row"><strong>${esc(u.label)}</strong>
            ${u.status === 'local' ? '<span class="tag tag-mastered">✓ 已入库</span>' : '<span class="tag">未入库</span>'}</div>
          <div class="row">${u.status === 'local' && u.localSeriesId
            ? btn('catalogLocateLocal', '定位本地卡片', u.localSeriesId, 'outline btn-sm')
            : btn('catalogAskRefAdvisor', '问 AI 这一项', uPayload, 'ghost btn-sm')}</div>
        </div>`
      }).join('')}</div>
    </section>` : ''}

    ${sameStageLocal.length ? (() => {
      const localPreview = sameStageLocal.slice(0, 3).map(l => l.title).join('、')
        + (sameStageLocal.length > 3 ? '等' : '')
      return `<details class="ref-local-collapse">
      <summary class="ref-local-summary">
        <span class="ref-local-caret" aria-hidden="true">▸</span>
        <span>对照：本阶段本地已有 ${esc(sameStageLocal.length)} 套配套${localPreview ? `（${esc(localPreview)}）` : ''}</span>
      </summary>
      <div class="ref-local-pills">${sameStageLocal.map(l =>
        `<span class="ref-local-pill"><span class="muted">${esc(l.trackLabel)}</span> · ${esc(l.title)}${l.archived ? ' <em>已学完</em>' : l.status === 'active' ? ' <em>在学</em>' : ''}</span>`).join('')}</div>
    </details>`
    })() : `<div class="ref-local-empty muted">对照：本阶段${stageLabel ? `（${esc(stageLabel)}）` : ''}暂未入库本地配套材料。</div>`}

    <section class="ref-future-slot row-between">
      <span class="muted">后续将支持直接按单级/单部补充本地素材</span>
      <button type="button" class="btn btn-outline btn-sm" disabled>单级下载 / 上传导入（即将支持）</button>
    </section>

    <footer class="drawer-foot row-between">
      ${btn('closeDrawer', '关闭', '', 'ghost')}
      ${btn('catalogAskRefAdvisor', '✦ 问 AI 顾问是否适合现在加', advisorPayload, 'primary')}
    </footer>
  </div>`
}

export function clearCatalogSearchDropdown() {
  clearTimeout(searchTimer)
  s.catalogSearchHits = null
  const el = globalThis.document?.getElementById('catalogSearchDropdown')
  if (el) el.innerHTML = ''
}

export function searchCatalog(query) {
  s.catalogQuery = query
  clearTimeout(searchTimer)
  const trimmed = query.trim()
  if (!trimmed) {
    s.catalogSearchHits = null
    const el = globalThis.document?.getElementById('catalogSearchDropdown')
    if (el) el.innerHTML = ''
    return
  }
  const seq = ++searchSeq
  const sid = catalogSubjectId()
  searchTimer = setTimeout(async () => {
    try {
      const result = await api.curriculumSearch({ q: trimmed, applyModalityShift: s.catalogApplyShift }, sid)
      if (seq !== searchSeq || s.catalogQuery.trim() !== trimmed) return
      s.catalogSearchHits = result
      const el = globalThis.document?.getElementById('catalogSearchDropdown')
      if (el) el.innerHTML = searchHitsHtml()
    } catch {
      // Ignore transient search errors during typing
    }
  }, 180)
}

function flashTarget(targetId) {
  s.catalogHighlightId = targetId
  clearTimeout(highlightTimer)
  highlightTimer = setTimeout(() => { s.catalogHighlightId = null }, 1600)
}

function scrollHighlightedIntoView(targetId) {
  if (!targetId || typeof document === 'undefined' || !globalThis.CSS?.escape) return
  const escaped = CSS.escape(targetId)
  const el = document.querySelector(
    `[data-series-id="${escaped}"], [data-family-key="${escaped}"], [data-ref-node-id="${escaped}"]`,
  )
  el?.scrollIntoView?.({
    behavior: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    block: 'center',
  })
}

function findFamilyForSeries(data, seriesId) {
  for (const track of data?.tracks ?? []) {
    for (const g of [...(track.localGroups ?? []), ...(track.nextStageLocalGroups ?? [])]) {
      if (g.kind === 'family' && g.seasons.some(x => x.seriesId === seriesId)) return g.familyKey
    }
  }
  return null
}

function findRefItem(data, trackId, nodeId) {
  const track = (data?.tracks ?? []).find(t => t.trackId === trackId)
  if (!track) return null
  const item = [...(track.referenceItems ?? []), ...(track.nextStageReferenceItems ?? [])].find(r => r.nodeId === nodeId)
  return item ? { item, track } : null
}

export function catalogActions({ render, openDrawer, closeDrawer, reloadManage }) {
  async function reloadCatalogAndRender() {
    await loadCatalog()
    render()
  }

  return {
    async catalogSelectSubject(sid) {
      s.catalogSubjectId = sid
      s.catalogStage = ''
      s.catalogSourceFilter = 'all'
      s.catalogQuery = ''
      s.catalogSearchHits = null
      s.catalogExpandedFamilies = {}
      s.catalogExpandedRefs = {}
      s.catalogTrackFilters = { reading: 'all', audiovisual: 'all' }
      return reloadCatalogAndRender()
    },
    async catalogStage(stageId) {
      s.catalogStage = stageId
      s.catalogSearchHits = null
      return reloadCatalogAndRender()
    },
    async catalogSourceFilter(value) {
      s.catalogSourceFilter = value
      return reloadCatalogAndRender()
    },
    async catalogToggle(key) {
      if (key === 'applyShift') s.catalogApplyShift = !s.catalogApplyShift
      else if (key === 'includeNext') s.catalogIncludeNext = !s.catalogIncludeNext
      return reloadCatalogAndRender()
    },
    catalogToggleFamily(familyKey) {
      s.catalogExpandedFamilies = {
        ...s.catalogExpandedFamilies,
        [familyKey]: !s.catalogExpandedFamilies[familyKey],
      }
      render()
    },
    catalogToggleRefs(trackId) {
      s.catalogExpandedRefs = {
        ...s.catalogExpandedRefs,
        [trackId]: !s.catalogExpandedRefs[trackId],
      }
      render()
    },
    catalogTrackFilter(value) {
      const [trackId, filterId] = String(value).split('|')
      s.catalogTrackFilters = { ...s.catalogTrackFilters, [trackId]: filterId }
      render()
    },
    async catalogSearchHit(index) {
      const hit = s.catalogSearchHits?.results?.[Number(index)]
      clearCatalogSearchDropdown()
      if (!hit) return
      const keepStage = s.catalogStage && s.catalogStage !== 'all' && hit.matchedStageGroups?.includes(s.catalogStage)
      const targetStage = keepStage ? s.catalogStage : hit.primaryStageGroup
      const stageChanged = targetStage && targetStage !== s.catalogData?.activeStageGroup
      const isLocal = Boolean(hit.localSeriesIds?.length)
      const filterChanged = isLocal ? s.catalogSourceFilter === 'missing' : s.catalogSourceFilter === 'local'
      if (targetStage) s.catalogStage = targetStage
      if (filterChanged) s.catalogSourceFilter = 'all'
      if (stageChanged || filterChanged) await loadCatalog()

      let targetId
      if (isLocal) {
        targetId = hit.localSeriesIds[0]
        const famKey = findFamilyForSeries(s.catalogData, targetId)
        if (famKey) s.catalogExpandedFamilies = { ...s.catalogExpandedFamilies, [famKey]: true }
      } else {
        targetId = hit.parentNodeId || hit.nodeId
        s.catalogExpandedRefs = { ...s.catalogExpandedRefs, [hit.trackId]: true }
        if (hit.trackId === 'reading' || hit.trackId === 'audiovisual') {
          s.catalogTrackFilters = { ...s.catalogTrackFilters, [hit.trackId]: 'all' }
        }
      }
      flashTarget(targetId)
      render()
      scrollHighlightedIntoView(targetId)
    },
    catalogLocateLocal(seriesId) {
      closeDrawer?.()
      if (s.catalogSourceFilter === 'missing') s.catalogSourceFilter = 'all'
      const famKey = findFamilyForSeries(s.catalogData, seriesId)
      if (famKey) s.catalogExpandedFamilies = { ...s.catalogExpandedFamilies, [famKey]: true }
      flashTarget(seriesId)
      render()
      scrollHighlightedIntoView(seriesId)
    },
    catalogOpenRefDetail(raw) {
      let parsed
      try { parsed = JSON.parse(raw) } catch { return }
      const found = findRefItem(s.catalogData, parsed.trackId, parsed.nodeId)
      if (!found) return toast('未找到该参考资料详情')
      openDrawer('reference_detail', found.item.title, referenceDetailView({
        item: found.item,
        track: found.track,
        data: s.catalogData,
        targetLevel: parsed.targetLevel,
        workId: parsed.workId,
      }))
    },
    catalogAskAdvisor() {
      const data = s.catalogData
      const activeStage = data?.activeStageGroup && data.activeStageGroup !== 'all' ? data.activeStageGroup : undefined
      const stageLabel = (data?.stageGroups ?? []).find(sg => sg.id === activeStage)?.label
      openAdvisorDrawer(openDrawer, {
        subjectId: data?.subjectId ?? catalogSubjectId(),
        context: {
          source: 'stage_catalog',
          ...(activeStage && { selectedStageGroup: activeStage, stageLabel }),
          applyModalityShift: s.catalogApplyShift,
        },
        starterPrompt: stageLabel
          ? `请结合孩子当前进度和 ${stageLabel} 阶段的本地已入库资料与图谱参考，帮我推荐接下来最适合选学的 1–2 套课。`
          : '请结合孩子当前进度和本地资料库，帮我规划接下来的选课建议。',
      })
    },
    catalogAskRefAdvisor(raw) {
      let parsed
      try { parsed = JSON.parse(raw) } catch { return }
      openAdvisorDrawer(openDrawer, {
        subjectId: s.catalogData?.subjectId ?? catalogSubjectId(),
        context: {
          source: 'reference_detail',
          ...(parsed.stageGroupId && { selectedStageGroup: parsed.stageGroupId, stageLabel: parsed.stageLabel }),
          focusReferenceNodeId: parsed.nodeId,
          ...(parsed.targetLevel && { focusTargetLevel: parsed.targetLevel }),
          focusTitle: parsed.title,
          applyModalityShift: s.catalogApplyShift,
        },
        starterPrompt: `《${parsed.title}》现在适合孩子加进学习计划吗？请对照孩子当前进度、同阶段本地库存和难度坐标给我建议。`,
      })
    },
    async openCatalogStage(raw) {
      let parsed = {}
      try { parsed = raw ? JSON.parse(raw) : {} } catch { parsed = { stageGroupId: raw } }
      closeDrawer?.()
      s.mainTab = 'plan'
      s.layer = 'L1'
      s.stageKind = s.stage = s.deck = s.review = null
      s.planSubTab = 'schedule'
      s.scheduleGroup = 'all'
      if (parsed.subjectId && s.spaceId === 'all') s.catalogSubjectId = parsed.subjectId
      if (parsed.stageGroupId) s.catalogStage = parsed.stageGroupId
      await reloadManage()
      render()
    },
    async openNextStopAdvisor(raw) {
      let parsed = {}
      try { parsed = raw ? JSON.parse(raw) : {} } catch { parsed = { seriesId: raw } }
      closeDrawer?.()
      s.mainTab = 'plan'
      s.layer = 'L1'
      s.stageKind = s.stage = s.deck = s.review = null
      s.planSubTab = 'schedule'
      s.scheduleGroup = 'all'
      if (parsed.subjectId && s.spaceId === 'all') s.catalogSubjectId = parsed.subjectId
      if (parsed.stageGroupId) s.catalogStage = parsed.stageGroupId
      await reloadManage()
      render()
      openAdvisorDrawer(openDrawer, {
        subjectId: parsed.subjectId ?? catalogSubjectId(),
        context: {
          source: 'series_completed',
          ...(parsed.seriesId && { completedSeriesId: parsed.seriesId, completedTitle: parsed.title }),
          ...(parsed.stageGroupId && { selectedStageGroup: parsed.stageGroupId, stageLabel: parsed.stageLabel }),
          applyModalityShift: s.catalogApplyShift,
        },
        starterPrompt: `孩子刚学完《${parsed.title || parsed.seriesId || '这套资料'}》，下一站建议先接本地库里的哪套，库外还有哪些值得准备？`,
      })
    },
    openAdvisorDrawer() {
      const data = s.catalogData
      const activeStage = s.scheduleGroup === 'all' && data?.activeStageGroup && data.activeStageGroup !== 'all'
        ? data.activeStageGroup : undefined
      const stageLabel = (data?.stageGroups ?? []).find(sg => sg.id === activeStage)?.label
      openAdvisorDrawer(openDrawer, {
        subjectId: s.spaceId === 'all' ? (s.catalogSubjectId || s.subjectId) : s.subjectId,
        ...(activeStage ? { context: { source: 'stage_catalog', selectedStageGroup: activeStage, stageLabel, applyModalityShift: s.catalogApplyShift } } : {}),
      })
    },
  }
}
