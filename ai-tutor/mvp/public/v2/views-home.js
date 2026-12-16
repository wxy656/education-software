import { state as s } from './state.js'
import { esc, btn, fmtPct, statusLabel, genreLabel, toast, byId } from './dom.js'
import { api } from './api.js'
import { icon } from './icons.js'

export function topbar() {
  const family = s.view === 'V01', home = s.view === 'V02'
  const member = s.home.learner.displayName
  const label = s.subject?.subjectProfile.label
  const left = family ? '<span class="brand-mark"><span class="brand-dot"></span>家庭学习空间</span>'
    : btn('back', home ? label : s.view === 'V04' ? '退出并保存断点' : '返回', '', 'ghost', 'arrowLeft')
  return `<header class="topbar"><div class="topbar-inner"><div class="topbar-left">${left}
    ${family || home ? `<button class="btn btn-outline btn-sm" data-action="members" data-focus-id="members">
      <span class="avatar-circle">${esc(member[0])}</span>${esc(member)} · 切换</button>`
      : `<span class="badge badge-blue">${esc(label ? member + ' · ' + label : member)}</span>`}</div>
    <div class="topbar-right">${home ? btn('ask','问助教／拍题','','accent','spark') +
      btn('papers','试卷与刷题') + btn('explore','自由探索','','outline','compass') +
      btn('manage','规划与管理','','outline','sliders') : ''}
    ${btn('tv',s.displayMode === 'tv' ? '标准字号' : '大屏字号','','outline btn-sm','tv')}
    ${family || home ? btn('settings','设置与资源维护','','ghost btn-sm','settings') : ''}
    </div></div></header>`
}

export function members() {
  return s.members.map(m => btn('member',m.displayName,m.learnerId,m.learnerId === s.learnerId ? 'primary' : 'outline')).join('')
}

export function familyHome() {
  const { learner, subjects } = s.home
  const codes = { english:'EN', math:'MATH', classical_poetry:'诗' }
  return `<div><div class="eyebrow">Workspace · ${esc(learner.role)}</div>
    <h1>${esc(learner.displayName)}的学习空间</h1><div class="muted">选择成员和学科，继续上次的学习。</div></div>
    <section class="row">${members()}</section>
    <section class="grid-3">${subjects.map(x => `<button class="card card-clickable stack" data-action="subject" ${x.subjectId === s.subjectId ? 'data-primary' : ''}
      data-value="${esc(x.subjectId)}" data-focus-id="subject:${esc(x.subjectId)}">
      <span class="row-between"><strong><span class="badge badge-blue">${esc(codes[x.subjectId])}</span> ${esc(x.label)}</strong>
      <span class="badge">${esc(x.activeMaterialCount)} 套在学</span></span>
      <span class="muted">当前进度 · ${esc(x.focusMaterial?.currentLesson?.title ?? x.focusMaterial?.currentWork?.title ?? x.focusMaterial?.title ?? '尚未开始')}</span>
      <span class="row-between card-foot">${x.pendingReviewCount ? `<span class="badge badge-violet">待巩固 ${esc(x.pendingReviewCount)} 项</span>`
        : '<span class="badge badge-green">当前无待巩固项</span>'}
      <span class="btn btn-primary btn-sm">进入${esc(x.label)} ${icon('arrowRight')}</span></span></button>`).join('')}</section>`
}

function material(c, hero) {
  const textbook = c.genre === 'structured_textbook'
  const id = textbook ? c.currentLesson?.lessonId ?? c.cursorAtomId ?? c.cursorWorkId : c.cursorWorkId
  const ratio = c.completedCount / (c.remainingCount + c.completedCount || 1)
  const style = hero ? 'primary btn-lg' : 'outline'
  return `<article class="${hero ? 'hero-card' : 'card'} stack">
    <div class="row-between"><span class="badge badge-blue">${esc(genreLabel(c.genre))}</span>
    ${c.nextPriority ? '<span class="badge badge-amber">下次优先</span>' : ''}
    ${btn('catalog','学习包目录 · 待学 ' + c.remainingCount + (textbook ? ' 课' : ''),c.seriesId,'ghost btn-sm')}</div>
    <div><h2>${esc(c.title)}</h2><span class="muted">${esc(c.currentLesson?.title ?? c.currentWork?.title ?? '当前安排已完成')}</span></div>
    <div class="progress-track"><div class="progress-fill" style="width:${esc(fmtPct(ratio))}"></div></div>
    <div class="row">${id ? btn(textbook ? 'launchLesson' : 'launch',c.completedCount ? '继续学习' : '开始学习',id,style,'play')
      : c.extensionSuggestion ? btn('extend','顺延追加下一批',c.seriesId,style) : '<span class="badge badge-green">已完成</span>'}
      ${id && c.genre === 'chapter_book' ? btn('paperDrawer','纸质书 · 记进度',id,'outline') : ''}</div></article>`
}

