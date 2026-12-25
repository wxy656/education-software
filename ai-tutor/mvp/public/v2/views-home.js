import { state, subjectIds } from './state.js'
import { deckLabel, esc, btn, fmtPct, materialGenreLabel, toast, byId, checked, check, options,
  resourceThumb, spaceConfig, FUTURE_SPACES_PREVIEW, realProgressRatio, isArchivedCompleted } from './dom.js'
import { api } from './api.js'
import { icon } from './icons.js'
import { playbackDefault } from './views-stages.js'

const currentLearner = () => state.home.learner
const currentSpace = () => spaceConfig(state.spaceId)
const enabledSpaces = () => currentLearner().enabledSubjects.map(spaceConfig)

export async function loadLearn() {
  if (state.spaceId === 'all') return api.home()
  const sid = state.spaceId
  const [home, lists] = await Promise.all([api.subjectHome(sid),api.playlists({},sid)])
  return { ...home, lists }
}

function spaceHome(id) {
  if (id === 'all') {
    const homes = enabledSpaces().map(sp => spaceHome(sp.spaceId))
    const sum = key => homes.reduce((n,h) => n + h[key],0)
    return { totalDue:sum('totalDue'), deckDue:sum('deckDue'), deckTotal:sum('deckTotal') }
  }
  const summary = state.home?.subjects?.find(x => x.subjectId === id)
  const current = state.spaceId === id ? state.subject : null
  const home = current ?? state.spaceHomes[id] ?? summary
  const dueCount = home?.reviewSummary?.dueCount ?? summary?.pendingReviewCount ?? 0
  const spotCount = home?.reviewSummary?.spotCheckCount ?? summary?.pendingSpotCheckCount ?? 0
  const deckDue = home?.memoryDeck?.dueCount ?? summary?.memoryDeck?.dueCount ?? 0
  const deckTotal = home?.memoryDeck?.totalCount ?? summary?.memoryDeck?.totalCount ?? 0
  return { ...home, deckDue, deckTotal, dueCount, spotCount, totalDue:dueCount + spotCount,
    activeCount:home?.activeMaterials?.length ?? summary?.activeMaterialCount, activeMaterials:home?.activeMaterials ?? [] }
}

function focusTaskMeta(item) {
  const duration = item.currentLesson?.durationMs ?? item.currentWork?.durationMs
  const mode = { chapter_book:'实体书 · 线下阅读 / 电子阅读', structured_textbook:'视频课 + 随堂练',
    graded_reader:'绘本精读', authentic_video:'视听课 + 随堂练' }[item.genre]
  const task = item.subjectId === 'math' ? '阶梯解题' : item.subjectId === 'classical_poetry' ? '古诗精读 + 背诵' : mode ?? '专题学习'
  return duration ? `${task} · 约 ${Math.ceil(duration / 60000)} 分钟` : task
}

function seriesTrigger(m, content) {
  return `<button type="button" class="series-title-trigger" data-action="openSeriesIntro" data-value="${esc(m.seriesId)}" aria-label="${esc(m.title)} · 资料简介">${content}</button>`
}

function launchButtons(item, style) {
  const lesson = item.currentLesson?.lessonId
  const id = lesson ?? item.cursorWorkId ?? item.currentWork?.workId
  if (!id) return item.extensionSuggestion ? btn('extendSeries','顺延追加下一批',item.seriesId,style)
    : '<span class="tag tag-mastered">本轮已全部过关</span>'
  if (item.genre === 'chapter_book') return btn('openOfflineCheckin','打卡记进度',item.cursorWorkId ?? item.currentLesson?.workId ?? id,style,'check')
    + btn(lesson ? 'launchLesson' : 'launchWork','电子阅读',id,'outline btn-sm','book')
  const action = { structured_textbook:'播放',authentic_video:'播放',graded_reader:'阅读' }[item.genre] ?? '学习'
  const label = (item.completedCount > 0 ? '继续' : '开始') + action
  return btn(lesson ? 'launchLesson' : 'launchWork',label,id,style,action === '阅读' ? 'book' : 'play')
}

