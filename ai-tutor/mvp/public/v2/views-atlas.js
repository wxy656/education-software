import { state as s, subjectIds } from './state.js'
import { api } from './api.js'
import { btn, byId, esc, fmtPct, pills, safeHref, spaceConfig, toast } from './dom.js'
import { syncHash } from './router.js'
import { question } from './questions.js'
import { exerciseStage, loadSet } from './exercises.js'
import { openTutorDrawer, stopSpeech } from './tutor.js'

const colors = ['var(--space-accent)','#d4892a','#18856b','#c75b46','#3b6fd8']
const statuses = [['unreviewed','未复习'],['needs_work','需巩固'],['reviewed','已点亮']]
const signs = { reviewed:'✓',needs_work:'!',unreviewed:'' }
const scope = () => ({ seriesId:s.atlasSeriesId })
const detail = id => api.atlasNode(id,scope(),s.atlasSubjectId)

export async function loadAtlas() {
  const ids = subjectIds()
  if (!ids.includes(s.atlasSubjectId)) s.atlasSubjectId = s.subjectId
  const [overview,module] = await Promise.all([
    api.atlas(scope(),s.atlasSubjectId),
    s.atlasModuleId ? api.atlasModule(s.atlasModuleId,{ ...scope(),groupId:s.atlasGroupId },s.atlasSubjectId) : null
  ])
  s.atlasData = overview
  s.atlasModuleData = module
}

function ring(p,symbol = fmtPct(p.reviewedRatio)) {
  const green = p.reviewedRatio*100, amber = p.needsWorkRatio*100
  const visualWidth = [...symbol].reduce((width,ch) => width + (ch.codePointAt(0) < 128 ? 1 : 2),0)
  return `<span class="atlas-ring"><svg viewBox="0 0 46 46" aria-hidden="true">
    <g fill="none" stroke-width="4" transform="rotate(-90 23 23)">
      <circle cx="23" cy="23" r="20" stroke="var(--sem-idle)"/>
      <circle cx="23" cy="23" r="20" pathLength="100" stroke="var(--sem-mastered)" stroke-dasharray="${esc(green)} 100"/>
      <circle cx="23" cy="23" r="20" pathLength="100" stroke="var(--sem-review)" stroke-dashoffset="${esc(-green)}" stroke-dasharray="${esc(amber)} 100"/>
    </g></svg><b class="${visualWidth > 4 ? 'small' : ''}">${esc(symbol)}</b></span>`
}

function progress(p) {
  return `<div class="atlas-progress">${ring(p)}<span>已点亮 ${esc(p.reviewedCount)} / ${esc(p.totalCount)}<br>需巩固 ${esc(p.needsWorkCount)}</span></div>`
}

function nodeButton(n,kind,body,style = '') {
  return `<button class="atlas-${esc(kind)} ${esc(n.status)}" data-action="atlasOpen" data-value="${esc(n.nodeId)}"
    data-focus-id="atlas:${esc(n.nodeId)}" style="${esc(style)}" title="${esc([n.title,n.subtitle].filter(Boolean).join(' · '))}">
    ${body}<span class="atlas-label">${esc(n.title)}${n.hasChildren ? ' ▸' : ''}</span></button>`
}

function tracks(lanes,edges,full) {
  const cols = full ? 5 : 4, width = full ? 900 : 600
  const points = new Map(), lines = [], stations = []
  let row = 0
  lanes.forEach(({ nodes,label,color }) => {
    let path = ''
    nodes.forEach((n,i) => {
      const col = i%cols, reverse = Math.floor(i/cols)%2
      if (i && !col) row++
      const x = (0.5+(reverse ? cols-1-col : col))*width/cols, y = row*64+18
      path += !i ? `M${x} ${y}` : col ? ` H${x}` : ` A32 32 0 0 ${reverse ? 1 : 0} ${x} ${y}`
      points.set(n.nodeId,{ x,y })
      stations.push(nodeButton(n,'station',`<i>${esc(signs[n.status])}</i>`,
        `left:${x/width*100}%;top:${y}px;--rail:${color};width:${95/cols}%`))
    })
    lines.push(`<path d="${esc(path)}" stroke="${esc(color)}" stroke-width="4"><title>${esc(label)}</title></path>`)
    row++
  })
  const links = edges.map(e => {
    const a = points.get(e.fromNodeId), b = points.get(e.toNodeId)
    if (!a || !b || e.kind === 'progression') return ''
    const mid = a.y === b.y ? a.y-22 : (a.y+b.y)/2
    return `<path stroke="#91a3b9" stroke-opacity="0.32" stroke-width="1.5" stroke-dasharray="4 4" d="${esc(`M${a.x} ${a.y} C${a.x} ${mid} ${b.x} ${mid} ${b.x} ${b.y}`)}"/>`
  })
  const legend = full ? `<div class="row atlas-legend">${lanes.map(l =>
    `<span style="color:${esc(l.color)}">━ ${esc(l.label)}</span>`).join('')}</div>` : ''
  return `${legend}<div class="atlas-map" style="height:${esc(row*64)}px;zoom:${esc(full ? s.atlasZoom : Math.min(1,3/row))}">
    <svg viewBox="0 0 ${esc(width)} ${esc(row*64)}" preserveAspectRatio="none" fill="none">${links.join('')}${lines.join('')}</svg>
    ${stations.join('')}</div>`
}