export function subjectHome() {
  const { focusMaterial, activeMaterials, reviewSummary, subjectProfile } = s.subject
  const others = activeMaterials.filter(c => c.seriesId !== focusMaterial?.seriesId)
  return `${['math_interactive_workbench','primary_math_board'].includes(subjectProfile.stagePluginId) ? btn('math','进入数学讲练舞台','','primary btn-lg') : ''}
    ${focusMaterial ? material(focusMaterial,true) : '<div class="card">暂无在学资料，可从自由探索中选择。</div>'}
    ${others.length ? `<h2 class="section-title">其他在学资料</h2><section class="grid-3">${others.map(c => material(c,false)).join('')}</section>` : ''}
    <section class="review-card review-entry row-between"><div><h2 class="section-title">${icon('layers')} 复习与巩固
    <span class="badge badge-violet">约 10 分钟</span></h2><div class="muted">到期 ${esc(reviewSummary.dueCount)} 项 · 本轮 ${esc(reviewSummary.batchCount)} 项</div></div>
    ${btn('review','开始巩固',10,'accent btn-lg')}</section>`
}

export function explore({ active, paused, available }) {
  const sections = [['可加入的新资料',available],['当前在学',active],['暂停挂起',paused]].filter(([,list]) => list?.length)
  if (!sections.length) return '<p class="muted">暂无可用资料</p>'
  return sections.map(([label,list]) => `<section class="stack"><h3>${esc(label)} (${esc(list.length)})</h3>
    ${list.map(c => `<article class="card stack"><div class="row-between"><strong>${esc(c.title)}</strong>
      <span class="badge badge-blue">${esc(genreLabel(c.genre))}</span></div>
      <div class="muted">${esc(c.currentLesson?.title ?? c.currentWork?.title ?? '待学 '+c.remainingCount+' 项')}</div>
      <div class="row">${btn('catalog','浏览目录',c.seriesId,'outline btn-sm')}
      ${c.cursorWorkId ? btn(c.currentLesson ? 'launchLesson' : 'launch','直接打开',c.currentLesson?.lessonId ?? c.cursorWorkId,'primary btn-sm') : ''}</div></article>`).join('')}</section>`).join('')
}

function isDone(status) { return status === 'completed' || status === 'external_completed' }