function alignmentSummaryLine(summary) {
  if (!summary) return ''
  const range = summary.objectiveRangeLabel || summary.alignedRangeLabel
  const modalityNote = summary.modality === 'audiovisual' && summary.modalityShift > 0
    ? '视听高半档对齐'
    : summary.modality === 'audio_only' && summary.modalityShift > 0
      ? '音频偏移对齐'
      : ''
  const detail = [range, modalityNote].filter(Boolean).join(' · ')
  return `阶段定位：${summary.stageLabel}${detail ? `（${detail}）` : ''}`
}

function completionNextBar(m) {
  if (!m || m.remainingCount !== 0 || m.extensionSuggestion) return ''
  const summary = m.referenceAlignmentSummary
  const sid = m.subjectId ?? state.spaceId
  const nextStage = summary?.nextStageGroupId ?? summary?.stageGroupId ?? ''
  const catalogPayload = JSON.stringify({ stageGroupId: nextStage, subjectId: sid })
  const advisorPayload = JSON.stringify({
    seriesId: m.seriesId,
    title: m.title,
    subjectId: sid,
    stageGroupId: nextStage,
    stageLabel: summary?.stageLabel,
  })
  return `<div class="completion-next-bar">
    <span class="tag tag-mastered">整套已学完</span>
    <div class="row">
      ${btn('openCatalogStage', '查看下一站选课', catalogPayload, 'outline btn-sm')}
      ${btn('openNextStopAdvisor', '问 AI 下一站接什么', advisorPayload, 'soft btn-sm', 'spark')}
    </div>
  </div>`
}

export function findSeriesCard(id, sid) {
  const match = item => item && item.seriesId === id && (!sid || !item.subjectId || item.subjectId === sid)
  const catalogCards = []
  for (const track of state.catalogData?.tracks ?? []) {
    for (const g of [...(track.localGroups ?? []), ...(track.nextStageLocalGroups ?? [])]) {
      if (g.kind === 'family') catalogCards.push(...(g.seasons ?? []))
      else if (g.series) catalogCards.push(g.series)
    }
  }
  const lists = state.manage?.lists
  const activeSpace = sid && sid !== 'all' ? sid : (state.spaceId !== 'all' ? state.spaceId : null)
  const sources = [
    state.subject?.activeMaterials,
    activeSpace ? spaceHome(activeSpace).activeMaterials : null,
    lists?.active,
    lists?.completed,
    lists?.library,
    lists?.paused,
    lists?.available,
    catalogCards,
    state.catalogData?.unmappedLocal,
  ]
  for (const list of sources) {
    const found = list?.find(match)
    if (found) return found
  }
  return sid ? findSeriesCard(id) : null
}