function empty(m) {
  const sketch = m.kind === 'path_track' ? '<path d="M25 30H255a25 25 0 0 1 0 50H25"/>'
    : Array.from({ length:5 },(_,i) => m.kind === 'medallion_grid'
      ? `<circle cx="${esc(30+i*60)}" cy="56" r="21" stroke-dasharray="85 5 37 5"/>`
      : `<path transform="translate(${esc(6+i*59)} ${esc(30+i%2*23)})" d="M12 0h25a12 12 0 0 1 0 24H18l-8 7v-7A12 12 0 0 1 12 0Z"/>`).join('')
  return `<div class="atlas-empty"><svg viewBox="0 0 300 110" fill="none" stroke="currentColor" stroke-width="4">${sketch}</svg>${esc(m.emptyHint)}</div>`
}

function visual(m,full = false) {
  if (!m.nodes.length) return empty(m)
  const nodes = full ? m.nodes.filter(n => (s.atlasStatusFilter === 'all' || n.status === s.atlasStatusFilter)
    && [n.title,n.subtitle,n.shortSymbol].join(' ').toLowerCase().includes(s.atlasQuery.trim().toLowerCase()))
    : m.nodes.slice(0,m.kind === 'path_track' ? 12 : 10)
  if (!nodes.length) return '<p class="muted">没有符合条件的知识点</p>'
  if (m.kind === 'medallion_grid') return `<div class="atlas-medals">${nodes.map(n => nodeButton(n,'medallion',
    ring(n.progress,n.shortSymbol || (n.progress.reviewedRatio ? fmtPct(n.progress.reviewedRatio) : n.title.slice(0,2))))).join('')}</div>`
  const visible = new Map(nodes.map(n => [n.nodeId,n]))
  const lanes = m.lanes?.length ? m.lanes.map((lane,i) => ({ label:lane.label,color:colors[i%colors.length],
    nodes:lane.nodeIds.map(id => visible.get(id)).filter(Boolean) })).filter(l => l.nodes.length)
    : [{ nodes,label:m.title,color:colors[0] }]
  if (m.kind === 'path_track') return tracks(lanes,m.edges ?? [],full)
  return `<div class="atlas-stream">${lanes.map(l => `<div class="atlas-lane" style="--rail:${esc(l.color)}">
    <strong>${esc(l.label)}</strong><div>${l.nodes.map(n => nodeButton(n,'capsule',esc(signs[n.status]))).join('')}</div></div>`).join('')}</div>`
}

function panel(m) {
  const unit = m.kind === 'path_track' ? '站' : m.moduleId === 'vocab_clusters' ? '词簇' : m.kind === 'medallion_grid' ? '枚' : '组'
  return `<section class="atlas-panel"><div class="atlas-heading">${m.totalNodeCount
    ? btn('atlasModule',m.title,m.moduleId,'ghost') + btn('atlasModule','展开完整全图 ↗ · 共 '+m.totalNodeCount+' '+unit,m.moduleId,'ghost btn-sm')
    : `<h3>${esc(m.title)}</h3>`}</div><div class="atlas-scroll">${visual(m)}</div></section>`
}

