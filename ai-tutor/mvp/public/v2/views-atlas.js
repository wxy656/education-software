import { state as s, subjectIds } from './state.js'
import { api } from './api.js'
import { icon } from './icons.js'
import { btn, byId, esc, fmtPct, materialGenreLabel, pills, safeHref, spaceConfig, toast } from './dom.js'
import { syncHash } from './router.js'
import { question } from './questions.js'
import { exerciseStage, loadSet } from './exercises.js'
import { openTutorDrawer, stopSpeech } from './tutor.js'

const colors = ['var(--space-accent)','#d4892a','#18856b','#c75b46','#3b6fd8']
const statuses = [['unreviewed','未复习'],['needs_work','需巩固'],['reviewed','已点亮']]
const signs = { reviewed:'✓',needs_work:'!',unreviewed:'' }
const scope = () => ({ seriesId:s.atlasSeriesId })
const detail = (id,params) => api.atlasNode(id,{ ...scope(),...params },s.atlasSubjectId)
const pageSize = 30

function selected(m,overlay = true) {
  const route = overlay && m.overlays?.find(o => o.overlayId === s.atlasOverlay)
  const q = s.atlasQuery.trim().toLowerCase()
  return m.nodes.filter(n => (s.atlasStatusFilter === 'all' || n.status === s.atlasStatusFilter)
    && (!s.atlasMistakes || n.hasOrdinaryMistake)
    && (!route || route.nodeIds.includes(n.nodeId))
    && (!q || (s.atlasMatches ? s.atlasMatches.nodeIds.includes(n.nodeId)
      : [n.title,n.subtitle,n.shortSymbol].join(' ').toLowerCase().includes(q))))
}

function targets(m,nodes = selected(m)) {
  const cards = new Map()
  for (const n of nodes) {
    const reviewed = new Set(n.reviewedConceptIds)
    n.conceptIds.forEach((conceptId,index) => cards.set(conceptId,{
      conceptId,nodeId:n.nodeId,moduleId:m.moduleId,page:Math.floor(index/pageSize)+1,reviewed:reviewed.has(conceptId)
    }))
  }
  return cards
}

function searchBox() {
  return `<input type="search" id="atlasSearch" data-focus-id="atlasSearch" aria-label="全图搜索" placeholder="搜索单词、站台或知识点" value="${esc(s.atlasQuery)}">
    <div id="atlasHits" aria-live="polite">${hitList()}</div>`
}

function hitList() {
  const result = s.atlasMatches
  if (!result) return ''
  return `<small>全图共 ${result.totalCount} 项</small>${result.hits.map((h,i) =>
    btn('atlasHit',[h.displayText,h.meaningBrief,h.moduleTitle,h.nodeTitle,h.platformTitle].filter(Boolean).join(' · '),i,'ghost')).join('')}`
}

function metro(m,nodes,full) {
  const outer = full || nodes.some(n => n.tier === 'extension')
  const cx = outer ? 560 : 370, cy = outer ? 290 : 210
  const rx = outer ? 196 : 168, ry = outer ? 102 : 92
  const route = full && m.overlays?.find(o => o.overlayId === s.atlasOverlay)
  const active = n => !route || route.nodeIds.includes(n.nodeId)
  const rails = [], stops = []
  const byAngle = new Map()
  for (const n of nodes) {
    const k = String(n.coords.angleDeg)
    if (!byAngle.has(k)) byAngle.set(k,[])
    byAngle.get(k).push(n)
  }
  for (const list of byAngle.values()) list.sort((a,b) => a.coords.ring - b.coords.ring)
  for (const n of nodes) {
    const { angleDeg,ring:r } = n.coords
    const angle = angleDeg*Math.PI/180
    const x = Math.cos(angle)*r*rx
    const y = Math.sin(angle)*(r < 1 ? 36 : r*ry)
    const idx = byAngle.get(String(angleDeg)).indexOf(n)
    const side = r < 1 ? (angleDeg === 0 ? 'north' : 'south')
      : angleDeg === 45 ? 'east'
      : Math.abs(Math.sin(angle)) > .9 ? (idx % 2 === 0 ? 'west' : 'east')
      : (idx % 2 === 0 ? 'north' : 'south')
    const ext = n.tier === 'extension'
    if (r > .35) rails.push(`<path d="M${cx+Math.cos(angle)*.35*rx} ${cy+Math.sin(angle)*36} L${cx+x} ${cy+y}"
      stroke="${esc(n.colorToken)}" stroke-width="${ext ? 3 : 6}" ${ext ? 'stroke-dasharray="6 5"' : ''} opacity="${active(n)?1:.15}"/>`)
    stops.push(`<button class="metro-stop ${side} ${n.status} ${ext?'extension':''} ${route ? active(n)?'on-route':'off-route':''}"
      data-action="atlasOpen" data-value="${esc(n.nodeId)}" data-focus-id="atlas:${esc(n.nodeId)}"
      data-related="${esc(n.relatedNodeIds.join(' '))}" style="left:${cx+x}px;top:${cy+y}px;--rail:${esc(n.colorToken)}">
      ${ring(n.progress,signs[n.status])}<span>${esc(n.title)} <small>${n.platformCount}台</small></span>${n.hasOrdinaryClue?'<i title="平时参考线索"></i>':''}</button>`)
  }
  return `<div class="metro" style="width:${cx*2}px;height:${cy*2}px;${full ? 'zoom:'+s.atlasZoom : ''}">
    <svg width="100%" height="100%" fill="none" aria-hidden="true">
    ${[1,2,3].map((z,i) => `<circle cx="${cx}" cy="${cy}" r="${cy*[.68,.88,1.08][i]}" stroke="#8e806428" stroke-dasharray="5 5"/>
      <text x="12" y="${cy*[.34,.18,.06][i]}" fill="#948979" font-size="12">Zone ${z}${z===3?'+':''}</text>`).join('')}
    <ellipse cx="${cx}" cy="${cy}" rx="${.35*rx}" ry="36" stroke="#334155" stroke-width="6"/>
    ${rails.reverse().join('')}</svg>${stops.join('')}</div>`
}

export function highlightAtlas(stop) {
  const related = stop?.dataset.related.split(' ') ?? []
  for (const el of document.querySelectorAll('.metro-stop')) {
    el.classList.toggle('related',related.includes(el.dataset.value))
    el.classList.toggle('selected',el === stop)
  }
}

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