export function seriesIntro(id, sid) {
  const m = findSeriesCard(id, sid)
  if (!m) return '<p class="muted">未找到该资料信息。</p>'
  const targetSid = m.subjectId ?? sid ?? (state.spaceId === 'all' ? state.catalogSubjectId || state.subjectId : state.spaceId)
  const intro = {
    structured_textbook:'按单元学习教材内容，跟随视频讲解梳理知识点，再用随堂练习检查掌握情况。',
    authentic_video:'跟着角色进入日常情景，在故事中听懂对话，练习辨认关键词和自然表达。',
    graded_reader:'逐页阅读图文故事，结合朗读理解生词和句意，读完后检验理解。',
    chapter_book:'按章节阅读长篇故事，可以用纸书打卡记录进度，也可以在线阅读。'
  }[m.genre]
  const track = m.trackLabel ?? m.familyTitle ?? spaceConfig(targetSid).label
  const video = ['structured_textbook','authentic_video'].includes(m.genre)
  const continuous = (m.preferences?.videoPlaybackMode ?? playbackDefault(m)) === 'continuous_manual_stop'
  const summary = m.referenceAlignmentSummary
  const catalogPayload = summary ? JSON.stringify({ stageGroupId: summary.stageGroupId, subjectId: targetSid }) : ''
  const ratio = realProgressRatio(m)
  const pct = fmtPct(ratio)
  const done = m.catalogCompletedCount ?? m.completedCount ?? 0
  const total = m.catalogTotalCount ?? ((m.completedCount ?? 0) + (m.remainingCount ?? 0))
  const archived = isArchivedCompleted(m)
  const inActiveList = state.subject?.activeMaterials?.some(item => item.seriesId === id)
    || state.manage?.lists?.active?.some(item => item.seriesId === id)
  const isActive = (m.status === 'active' || (!m.status && inActiveList)) && !archived
  const footer = archived
    ? btn('openReopenEditor', '再刷一轮', id, 'primary btn-lg')
    : isActive
      ? `${launchButtons(m, 'primary btn-lg')}${btn('openCatalogDrawer', '编排本套课节', id, 'outline')}${btn('confirmQueueToggle', '移出队列', id, 'ghost')}`
      : `${btn('confirmQueueToggle', '+ 加入队列', id, 'primary btn-lg')}${btn('openCatalogDrawer', '编排本套课节', id, 'outline')}`
  const arrangement = archived
    ? '整套目录已全部学完'
    : m.currentLesson?.title ?? m.currentWork?.title ?? (isActive ? '当前安排已完成' : '未在学习队列')
  return `<section class="stack series-intro" data-subject-id="${esc(targetSid)}">
    <div class="row">${resourceThumb(m,'hero')}<div><h3>${esc(m.title)}</h3>
      <span class="tag tag-space">${esc(track)}</span> <span class="tag">${esc(materialGenreLabel(m.genre))}</span></div></div>
    <p>${esc(m.description ?? intro ?? focusTaskMeta(m))}</p>
    ${summary ? `<div class="series-alignment-row">
      <span>${esc(alignmentSummaryLine(summary))}</span>
      ${btn('openCatalogStage','查看同阶段选课 / 下一站 ▸',catalogPayload,'ghost btn-sm')}
    </div>` : ''}
    <div class="stack-sm">
      <div class="row-between"><span class="muted">全套学习进度</span><strong>已学 ${esc(done)} / ${esc(total)} 项 · ${esc(pct)}</strong></div>
      <div class="progress-bar${archived ? ' progress-bar--done' : ''}"><i style="width:${esc(pct)}"></i></div>
    </div>
    ${isActive ? `<div>当前队列 · 已完成 ${esc(m.completedCount ?? 0)} 项，剩余 ${esc(m.remainingCount ?? 0)} 项</div>` : ''}
    <div>当前安排 · ${esc(arrangement)}</div>
    <div>学习模式 · ${video ? (continuous ? '连续播放，手动停止' : '单集精学，播放后做随堂练习') : esc(focusTaskMeta(m))}</div>
    <footer class="drawer-foot row">${footer}</footer></section>`
}