export function catalogList(data, { query = '', status = 'all' } = {}) {
  const { catalogWorks = [], catalogLessons = [], playlist } = data
  const cursor = playlist?.cursorAtomId ?? playlist?.cursorWorkId
  const q = query.trim().toLowerCase()
  const match = item => {
    if (status === 'pending' && isDone(item.status)) return false
    if (status === 'done' && !isDone(item.status)) return false
    if (q && !`${item.title ?? ''} ${item.unitTitle ?? ''}`.toLowerCase().includes(q)) return false
    return true
  }
  if (catalogLessons.length) {
    const byUnit = new Map()
    for (const l of catalogLessons.filter(match)) {
      const k = l.unitId || 'unit'
      if (!byUnit.has(k)) byUnit.set(k,{ title:l.unitTitle || k, items:[] })
      byUnit.get(k).items.push(l)
    }
    if (!byUnit.size) return '<p class="muted">没有匹配的课节。</p>'
    let opened = false
    return [...byUnit.values()].map((group,idx) => {
      const done = group.items.filter(i => isDone(i.status)).length
      const hasCursor = group.items.some(i => i.atomId === cursor || i.lessonId === cursor)
      const open = !!q || hasCursor || (!opened && idx === 0 && !cursor)
      if (open) opened = true
      return `<details class="catalog-group"${open ? ' open' : ''}><summary class="row-between"><strong>${esc(group.title)}</strong>
        <span class="badge">${esc(done)} / ${esc(group.items.length)} 课</span></summary>
        <div class="queue-list">${group.items.map(l => `<div class="queue-row${l.atomId === cursor ? ' is-current' : ''}">
          <div class="queue-title"><strong>${esc(l.title)}</strong>
            <div class="row"><span class="badge badge-blue">${l.lessonRole === 'ab_walkthrough' ? 'AB 讲评' : '正文主课'}</span>
            <span class="badge">${esc(statusLabel(l.status))}</span></div></div>
          ${btn('launchLesson','打开',l.lessonId,l.atomId === cursor ? 'primary btn-sm' : 'outline btn-sm')}</div>`).join('')}</div></details>`
    }).join('')
  }
  const items = catalogWorks.filter(match)
  if (!items.length) return '<p class="muted">暂无作品</p>'
  if (items.length <= 16 || q) {
    return `<div class="queue-list">${items.map(w => `<div class="queue-row${w.workId === cursor ? ' is-current' : ''}">
      <div class="queue-title"><strong>${esc(w.title)}</strong><span class="badge">${esc(statusLabel(w.status))}</span></div>
      ${btn('launch','打开',w.workId,w.workId === cursor ? 'primary btn-sm' : 'outline btn-sm')}</div>`).join('')}</div>`
  }
  const chunks = []
  for (let i = 0; i < items.length; i += 20) chunks.push(items.slice(i,i+20))
  return chunks.map((chunk,idx) => {
    const done = chunk.filter(w => isDone(w.status)).length
    const open = chunk.some(w => w.workId === cursor) || (idx === 0 && !cursor)
    return `<details class="catalog-group"${open ? ' open' : ''}><summary class="row-between"><strong>第 ${esc(idx*20+1)}–${esc(idx*20+chunk.length)} 项</strong>
      <span class="badge">${esc(done)} / ${esc(chunk.length)}</span></summary>
      <div class="queue-list">${chunk.map(w => `<div class="queue-row${w.workId === cursor ? ' is-current' : ''}">
        <div class="queue-title"><strong>${esc(w.title)}</strong><span class="badge">${esc(statusLabel(w.status))}</span></div>
        ${btn('launch','打开',w.workId,w.workId === cursor ? 'primary btn-sm' : 'outline btn-sm')}</div>`).join('')}</div></details>`
  }).join('')
}

export function catalog(data, opts = {}) {
  const { query = '', status = 'all' } = opts
  return `<div class="drawer-head stack">
    <input id="catalogSearch" type="search" placeholder="搜索课名 / 书名…" value="${esc(query)}" aria-label="搜索目录">
    <div id="catalogFilters" class="row">${[['all','全部'],['pending','未学'],['done','已学']].map(([k,label]) =>
      btn('catalogFilter',label,k,k === status ? 'primary btn-sm' : 'outline btn-sm')).join('')}</div></div>
    <div id="catalogList" class="stack">${catalogList(data,opts)}</div>`
}

export function paperDrawerView({ work, concepts }) {
  const first = concepts.slice(0,12), rest = concepts.slice(12)
  const chip = c => btn('stuckWord',c.displayText,c.conceptId,'outline btn-sm')
  return `<h3>${esc(work.title)}</h3><p>没读顺的词（可选 0–3 个）</p>
    <div class="row">${first.map(chip).join('')}</div>
    ${rest.length ? `<details class="parent-note"><summary>展开更多词汇（+${esc(rest.length)}）</summary><div class="row">${rest.map(chip).join('')}</div></details>` : ''}
    <label>备注（选填） <input id="paperNote" data-focus-id="paperNote"></label>
    <footer class="drawer-foot">${btn('savePaper','保存记录','','primary')}</footer>`
}

export function bookActions({ openDrawer,ask,subject }) {
  let book, receipt
  return {
    async paperDrawer(id) {
      book = await api.work(id)
      openDrawer('paper','10 秒记进度',paperDrawerView(book))
    },
    stuckWord(_,el) {
      const on = el.getAttribute('aria-pressed') === 'true'
      if (!on && document.querySelectorAll('[data-action=stuckWord][aria-pressed=true]').length >= 3) return toast('最多选 3 个词')
      el.setAttribute('aria-pressed',String(!on))
    },
    async savePaper() {
      const focusIds = [...document.querySelectorAll('[data-action=stuckWord][aria-pressed=true]')].map(b => b.dataset.value)
      const result = await api.paper({ workId:book.work.workId, stuckConceptIds:focusIds,
        stuckPolarity:'hesitation_or_hint',note:byId('paperNote').value.trim() || undefined })
      receipt = { ...result,focusIds,excerpt:book.work.title }
      await subject(s.subjectId)
      openDrawer('paper','已保存记录',btn('quickCheck','开启 3 分钟语音抽查','','primary','mic'))
    },
    quickCheck:() => ask(receipt,'请做一次 3 分钟语音抽查，围绕本次阅读和卡点，每次只问一题。')
  }
}