function modulePage(m) {
  return `<div class="row">${btn('atlasModule','← 返回知识图鉴')}<h2>${esc([m.title,m.groupTitle].filter(Boolean).join(' · '))}</h2>
    ${progress(m.progress)}<span class="muted">${esc(m.subjectLabel)} · ${esc(m.activeScope.label)}</span></div>
    <div class="row">${btn('atlasStart','⚡ 快速过卡','module','primary')}${btn('atlasTest','✍️ 专题测验','module')}
      ${btn('atlasConfirm','↻ 重置本板块','module','ghost')}</div>
    <div class="atlas-notice" role="status"></div>
    ${m.subgroups?.length ? pills('atlasGroup',[['','全部'],...m.subgroups.map(g => [g.groupId,g.title])],s.atlasGroupId,'分组') : ''}
    <div class="row">${pills('atlasFilter',[['all','全部'],...statuses],s.atlasStatusFilter,'复习状态')}
      <input type="search" id="atlasSearch" aria-label="搜索知识点" placeholder="搜索知识点" value="${esc(s.atlasQuery)}">
      ${m.kind === 'path_track' ? btn('atlasZoom','−',-1)+btn('atlasZoom',fmtPct(s.atlasZoom),0)+btn('atlasZoom','+',1) : ''}</div>
    <div class="atlas-scroll atlas-full" id="atlasResults">${visual(m,true)}</div>`
}

export function atlasView() {
  const a = s.atlasData
  return `<section class="atlas-poster stack" data-space="${esc(s.atlasSubjectId)}">
    <svg class="atlas-tree" viewBox="0 0 600 360" aria-hidden="true" stroke="currentColor" fill="none">
      <path d="M300 360V120M300 250Q240 120 80 120M300 200Q420 40 530 85M300 160Q250 60 170 45" stroke-width="5"/>
      <ellipse cx="300" cy="150" rx="270" ry="104" stroke-dasharray="4 6"/>
      <circle cx="80" cy="120" r="17"/><circle cx="530" cy="85" r="21"/><circle cx="170" cy="45" r="14"/></svg>
    ${s.atlasModuleId ? modulePage(s.atlasModuleData) : `<div class="row"><h2>${esc(a.subjectLabel)} · 知识图鉴</h2>
      <span class="tag tag-space">第 ${esc(a.round.roundNumber)} 轮</span>${progress(a.progress)}
      ${s.spaceId === 'all' ? pills('atlasSubject',subjectIds().map(id => [id,spaceConfig(id).label]),s.atlasSubjectId,'图鉴学科') : ''}</div>
      ${pills('atlasSeries',a.scopes.map(o => [o.scopeKey,o.label]),s.atlasSeriesId,'来源范围')}
      <div class="atlas-grid-l0">${a.modules.filter(m => !m.hiddenByGenre).map(panel).join('')}</div>`}
    ${!s.atlasModuleId && a.progress.totalCount > 0 ? btn('atlasConfirm','→ 开启新一轮',s.atlasSeriesId === 'all' ? 'subject' : 'series','outline atlas-round') : ''}
    </section>`
}

function traps(list) {
  return list.length ? `<section class="atlas-traps stack-sm"><strong>易错雷区</strong>${list.map(t =>
    `<div>${esc(t.description)}<p>${t.exampleWrong ? '✗ '+esc(t.exampleWrong) : ''} ${t.exampleRight ? '✓ '+esc(t.exampleRight) : ''}</p>${esc(t.remediationGuidance)}</div>`).join('')}</section>` : ''
}

function meaning(item) {
  return `<p>${esc(item.meaningBrief)}</p>${item.examples.slice(0,2).map(e => `<p class="muted">${esc(e)}</p>`).join('')}`
}

export function atlasNodeView(n) {
  return `<div class="stack"><div class="row">${progress(n.progress)}${esc(n.subtitle)}</div>
    <div class="row">${btn('atlasStart','⚡ 快速过卡','node','primary')}${btn('atlasTest','✍️ 刷题检验','node')}
      ${btn('atlasOral','✦ AI 语音抽查','','soft')}</div><div class="atlas-notice" role="status"></div>
    <div class="row">${btn('atlasAll','全部点亮')}${btn('atlasConfirm','↻ 重置本组','node','ghost')}
      ${n.childGroupId ? btn('atlasChild','进入子簇全屏页 ↗',n.childGroupId) : ''}</div>
    ${n.ordinarySummaryClue ? `<small class="atlas-clue">平时参考线索：${esc(n.ordinarySummaryClue)}（不影响本轮图鉴点亮）</small>` : ''}
    ${traps(n.traps)}
    ${n.items.map(i => `<article class="atlas-entry"><div><strong>${esc(i.displayText)}</strong>${btn('speak','🔊',i.displayText,'ghost btn-sm')}
      ${meaning(i)}<small class="muted">${esc(i.ordinaryClue)}</small></div>
      <div class="atlas-marks row" data-concept="${esc(i.conceptId)}">${statuses.map(([id,label]) =>
        `<button class="btn btn-outline btn-sm" data-action="atlasMark" data-value="${esc(id)}" aria-label="${esc(label)}" title="${esc(label)}"
          data-focus-id="${esc(i.conceptId+':'+id)}" aria-pressed="${i.status === id}">${esc(signs[id] || '○')}</button>`).join('')}</div></article>`).join('')}
    ${n.replayAnchors.length ? `<strong>旧课回看 · 只读</strong>${n.replayAnchors.map((a,i) =>
      btn('atlasReplay',({video:'▶ 回看',reader_page:'📖 翻看',audio_clip:'🔊 听'})[a.kind]+a.label,i)).join('')}` : ''}
    ${n.paperBookHint ? `<p class="atlas-clue">📖 ${esc(n.paperBookHint)}</p>` : ''}
    </div>`
}