function renderReviewLauncher({ deckDue,deckTotal }, label = "开始本轮巩固") {
  const selected = Number(state.reviewMinutesDraft) || 5
  return `<div class="stack-sm">
    <p>${esc(deckLabel(state.spaceId))}待背 ${esc(deckDue)} 项 · 共 ${esc(deckTotal)} 项</p>
    <div class="review-duration-options" role="group" aria-label="选择本轮复习时长">
      ${[3, 5, 10].map((m) => `<button type="button" class="review-duration-option" data-action="selectReviewDuration" data-value="${m}" aria-pressed="${selected === m}"><strong>${m}</strong><span>分钟</span></button>`).join("")}
    </div>
    <div class="review-start-row">${btn("startReviewSelected", label, "", "primary btn-sm", "play")}
      ${btn('openDeck',deckLabel(state.spaceId)+(deckDue ? ' · '+deckDue : ''),'','outline btn-sm','book')}</div>
  </div>`
}
export function renderHeader() {
  const learner = currentLearner()
  const space = currentSpace()

  if (state.layer === "L2") {
    const isSettings = state.stageKind === "settings"
    const backLabel = isSettings ? "返回学习空间" : state.stageKind === "video" ? "退出并保存断点" : "退出任务"
    const stageTitles = {
      video: state.stage?.lesson?.title ?? state.stage?.work?.title ?? "视频课堂",
      reader: state.stage?.work?.title ?? "沉浸阅读",
      math: state.stage?.work?.title ? `数学阶梯解题 · ${state.stage.work.title}` : "数学阶梯讲练",
      quiz: state.stage?.set?.title ?? state.stage?.work?.title ?? "随堂检测",
      review: state.reviewTab === "deck" ? deckLabel(state.spaceId) : `定时记忆复习 · ${state.review?.targetMinutes ?? state.reviewMinutesDraft} 分钟`,
      settings: "系统与资源维护"
    }
    const tutorLabel = state.stageKind === "video" ? "问本节" : state.stageKind === "reader" ? "问本页" : "问本题"
    const stepBadge = state.stageKind === "video" && state.stage?.lesson
      ? '<span class="tag tag-space">步骤 1/2 · 观看课节</span>'
      : state.stageKind === "quiz" && state.stage?.set?.setKind === "lesson_practice"
        ? '<span class="tag tag-space">步骤 2/2 · 随堂巩固</span>'
        : ""
    return `<header class="focusbar"><div class="focusbar-inner">
      <div class="focusbar-center">
        ${btn("exitStage", backLabel, "", "ghost btn-sm", "arrowLeft")}
        <strong>${esc(stageTitles[state.stageKind])}</strong>
        ${stepBadge}
      </div>
      <div class="topbar-right">
        ${["video", "reader"].includes(state.stageKind) ? btn("fullscreen", "全屏 (F)", state.stageKind, "outline btn-sm", "maximize") : ""}
        ${!isSettings ? btn("openTutor", tutorLabel, "", "soft btn-sm", "spark") : ""}
        ${btn("tv", state.displayMode === "tv" ? "标准字号" : "客厅大屏", "", "outline btn-sm", "tv")}
      </div>
    </div></header>`
  }

  const totalDue = spaceHome(state.spaceId).totalDue
  const navItems = [
    ["learn", "今日学习", totalDue ? `${totalDue} 待复习` : ""],
    ["assess", "测评与试卷", ""],
    ["plan", "规划与图谱", ""]
  ]
  return `<header class="topbar"><div class="topbar-inner">
    <div class="topbar-left anchor-breadcrumb">
      <button type="button" class="anchor-pill" data-action="openMemberSwitcher" data-focus-id="anchor:member" aria-label="切换学习者档案">
        <span class="anchor-avatar">${esc(learner.displayName[0])}</span>
        <span>${esc(learner.displayName)}</span>
        ${icon("chevronDown")}
      </button>
      <span class="anchor-divider" aria-hidden="true">/</span>
      <button type="button" class="anchor-pill space-pill" data-action="openSpaceSwitcher" data-focus-id="anchor:space" aria-label="切换学习空间">
        <span class="space-dot"></span>
        <span>${esc(space.label)}</span>
        ${icon("chevronDown")}
      </button>
    </div>
    <nav class="primary-nav" aria-label="主功能空间">
      ${navItems.map(([id, label, badge]) => `
        <button type="button" data-action="switchTab" data-value="${esc(id)}" data-focus-id="tab:${esc(id)}"
          aria-current="${state.mainTab === id ? "page" : "false"}">
          ${esc(label)}${badge ? `<span class="nav-badge">${esc(badge)}</span>` : ""}
        </button>`).join("")}
    </nav>
    <div class="topbar-right">
      ${btn("openTutor", "AI 助手", "", "soft btn-sm", "spark")}
      ${btn("tv", state.displayMode === "tv" ? "标准字号" : "客厅大屏", "", "outline btn-sm", "tv")}
      <button type="button" class="btn btn-ghost btn-icon" data-action="openSettings" data-focus-id="anchor:settings" aria-label="系统与资源维护" title="系统与资源维护">
        ${icon("settings")}
      </button>
    </div>
  </div></header>`
}

