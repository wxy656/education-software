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
  return { lists, track:'', tracks:[...new Set(cards(lists).map(c => c.genre))] }
}

export function manageView() {
  const nav = tabs('manage',{ V08:'资料库与排课', V09:'横向学情' },s.view)
  return `<div class="row-between"><h1>规划与管理</h1>${btn('back','返回学科首页','','ghost')}</div>${nav}` +
    ({ V08:libraryView, V09:analyticsView })[s.view](s.manage)
}

export function libraryView({ lists, tracks, track }) {
  return `<div class="row-between">${pills('track',Object.fromEntries([['','全部'],...tracks.map(t => [t,genreLabel(t)])]),track)}
    ${btn('advisor','AI 规划顾问','','accent','spark')}</div>` + Object.entries(groups).map(([group,label]) =>
    `<h2>${esc(label)} · ${esc(lists[group].length)}</h2><section class="grid-3">${lists[group].map(c =>
    `<article class="card stack"><div class="row-between"><span class="badge badge-blue">${esc(genreLabel(c.genre))}</span>
    <span class="muted">待学 ${esc(c.remainingCount)}</span></div><h2>${esc(c.title)}</h2>
    <div>${esc(c.currentLesson?.title ?? c.currentWork?.title)}</div><div class="row card-foot">${btn('editList','调整待学队列',c.seriesId,'primary')}
    ${group === 'active' ? btn('priority',c.nextPriority ? '取消优先' : '设为下次优先',c.seriesId) : ''}
    ${btn('lifecycle',group === 'active' ? '挂起' : group === 'paused' ? '恢复在学' : '加入在学',c.seriesId)}
    ${c.extensionSuggestion ? btn('appendBatch','顺延追加下一批',c.seriesId) : ''}</div></article>`).join('')}</section>`).join('')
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
  return d
}

function queueView(d) {
  const { rows,ids,cursor } = d
  const queued = new Set(ids)
  const remaining = [...rows.keys()].filter(id => !queued.has(id))
  let unit
  return [...ids,...remaining].map((id,i) => {
    const w = rows.get(id), active = i < ids.length
    const header = w?.atomId && (unit !== w.unitId || i === ids.length)
    unit = w?.unitId
    return `${i === ids.length ? '<h3>可添加的课节</h3>' : ''}
      ${header ? `<div class="row-between"><h3>${esc(w.unitTitle)}</h3>${btn('unitLibrary','查看本单元试卷',unit,'ghost btn-sm')}</div>` : ''}
      <article class="card stack"><strong>${esc(w?.title ?? id)}</strong><div class="row">
      ${w?.atomId ? `<span class="badge badge-blue">${w.lessonRole === 'ab_walkthrough' ? 'AB 讲评' : '正文主课'}</span>` : ''}
      ${esc(statusLabel(w?.status))}
      ${active ? (i ? btn('up','上移',id) : '')+(i+1 < ids.length ? btn('down','下移',id) : '')+
        btn('jump',id === cursor ? '当前起点' : '跳至此处',id,id === cursor ? 'primary' : 'outline')+
        btn('removeWork','移除',id,'ghost') : btn('addWork','加入待学队列',id)}
      ${w && w.status !== 'external_completed' ? btn('external','校外已学',id) : ''}</div></article>`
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

export function editorView(d) {
  if (!d.rows) prepare(d)
  const p = d.playlist.preferences ?? {}
  return `<div class="row">${check('prefs','autoPlayAudio','自动朗读',p.autoPlayAudio)}${check('prefs','showChineseGloss','中文释义',p.showChineseGloss)}
    <select id="playback" aria-label="播放模式">${options([['continuous_manual_stop','连续播放 · 手动停止'],['episode_intensive','单集精学']],p.videoPlaybackMode ?? playbackDefault(d.series))}</select></div>
    <p class="muted">跳转只调整学习起点，之前未学的课节仍会保留。</p>
    <div class="stack" id="queue">${queueView(d)}</div>${btn('saveList','保存待学队列','','primary')}`
}

export function analyticsView({ window, decisionCards, seriesSummary }) {
  return `${pills('period',{'7d':'近 7 天','30d':'近 30 天',all:'全部'},window)}
    <section class="review-card stack"><div class="row-between"><h2>跨资料掌握差距 · ${esc(decisionCards.gapCount)}</h2>
    ${decisionCards.items.length ? btn('targeted','一键生成专项练习','','accent') : '暂无薄弱项'}</div>
    <div class="row">${decisionCards.items.map(c => btn('node',c.displayText+' · '+statusLabel(c.strongStatus)+' / '+statusLabel(c.weakStatus),c.conceptId)).join('')}</div></section>
    <div class="table-wrap"><table><thead><tr><th>资料</th><th>学习起点</th><th>期间完成</th><th>小测覆盖</th><th>独立正确率</th><th>已完成试卷</th><th>试卷正确率</th><th>薄弱项</th></tr></thead>
    <tbody>${seriesSummary.map(c => `<tr>${[c.title,c.cursorWorkId,c.periodCompletions,fmtPct(c.quizCoverage),fmtPct(c.independentAccuracy),c.completedPaperCount,fmtPct(c.paperAccuracy),c.activeGapCount]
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
  function changeQueue(id,action) {
    const ids = draft.ids, index = ids.indexOf(id)
    if (action === 'addWork') ids.push(id)
    else if (action === 'jump') draft.cursor = id
    else if (action === 'removeWork') {
      ids.splice(index,1)
      if (draft.cursor === id) draft.cursor = undefined
    } else ids.splice(index + (action === 'up' ? -1 : 1),0,...ids.splice(index,1))
    redraw(id)
  }
  function redraw(id) {
    byId('queue').innerHTML = queueView(draft)
    Array.from(byId('queue').querySelectorAll('button')).find(b => b.dataset.value === id)?.focus()
  }
  async function showNode(id) {
    node = await api.tristate(id)
    openDrawer('knowledge_node',node.displayText ?? id,nodeView(node))
  }
  return {
    ...advisorActions(openDrawer,refresh),
    ...Object.fromEntries(['priority','appendBatch','lifecycle'].map(k => [k,id => mutate(id,k)])),
    ...Object.fromEntries(['addWork','removeWork','jump','up','down'].map(k => [k,id => changeQueue(id,k)])),
    track(id) { s.manage.track = id; return refresh() },
    editList,
    async saveList() {
      const { playlist:p, series } = draft
      const prefs = checked('prefs')
      try {
        await api.patch(series.seriesId,{ expectedVersion:p.version, status:p.status,
          ...queuePatch(draft),
          preferences:{ autoPlayAudio:prefs.includes('autoPlayAudio'), showChineseGloss:prefs.includes('showChineseGloss'), videoPlaybackMode:byId('playback').value } })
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
      redraw(id)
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
