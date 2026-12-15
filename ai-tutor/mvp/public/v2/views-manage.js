import { state as s } from './state.js'
import { api } from './api.js'
import { btn, esc, byId, tabs, options, check, checked, genreLabel, skillLabel, statusLabel, fmtPct, toast } from './dom.js'
import { playbackDefault } from './views-stages.js'
import { advisorActions } from './advisor.js'

const groups = { active:'在学', paused:'暂停挂起', available:'可用资料库' }
const statuses = { all:'全部', pending:'待完成', completed_ungraded:'已完成待批改', graded_with_errors:'有错题', human_graded_all_correct:'逐题核对无误' }
const cards = lists => [...lists.active,...lists.paused,...lists.available]
const pills = (action,labels,current) => `<div class="row">${Object.entries(labels).map(([id,label]) =>
  btn(action,label,id,id === current ? 'primary btn-sm' : 'outline btn-sm')).join('')}</div>`

export async function loadManage(view,workId) {
  if (view === 'V10') return api.analytics('7d')
  const lists = await api.playlists()
  const series = cards(lists)
  if (view === 'V08') return { lists, track:'', tracks:[...new Set(series.map(c => c.genre))] }
  const detail = workId && await api.work(workId)
  const book = series.find(c => c.seriesId === detail?.work.seriesId) ?? series.find(c => c.genre === 'chapter_book') ?? series[0]
  const { worksheets } = await api.worksheets()
  const m = { worksheets, status:'all', series }
  if (book) await selectBook(m,book.seriesId,detail)
  return m
}

async function selectBook(m,id,detail) {
  const { catalogWorks } = await api.playlist(id)
  const cursor = m.series.find(c => c.seriesId === id)?.cursorWorkId
  const workId = detail?.work.workId ?? cursor ?? catalogWorks[0]?.workId
  const work = detail || (workId && await api.work(workId))
  Object.assign(m,{ seriesId:id, catalogWorks, workId, concepts:work?.concepts ?? [], receipt:null })
}

export function manageView() {
  const nav = tabs('manage',{ V08:'资料库与排课', V09:'作业与线下记账 ('+s.subject.ungradedWorksheetCount+')', V10:'横向学情' },s.view)
  return `<div class="row-between"><h1>规划与管理</h1>${btn('back','返回学科首页','','ghost')}</div>${nav}` +
    ({ V08:libraryView, V09:worksheetView, V10:analyticsView })[s.view](s.manage)
}

export function libraryView({ lists, tracks, track }) {
  return `<div class="row-between">${pills('track',Object.fromEntries([['','全部'],...tracks.map(t => [t,genreLabel(t)])]),track)}
    ${btn('advisor','AI 规划顾问','','accent','spark')}</div>` + Object.entries(groups).map(([group,label]) =>
    `<h2>${esc(label)} · ${esc(lists[group].length)}</h2><section class="grid-3">${lists[group].map(c =>
    `<article class="card stack"><div class="row-between"><span class="badge badge-blue">${esc(genreLabel(c.genre))}</span>
    <span class="muted">待学 ${esc(c.remainingCount)}</span></div><h2>${esc(c.title)}</h2>
    <div>${esc(c.currentWork?.title)}</div><div class="row card-foot">${btn('editList','调整待学列表',c.seriesId,'primary')}
    ${group === 'active' ? btn('priority',c.nextPriority ? '取消优先' : '设为下次优先',c.seriesId) : ''}
    ${btn('lifecycle',group === 'active' ? '挂起' : group === 'paused' ? '恢复在学' : '加入在学',c.seriesId)}
    ${c.extensionSuggestion ? btn('appendBatch','顺延追加下一批',c.seriesId) : ''}</div></article>`).join('')}</section>`).join('')
}