export function renderMobileTabbar() {
  if (state.layer !== "L1") return ""
  const items = [
    ["learn", "今日学习", "book"],
    ["assess", "测评与试卷", "fileCheck"],
    ["plan", "规划与图谱", "grid"]
  ]
  return `<nav class="mobile-tabbar" aria-label="底部主导航">
    ${items.map(([id, label, sym]) => `
      <button type="button" data-action="switchTab" data-value="${esc(id)}" aria-current="${state.mainTab === id ? "page" : "false"}">
        ${icon(sym)}<span>${esc(label)}</span>
      </button>`).join("")}
  </nav>`
}
export function renderLearnView() {
  const learner = currentLearner()
  if (state.spaceId === "all") {
    const allHome = spaceHome("all")
    return `<div class="stack">
      <div class="row-between">
        <div><div class="eyebrow">跨空间总览 · ${esc(learner.displayName)}</div><h1>今日学习总览</h1></div>
      </div>
      <section class="panel panel-pad review-launcher"><div class="stack-sm"><span class="eyebrow">记忆巩固与抽查</span><div class="review-kpi"><strong>${esc(allHome.totalDue)}</strong><span class="muted">项待巩固</span></div><p class="muted">跨空间汇总到期复习与待抽查内容。</p></div>${renderReviewLauncher(allHome,"开始跨空间巩固")}</section>
      <div class="panel">
        ${enabledSpaces().map((sp) => {
          const h = spaceHome(sp.spaceId); const f = h.focusMaterial
          const curTitle = f?.currentLesson?.title ?? f?.currentWork?.title ?? "当前队列已完成"
          const launchId = f?.currentLesson?.lessonId ?? f?.cursorWorkId
          return `<div class="overview-row" data-subject-id="${esc(sp.spaceId)}">
            <div class="overview-space-tag"><span class="tag tag-space">${esc(sp.code)}</span><span>${esc(sp.label)}</span></div>
            <div class="overview-material">${resourceThumb(f ?? { subjectId: sp.spaceId, title: sp.label }, "overview")}<div style="min-width:0"><strong>${esc(f?.title ?? "暂无在学资料")}</strong><div class="muted">${esc(curTitle)} · 待复习 ${esc(h.totalDue)} 项</div></div></div>
            <div class="row">
              ${launchId && f?.genre === "chapter_book" ? launchButtons(f,"primary btn-sm") : launchId ? btn(f.currentLesson ? "launchLesson" : "launchWork", "直接续学", launchId, "primary btn-sm", "play") : ""}
              ${btn("selectSpace", "进入空间", sp.spaceId, "outline btn-sm", "arrowRight")}
            </div>
          </div>`
        }).join("")}
      </div>
      <div class="row-between" style="padding:4px 2px">
        <span class="muted">当前学习者已启用 ${esc(learner.enabledSubjects.length)} 个课程空间</span>
        ${btn("openSettingsMembers", "+ 管理或开启更多课程空间 →", "", "ghost btn-sm")}
      </div>
    </div>`
  }

  const space = currentSpace()
  const home = spaceHome(state.spaceId)
  const focus = home.focusMaterial
  const ratio = focus ? realProgressRatio(focus) : 0
  const otherActive = home.activeMaterials.filter((m) => m.seriesId !== focus?.seriesId)
  const lists = home.lists
  const addableCount = lists
    ? (lists.library ? lists.library.filter(x => x.status !== 'active').length : (lists.available?.length ?? 0) + (lists.paused?.length ?? 0))
    : null

  return `<div class="stack">
    <div class="row-between">
      <div><div class="eyebrow">${esc(space.label)}空间 · ${esc(learner.displayName)}</div><h1>今日学习</h1></div>
      <div class="row">
        <button type="button" class="btn btn-ghost btn-sm" data-action="switchTab" data-value="plan:schedule"><span>管理书桌与计划</span>${lists?.available.length ? `<span class="nav-badge">${esc(lists.available.length)}</span>` : ""}</button>
      </div>
    </div>

    ${state.spaceId === "math" && ["primary_math_board","math_interactive_workbench"].includes(home.subjectProfile?.stagePluginId) ? btn("openMathStage","进入数学四步阶梯解题台","","primary btn-lg","play") : ""}
    <section class="desk-grid">
      ${focus ? `<article class="hero-focus" data-subject-id="${esc(focus.subjectId ?? state.spaceId)}">
        <div class="hero-main">
          ${seriesTrigger(focus, resourceThumb(focus, "hero"))}
          <div class="stack-sm hero-copy">
            <div class="row-between">
              <div class="hero-source">
                <span class="tag tag-space">${esc(materialGenreLabel(focus.genre))}</span>
                <span class="tag tag-review">当前主线 · 来自学习计划第 1 位</span>
                ${btn("openPriorityDrawer", "更换主线", "", "ghost btn-sm")}
              </div>
              <span class="muted">剩余 ${esc(focus.remainingCount)} 项</span>
            </div>
            <div>
              <h2 class="hero-focus-title">${seriesTrigger(focus, esc(focus.title))}</h2>
              <p class="hero-focus-sub">${esc(focus.currentLesson?.title ?? focus.currentWork?.title ?? "当前安排已全部完成")}</p>
              <p class="hero-task-meta">${esc(focusTaskMeta(focus))}</p>
            </div>
          </div>
        </div>
        <div class="stack-sm">
          <div class="row-between"><span class="muted">当前进度</span><strong>${esc(fmtPct(ratio))}</strong></div>
          <div class="progress-bar"><i style="width:${esc(fmtPct(ratio))}"></i></div>
          <div class="row" style="margin-top:6px">
            ${launchButtons(focus,"primary btn-lg")}
            ${btn("openCatalogDrawer", "查看目录与编排", focus.seriesId, "outline")}
          </div>
          ${completionNextBar(focus)}
        </div>
      </article>` : `<section class="cold-start-panel">
        <div class="stack-sm"><span class="tag tag-space">从第一套资料开始</span><h2>这间书桌还没有在学资料</h2><p class="muted">先从「选课与资料库」挑选课节，也可以让 AI 规划顾问帮你安排第一周的学习节奏。</p></div>
        <div class="cold-start-paths">
          ${btn("goPlanAvailable", `去「选课与资料库」选课加入队列${addableCount == null ? "" : `（共 ${esc(addableCount)} 套）`}`, "", "primary btn-lg", "book")}
          ${btn("goPlanAdvisor", "让 AI 帮我生成初始计划", "", "outline btn-lg", "spark")}
        </div>
      </section>`}

      <aside class="review-rail">
        <div class="stack-sm">
          <div class="row-between"><span class="eyebrow">记忆巩固与抽查</span>${icon("layers")}</div>
          <div class="review-kpi"><strong>${esc(home.totalDue)}</strong><span class="muted">项待巩固（到期 ${esc(home.dueCount)} · 抽查 ${esc(home.spotCount)}）</span></div>
          <p class="muted">含 ${esc(home.dueCount)} 项到期复习、${esc(home.spotCount)} 项待抽查，均来自你学过的资料与错题。</p>
        </div>
        ${renderReviewLauncher(home)}
      </aside>
    </section>

    <section class="stack-sm">
      <div class="row-between"><h3>在学参考资料 (${esc(otherActive.length)})</h3><span class="muted">跨资料进度与能力证据自动关联</span></div>
      <div class="shelf-list">
        ${otherActive.map((m) => {
          const r = realProgressRatio(m)
          return `<article class="shelf-item" data-subject-id="${esc(m.subjectId ?? state.spaceId)}">
            <div class="row-between"><span class="tag">${esc(materialGenreLabel(m.genre))}</span><span class="muted">${esc(fmtPct(r))}</span></div>
            <div class="shelf-main">${seriesTrigger(m, resourceThumb(m, "shelf"))}<div><strong>${seriesTrigger(m, esc(m.title))}</strong><div class="muted">${esc(m.currentLesson?.title ?? m.currentWork?.title ?? "已完成")}</div></div></div>
            <div class="progress-bar"><i style="width:${esc(fmtPct(r))}"></i></div>
            <div class="row-between" style="margin-top:auto">
              ${launchButtons(m,"outline btn-sm")}
              ${btn("openCatalogDrawer", "目录与编排", m.seriesId, "ghost btn-sm")}
            </div>
            ${completionNextBar(m)}
          </article>`
        }).join("")}
        <button type="button" class="shelf-add-slot" data-action="goPlanAvailable">
          <strong>+ 添加资料到书桌</strong>
          <span class="muted">${addableCount == null ? "查看全部资料" : `当前空间还有 ${esc(addableCount)} 套可加入资料`}</span>
        </button>
      </div>
    </section>
  </div>`
}
export function spaceSwitcherView() {
  const allDue = spaceHome("all").totalDue
  return `<div class="stack">
    <button type="button" class="quiz-option" data-action="selectSpace" data-value="all" aria-pressed="${state.spaceId === "all"}">
      <span class="option-key">全</span>
      <div style="flex:1">
        <strong>全部空间总览</strong>
        <div class="muted">汇总所有学习空间的今日主线与到期复习（共 ${esc(allDue)} 项）</div>
      </div>
    </button>
    <div class="eyebrow">常用学习空间</div>
    <div class="stack-sm">
      ${enabledSpaces().map((sp) => {
        const h = spaceHome(sp.spaceId)
        return `<button type="button" class="quiz-option" data-action="selectSpace" data-value="${esc(sp.spaceId)}" aria-pressed="${state.spaceId === sp.spaceId}">
          <span class="option-key">${esc(sp.code)}</span>
          <div style="flex:1">
            <div class="row-between">
              <strong>${esc(sp.label)}</strong>
              <span class="tag tag-space">在学 ${esc(h.activeCount)} 套 · 待巩固 ${esc(h.totalDue)}</span>
            </div>
            <div class="muted">${esc(sp.desc)}</div>
          </div>
        </button>`
      }).join("")}
    </div>
    <div class="eyebrow">更多学习空间</div>
    <div class="stack-sm">
      ${FUTURE_SPACES_PREVIEW.map((sp) => `<div class="panel panel-pad" style="opacity:0.78">
        <div class="row-between"><strong>${esc(sp.label)}</strong><span class="tag">规划中</span></div>
        <div class="muted" style="margin-top:4px">${esc(sp.desc)}</div>
      </div>`).join("")}
    </div>
  </div>`
}
export function prioritySwitcherView() {
  const { activeMaterials:active, focusMaterial } = spaceHome(state.spaceId)
  return `<div class="stack"><p class="muted">选择一套在学资料作为当前主线；它会自动排到「今日学习」首屏。</p>
    <div class="track-list">${active.map((m,idx) => {
      const current = focusMaterial?.seriesId === m.seriesId
      return `<div class="track-row"><div class="track-material">${resourceThumb(m)}
        <div><div class="row"><span class="track-seq">${esc(idx+1)}</span><strong>${esc(m.title)}</strong></div>
          <div class="muted">${esc(m.currentLesson?.title ?? m.currentWork?.title ?? "已完成")}</div>
        </div></div>
        ${current ? '<span class="tag tag-space">当前主线</span>' : btn("setMainline","设为主线",m.seriesId,"primary btn-sm")}
      </div>`
    }).join("") || '<div class="panel-pad muted">当前空间暂无在学资料。</div>'}</div>
    <div>${btn("switchTab", "前往完整学习计划工作台 →", "plan:schedule", "outline")}</div>
  </div>`
}
export function memberSwitcherView() {
  return `<div class="stack">
    <p class="muted">多人共用设备或个人多场景自学时，可随时切换当前学习者档案。</p>
    <div class="stack-sm">
      ${state.members.map((m) => `<button type="button" class="quiz-option" data-action="switchMember" data-value="${esc(m.learnerId)}" aria-pressed="${m.learnerId === state.learnerId}">
        <span class="option-key">${esc(m.displayName[0])}</span>
        <div style="flex:1">
          <strong>${esc(m.displayName)}</strong>
          <div class="muted">${esc(m.role)}</div>
        </div>
        ${m.learnerId === state.learnerId ? '<span class="tag tag-mastered">当前档案</span>' : ""}
      </button>`).join("")}
    </div>
    <div>${btn("openSettings", "管理成员档案", "", "outline btn-sm", "settings")}</div>
  </div>`
}

