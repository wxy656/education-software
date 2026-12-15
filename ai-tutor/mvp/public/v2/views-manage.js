import { state as s } from './state.js'
import { api } from './api.js'
import { btn, esc, byId, tabs, options, check, checked, genreLabel, skillLabel, statusLabel, fmtPct, toast } from './dom.js'
import { playbackDefault } from './views-stages.js'
import { advisorActions } from './advisor.js'

const groups = { active:'在学', paused:'暂停挂起', available:'可用资料库' }
const cards = lists => [...lists.active,...lists.paused,...lists.available]
const pills = (action,labels,current) => `<div class="row">${Object.entries(labels).map(([id,label]) =>
  btn(action,label,id,id === current ? 'primary btn-sm' : 'outline btn-sm')).join('')}</div>`

export async function loadManage(view) {
  if (view === 'V09') return api.analytics('7d')
  const lists = await api.playlists()
  const group = lists.active.length ? 'active' : lists.paused.length ? 'paused' : 'available'
  return { lists, group, track:'', tracks:[...new Set(cards(lists).map(c => c.genre))] }
}

export function manageView() {
  const nav = tabs('manage',{ V08:'资料库与排课', V09:'横向学情' },s.view)
  return `<div class="row-between"><h1>规划与管理</h1>${btn('back','返回学科首页','','ghost')}</div>${nav}` +
    ({ V08:libraryView, V09:analyticsView })[s.view](s.manage)
}

export function libraryView({ lists, tracks, track, group = 'active' }) {
  const activeGroup = groups[group] ? group : 'active'
  const groupLabels = Object.fromEntries(Object.entries(groups).map(([k,label]) => [k,`${label} (${lists[k].length})`]))
  const items = lists[activeGroup] ?? []
  return `<div class="row-between">${pills('track',Object.fromEntries([['','全部'],...tracks.map(t => [t,genreLabel(t)])]),track)}
    ${btn('advisor','AI 规划顾问','','accent','spark')}</div>
    ${tabs('manageGroup',groupLabels,activeGroup)}
    ${items.length ? `<section class="grid-3">${items.map(c =>
      `<article class="card stack"><div class="row-between"><div class="row"><span class="badge badge-blue">${esc(genreLabel(c.genre))}</span>
      ${c.nextPriority ? '<span class="badge badge-amber">下次优先</span>' : ''}</div>
      <span class="muted">待学 ${esc(c.remainingCount)}</span></div><h2>${esc(c.title)}</h2>
      <div class="muted">${esc(c.currentLesson?.title ?? c.currentWork?.title ?? '暂无待学项')}</div><div class="row card-foot">${btn('editList','调整待学队列',c.seriesId,'primary')}
      ${activeGroup === 'active' ? btn('priority',c.nextPriority ? '取消优先' : '设为下次优先',c.seriesId) : ''}
      ${btn('lifecycle',activeGroup === 'active' ? '挂起' : activeGroup === 'paused' ? '恢复在学' : '加入在学',c.seriesId)}
      ${c.extensionSuggestion ? btn('appendBatch','顺延追加下一批',c.seriesId) : ''}</div></article>`).join('')}</section>`
    : `<div class="card muted">当前「${esc(groups[activeGroup])}」分组暂无资料。</div>`}`
}