export function atlasReplayView({ anchor:a,page }) {
  let media
  if (a.kind === 'video') media = `<video controls playsinline src="${safeHref(a.mediaUrl)}">
    ${a.subtitleUrl ? `<track kind="subtitles" srclang="en" default src="${safeHref(a.subtitleUrl)}">` : ''}</video>`
  else if (a.kind === 'audio_clip') media = `<audio id="atlasAudio" controls src="${safeHref(a.audioUrl)}"></audio>`
  else if (page) {
    const lines = page.sentences.length ? page.sentences.map(l => l.text) : [page.text]
    media = (page.imageRelPath ? `<img src="${safeHref(page.imageRelPath)}" alt="绘本插图">` : '') +
      lines.filter(Boolean).map(text => `<p>${esc(text)} ${btn('speak','🔊 朗读',text,'ghost')}</p>`).join('')
  } else {
    const url = safeHref(a.mediaUrl+'#page='+a.pageNumber)
    media = `<a href="${url}" target="_blank" rel="noopener">打开教材 PDF · 第 ${esc(a.pageNumber)} 页 ↗</a><iframe title="教材 PDF" src="${url}"></iframe>`
  }
  return `<div class="atlas-replay stack">${btn('atlasDetail','← 返回知识点详情')}<strong>${esc(a.label)}</strong>${media}<p>${esc(a.quote)}</p></div>`
}

export function atlasScanView(scan) {
  const { cards,index,back,quiz,node } = scan
  const exit = node ? btn('atlasDetail','← 返回知识点详情') : btn('closeDrawer','返回全图')
  if (index === cards.length) return `<h2>过卡完成 · 共 ${esc(index)} 项</h2>${exit}`
  const { item,traps:list } = cards[index]
  return `<div class="atlas-card stack"><div class="row-between">第 ${esc(index+1)} / ${esc(cards.length)} 项 ${exit}</div>
    ${quiz ? question(quiz.questions[0],quiz.drafts[0])+btn('saveAnswer','提交答案','','primary')+btn('atlasFlip','返回卡片') :
      `<h1>${esc(item.displayText)}</h1>${btn('speak','🔊 听发音',item.displayText,'ghost')}
      ${back ? `${meaning(item)}${traps(list)}<div class="row">${btn('atlasRate','✓ 已点亮','reviewed','primary')}
        ${btn('atlasRate','◐ 需巩固','needs_work')}${btn('atlasSingle','✍️ 原地测 1 题')}</div><div class="atlas-notice" role="status"></div>`
        : btn('atlasFlip','看释义与例句','','primary')}`}</div>`
}

export function searchAtlas(value) {
  s.atlasQuery = value
  byId('atlasResults').innerHTML = visual(s.atlasModuleData,true)
}