const pendingIds = works => works.filter(w => w.status === 'pending').map(w => w.workId)
function queueView({ ids, catalogWorks, cursor }) {
  const works = new Map(catalogWorks.map(w => [w.workId,w]))
  const remaining = catalogWorks.filter(w => !ids.includes(w.workId))
  return ids.map((id,i) => `<div class="card stack"><strong>${esc(works.get(id)?.title ?? id)} · ${esc(statusLabel(works.get(id)?.status))}</strong>
    <div class="row">${i ? btn('up','上移',id) : ''}${i+1 < ids.length ? btn('down','下移',id) : ''}
    ${btn('jump',id === cursor ? '当前起点' : '跳至此处',id,id === cursor ? 'primary' : 'outline')}
    ${btn('removeWork','移除',id,'ghost')}</div></div>`).join('') + (remaining.length ?
    `<div class="row"><select id="addWork" aria-label="目录作品">${options(remaining.map(w => [w.workId,w.title]))}</select>${btn('addWork','加入待学列表')}</div>` : '')
}

export function editorView(d) {
  const p = d.playlist.preferences
  return `<div class="row">${check('prefs','autoPlayAudio','自动朗读',p.autoPlayAudio)}${check('prefs','showChineseGloss','中文释义',p.showChineseGloss)}
    <select id="playback" aria-label="播放模式">${options([['continuous_manual_stop','连续播放 · 手动停止'],['episode_intensive','单集精学']],p.videoPlaybackMode ?? playbackDefault(d.series))}</select></div>
    <p class="muted">跳转只调整学习起点，之前未读的作品仍会保留。</p>
    <div class="stack" id="queue">${queueView(d)}</div>${btn('saveList','保存待学列表','','primary')}`
}

export function worksheetView(m) {
  return `<section class="card stack"><div class="row-between"><h2>10 秒纸书打卡</h2>
    ${m.series.length ? btn('external','已在线下看完 / 读完') : ''}</div>
    ${m.series.length ? `<div class="row"><select id="book" aria-label="系列">${options(m.series.map(c => [c.seriesId,c.title]),m.seriesId)}</select>
      <select id="paperWork" aria-label="作品">${options(m.catalogWorks.map(w => [w.workId,w.title]),m.workId)}</select></div>` : '暂无可用资料'}
    ${m.workId ? `<div class="row">标记卡点 ${m.concepts.map(c => check('stuck',c.conceptId,c.displayText)).join('')}</div>
      <div class="row"><select id="polarity" aria-label="卡点程度"><option value="hesitation_or_hint">犹豫或需要提示</option><option value="confirmed_gap">确认不会</option></select>
      <input id="paperNote" placeholder="简短备注（选填）">${btn('savePaper','记录进度','','primary')}</div>` : ''}
    ${m.receipt ? `<div class="row">已记录进度 ${btn('quickCheck','发起 3 分钟 AI 语音抽查','','accent','mic')}</div>` : ''}</section>
    <h2>整份作业</h2>${pills('filterSheets',statuses,m.status)}<section class="grid-3">${m.worksheets.map(w =>
    `<button class="card card-clickable stack" data-action="gradeSheet" data-value="${esc(w.worksheetId)}" data-focus-id="grade:${esc(w.worksheetId)}">
    <span class="badge badge-blue">${esc(statuses[w.status])}</span><strong>${esc(w.title)}</strong>
    <span>${esc(w.itemCount)} 题 · 登记批改结果</span></button>`).join('') || '暂无作业'}</section>`
}

export function gradeView(sheet) {
  const g = sheet.grading
  return `<div class="row"><a target="_blank" rel="noopener" href="${esc(sheet.previewUrl)}">预览作业</a>
    <a download href="${esc(sheet.downloadUrl)}">下载作业</a></div><h3>勾选错题或错点</h3>
    ${sheet.items.length ? sheet.items.map(i => check('wrong',i.itemKey,
      [i.printedPage ?? i.pdfPage ?? i.page,i.itemNo ?? i.itemKey,i.prompt,(i.concepts?.map(c => c.displayText) ?? i.conceptIds).join('、')].filter(Boolean).join(' · '),
      g?.wrongItemKeys?.includes(i.itemKey))).join('') : sheet.conceptIds.map(id => check('wrong',id,id,g?.wrongConceptIds?.includes(id))).join('')}
    ${s.subjectId === 'math' ? `<select id="errorKind" aria-label="错误类型">${options([['concept_or_modeling','概念或建模'],['careless_calculation','计算偶错']],g?.errorKind)}</select>` : ''}
    <input id="gradeNote" placeholder="备注（选填）" value="${esc(g?.note)}">
    ${btn('grade','暂未批改（先记完成）','completed_ungraded')}
    ${btn('grade','提交错题记录','graded_with_errors','primary')}
    ${btn('grade','我已逐题核对，全部正确','human_graded_all_correct','success')}`
}