export function offlineCheckinDrawerView({ works = [], work, series, concepts = [] } = {}) {
  if (!work) return '<p class="muted">当前空间没有可登记的资料。</p>'
  const subjectId = work.subjectId ?? series?.subjectId ?? state.subjectId
  const chip = c => check('offlineStuck',c.conceptId,c.displayText)
  return `<div class="stack">
    <div class="offline-value-note">保存会将本节标为已完成。阅读百分比会写入备注，勾选的卡点将用于后续复习。</div>
    ${works.length ? `<label class="stack-sm">选择资料条目<select id="offlineWorkSelect">${options(works.map(w =>
      [w.workId,w.title]),work.workId)}</select></label>` : `<h3>${esc(work.title)}</h3>`}
    <label class="stack-sm"><span>本次完成进度 <output id="offlinePctLabel">100%</output></span>
      <input type="range" id="offlinePctRange" min="25" max="100" step="25" value="100"></label>
    ${concepts.length ? `<div class="stack-sm">标记需巩固的卡点（可选 0–3 个）
      <div class="row">${concepts.slice(0,12).map(chip).join('')}</div>
      ${concepts.length > 12 ? `<details class="parent-note"><summary>展开更多词汇</summary>
        <div class="row">${concepts.slice(12).map(chip).join('')}</div></details>` : ''}</div>` : ''}
    <label class="stack-sm">顺手加入${esc(deckLabel(subjectId))}（选填，多个用空格或逗号分隔）<input id="offlineDeckWords" placeholder="${subjectId === 'english' ? '例如：looked, firefighter' : subjectId === 'math' ? '例如：长方形面积公式' : '例如：床前明月光'}"></label>
    <label class="stack-sm">学习备注（选填）<input id="offlineNote"></label>
    <footer class="drawer-foot row-between">${btn('closeDrawer','取消','','ghost')}
      ${btn('saveOfflineCheckin','保存进度记录','','primary','check')}</footer></div>`
}