export function atlasActions({ openDrawer,closeDrawer,render,switchTab,focus }) {
  function navigate(moduleId = '',groupId = '') {
    closeDrawer()
    Object.assign(s,{ atlasModuleId:moduleId,atlasGroupId:groupId,atlasQuery:'',atlasStatusFilter:'all',atlasZoom:1 })
    syncHash(s,{ push:true })
    window.scrollTo(0,0)
    return switchTab('plan')
  }
  function showNode() {
    s.atlasScan = s.atlasReplay = null
    stopSpeech()
    openDrawer('atlas_node',s.atlasNode.title,atlasNodeView(s.atlasNode))
  }
  async function openNode(id) {
    const m = s.atlasModuleData ?? s.atlasData.modules.find(m => m.nodes.some(n => n.nodeId === id))
    const summary = m?.nodes.find(n => n.nodeId === id)
    const node = await detail(id)
    s.atlasNode = { ...node,childGroupId:summary?.childGroupId }
    showNode()
  }
  async function refresh(node = false) {
    const poster = document.querySelector('.atlas-poster')
    const current = s.atlasNode
    const [,updated] = await Promise.all([loadAtlas(),node && detail(current.nodeId)])
    if (!poster.isConnected) return
    const scroll = byId('atlasResults')
    poster.outerHTML = atlasView()
    if (scroll) byId('atlasResults').scrollTo(scroll.scrollLeft,scroll.scrollTop)
    if (updated && s.drawer && current === s.atlasNode) {
      const top = document.querySelector('.drawer-panel')?.scrollTop
      const id = document.activeElement?.dataset?.focusId
      Object.assign(current,updated)
      showNode()
      focus.restore(id)
      const panel = document.querySelector('.drawer-panel')
      if (panel && top != null) panel.scrollTop = top
    }
  }
  function mark(items,status,markSource = 'manual') {
    return api.atlasMarks({ scopeKey:s.atlasSeriesId,marks:items.map(({ conceptId }) => ({ conceptId,status,markSource })) },s.atlasSubjectId)
  }
  async function markAll(status,source) {
    await mark(s.atlasNode.items,status,source)
    await refresh(true)
  }
  function showCard() {
    stopSpeech()
    openDrawer('atlas_node','⚡ 快速过卡',atlasScanView(s.atlasScan))
  }
  async function prepareCard(scan,index) {
    const card = scan.cards[index]
    if (card && !card.item) {
      const n = await detail(card.nodeId)
      const items = new Map(n.items.map(i => [i.conceptId,i]))
      for (const c of scan.cards) if (c.nodeId === n.nodeId) {
        c.item = items.get(c.conceptId)
        c.traps = n.traps
      }
    }
  }
  async function nextCard(result) {
    const scan = s.atlasScan
    if (result) toast(result.attempt.correctItems ? '答对了 · 已点亮' : '答错了 · 需巩固')
    await Promise.all([refresh(),prepareCard(scan,scan.index+1)])
    if (scan !== s.atlasScan) return
    scan.index++
    scan.back = false
    scan.quiz = null
    showCard()
  }
  async function quiz(input) {
    const notice = document.querySelector('.drawer-panel .atlas-notice') ?? document.querySelector('.atlas-notice')
    const result = await api.atlasQuiz({ ...scope(),...input },s.atlasSubjectId)
    if (!notice.isConnected) return
    if (!result.available) {
      notice.textContent = result.guidanceHint
      return
    }
    return result.set.setId
  }
  return {
    atlasMode(mode) { s.insightsMode = mode; return navigate() },
    atlasSubject(id) { s.atlasSubjectId = id; s.atlasSeriesId = 'all'; return navigate() },
    atlasSeries(id) { s.atlasSeriesId = id; return navigate() },
    atlasModule:id => navigate(id),
    atlasGroup:id => navigate(s.atlasModuleId,id),
    atlasChild:id => navigate(s.atlasNode.moduleId,id),
    atlasFilter(status) { s.atlasStatusFilter = status; render() },
    atlasZoom(delta) {
      s.atlasZoom = +delta ? Math.max(.6,Math.min(2,Math.round(s.atlasZoom*10+Number(delta))/10)) : 1
      render()
    },
    atlasOpen:openNode,
    async atlasDetail() {
      if (s.atlasScan) return openNode(s.atlasNode.nodeId)
      showNode()
    },
    async atlasMark(status,el) {
      await mark([{ conceptId:el.closest('[data-concept]').dataset.concept }],status)
      await refresh(true)
    },
    atlasAll:() => markAll('reviewed'),
    atlasPass:status => markAll(status,'ai_oral'),
    atlasOral() {
      const n = s.atlasNode
      const excerpt = [n.title,n.subtitle,...n.items.map(i => i.displayText+' · '+i.meaningBrief),
        ...n.traps.map(t => [t.description,t.exampleWrong,t.exampleRight,t.remediationGuidance].join(' · '))].filter(Boolean).join('\n')
      return openTutorDrawer(openDrawer,{ mode:'atlas',subjectId:s.atlasSubjectId,excerpt,
        prompt:'请对「'+n.title+'」进行语音抽查。依据上面的规则和易错点，每次只问一题，等我回答后再纠错，最后给出是否通过的建议。' })
    },
    atlasConfirm(type) {
      const a = s.atlasData
      const label = [a.activeScope.label,type === 'module' && s.atlasModuleData.title,
        type === 'node' && s.atlasNode.title].filter(Boolean).join(' · ')
      openDrawer('atlas_reset','确认重置',`<p>将清除「${esc(label)}」范围内的图鉴标记，共用知识点会同步复原。绝不删除平时课程进度与 FSRS 记录。</p>
        <div class="row">${btn('closeDrawer','取消')}${btn('atlasReset','确认重置',type,'primary')}</div>`)
    },
    async atlasReset(type) {
      await api.atlasReset({ ...scope(),scope:type,moduleId:type === 'module' ? s.atlasModuleId : undefined,
        nodeId:type === 'node' ? s.atlasNode.nodeId : undefined },s.atlasSubjectId)
      await refresh(type === 'node')
      if (type !== 'node') closeDrawer()
    },
    async atlasReplay(index) {
      const anchor = s.atlasNode.replayAnchors[index]
      let page
      if (anchor.kind === 'reader_page') {
        try {
          const { pack } = await api.reader(anchor.workId)
          page = pack.pages.find(p => p.pdfPage === anchor.pageNumber || p.pageNumber === anchor.pageNumber)
        } catch (error) { if (error.status !== 404) throw error }
      }
      if (s.drawer !== 'atlas_node') return
      stopSpeech()
      s.atlasReplay = { anchor,page }
      openDrawer('atlas_node','旧课回看 · 只读',atlasReplayView(s.atlasReplay))
      const audio = byId('atlasAudio')
      if (audio && anchor.startMs != null) {
        const start = anchor.startMs/1000, end = (anchor.endMs ?? NaN)/1000
        if (audio.readyState >= 1) audio.currentTime = start
        else audio.onloadedmetadata = () => { audio.currentTime = start }
        audio.onplay = () => { if (Number.isFinite(end) && audio.currentTime >= end) audio.currentTime = start }
        audio.ontimeupdate = () => {
          if (audio.currentTime < start) audio.currentTime = start
          if (Number.isFinite(end) && audio.currentTime >= end) audio.pause()
        }
      }
    },
    async atlasStart(type) {
      const node = type === 'node'
      const cards = node ? s.atlasNode.items.map(item => ({ item,traps:s.atlasNode.traps })) :
        [...new Map(s.atlasModuleData.nodes.flatMap(n => n.conceptIds.map(conceptId =>
          [conceptId,{ conceptId,nodeId:n.nodeId }]))).values()]
      const scan = { node,cards,index:0,back:false }
      await prepareCard(scan,0)
      s.atlasScan = scan
      showCard()
    },
    atlasFlip() { Object.assign(s.atlasScan,{ back:true,quiz:null }); showCard() },
    async atlasRate(status) {
      const scan = s.atlasScan
      await mark([scan.cards[scan.index].item],status,'quick_scan')
      if (scan === s.atlasScan) await nextCard()
    },
    async atlasSingle() {
      const scan = s.atlasScan
      const id = await quiz({ conceptIds:[scan.cards[scan.index].item.conceptId],maxItems:1 })
      if (!id) return
      scan.quiz = await exerciseStage(id)
      if (scan === s.atlasScan) showCard()
    },
    atlasShowCard:showCard, atlasScored:nextCard,
    async atlasTest(type) {
      const nodeId = type === 'node' ? s.atlasNode.nodeId : undefined
      const moduleId = s.atlasModuleId, groupId = s.atlasGroupId
      const id = await quiz(nodeId ? { nodeId } : { moduleId,conceptIds:groupId
        ? [...new Set(s.atlasModuleData.nodes.flatMap(n => n.conceptIds))] : undefined })
      if (!id) return
      s.atlasQuizReturn = { subjectId:s.atlasSubjectId,...scope(),moduleId,groupId,nodeId }
      await loadSet(id)
      syncHash({ ...s,layer:'L2',stageKind:'quiz' },{ push:true })
      render('quiz')
    },
    async atlasReturn() {
      const { subjectId,seriesId,moduleId,groupId,nodeId } = s.atlasQuizReturn ??
        { subjectId:s.stage.set.subjectId,seriesId:'all',moduleId:'',groupId:'' }
      Object.assign(s,{ atlasSubjectId:subjectId,atlasSeriesId:seriesId,atlasModuleId:moduleId,atlasGroupId:groupId,
        insightsMode:'atlas',planSubTab:'insights' })
      await switchTab('plan')
      if (nodeId) await openNode(nodeId)
    }
  }
}