function nodeButton(n,kind,body,style = '',label = n.title) {
  return `<button class="atlas-${esc(kind)} ${esc(n.status)}" data-action="atlasOpen" data-value="${esc(n.nodeId)}"
    data-focus-id="atlas:${esc(n.nodeId)}" style="${esc(style)}" title="${esc([n.title,n.subtitle].filter(Boolean).join(' · '))}">
    ${body}<span class="atlas-label">${esc(label)}${n.hasChildren ? ' ▸' : ''}</span></button>`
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

const badgeGlyph = sym => ({
  k_spellings:'c/k', long_e_digraphs:'ee/ea', long_vowel_sounds:'长元音', vce_pattern:'VCe',
  compound_words:'复合', suffixes:'后缀', inflectional_endings:'词尾', rhyming_words:'押韵',
  ending_ed:'-ed', ending_ing:'-ing', ending_s:'-s', ending_es:'-es', prefixes:'前缀', antonyms:'反义',
  medial_sounds:'中音', syllables:'音节', open_syllables:'开音节', closed_syllables:'闭音节',
  onset_and_rime:'首韵', double_consonants:'双写', alliteration:'头韵', onomatopoeia:'拟声',
  phoneme_isolation:'辨音', phoneme_substitution:'换音', phoneme_deletion:'删音',
  word_families:'词族', silent_letters:'静音', synonyms:'近义', names_spelling:'拼名',
  homophones:'同音', initial_sounds:'首音', final_sounds:'尾音',
}[sym] ?? sym.replace(/^short_/,''))

const topicIcons = {
  numbers_colors:'M12 3a9 9 0 1 0 0 18c3 0 1-4 3-5s6 1 6-4a9 9 0 0 0-9-9ZM7 10h1m3-3h1m4 2h1M6 14h1',
  school_classroom:'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14M5 9l4 1m6 0 4-1',
  family_body:'M9 4a3 3 0 1 0 .01 0M2 20v-3a7 6 0 0 1 12-4m3-5a2.5 2.5 0 1 0 .01 0M12 20a5 5 0 0 1 10 0',
  farm_animals:'M4 11V3l5 4q3-1 6 0l5-4v8a8 8 0 1 1-16 0ZM8 12v1m8-1v1m-5 3h2l-1 1Z',
  food_drinks:'M4 9q2-4 8-2 7-3 8 3 1 5-4 11l-4-1-4 1Q3 16 4 9Zm8-2q0-5 5-5-1 4-5 5Zm0 0L9 3',
  toys_birthday:'M4 11v10h16V11M2 7h20v4H2ZM12 7v14m0-14C3 8 5-3 12 7c7-10 9 1 0 0Z',
  outings_transport:'M3 16V9l3-5h12l3 5v7H3Zm0-7h18M6 16v3h2v-3m8 0v3h2v-3M6 13h2m8 0h2',
  sports_actions:'M12 2a10 10 0 1 0 .01 0M2 12h20M12 2v20M5 5q9 7 0 14M19 5q-9 7 0 14',
  home_rooms:'M2 11 12 3l10 8m-17-2v12h5v-7h4v7h5V9',
  clothes_holidays:'M8 3q4 7 8 0l6 4-3 5-2-1v10H7V11l-2 1-3-5Z'
}

function topicProgress(p) {
  return `<span class="topic-progress">${p.totalCount} 词 · ${fmtPct(p.reviewedRatio)}
    <span><i style="width:${p.reviewedRatio*100}%"></i><i style="width:${p.needsWorkRatio*100}%"></i></span></span>`
}

function topicCard(n) {
  const path = topicIcons[n.nodeId.split(':')[1]] ?? 'M12 2 2 7l10 5 10-5ZM2 12l10 5 10-5M2 17l10 5 10-5'
  return nodeButton(n,'topic-card',`<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"
    fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>${topicProgress(n.progress)}`)
}

function phonicsTile(n) {
  const [category,sound] = n.title.split(' · ')
  const [letters,ipa] = sound.split(' → ')
  const glyph = ipa && n.shortSymbol !== 'k_spellings' ? letters.replaceAll(' / ','/') : badgeGlyph(n.shortSymbol).replace(/_blends$/,'+')
  const label = ipa ? ipa.split(' 或 ')[0] : category === '辅音连缀' && !glyph.includes('+') ? '/'+glyph+'/' : category
  return nodeButton(n,'phonics-tile',`<i>${signs[n.status]}</i><b>${esc(glyph)}</b>`,'',label)
}

function visual(m,full = false) {
  if (!m.nodes.length) return empty(m)
  const nodes = full ? selected(m,false) : m.nodes.slice(0,m.kind === 'path_track' ? 12 : m.kind === 'metro_radial' ? 15 : 10)
  if (!nodes.length) return '<p class="muted">没有符合条件的知识点</p>'
  if (m.kind === 'metro_radial') return metro(m,nodes,full)
  if (m.moduleId === 'vocab_clusters') return `<div class="atlas-topics">${nodes.map(topicCard).join('')}</div>`
  if (m.moduleId === 'phonics') return `<div class="atlas-tiles">${nodes.map(phonicsTile).join('')}</div>`
  if (m.kind === 'medallion_grid') return `<div class="atlas-medals">${nodes.map(n => nodeButton(n,'medallion',
    ring(n.progress,n.shortSymbol ? badgeGlyph(n.shortSymbol) : (n.progress.reviewedRatio ? fmtPct(n.progress.reviewedRatio) : n.title.slice(0,2))))).join('')}</div>`
  const visible = new Map(nodes.map(n => [n.nodeId,n]))
  const lanes = m.lanes?.length ? m.lanes.map((lane,i) => ({ label:lane.label,color:colors[i%colors.length],
    nodes:lane.nodeIds.map(id => visible.get(id)).filter(Boolean) })).filter(l => l.nodes.length)
    : [{ nodes,label:m.title,color:colors[0] }]
  if (m.kind === 'path_track') return tracks(lanes,m.edges ?? [],full)
  return `<div class="atlas-stream">${lanes.map(l => `<div class="atlas-lane" style="--rail:${esc(l.color)}">
    <strong>${esc(l.label)}</strong><div>${l.nodes.map(n => nodeButton(n,'capsule',esc(signs[n.status]))).join('')}</div></div>`).join('')}</div>`
}

function panel(m) {
  const unit = ['metro_radial','path_track'].includes(m.kind) ? '站' : m.moduleId === 'vocab_clusters' ? '词簇' : m.kind === 'medallion_grid' ? '枚' : '组'
  return `<section class="atlas-panel"><div class="atlas-heading">${m.totalNodeCount
    ? btn('atlasModule',m.title,m.moduleId,'ghost') + btn('atlasModule','展开完整全图 ↗ · 共 '+m.totalNodeCount+' '+unit,m.moduleId,'ghost btn-sm')
    : `<h3>${esc(m.title)}</h3>`}</div><div class="atlas-scroll">${visual(m)}</div></section>`
}

function batchButtons(m) {
  const count = targets(m).size
  return [['atlasStart','⚡ 快速过卡'],['atlasTest','✍️ 专题测验']].map(([action,label]) =>
    `<button class="btn btn-${action==='atlasStart'?'primary':'outline'}" data-action="${action}" data-value="module"
      data-focus-id="${action}:module" ${count?'':'disabled'}>${label} (${count})</button>`).join('')
}

function scopeSelector(scopes,activeScope) {
  const [all,...options] = scopes
  const current = scopes.find(o => o.scopeKey === activeScope)
  const label = current.subLabel ? current.familyLabel+' · '+current.subLabel : current.label
  const tracks = { structured_textbook:'体系主课',chapter_book:'章节纸书',authentic_video:'视听动画' }
  const choice = (o,title) => `<button data-action="atlasSeries" data-value="${esc(o.scopeKey)}"
    data-focus-id="atlasSeries:${esc(o.scopeKey)}" aria-pressed="${o === current}">${esc(title)}</button>`
  return `<div class="atlas-scope-bar"><details id="atlasScope">
    <summary class="btn btn-outline" data-focus-id="atlasScope"><span>来源：${esc(label)}</span> ▾</summary>
    <div class="atlas-scope-popover"><div class="row">${choice(all,all.label)}
      <input type="search" id="atlasScopeSearch" aria-label="过滤系列" placeholder="搜索系列或级别"></div>
      ${[...Map.groupBy(options,o => o.genre)].map(([genre,items]) =>
        `<section><h3>${esc(tracks[genre] ?? materialGenreLabel(genre))}</h3>
          ${[...Map.groupBy(items,o => o.familyKey).values()].map(group =>
            `<div class="atlas-family"><strong>${esc(group[0].familyLabel)}</strong><div>
              ${group.map(o => choice(o,o.subLabel ?? '全部')).join('')}</div></div>`).join('')}</section>`).join('')}
    </div></details><small class="muted">${current.totalConceptCount} 项</small>
    ${current === all ? '' : btn('atlasSeries','切回全部','all','ghost btn-sm')}</div>`
}

function modulePage(m) {
  return `<header><div class="row">${btn('atlasModule','← 返回知识图鉴')}<span class="muted">知识图鉴 / ${esc(m.title)}</span></div>
    <div class="row"><h1>${esc([m.title,m.groupTitle].filter(Boolean).join(' · '))}</h1>${progress(m.progress)}</div></header>
    ${scopeSelector(s.atlasData.scopes,s.atlasSeriesId)}
    <div class="row"><div class="row" id="atlasBatch">${batchButtons(m)}</div>
      ${btn('atlasConfirm','↻ 重置本板块','module','ghost')}</div>
    <div class="atlas-notice" role="status"></div>
    ${m.subgroups?.length ? pills('atlasGroup',[['','全部'],...m.subgroups.map(g => [g.groupId,g.title])],s.atlasGroupId,'分组') : ''}
    <div class="row">${pills('atlasFilter',[['all','全部'],...statuses],s.atlasStatusFilter,'复习状态')}
      ${pills('atlasMistakes',[['yes','平时曾错']],s.atlasMistakes?'yes':'','只读历史')}
      ${['path_track','metro_radial'].includes(m.kind) ? btn('atlasZoom','−',-1)+btn('atlasZoom',fmtPct(s.atlasZoom),0)+btn('atlasZoom','+',1) : ''}</div>
    ${[['pragmatic','交际快线'],['unit','教材单元']].map(([kind,label]) => {
      const routes = m.overlays?.filter(o => o.kind === kind)
      return routes?.length ? `<div class="row"><strong>${label}</strong>${pills('atlasOverlay',routes.map(o => [o.overlayId,o.label]),s.atlasOverlay,label)}</div>` : ''
    }).join('')}
    ${searchBox()}
    <div class="atlas-scroll atlas-full" id="atlasResults">${visual(m,true)}</div>`
}

export function atlasView() {
  const a = s.atlasData
  return `<section class="atlas-poster stack" data-space="${esc(s.atlasSubjectId)}">
    <svg class="atlas-tree" viewBox="0 0 600 360" aria-hidden="true" stroke="currentColor" fill="none">
      <path d="M300 360V120M300 250Q240 120 80 120M300 200Q420 40 530 85M300 160Q250 60 170 45" stroke-width="5"/>
      <ellipse cx="300" cy="150" rx="270" ry="104" stroke-dasharray="4 6"/>
      <circle cx="80" cy="120" r="17"/><circle cx="530" cy="85" r="21"/><circle cx="170" cy="45" r="14"/></svg>
    ${s.atlasModuleId ? modulePage(s.atlasModuleData) : `<header class="row"><div><h1>${esc(a.subjectLabel)} · 知识图鉴</h1>
      <div class="muted">按知识结构集中盘点与分轮点亮</div></div>
      <span class="tag tag-space">第 ${esc(a.round.roundNumber)} 轮</span>${progress(a.progress)}
      ${s.spaceId === 'all' ? pills('atlasSubject',subjectIds().map(id => [id,spaceConfig(id).label]),s.atlasSubjectId,'图鉴学科') : ''}</header>
      ${scopeSelector(a.scopes,s.atlasSeriesId)}
      ${searchBox()}<div class="atlas-grid-l0">${a.modules.filter(m => !m.hiddenByGenre).map(panel).join('')}</div>`}
    ${!s.atlasModuleId && a.progress.totalCount > 0 ? btn('atlasConfirm','→ 开启新一轮',s.atlasSeriesId === 'all' ? 'subject' : 'series','outline atlas-round') : ''}
    </section>`
}

function traps(list) {
  if (!list.length) return ''
  const historical = list.filter(t => t.triggeredHistorically)
  const sorted = historical.concat(list.filter(t => !t.triggeredHistorically))
  return `<details class="atlas-traps"><summary data-focus-id="traps">⚠ 易错雷区 · 共 ${list.length} 条${historical.length?'（含 '+historical.length+' 条平时曾错）':''}</summary>
    ${sorted.map(t => `<div>${t.triggeredHistorically?'<b class="tag">平时曾错</b>':''}${esc(t.description)}
      <p>${t.exampleWrong ? '✗ '+esc(t.exampleWrong) : ''} ${t.exampleRight ? '✓ '+esc(t.exampleRight) : ''}</p>${esc(t.remediationGuidance)}</div>`).join('')}</details>`
}

function meaning(item) {
  return `<p>${esc(item.meaningBrief)}</p>${item.examples.map(e => `<p class="muted">${esc(e)}</p>`).join('')}`
}

const badges = (labels = []) => labels.map(l => `<small class="tag tag-space">${esc(l)}</small>`).join('')

function marks(item) {
  const id = item.conceptId ?? item.platformId
  return `<div class="atlas-marks row" data-target="${esc(id)}">${statuses.map(([value,label]) =>
    `<button class="btn btn-outline btn-sm" data-action="atlasMark" data-value="${value}" aria-label="${label}" title="${label}"
      data-focus-id="${esc(id+':'+value)}" aria-pressed="${item.status === value}">${signs[value] || '○'}</button>`).join('')}</div>`
}

function entry(i) {
  const sources = i.sourceSeries?.length ? `<div class="atlas-sources-row"><span class="muted">出现于</span>${i.sourceSeries.map(src =>
    `<button type="button" class="btn btn-outline btn-sm atlas-source-btn" data-action="atlasSources" data-value="${esc(i.conceptId)}|${esc(src.seriesId)}"
      data-focus-id="source:${esc(i.conceptId)}:${esc(src.seriesId)}">${esc(src.title)} <small>${esc(src.count)}处</small> ▸</button>`).join('')}</div>`
    : i.sourceSeries ? '' : badges(i.sourceSeriesLabels)
  return `<article class="atlas-entry ${i.status}" data-item="${esc(i.conceptId)}"><div><strong>${esc(i.displayText)}</strong>${btn('speak','',i.displayText,'ghost btn-sm','volume')}
    ${meaning(i)}${sources}<small class="muted">${esc(i.ordinaryClue)}</small></div>${marks(i)}</article>`
}

const replayIcons = { video:'play',reader_page:'book',audio_clip:'volume' }

function replays(anchors,platformId = '') {
  return anchors.length ? `<strong>旧课回看 · 只读</strong><div class="row">${anchors.map((a,i) =>
    btn('atlasReplay',({video:'回看',reader_page:'翻看',audio_clip:'听'})[a.kind]+a.label,
      platformId ? platformId+'|'+i : String(i),a.unsegmented ? 'ghost atlas-replay-weak' : 'outline',replayIcons[a.kind])).join('')}</div>` : ''
}

function platforms(n) {
  return n.platforms.map(p => `<section class="atlas-platform ${p.status}" data-platform="${esc(p.platformId)}">
    <div class="row-between platform-head"><button class="platform-toggle" data-action="atlasPlatform" data-value="${esc(p.platformId)}" data-focus-id="platform:${esc(p.platformId)}"
      aria-expanded="${s.atlasPlatform===p.platformId}"><span class="platform-code">${esc(p.code)} 台</span><span class="platform-copy"><strong>${esc(p.title)} ▸</strong>
      <b>${esc(p.formula)}</b><small class="muted">${esc(p.items.flatMap(i => i.examples)[0] ?? '')}</small></span></button>${marks(p)}</div>
    <div class="platform-detail" ${s.atlasPlatform===p.platformId?'':'hidden'}>${badges(p.sourceSeriesLabels)}
      ${p.items.map(entry).join('')}${replays(p.replayAnchors,p.platformId)}</div></section>`).join('')
}

function wordDetail(n,i) {
  return `<div class="word-detail" id="wordDetail">${entry(i)}${traps(n.traps.filter(t => i.trapIds.includes(t.trapId)))}</div>`
}

function wall(n) {
  const { page,totalCount } = n.vocabPagination
  const pages = Math.max(1,Math.ceil(totalCount/pageSize))
  return `<div class="word-wall">${n.items.map(i => `<div class="word-cell ${i.status}" data-item="${esc(i.conceptId)}">
    <button data-action="atlasWord" data-value="${esc(i.conceptId)}" data-focus-id="word:${esc(i.conceptId)}" aria-expanded="${s.atlasWord===i.conceptId}">
      <strong>${esc(i.displayText)}${i.syllabusTier==='core'?'<span class="word-core">核心</span>':''}</strong><small>${esc(i.meaningBrief)}</small></button>${btn('speak','',i.displayText,'ghost btn-sm','volume')}</div>
      ${s.atlasWord===i.conceptId?wordDetail(n,i):''}`).join('')}</div>
    ${!totalCount?'没有匹配的词':''}<div class="row">${page>1?btn('atlasPage','上一页',page-1):''}
    第 ${page} / ${pages} 页 · ${totalCount} 词 ${page<pages?btn('atlasPage','下一页',page+1):''}</div>`
}

function vocabulary(n) {
  return `<input type="search" id="atlasWords" data-focus-id="atlasWords" value="${esc(n.vocabPagination.q)}" placeholder="搜索当前主题词汇" aria-label="搜索当前主题词汇">
    <div id="atlasWall">${wall(n)}</div>`
}

export function atlasNodeView(n) {
  return `<div class="stack atlas-detail"><div class="row">${progress(n.progress)}${esc(n.subtitle)}
    ${btn('atlasStart','⚡ 快速过卡','node','primary')}${btn('atlasTest','✍️ 刷题检验','node')}
    ${btn('atlasOral','✦ AI 语音抽查','','soft')}</div><div class="atlas-notice" role="status"></div>
    <div class="row">${btn('atlasAll','全部点亮')}${btn('atlasConfirm','↻ 重置本组','node','ghost')}
      ${n.childGroupId ? btn('atlasChild','进入子簇全屏页 ↗',n.childGroupId) : ''}</div>
    ${n.ordinarySummaryClue ? `<small class="atlas-clue">平时参考线索：${esc(n.ordinarySummaryClue)}（不影响本轮图鉴点亮）</small>` : ''}
    ${traps(n.traps)}
    ${n.platforms ? platforms(n) : n.moduleId==='vocab_clusters' ? vocabulary(n) : n.items.map(entry).join('')}
    ${!n.platforms && n.moduleId !== 'vocab_clusters' && n.items.length <= 1 ? replays(n.replayAnchors) : ''}
    ${n.relatedNodes?.length ? `<strong>易混 / 关联对比站</strong><div class="row">${n.relatedNodes.map(r => btn('atlasRelated',r.title,r.nodeId)).join('')}</div>` : ''}
    ${n.paperBookHint && (n.platforms || (n.moduleId !== 'vocab_clusters' && n.items.length <= 1))
      ? `<p class="atlas-clue">${icon('book')} ${esc(n.paperBookHint)}</p>` : ''}
    </div>`
}

export function atlasSourcesView(data) {
  return `<div class="stack">${btn('atlasDetail','← 返回知识点详情')}
    <div class="row"><strong>${esc(data.displayText)}</strong>${esc(data.meaningBrief)}${btn('speak','',data.displayText,'ghost btn-sm','volume')}
      <span class="tag tag-space">${esc(data.seriesTitle)}</span></div>
    <div class="atlas-source-list">${data.entries.map((item,index) => {
      const iconName = replayIcons[item.replayAnchor?.kind] ?? 'fileCheck'
      return `<button type="button" class="atlas-source-item" data-action="atlasSourceDetail" data-value="${index}" data-focus-id="entry:${esc(item.entryId)}">
        <span><strong>${esc(item.title)}</strong> ${item.learned ? '<span class="tag tag-mastered">已学</span>' : ''}
        <small class="muted">${icon(iconName)} ${esc(item.subtitle)}</small>${item.quote ? `<span>${esc(item.quote)}</span>` : ''}</span>▸</button>`
    }).join('')}</div>
    ${data.lockedCount ? `<p class="atlas-clue muted">另有 ${esc(data.lockedCount)} 集尚未观看，观看后将自动解锁片段回看（不提前剧透）。</p>`
      : data.entries.length ? '' : '该系列暂无可查看的具体课节明细。'}</div>`
}

const readerLines = page => page.sentences.length ? page.sentences : [{ text:page.text,sentenceIndex:0 }]

function locateReaderPage(pages,anchor) {
  const body = pages.filter(p => !p.isCover)
  const normalize = text => text.toLowerCase().replace(/[’']/g,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim()
  const quote = normalize(anchor.quote ?? '')
  if (quote) {
    const words = quote.split(' ')
    const phrases = [quote]
    if (words.length >= 5) phrases.push(words.slice(1,-1).join(' '))
    for (const phrase of phrases) {
      const matches = text => (' '+normalize(text)+' ').includes(' '+phrase+' ')
      for (const page of body) {
        const line = readerLines(page).find(l => matches(l.text))
        if (line) return { page,sentenceIndex:line.sentenceIndex }
        if (matches(page.text)) {
          const token = anchor.conceptId && page.tokens.find(t => t.conceptId === anchor.conceptId)
          const sentence = page.sentences.find(l => (' '+phrase+' ').includes(' '+normalize(l.text)+' '))
          return { page,sentenceIndex:token?.sentenceIndex ?? sentence?.sentenceIndex }
        }
      }
    }
  }
  if (anchor.conceptId) {
    const word = normalize(s.atlasNode.items.find(i => i.conceptId === anchor.conceptId)?.displayText ?? anchor.conceptId)
    for (const match of [t => t.conceptId === anchor.conceptId,t => normalize(t.text) === word]) {
      for (const page of body) {
        const token = page.tokens.find(match)
        if (token) return { page,sentenceIndex:token.sentenceIndex }
      }
    }
  }
  return { page:body.find(p => p.pdfPage === anchor.pageNumber) }
}

export function atlasReplayView({ anchor:a,page,sentenceIndex,entry,fromSources }) {
  const back = `<div class="row">${fromSources ? btn('atlasSourcesBack','← 返回课节列表') : ''}${btn('atlasDetail','← 返回知识点详情')}</div>`
  if (!a) {
    const word = s.atlasSources.displayText.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
    const quote = entry.quote?.split(new RegExp('(?<![a-z])('+word+')(?![a-z])','gi')).map((part,i) =>
      i%2 ? '<mark>'+esc(part)+'</mark>' : esc(part)).join('')
    return `<div class="atlas-replay stack">${back}<strong>${esc(entry.title)}</strong><p>${esc(entry.paperBookHint ?? entry.subtitle)}</p>
      ${quote ? `<p>${quote}</p>${btn('speak','朗读',entry.quote,'ghost','volume')}` : ''}</div>`
  }
  let media
  if (a.kind === 'video') media = `${a.unsegmented && entry?.subtitle !== '整集回看' ? '<div class="muted">本讲解课为整节录播，暂未按知识点分段</div>' : ''}
    <video controls playsinline id="atlasVideo" src="${safeHref(a.mediaUrl)}">
    ${a.subtitleUrl ? `<track kind="subtitles" srclang="en" default src="${safeHref(a.subtitleUrl)}">` : ''}</video>
    ${a.startMs != null ? `<div class="row">${btn('atlasClip','重播本片段','repeat','ghost btn-sm')}
      ${a.endMs != null ? btn('atlasClip','继续看后续片段','continue','ghost btn-sm') : ''}</div>` : ''}`
  else if (a.kind === 'audio_clip') media = `<audio id="atlasAudio" controls src="${safeHref(a.audioUrl)}"></audio>`
  else if (page) {
    media = (page.imageRelPath ? `<img src="${safeHref(page.imageRelPath)}" alt="绘本插图">` : '') +
      readerLines(page).map(l => `<p>${sentenceIndex != null && l.sentenceIndex === sentenceIndex ? '<mark>'+esc(l.text)+'</mark>' : esc(l.text)}
        ${btn('speak','朗读',l.text,'ghost','volume')}</p>`).join('')
  } else media = '暂未在本绘本正文定位到精确页'
  const label = page ? a.label.replace(/^绘本第 \d+ 页/,'绘本第 '+page.pageNumber+' 页') : a.label
  return `<div class="atlas-replay stack">${back}<strong>${esc(label)}</strong>${media}<p>${esc(a.quote)}</p></div>`
}

export function atlasScanView(scan) {
  const { cards,index,back,quiz,node } = scan
  const exit = node ? btn('atlasDetail','← 返回知识点详情') : btn('closeDrawer','返回全图')
  if (index === cards.length) return `<h2>过卡完成 · 共 ${esc(index)} 项</h2>${exit}`
  const { item,traps:list,moduleId,platform,title } = cards[index]
  const front = platform ? `<strong>${esc(title)} · ${esc(platform.code)} 台 · ${esc(platform.title)}</strong><h1>${esc(platform.formula)}</h1>${esc(item.displayText)}`
    : moduleId==='pragmatics' ? `<strong>情景 · ${esc(title)}</strong><blockquote>${esc(item.examples[0] || item.displayText)}</blockquote>`
    : `<h1>${esc(moduleId==='phonics'?title:item.displayText)}</h1>`
  return `<div class="atlas-card stack ${esc(moduleId)}"><div class="row-between">第 ${esc(index+1)} / ${esc(cards.length)} 项 ${exit}</div>
    ${scan.all?.length > cards.length ? btn('atlasRescan','重过全部 ('+scan.all.length+')') : ''}
    ${quiz ? question(quiz.questions[0],quiz.drafts[0])+btn('saveAnswer','提交答案','','primary')+btn('atlasFlip','返回卡片') :
      `${front}${btn('speak','听发音',item.displayText,'ghost','volume')}
      ${back ? `${meaning(item)}${traps(list)}<div class="row">${btn('atlasRate','✓ 已点亮','reviewed','primary')}
        ${btn('atlasRate','◐ 需巩固','needs_work')}${btn('atlasSingle','✍️ 原地测 1 题')}</div><div class="atlas-notice" role="status"></div>`
        : btn('atlasFlip','看释义与例句','','primary')}`}</div>`
}

let searchTimer
export function searchAtlas(input) {
  clearTimeout(searchTimer)
  const q = input.value.trim()
  const words = input.id === 'atlasWords'
  if (!words) {
    s.atlasQuery = input.value
    s.atlasMatches = null
    byId('atlasHits').replaceChildren()
    if (s.atlasModuleId) byId('atlasBatch').innerHTML = batchButtons(s.atlasModuleData)
  }
  searchTimer = setTimeout(async () => {
    if (!input.isConnected) return
    try {
      if (words) return await changeWords(input,1)
      const result = q && await api.atlasSearch({ ...scope(),q },s.atlasSubjectId)
      if (!input.isConnected || input.value.trim() !== q) return
      s.atlasMatches = result || null
      byId('atlasHits').innerHTML = hitList()
      if (s.atlasModuleId) {
        byId('atlasResults').innerHTML = visual(s.atlasModuleData,true)
        byId('atlasBatch').innerHTML = batchButtons(s.atlasModuleData)
      }
    } catch (error) { toast(error.message) }
  },180)
}

async function changeWords(input,page) {
  const q = input.value
  const n = await detail(s.atlasNode.nodeId,{ page,pageSize,q })
  if (!input.isConnected || q !== input.value) return
  s.atlasNode = n
  s.atlasWord = ''
  byId('atlasWall').innerHTML = wall(n)
  if (document.activeElement !== input) input.scrollIntoView({ block:'nearest' })
}

function patchStatus(el,status) {
  for (const [id] of statuses) el.classList.toggle(id,id===status)
}

function applyDelta({ nodeId,moduleId },delta) {
  const { scopeProgress,moduleProgress,nodeProgress,nodeStatus,platformProgress=[],marks=[] } = delta
  const changed = new Map(marks.map(m => [m.conceptId,m.status]))
  const states = new Map([...changed,...platformProgress.map(p => [p.platformId,p.status])])
  const overview = s.atlasData
  if (overview && scopeProgress) overview.progress = scopeProgress
  const module = overview?.modules.find(m => m.moduleId===moduleId)
  if (module && moduleProgress) module.progress = moduleProgress
  const current = s.atlasModuleData
  const detail = s.atlasNode
  const update = n => {
    const reviewed = new Set(n.reviewedConceptIds ?? [])
    for (const [id,status] of changed) status==='reviewed'?reviewed.add(id):reviewed.delete(id)
    Object.assign(n,{ progress:nodeProgress,status:nodeStatus,reviewedConceptIds:[...reviewed] })
  }
  if (detail?.nodeId===nodeId && nodeProgress) {
    update(detail)
    for (const p of detail.platforms ?? []) {
      const next = platformProgress.find(a => a.platformId===p.platformId)
      if (next) Object.assign(p,next)
    }
    for (const i of [...detail.items,...(detail.platforms ?? []).flatMap(p => p.items)])
      if (changed.has(i.conceptId)) i.status = changed.get(i.conceptId)
  }
  for (const m of [module,current]) {
    const n = m?.nodes.find(n => n.nodeId===nodeId)
    if (!n || !nodeProgress) continue
    if (m.groupId) {
      const p = m.progress
      p.reviewedCount += nodeProgress.reviewedCount-n.progress.reviewedCount
      p.needsWorkCount += nodeProgress.needsWorkCount-n.progress.needsWorkCount
      p.unreviewedCount = p.totalCount-p.reviewedCount-p.needsWorkCount
      p.reviewedRatio = p.reviewedCount/p.totalCount
      p.needsWorkRatio = p.needsWorkCount/p.totalCount
    } else if (moduleProgress) m.progress = moduleProgress
    update(n)
    for (const el of document.querySelectorAll?.('[data-action=atlasOpen]') ?? []) {
      if (el.dataset.value!==nodeId) continue
      patchStatus(el,nodeStatus)
      const icon = el.querySelector('.atlas-ring')
      if (icon) icon.outerHTML = ring(nodeProgress,el.matches('.metro-stop') ? signs[nodeStatus] :
        n.shortSymbol || (nodeProgress.reviewedRatio ? fmtPct(nodeProgress.reviewedRatio) : n.title.slice(0,2)))
      else if (el.matches('.atlas-topic-card')) el.querySelector('.topic-progress').outerHTML = topicProgress(nodeProgress)
      else if (el.matches('.atlas-station,.atlas-phonics-tile')) el.querySelector('i').textContent = signs[nodeStatus]
      else el.firstChild.textContent = signs[nodeStatus]
      if (current && s.atlasStatusFilter!=='all') el.hidden = nodeStatus!==s.atlasStatusFilter
    }
  }
  for (const el of document.querySelectorAll?.('[data-item],[data-platform]') ?? []) {
    const id = el.dataset.item ?? el.dataset.platform
    if (states.has(id)) patchStatus(el,states.get(id))
  }
  for (const el of document.querySelectorAll?.('.atlas-marks') ?? []) {
    const status = states.get(el.dataset.target)
    if (status) for (const b of el.children) b.setAttribute('aria-pressed',b.dataset.value===status)
  }
  for (const el of document.querySelectorAll?.('.atlas-progress') ?? [])
    el.outerHTML = progress(el.closest('.atlas-detail') ? nodeProgress : current?.progress ?? scopeProgress)
  const batch = byId('atlasBatch')
  if (current && batch) batch.innerHTML = batchButtons(current)
}

export function atlasActions({ openDrawer,closeDrawer,render,switchTab,focus }) {
  function navigate(moduleId = '',groupId = '') {
    closeDrawer()
    Object.assign(s,{ atlasModuleId:moduleId,atlasGroupId:groupId,atlasQuery:'',atlasStatusFilter:'all',atlasZoom:1,
      atlasOverlay:'',atlasMistakes:false,atlasMatches:null,atlasPlatform:'',atlasWord:'' })
    syncHash(s,{ push:true })
    window.scrollTo(0,0)
    return switchTab('plan')
  }
  function showSources() {
    stopSpeech()
    s.atlasReplay = null
    openDrawer('atlas_node','课节列表',atlasSourcesView(s.atlasSources))
  }
  async function showReplay(anchor,entry) {
    const sources = s.atlasSources
    let location
    if (anchor?.kind === 'reader_page') {
      try {
        const { pack } = await api.reader(anchor.workId)
        location = locateReaderPage(pack.pages,anchor)
      } catch (error) { if (error.status !== 404) throw error }
    }
    if (s.drawer !== 'atlas_node' || sources !== s.atlasSources) return
    stopSpeech()
    s.atlasReplay = { anchor,entry,fromSources:!!entry,...location }
    openDrawer('atlas_node',anchor ? '旧课回看 · 只读' : '原文参考',atlasReplayView(s.atlasReplay))
    if (anchor?.startMs != null && anchor.kind !== 'reader_page') {
      const replay = s.atlasReplay
      const media = byId(anchor.kind === 'video' ? 'atlasVideo' : 'atlasAudio')
      const start = anchor.startMs/1000, end = anchor.endMs == null ? Infinity : anchor.endMs/1000
      if (media.readyState >= 1) media.currentTime = start
      else media.onloadedmetadata = () => { media.currentTime = start }
      media.onplay = () => { if (!replay.continuing && media.currentTime >= end) media.currentTime = start }
      media.ontimeupdate = () => {
        if (replay.continuing) return
        if (media.currentTime < start) media.currentTime = start
        if (media.currentTime >= end) media.pause()
      }
    }
  }
  function showNode() {
    s.atlasScan = s.atlasReplay = s.atlasSources = null
    stopSpeech()
    openDrawer('atlas_node',s.atlasNode.title,atlasNodeView(s.atlasNode))
  }
  async function openNode(id,hit = {}) {
    const params = hit.tier ? { page:Math.floor(hit.wordIndex/pageSize)+1,pageSize } : {}
    const node = await detail(id,params)
    const m = s.atlasModuleData ?? s.atlasData.modules.find(m => m.moduleId===node.moduleId)
    node.childGroupId = m?.nodes.find(n => n.nodeId===id)?.childGroupId
    s.atlasNode = node
    s.atlasPlatform = hit.platformId ?? ''
    s.atlasWord = hit.tier ? hit.conceptId : ''
    highlightAtlas([...document.querySelectorAll('.metro-stop')].find(el => el.dataset.value===id))
    showNode()
    const target = [...document.querySelectorAll('.atlas-detail [data-item],.atlas-platform')].find(el =>
      hit.conceptId ? el.dataset.item===hit.conceptId : hit.platformId && el.dataset.platform===hit.platformId)
    if (target) {
      target.classList.add('located')
      target.scrollIntoView({ block:'center' })
      target.querySelector('button')?.focus({ preventScroll:true })
    }
  }
  async function mark(items,status,markSource = 'manual',node = s.atlasNode) {
    if (status==='reviewed' && items.length>5 && !window.confirm('确认点亮这 '+items.length+' 项知识点？')) return false
    const delta = await api.atlasMarks({ ...scope(),scopeKey:s.atlasSeriesId,moduleId:node.moduleId,nodeId:node.nodeId,
      marks:items.map(({ conceptId }) => ({ conceptId,status,markSource })) },s.atlasSubjectId)
    applyDelta(node,delta)
    return true
  }
  function showCard() {
    stopSpeech()
    openDrawer('atlas_node','⚡ 快速过卡',atlasScanView(s.atlasScan))
  }
  async function prepareCard(scan,index) {
    const card = scan.cards[index]
    if (!card || card.item) return
    const n = scan.node && card.moduleId!=='vocab_clusters' ? s.atlasNode :
      await detail(card.nodeId,{ tier:'all',page:card.page,pageSize })
    for (const item of n.items) {
      const c = scan.lookup.get(item.conceptId)
      if (c) Object.assign(c,{ item,title:n.title,platform:n.platforms?.find(p => p.platformId===item.platformId),
        traps:n.traps.filter(t => item.trapIds.includes(t.trapId)) })
    }
  }
  async function startScan(node,lookup,all = [...lookup.values()]) {
    const pending = all.filter(c => !c.reviewed)
    const scan = { node,lookup,all,cards:pending.length?pending:all,index:0,back:false }
    await prepareCard(scan,0)
    s.atlasScan = scan
    showCard()
  }
  async function nextCard(result) {
    const scan = s.atlasScan
    if (result) {
      if (result.nodeProgress) applyDelta(scan.cards[scan.index],result)
      toast(result.attempt.correctItems ? '答对了 · 已点亮' : '答错了 · 需巩固')
    }
    await prepareCard(scan,scan.index+1)
    if (scan !== s.atlasScan) return
    scan.index++
    scan.back = false
    scan.quiz = null
    showCard()
  }
  async function quiz(input) {
    const notice = document.querySelector('.drawer-panel .atlas-notice') ?? document.querySelector('.atlas-notice')
    const result = await api.atlasQuiz({ ...scope(),...input },s.atlasSubjectId)
    if (notice && !notice.isConnected) return
    if (!result.available) {
      if (notice) notice.textContent = result.guidanceHint
      else toast(result.guidanceHint)
      return
    }
    return result.set.setId
  }
  async function launchQuiz(input,returnState) {
    const id = await quiz(input)
    if (!id) return
    s.atlasQuizReturn = { subjectId:s.atlasSubjectId,...scope(),...returnState,quizInput:input }
    await loadSet(id)
    history.replaceState(s.atlasQuizReturn,'')
    syncHash({ ...s,layer:'L2',stageKind:'quiz' },{ push:true })
    history.replaceState(s.atlasQuizReturn,'')
    render('quiz')
  }
  function oralScope(n) {
    const activePlatform = s.atlasPlatform && n.platforms?.find(p => p.platformId === s.atlasPlatform)
    if (activePlatform) return { items:activePlatform.items, label:`${activePlatform.code} 台 · ${activePlatform.title}（${activePlatform.items.length} 项）` }
    if (n.moduleId === 'vocab_clusters') return { items:n.items, label:`当前页 ${n.items.length} 词` }
    return { items:n.items, label:`${n.title}（${n.items.length} 项）` }
  }
  return {
    atlasMode(mode) { s.planSubTab = 'insights'; s.insightsMode = mode; return navigate() },
    atlasSubject(id) { s.atlasSubjectId = id; s.atlasSeriesId = 'all'; return navigate() },
    atlasSeries(id) { s.atlasSeriesId = id; return navigate(s.atlasModuleId) },
    atlasModule:id => navigate(id),
    atlasGroup:id => navigate(s.atlasModuleId,id),
    atlasChild:id => navigate(s.atlasNode.moduleId,id),
    atlasFilter(status) { s.atlasStatusFilter = status; render() },
    atlasMistakes() { s.atlasMistakes = !s.atlasMistakes; render() },
    atlasOverlay(id) { s.atlasOverlay = s.atlasOverlay === id ? '' : id; render() },
    atlasZoom(delta) {
      s.atlasZoom = +delta ? Math.max(.6,Math.min(2,Math.round(s.atlasZoom*10+Number(delta))/10)) : 1
      render()
    },
    atlasHit(index) {
      const hit = s.atlasMatches?.hits[+index]
      if (hit) return openNode(hit.nodeId,hit)
    },
    atlasOpen:openNode,
    atlasRelated:id => openNode(id),
    atlasPlatform(id) {
      s.atlasPlatform = s.atlasPlatform === id ? '' : id
      for (const sec of document.querySelectorAll('.atlas-platform')) {
        const open = sec.dataset.platform === s.atlasPlatform
        sec.querySelector('.platform-toggle').setAttribute('aria-expanded',String(open))
        sec.querySelector('.platform-detail').hidden = !open
      }
    },
    atlasWord(id) {
      s.atlasWord = s.atlasWord === id ? '' : id
      byId('atlasWall').innerHTML = wall(s.atlasNode)
      if (s.atlasWord) byId('wordDetail')?.scrollIntoView({ block:'nearest' })
    },
    atlasPage:page => changeWords(byId('atlasWords'),+page),
    async atlasDetail() {
      if (s.atlasScan) return openNode(s.atlasNode.nodeId)
      showNode()
    },
    async atlasMark(status,el) {
      const target = el.closest('[data-target]').dataset.target
      const platform = s.atlasNode.platforms?.find(p => p.platformId === target)
      const items = platform ? platform.items : [{ conceptId:target }]
      await mark(items,status)
    },
    atlasAll() {
      const n = s.atlasNode
      const items = n.moduleId === 'vocab_clusters' ? n.items : n.conceptIds.map(conceptId => ({ conceptId }))
      return mark(items,'reviewed')
    },
    async atlasPass(status) {
      const u = s.tutor
      if (!u || !u.atlasTurns) return toast('请先完成至少 1 轮抽查问答后再点亮')
      const ok = await mark(u.atlasItems,status,'ai_oral',u.atlasNode)
      if (ok) toast(status === 'reviewed' ? '抽查通过 · 已点亮' : '已标为需巩固')
    },
    atlasOral() {
      const n = s.atlasNode
      const { items,label } = oralScope(n)
      const promptMap = {
        grammar: `请对英语语法「${n.title}」的「${label}」进行口语抽查：先结合规则出 1 道生活造句或纠错题，等我回答后再点评，最后给过关建议。`,
        phonics: `请对自然拼读「${n.title}」进行辨音与拼读抽查：给出例词让我朗读或辨析音形规律，每次只问 1 题，等我回答后再纠音。`,
        pragmatics: `请对交际场景「${n.title}」进行情景对话抽查：模拟真实生活场景向我发问，等我用合适句型回应后再点评。`,
        vocab_clusters: `请对主题词汇「${n.title}（${label}）」进行听义与造句抽查：从这些词里每次抽 1 个词考我中文意思或口头造句，等我回答后再纠错。`,
      }
      const excerpt = [n.title,label,n.subtitle,...items.slice(0,12).map(i => i.displayText+' · '+i.meaningBrief),
        ...n.traps.slice(0,4).map(t => [t.description,t.exampleWrong,t.exampleRight,t.remediationGuidance].join(' · '))].filter(Boolean).join('\n')
      return openTutorDrawer(openDrawer,{ mode:'atlas',subjectId:s.atlasSubjectId,excerpt,
        atlasNode:n,atlasItems:items,atlasScopeLabel:label,
        prompt:promptMap[n.moduleId] ?? `请对「${n.title}」进行语音抽查，每次只问一题，等我回答后再纠错。` })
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
      await loadAtlas()
      if (type === 'node') {
        await openNode(s.atlasNode.nodeId)
        render()
      } else {
        closeDrawer()
        render()
      }
    },
    async atlasSources(val) {
      const [conceptId,seriesId] = val.split('|')
      const node = s.atlasNode
      const data = await api.atlasConceptSources(conceptId,seriesId,s.atlasSubjectId)
      if (s.drawer !== 'atlas_node' || node !== s.atlasNode) return
      s.atlasSources = data
      showSources()
    },
    atlasSourcesBack:showSources,
    atlasSourceDetail(index) {
      const entry = s.atlasSources.entries[index]
      return showReplay(entry.replayAnchor,entry)
    },
    atlasReplay(val) {
      const [pid,idx] = String(val).includes('|') ? String(val).split('|') : ['',val]
      const list = pid ? s.atlasNode.platforms.find(p => p.platformId === pid).replayAnchors : s.atlasNode.replayAnchors
      return showReplay(list[+idx])
    },
    atlasClip(mode) {
      const video = byId('atlasVideo')
      const replay = s.atlasReplay
      replay.continuing = mode === 'continue'
      video.currentTime = (replay.continuing ? replay.anchor.endMs : replay.anchor.startMs)/1000
      return video.play()
    },
    async atlasStart(type) {
      if (type === 'node') {
        const n = s.atlasNode
        const ids = n.conceptIds ?? n.items.map(i => i.conceptId)
        const reviewed = new Set(n.reviewedConceptIds ?? [])
        const loaded = new Map(n.items.map(i => [i.conceptId,i]))
        const lookup = new Map(ids.map((conceptId,index) => {
          const item = loaded.get(conceptId)
          return [conceptId,{
            conceptId,nodeId:n.nodeId,moduleId:n.moduleId,title:n.title,page:Math.floor(index/pageSize)+1,
            reviewed:reviewed.has(conceptId),item,
            platform:item && n.platforms?.find(p => p.platformId===item.platformId),
            traps:item ? n.traps.filter(t => !item.trapIds || item.trapIds.includes(t.trapId)) : []
          }]
        }))
        return startScan(true,lookup)
      }
      const lookup = targets(s.atlasModuleData)
      if (!lookup.size) return
      return startScan(false,lookup)
    },
    async atlasRescan() {
      const scan = s.atlasScan
      if (!scan) return
      Object.assign(scan,{ cards:scan.all,index:0,back:false,quiz:null })
      await prepareCard(scan,0)
      showCard()
    },
    atlasFlip() { Object.assign(s.atlasScan,{ back:true,quiz:null }); showCard() },
    async atlasRate(status) {
      const scan = s.atlasScan, card = scan.cards[scan.index]
      await mark([card.item],status,'quick_scan',card)
      if (scan === s.atlasScan) await nextCard()
    },
    async atlasSingle() {
      const scan = s.atlasScan, card = scan.cards[scan.index]
      const id = await quiz({ nodeId:card.nodeId,conceptIds:[card.item.conceptId],maxItems:1 })
      if (!id) return
      scan.quiz = await exerciseStage(id)
      if (scan === s.atlasScan) showCard()
    },
    atlasShowCard:showCard, atlasScored:nextCard,
    async atlasTest(type) {
      const nodeId = type === 'node' ? s.atlasNode.nodeId : undefined
      const moduleId = s.atlasModuleId, groupId = s.atlasGroupId
      const input = nodeId ? { nodeId } : { moduleId,conceptIds:[...targets(s.atlasModuleData).keys()] }
      if (!nodeId && !input.conceptIds.length) return
      return launchQuiz(input,{ moduleId,groupId,nodeId })
    },
    async atlasRetryWrong() {
      const r = s.stage?.completion
      const ids = r?.coachingContext?.focusConceptIds
      if (!ids?.length) return
      const ret = s.atlasQuizReturn ?? { moduleId:'',groupId:'' }
      return launchQuiz({ nodeId:ret.nodeId,moduleId:ret.nodeId ? undefined : ret.moduleId || undefined,conceptIds:ids },ret)
    },
    atlasAskWrong() {
      const t = s.stage, r = t.completion
      const outcomes = r.attempt.itemOutcomes
      const wrong = t.questions.filter(q => !outcomes[q.itemKey]?.isCorrect)
      const lines = wrong.map(q => {
        const answer = q.options?.filter(o => q.correctOptionIds?.includes(o.optionId)).map(o => o.text).join(' / ') || q.answerKey || ''
        return `• ${q.prompt}（正确答案：${answer}）`
      })
      return openTutorDrawer(openDrawer,{ mode:'atlas',subjectId:t.set.subjectId,
        focusIds:r.coachingContext?.focusConceptIds,
        excerpt:['图鉴测验错题复盘',t.set.title,...lines].join('\n'),
        prompt:'请结合我刚才图鉴测验做错的这几道题，逐题用简洁的话讲清为什么选正确答案，以及下次怎么避坑。' })
    },
    async atlasReopenQuiz() {
      const ret = s.atlasQuizReturn
      if (!ret?.quizInput) return actionsReturn()
      return launchQuiz(ret.quizInput,ret)
      function actionsReturn() {
        Object.assign(s,{ atlasSubjectId:ret?.subjectId || s.subjectId,atlasSeriesId:ret?.seriesId || 'all',
          atlasModuleId:ret?.moduleId || '',atlasGroupId:ret?.groupId || '',insightsMode:'atlas',planSubTab:'insights' })
        return switchTab('plan')
      }
    },
    async atlasReturn() {
      const { subjectId,seriesId,moduleId,groupId,nodeId } = s.atlasQuizReturn ??
        { subjectId:s.stage?.set?.subjectId ?? s.subjectId,seriesId:'all',moduleId:'',groupId:'' }
      Object.assign(s,{ atlasSubjectId:subjectId,atlasSeriesId:seriesId,atlasModuleId:moduleId,atlasGroupId:groupId,
        insightsMode:'atlas',planSubTab:'insights' })
      await switchTab('plan')
      if (nodeId) await openNode(nodeId)
    }
  }
}