const key = row => row.atomId ?? row.workId
const ref = ({ workId,atomId }) => ({ workId,atomId })
const pending = rows => rows.filter(w => ['pending','in_progress'].includes(w.status))
const catalog = d => d.catalogLessons?.length ? d.catalogLessons : d.catalogWorks
function prepare(d) {
  const p = d.playlist
  d.rows = new Map(catalog(d).map(w => [key(w),w]))
  d.ids = !p.version && p.status === 'active' ? pending(catalog(d)).map(key) : p.items.map(key)
  d.cursor = p.cursorAtomId ?? p.cursorWorkId
  d.tab = 'queued'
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

function filterRow(d, id) {
  const w = d.rows.get(id)
  if (!w) return !d.unit && !d.query
  if (d.unit && w.unitId !== d.unit) return false
  if (d.query) {
    const q = d.query.toLowerCase()
    const hay = `${w.title ?? ''} ${w.unitTitle ?? ''} ${id}`.toLowerCase()
    if (!hay.includes(q)) return false
  }
  return true
}

function queueView(d) {
  const { rows,ids,cursor,tab } = d
  const queued = new Set(ids)
  const remaining = [...rows.keys()].filter(id => !queued.has(id))
  const list = (tab === 'catalog' ? remaining : ids).filter(id => filterRow(d,id))
  if (!list.length) return `<p class="muted">${tab === 'catalog' ? '当前筛选下没有可添加课节。' : '当前筛选下没有待学课节。'}</p>`
  let lastUnit
  return `<div class="queue-list">${list.map(id => {
    const w = rows.get(id), active = tab !== 'catalog', i = active ? ids.indexOf(id) : -1
    const showHead = w?.atomId && w.unitId && w.unitId !== lastUnit
    if (w?.unitId) lastUnit = w.unitId
    return `${showHead ? `<div class="queue-unit-head row-between"><strong>${esc(w.unitTitle || w.unitId)}</strong>
      ${btn('unitLibrary','查看本单元试卷',w.unitId,'ghost btn-sm')}</div>` : ''}
      <div class="queue-row${id === cursor ? ' is-current' : ''}">
      <div class="queue-meta">${active ? `<span class="queue-num">${esc(i+1)}</span>` : ''}
        <div class="queue-title"><strong>${esc(w?.title ?? id)}</strong>
          <div class="row">${w?.atomId ? `<span class="badge badge-blue">${w.lessonRole === 'ab_walkthrough' ? 'AB 讲评' : '正文主课'}</span>` : ''}
          <span class="badge">${esc(statusLabel(w?.status))}</span>
          ${id === cursor ? '<span class="badge badge-amber">当前起点</span>' : ''}</div></div></div>
      <div class="row queue-ops">
      ${active ? (i > 0 ? btn('top','置顶',id,'outline btn-sm','arrowUp') + btn('up','上移',id,'ghost btn-sm') : '') +
        (i + 1 < ids.length ? btn('down','下移',id,'ghost btn-sm') : '') +
        btn('jump',id === cursor ? '当前起点' : '设起点',id,id === cursor ? 'primary btn-sm' : 'outline btn-sm') +
        btn('removeWork','移除',id,'ghost btn-sm') : btn('addWork','加入队列',id,'primary btn-sm')}
      ${w && w.status !== 'external_completed' ? btn('external','校外已学',id,'ghost btn-sm') : ''}</div></div>`
  }).join('')}</div>`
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

export function editorView(d) {
  if (!d.rows) prepare(d)
  const p = d.playlist.preferences ?? {}
  const units = unitsOf(d)
  const remainingCount = d.rows.size - d.ids.length
  return `<div class="drawer-head stack">
      <div class="row">${check('prefs','autoPlayAudio','自动朗读',p.autoPlayAudio)}${check('prefs','showChineseGloss','中文释义',p.showChineseGloss)}
      <select id="playback" aria-label="播放模式">${options([['continuous_manual_stop','连续播放 · 手动停止'],['episode_intensive','单集精学']],p.videoPlaybackMode ?? playbackDefault(d.series))}</select></div>
      <div id="queueTabs">${tabs('queueTab',{ queued:`当前待学队列 (${d.ids.length})`, catalog:`资料目录 · 可添加 (${Math.max(0,remainingCount)})` },d.tab)}</div>
      <div class="row">${units.length > 1 ? `<select id="queueUnit" aria-label="按单元筛选">${options([['','全部单元'],...units],d.unit)}</select>
        ${d.unit ? btn('unitLibrary','查看本单元试卷',d.unit,'outline btn-sm') : ''}` : ''}
        <input id="queueSearch" type="search" placeholder="筛选课名 / 书名…" value="${esc(d.query)}" aria-label="筛选课节"></div>
      <p class="muted">跳转只调整学习起点，之前未学的课节仍会保留。</p>
    </div>
    <div class="stack queue-body" id="queue">${queueView(d)}</div>
    <footer class="drawer-foot row-between"><span id="queueDirty" class="muted">${d.dirty ? '队列有未保存修改' : '共 '+esc(d.ids.length)+' 项在队列中'}</span>
      <div class="row">${btn('close','取消','','ghost')}${btn('saveList','保存待学队列','','primary')}</div></footer>`
}

export function analyticsView({ window, decisionCards, seriesSummary }) {
  const gapBtn = c => btn('node',c.displayText+' · '+statusLabel(c.strongStatus)+' / '+statusLabel(c.weakStatus),c.conceptId)
  const topGaps = decisionCards.items.slice(0,8), moreGaps = decisionCards.items.slice(8)
  return `${pills('period',{'7d':'近 7 天','30d':'近 30 天',all:'全部'},window)}
    <section class="review-card stack"><div class="row-between"><h2>跨资料掌握差距 · ${esc(decisionCards.gapCount)}</h2>
    ${decisionCards.items.length ? btn('targeted','一键生成专项练习','','accent') : '<span class="muted">暂无薄弱项</span>'}</div>
    ${topGaps.length ? `<div class="row">${topGaps.map(gapBtn).join('')}</div>` : ''}
    ${moreGaps.length ? `<details class="parent-note"><summary>展开其余 ${esc(moreGaps.length)} 项薄弱点</summary><div class="row">${moreGaps.map(gapBtn).join('')}</div></details>` : ''}</section>
    <div class="table-wrap"><table><thead><tr><th>资料</th><th>当前进度</th><th>期间完成</th><th>小测覆盖</th><th>独立正确率</th><th>已完成试卷</th><th>试卷正确率</th><th>薄弱项</th></tr></thead>
    <tbody>${seriesSummary.map(c => `<tr>${[c.title,c.cursorTitle ?? c.cursorWorkId,c.periodCompletions,fmtPct(c.quizCoverage),fmtPct(c.independentAccuracy),c.completedPaperCount,fmtPct(c.paperAccuracy),c.activeGapCount]
      .map(v => `<td>${esc(v ?? '—')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}

export function nodeView(node) {
  const pools = { paused_by_human:'家长暂停', graduated:'已过关', review_queue:'待复习' }
  return `<h3>教学目标 × 掌握证据 × 复习状态</h3><div class="table-wrap"><table><thead><tr><th>维度</th><th>教学目标</th><th>掌握证据</th><th>复习状态</th></tr></thead>
    <tbody>${node.dimensions.map(({ skillDimension, teachingObjective:t, masteryEvidence:m, reviewState:r }) =>
    `<tr><td>${esc(skillLabel(skillDimension))}</td><td>${t.required ? '必学' : '拓展'} ${esc(t.requiredBySeriesIds.join('、'))}</td>
    <td>${esc(statusLabel(m.status))} ${esc(m.sources?.join('、'))}</td><td>${esc(pools[r.pool] ?? r.pool)}
    ${btn('humanPass',r.suppressedByHumanOverride ? '撤销过关' : '确认过关',skillDimension,'outline btn-sm')}</td></tr>`).join('')}</tbody></table></div>
    <h3>证据时间线</h3>${node.timeline.map(e => `<article class="card stack"><small>${esc(e.at)} · ${esc(e.kind === 'exercise_set' ? '电子练习' : e.kind)}</small>
    <strong>${esc(e.seriesId)} ${esc(e.workId)} ${esc(e.kind === 'exercise_set' ?
      [e.data.setId,statusLabel(e.data.status),e.data.answeredItems+' / '+e.data.totalItems+' 题',fmtPct(e.data.accuracy)].join(' · ') :
      e.data.surfaceText ?? statusLabel(e.data.status) ?? e.data.polarity)}</strong>
    <div class="row">${e.workId ? btn('launch','打开原文',e.workId) : ''}${btn('nodeTutor','问助教',e.workId)}</div></article>`).join('')}`
}

export function manageActions({ render, openDrawer, ask }) {
  let draft, node
  async function refresh() {
    const m = s.manage
    if (s.view === 'V08') m.lists = await api.playlists({ track:m.track })
    render()
  }
  async function mutate(id,action) {
    const c = cards(s.manage.lists).find(c => c.seriesId === id)
    const patch = { expectedVersion:c.version }
    try {
      if (action === 'appendBatch') await api.extend(id,patch)
      else {
        patch.status = action === 'priority' ? c.status : c.status === 'active' ? 'paused' : 'active'
        if (action === 'priority') patch.nextPriority = c.nextPriority ? null : {}
        if (!c.version || (c.status === 'available' && !c.remainingCount)) {
          const data = await api.playlist(id)
          const rows = pending(catalog(data))
          const added = c.status === 'available' ? rows.slice(0,5) : rows
          if (data.catalogLessons?.length) patch.addItems = added.map(ref)
          else patch.addWorkIds = added.map(key)
        }
        await api.patch(id,patch)
      }
    } catch (error) {
      if (error.status !== 409) throw error
      toast('待学队列已更新，请重新确认')
    }
    await refresh()
  }
  async function editList(id) {
    draft = prepare(await api.playlist(id))
    openDrawer('course_editor','调整待学队列 · '+draft.series.title,editorView(draft))
  }
  function syncDrawer(focusId) {
    const rem = Math.max(0, draft.rows.size - draft.ids.length)
    const tabsEl = byId('queueTabs')
    if (tabsEl) tabsEl.innerHTML = tabs('queueTab',{ queued:`当前待学队列 (${draft.ids.length})`, catalog:`资料目录 · 可添加 (${rem})` },draft.tab)
    const dirtyEl = byId('queueDirty')
    if (dirtyEl) dirtyEl.textContent = draft.dirty ? '队列有未保存修改' : '共 '+draft.ids.length+' 项在队列中'
    byId('queue').innerHTML = queueView(draft)
    if (focusId) Array.from(byId('queue').querySelectorAll('button')).find(b => b.dataset.value === focusId)?.focus()
  }
  function changeQueue(id,action) {
    const ids = draft.ids, index = ids.indexOf(id)
    if (action === 'addWork') ids.push(id)
    else if (action === 'jump') draft.cursor = id
    else if (action === 'top' && index > 0) {
      ids.unshift(...ids.splice(index,1))
      draft.cursor = id
    } else if (action === 'removeWork' && index >= 0) {
      ids.splice(index,1)
      if (draft.cursor === id) draft.cursor = ids[0]
    } else if (index >= 0) ids.splice(index + (action === 'up' ? -1 : 1),0,...ids.splice(index,1))
    draft.dirty = true
    syncDrawer(id)
  }
  async function showNode(id) {
    node = await api.tristate(id)
    openDrawer('knowledge_node',node.displayText ?? id,nodeView(node))
  }
  return {
    ...advisorActions(openDrawer,refresh),
    ...Object.fromEntries(['priority','appendBatch','lifecycle'].map(k => [k,id => mutate(id,k)])),
    ...Object.fromEntries(['addWork','removeWork','jump','up','down','top'].map(k => [k,id => changeQueue(id,k)])),
    manageGroup(group) { s.manage.group = group; render() },
    track(id) { s.manage.track = id; return refresh() },
    editList,
    queueTab(tab) {
      if (!draft) return
      draft.tab = tab
      syncDrawer()
    },
    queueFilter(unit, query) {
      if (!draft) return
      if (unit !== undefined) {
        draft.unit = unit
        openDrawer('course_editor','调整待学队列 · '+draft.series.title,editorView(draft))
        byId('queueUnit')?.focus()
        return
      }
      if (query !== undefined) {
        draft.query = query
        syncDrawer()
      }
    },
    async saveList() {
      const { playlist:p, series } = draft
      const prefs = checked('prefs')
      try {
        await api.patch(series.seriesId,{ expectedVersion:p.version, status:p.status,
          ...queuePatch(draft),
          preferences:{ autoPlayAudio:prefs.includes('autoPlayAudio'), showChineseGloss:prefs.includes('showChineseGloss'), videoPlaybackMode:byId('playback').value } })
        toast('待学队列已保存')
      } catch (error) {
        if (error.status !== 409) throw error
        await editList(series.seriesId)
        return toast('版本冲突，已加载最新待学队列，请重新确认')
      }
      return refresh()
    },
    unitLibrary(unitId) {
      location.hash = 'v06a?'+new URLSearchParams({ seriesId:draft.series.seriesId,unitId })
    },
    async external(id) {
      const current = draft
      const row = current.rows.get(id)
      await api.external({ workId:row.workId,atomIds:row.atomId ? [row.atomId] : undefined })
      const data = await api.playlist(current.series.seriesId)
      if (current !== draft || !byId('queue')) return
      if (draft.cursor === id) draft.cursor = data.playlist.cursorAtomId ?? data.playlist.cursorWorkId
      draft.playlist = data.playlist
      row.status = 'external_completed'
      if (!data.playlist.version) draft.ids = draft.ids.filter(x => x !== id)
      syncDrawer(id)
      s.manage.lists = await api.playlists({ track:s.manage.track })
      toast('已记录校外学习')
    },
    async period(value) { s.manage = await api.analytics(value); render() },
    async targeted() {
      try {
        const result = await api.practice({ conceptIds:s.manage.decisionCards.items.map(c => c.conceptId) })
        location.assign(result.launchUrl)
      } catch (error) {
        if (error.status !== 404) throw error
        toast('当前薄弱项暂无可用练习题')
      }
    },
    node:showNode,
    nodeTutor: workId => ask({ workId:workId || undefined, focusIds:[node.conceptId], excerpt:node.displayText }),
    async humanPass(skillDimension) {
      const { reviewState } = node.dimensions.find(d => d.skillDimension === skillDimension)
      await api.humanPass({ conceptId:node.conceptId, skillDimension, confirmedBy:'parent',
        action:reviewState.suppressedByHumanOverride ? 'revoke' : 'confirm' })
      await showNode(node.conceptId)
    }
  }
}
