import { state as s } from './state.js'
import { esc, btn, fmtPct, statusLabel, genreLabel } from './dom.js'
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
      btn('explore','自由探索','','outline','compass') +
      btn('manage','规划与管理 (' + s.subject.ungradedWorksheetCount + ')','','outline','sliders') : ''}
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
      <span class="muted">当前进度 · ${esc(x.focusMaterial?.currentWork?.title ?? x.focusMaterial?.title ?? '尚未开始')}</span>
      <span class="row-between card-foot">${x.pendingReviewCount ? `<span class="badge badge-violet">待巩固 ${esc(x.pendingReviewCount)} 项</span>`
        : '<span class="badge badge-green">当前无待巩固项</span>'}
      <span class="btn btn-primary btn-sm">进入${esc(x.label)} ${icon('arrowRight')}</span></span></button>`).join('')}</section>`
}

function material(c, hero) {
  const ratio = c.completedCount / (c.remainingCount + c.completedCount || 1)
  const style = hero ? 'primary btn-lg' : 'outline'
  return `<article class="${hero ? 'hero-card' : 'card'} stack">
    <div class="row-between"><span class="badge badge-blue">${esc(genreLabel(c.genre))}</span>
    ${c.nextPriority ? '<span class="badge badge-amber">下次优先</span>' : ''}
    ${btn('catalog','学习包目录 · 待学 ' + c.remainingCount,c.seriesId,'ghost btn-sm')}</div>
    <div><h2>${esc(c.title)}</h2><span class="muted">${esc(c.currentWork?.title ?? '当前安排已完成')}</span></div>
    <div class="progress-track"><div class="progress-fill" style="width:${esc(fmtPct(ratio))}"></div></div>
    <div class="row">${c.cursorWorkId ? c.primaryAction === '记进度' ? btn('paper','记进度',c.cursorWorkId,style) : btn('launch',c.completedCount ? '继续学习' : '开始学习',c.cursorWorkId,style,'play')
      : c.extensionSuggestion ? btn('extend','顺延追加下一批',c.seriesId,style) : '<span class="badge badge-green">已完成</span>'}</div></article>`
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
  return [...available,...active,...paused].map(c => `<section class="card stack">
    <strong>${esc(c.title)} · ${esc(statusLabel(c.status))}</strong><div class="row">
    ${btn('catalog','浏览目录',c.seriesId)}${c.cursorWorkId ? btn('launch',c.currentWork?.title ?? c.cursorWorkId,c.cursorWorkId,'primary') : ''}</div></section>`).join('') || '暂无可用资料'
}

export function catalog({ catalogWorks }) {
  return catalogWorks.map(w => btn('launch', w.title + ' · ' + statusLabel(w.status), w.workId)).join('') || '暂无作品'
}