async function offlineWorks() {
  const groups = await Promise.all(subjectIds().map(async sid => {
    const { active, paused, available, completed = [] } = await api.playlists({},sid)
    const unique = [...new Map([...active,...paused,...available,...completed].map(c => [c.seriesId,c])).values()]
    return Promise.all(unique.map(async c => {
      const { catalogWorks } = await api.playlist(c.seriesId,sid)
      return catalogWorks.map(w => ({ ...w, subjectId:sid, title:c.title + ' · ' + w.title }))
    }))
  }))
  return groups.flat(2)
}

export function bookActions({ openDrawer, ask, refresh, render }) {
  let receipt, book
  async function openOfflineCheckin(id, el, works = []) {
    if (!id) works = await offlineWorks()
    const workId = id || works[0]?.workId
    const data = workId ? await api.work(workId) : {}
    if (el?.id === 'offlineWorkSelect' && (!el.isConnected || el.value !== id)) return
    openDrawer('offline_checkin','登记线下进度',offlineCheckinDrawerView({ ...data, works }))
    const select = byId('offlineWorkSelect')
    if (select) select.onchange = () => {
      const save = document.querySelector('[data-action="saveOfflineCheckin"]')
      save.disabled = true
      openOfflineCheckin(select.value,select,works).catch(error => {
        select.value = workId
        save.disabled = false
        toast(error.message)
      })
    }
    const range = byId('offlinePctRange')
    if (!range) return
    range.oninput = () => { byId('offlinePctLabel').value = range.value + '%' }
    for (const chip of document.getElementsByName('offlineStuck')) chip.onchange = () => {
      if (checked('offlineStuck').length > 3) {
        chip.checked = false
        toast('最多选 3 个卡点')
      }
    }
    book = { ...data.work, subjectId:data.work.subjectId ?? data.series?.subjectId ?? state.subjectId }
  }
  return {
    openOfflineCheckin,
    openSpaceSwitcher:() => openDrawer('space_switcher','切换学习空间',spaceSwitcherView()),
    openMemberSwitcher:() => openDrawer('member_switcher','切换学习者档案',memberSwitcherView()),
    openPriorityDrawer:() => openDrawer('priority_switcher','更换主线',prioritySwitcherView()),
    selectReviewDuration(value) { state.reviewMinutesDraft = Number(value); render() },
    async saveOfflineCheckin(_,el = document.querySelector('[data-action="saveOfflineCheckin"]')) {
      const focusIds = checked('offlineStuck')
      const { workId,title,subjectId } = book
      const words = [...new Set(byId('offlineDeckWords').value.trim().split(/[,，、\s]+/).filter(Boolean))]
      const note = ['阅读进度 ' + byId('offlinePctRange').value + '%',byId('offlineNote').value.trim()].filter(Boolean).join(' · ')
      el.disabled = true
      try {
        const result = await api.paper({ workId, stuckConceptIds:focusIds, stuckPolarity:'hesitation_or_hint', note })
        if (words.length) {
          try {
            const { items } = await api.addDeckBatch({ words,workId,source:'offline_checkin' },subjectId)
            toast('已收录到'+deckLabel(subjectId)+'：'+items.length+' 项')
          } catch (error) { toast('进度已保存，速记本未全部保存：'+error.message) }
        }
        receipt = { ...result,subjectId,focusIds,excerpt:title }
        await refresh?.()
        openDrawer('offline_checkin','已保存记录',btn('quickCheck','开启 3 分钟语音抽查','','primary','mic'))
      } finally { el.disabled = false }
    },
    quickCheck:() => ask(receipt,'请做一次 3 分钟语音抽查，围绕本次阅读和卡点，每次只问一题。')
  }
}