export function analyticsView({ window, decisionCards, seriesSummary }) {
  return `${pills('period',{'7d':'近 7 天','30d':'近 30 天',all:'全部'},window)}
    <section class="review-card stack"><div class="row-between"><h2>跨资料掌握差距 · ${esc(decisionCards.gapCount)}</h2>
    ${decisionCards.items.length ? btn('targeted','一键生成专项练习','','accent') : '暂无薄弱项'}</div>
    <div class="row">${decisionCards.items.map(c => btn('node',c.displayText+' · '+statusLabel(c.strongStatus)+' / '+statusLabel(c.weakStatus),c.conceptId)).join('')}</div></section>
    <div class="table-wrap"><table><thead><tr><th>资料</th><th>学习起点</th><th>期间完成</th><th>小测覆盖</th><th>独立正确率</th><th>薄弱项</th><th>待批改</th></tr></thead>
    <tbody>${seriesSummary.map(c => `<tr>${[c.title,c.cursorWorkId,c.periodCompletions,fmtPct(c.quizCoverage),fmtPct(c.independentAccuracy),c.activeGapCount,c.ungradedWorksheetCount]
      .map(v => `<td>${esc(v ?? '—')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}

export function nodeView(node) {
  const pools = { paused_by_human:'家长暂停', graduated:'已过关', review_queue:'待复习' }
  return `<h3>教学目标 × 掌握证据 × 复习状态</h3><div class="table-wrap"><table><thead><tr><th>维度</th><th>教学目标</th><th>掌握证据</th><th>复习状态</th></tr></thead>
    <tbody>${node.dimensions.map(({ skillDimension, teachingObjective:t, masteryEvidence:m, reviewState:r }) =>
    `<tr><td>${esc(skillLabel(skillDimension))}</td><td>${t.required ? '必学' : '拓展'} ${esc(t.requiredBySeriesIds.join('、'))}</td>
    <td>${esc(statusLabel(m.status))} ${esc(m.sources?.join('、'))}</td><td>${esc(pools[r.pool] ?? r.pool)}
    ${btn('humanPass',r.suppressedByHumanOverride ? '撤销过关' : '确认过关',skillDimension,'outline btn-sm')}</td></tr>`).join('')}</tbody></table></div>
    <h3>证据时间线</h3>${node.timeline.map(e => `<article class="card stack"><small>${esc(e.at)} · ${esc(e.kind)}</small>
    <strong>${esc(e.seriesId)} ${esc(e.workId)} ${esc(e.data.surfaceText ?? statusLabel(e.data.status) ?? e.data.polarity)}</strong>
    <div class="row">${e.workId ? btn('launch','打开原文',e.workId) : ''}${btn('nodeTutor','问助教',e.workId)}</div></article>`).join('')}`
}

export function manageActions({ render, openDrawer, ask }) {
  let draft, sheet, node
  async function refresh() {
    const m = s.manage
    if (s.view === 'V08') m.lists = await api.playlists({ track:m.track })
    if (s.view === 'V09') {
      const [{ worksheets },subject] = await Promise.all([api.worksheets({ status:m.status === 'all' ? '' : m.status }),api.subjectHome()])
      m.worksheets = worksheets
      s.subject = subject
    }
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
          const { catalogWorks } = await api.playlist(id)
          const ids = pendingIds(catalogWorks)
          patch.addWorkIds = c.status === 'available' ? ids.slice(0,5) : ids
        }
        await api.patch(id,patch)
      }
    } catch (error) {
      if (error.status !== 409) throw error
      toast('待学列表已更新，请重新确认')
    }
    await refresh()
  }
  async function editList(id) {
    draft = await api.playlist(id)
    const p = draft.playlist
    draft.ids = !p.version && p.status === 'active' ? pendingIds(draft.catalogWorks) : p.items.map(i => i.workId)
    draft.cursor = p.cursorWorkId
    openDrawer('course_editor','调整待学列表 · '+draft.series.title,editorView(draft))
  }
  function changeQueue(id,action) {
    const ids = draft.ids, index = ids.indexOf(id)
    if (action === 'addWork') ids.push(byId('addWork').value)
    else if (action === 'jump') draft.cursor = id
    else if (action === 'removeWork') {
      ids.splice(index,1)
      if (draft.cursor === id) draft.cursor = undefined
    } else ids.splice(index + (action === 'up' ? -1 : 1),0,...ids.splice(index,1))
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
      const { playlist:p, ids, cursor, series } = draft
      const original = p.items.map(i => i.workId), prefs = checked('prefs')
      try {
        await api.patch(series.seriesId,{ expectedVersion:p.version, status:p.status,
          addWorkIds:ids.filter(id => !original.includes(id)), removeWorkIds:original.filter(id => !ids.includes(id)),
          reorderWorkIds:ids, jumpToWorkId:cursor !== p.cursorWorkId ? cursor : undefined,
          preferences:{ autoPlayAudio:prefs.includes('autoPlayAudio'), showChineseGloss:prefs.includes('showChineseGloss'), videoPlaybackMode:byId('playback').value } })
      } catch (error) {
        if (error.status !== 409) throw error
        await editList(series.seriesId)
        return toast('版本冲突，已加载最新待学列表，请重新确认')
      }
      return refresh()
    },
    filterSheets(id) { s.manage.status = id; return refresh() },
    async gradeSheet(id) {
      sheet = await api.worksheet(id)
      openDrawer('hw_grade',sheet.title,gradeView(sheet))
    },
    async grade(status) {
      const body = { status, note:byId('gradeNote').value.trim() || undefined }
      if (status === 'graded_with_errors') {
        const wrong = checked('wrong')
        if (!wrong.length && (sheet.items.length || sheet.conceptIds.length)) return toast('请勾选错题或错点')
        body[sheet.items.length ? 'wrongItemKeys' : 'wrongConceptIds'] = wrong
        body.errorKind = byId('errorKind')?.value
      }
      await api.grade(sheet.worksheetId,body)
      toast('批改结果已保存')
      return refresh()
    },
    async book(id) { await selectBook(s.manage,id); render() },
    async paperWork(id) {
      const { concepts } = await api.work(id)
      Object.assign(s.manage,{ workId:id, concepts, receipt:null })
      render()
    },
    async savePaper() {
      const m = s.manage, focusIds = checked('stuck')
      const { workId, atomId, checkinId } = await api.paper({ workId:m.workId, stuckConceptIds:focusIds,
        stuckPolarity:byId('polarity').value, note:byId('paperNote').value.trim() || undefined })
      const names = m.concepts.filter(c => focusIds.includes(c.conceptId)).map(c => c.displayText)
      m.receipt = { workId, atomId, checkinId, focusIds, excerpt:'纸书抽查 · '+(names.join('、') || '本次阅读') }
      render()
      document.querySelector('[data-action=quickCheck]').focus()
    },
    quickCheck: () => ask(s.manage.receipt,'请做一次 3 分钟语音抽查，围绕本次阅读和卡点，每次只问一题。'),
    external() {
      const m = s.manage
      openDrawer('external_completed','已在线下看完 / 读完',`<select id="externalBook" aria-label="系列">${options(m.series.map(c => [c.seriesId,c.title]),m.seriesId)}</select>
        <select id="externalWork" aria-label="作品">${options(m.catalogWorks.map(w => [w.workId,w.title]),m.workId)}</select>
        <input id="externalNote" placeholder="备注（选填）">${btn('saveExternal','确认线下完成','','primary')}`)
    },
    async externalBook(id) {
      const select = byId('externalWork')
      select.replaceChildren()
      const { catalogWorks } = await api.playlist(id)
      if (byId('externalBook')?.value === id) select.innerHTML = options(catalogWorks.map(w => [w.workId,w.title]))
    },
    async saveExternal() {
      const workId = byId('externalWork').value
      if (!workId) return toast('请选择作品')
      await api.external({ workId, note:byId('externalNote').value.trim() || undefined })
      toast('已记录线下完成')
      render()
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
