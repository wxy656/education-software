import { state as s, subjectIds } from './state.js'
import { api } from './api.js'
import { btn, tabs, pills, spacePills, spaceConfig, options, esc, byId, toast, deckStatusLabel, formChips } from './dom.js'

const keyOf = item => JSON.stringify([item.subjectId,item.canonicalKey])
const due = item => item.status === 'new' || (item.status === 'learning' &&
  (!item.nextReviewAt || Date.parse(item.nextReviewAt) <= Date.now()))
const items = () => s.deck.spaces.filter(sp => s.deckSpaceFilter === 'all' || sp.subjectId === s.deckSpaceFilter)
  .flatMap(sp => sp.items)
const audio = item => s.deck.spaces.find(sp => sp.subjectId === item.subjectId)?.config?.enableAudio
const spaceTag = item => s.spaceId === 'all' ? `<span class="tag tag-space">${esc(spaceConfig(item.subjectId).label)}</span>` : ''
const streak = item => Math.min(3,item.streakCount ?? 0)
const variants = item => [...new Set(item.forms.map(f => f.surface).filter(x => x && x.toLowerCase() !== item.headword.toLowerCase()))]
export const currentDeckItem = () => s.deckMode === 'study' && s.deck?.studyQueue[s.deck.index]
export function deckSpeech() {
  const item = currentDeckItem()
  return item && audio(item) ? item.headword : ''
}

function resetQueue() {
  Object.assign(s.deck,{ studyQueue:items().filter(due),index:0,flipped:false,editingKey:null })
}

export async function loadDeck() {
  const spaces = await Promise.all(subjectIds().map(async subjectId => ({ ...await api.deck({},subjectId),subjectId })))
  Object.assign(s,{ deck:{ spaces },deckMode:'study',deckQuery:'',deckStatusFilter:'all',deckSpaceFilter:'all' })
  resetQueue()
}

export function deckView() {
  const all = items()
  return `<div class="stack">
    <div class="row-between">${tabs('switchDeckMode',{ study:'开始背诵 ('+all.filter(due).length+')',list:'词表管理 ('+all.length+')' },s.deckMode)}
      ${s.spaceId === 'all' ? spacePills('setDeckSpaceFilter',subjectIds(),s.deckSpaceFilter) : ''}</div>
    ${s.deckMode === 'study' ? studyView(all) : listView(all)}</div>`
}

function cardContext(forms, flipped) {
  const detailed = flipped && forms.length > 1
  const example = forms.find(f => f.sentence) ?? forms.find(f => f.workTitle)
  const sources = detailed ? forms : example ? [example] : []
  return sources.map(f => {
    const context = [f.workTitle && '《'+f.workTitle+'》',f.sentence].filter(Boolean).join(' ')
    const text = [detailed && f.surface,context].filter(Boolean).join(' · ')
    return `<p class="deck-context">${esc(text)}</p>`
  }).join('')
}

function studyView(all) {
  const { studyQueue,index,flipped } = s.deck
  const item = currentDeckItem()
  if (!item) {
    const mastered = all.filter(x => x.status === 'mastered').length
    const remaining = all.filter(due).length
    const message = !all.length ? '重点速记本里还没有内容，可以在阅读绘本时点「+ 生词本」或「没读顺」，也可以直接去「词表管理」手动添加。'
      : remaining ? `本轮结束，还有 ${remaining} 项待背。` : `今日待背已全部完成！共掌握 ${mastered} 项，巩固中 ${all.length-mastered} 项。`
    return `<section class="stage-wrap stack stage-summary"><h2>${esc(message)}</h2>
      <div class="row">${remaining ? btn('switchDeckMode','继续背诵','study','primary') : ''}
      ${btn('switchDeckMode','词表管理','list',remaining ? 'outline' : 'primary')}${btn('goLearnTab','返回今日学习')}</div></section>`
  }
  const key = keyOf(item), count = streak(item)
  return `<section class="stage-wrap stack">
    <div class="row-between"><div class="meta-line"><span class="review-progress">${[0,1,2].map(n =>
      `<i class="${n < count ? 'is-done' : ''}"></i>`).join('')}</span>
      第 ${index+1} / ${studyQueue.length} 项 · 跨天连对 ${count}/3 · 每次间隔至少 24 小时</div>
      <div class="row">${btn('deckMarkMastered','标为已会',key,'soft btn-sm','check')}${btn('deckDelete','移出速记本',key,'ghost btn-sm')}</div></div>
    <div class="flash-box"><div class="review-flash-content">${spaceTag(item)}<h1>${esc(item.headword)}</h1>
      ${formChips(variants(item),'遇到变形')}
      ${flipped ? `<strong>${esc(item.meaningBrief || '暂无释义（可在词表管理中补充）')}</strong>` : ''}
      ${cardContext(item.forms,flipped)}
      ${flipped ? '' : '<p class="muted">先尝试独立回忆意思，再点「看背面释义」核对</p>'}
      <div class="row">${flipped ? btn('deckRate','认识','known','success')+btn('deckRate','模糊','fuzzy')+btn('deckRate','不认识','unknown')
        : btn('deckFlip','看背面释义','','primary')+(audio(item) ? btn('replayMedia','听发音 (R)','front','outline','volume') : '')}</div>
    </div></div>
    <div class="row-between"><div class="row">${audio(item) ? btn('replayMedia','重听 (R)','','outline','volume') : ''}
      ${btn('deckAskAi','让 AI 讲讲','','soft','spark')}</div>${btn('deckSkip','跳过 (S)','','ghost')}</div></section>`
}

const filters = [
  ['all','全部',() => true], ['due','今日待背',due],
  ['learning','巩固中',x => x.status !== 'mastered'], ['mastered','已会',x => x.status === 'mastered']
]
export const addPlaceholder = id => id === 'english' ? '输入单词或变形（如 looked），自动归并原形' : '输入要速记的内容'

function listView(all) {
  const sid = s.deck.addSubject ?? s.subjectId
  return `<section class="panel panel-pad stack">
    <div class="deck-add-bar">${s.spaceId === 'all' ? `<select id="deckAddSubject" aria-label="添加到学科">${options(subjectIds().map(id => [id,spaceConfig(id).label]),sid)}</select>` : ''}
      <input id="deckAddWord" aria-label="速记内容" placeholder="${addPlaceholder(sid)}">
      <input id="deckAddMeaning" aria-label="中文释义" placeholder="中文释义（选填，留空将自动匹配）">${btn('deckAdd','+ 添加','','primary')}</div>
    <div class="row-between">${pills('setDeckStatusFilter',filters.map(([key,label,test]) =>
      [key,label+' ('+all.filter(test).length+')']),s.deckStatusFilter,'速记状态','deck-filters')}
      <input id="deckSearch" type="search" aria-label="搜索速记本" value="${esc(s.deckQuery)}" placeholder="搜索原形、变形或释义…"></div>
    <div class="deck-list" id="deckList">${rows(all)}</div></section>`
}

function rows(all) {
  const query = s.deckQuery.trim().toLowerCase()
  const test = filters.find(([key]) => key === s.deckStatusFilter)[2]
  return all.filter(x => test(x) && [x.headword,x.meaningBrief,...x.forms.map(f => f.surface)]
    .some(v => v?.toLowerCase().includes(query))).map(itemRow).join('') || '<p class="muted">暂无符合条件的内容</p>'
}

function itemRow(item) {
  const key = keyOf(item), mastered = item.status === 'mastered'
  const titles = [...new Set(item.forms.map(f => f.workTitle).filter(Boolean))]
  const source = { manual:'手动添加',graph_add:'知识图谱',reader_add:'阅读查词',reader_stuck:'没读顺',offline_checkin:'线下打卡' }
  const origin = titles.length ? titles.map(t => '《'+t+'》').join('、') : source[item.forms[0]?.source]
  const by = { manual:' · 手动',auto:' · 自动' }[item.masteredBy] ?? ''
  return `<article class="deck-item-row"><div class="stack-sm">
    <div class="row"><strong>${esc(item.headword)}</strong><span class="tag tag-${esc(item.status)}">${esc(deckStatusLabel(item.status)+(mastered ? by : ''))}</span>${spaceTag(item)}</div>
    ${formChips(variants(item))}
    ${s.deck.editingKey === key ? `<div class="deck-edit-row"><input id="deckEditMeaning" aria-label="编辑释义" value="${esc(item.meaningBrief)}">
      ${btn('deckSaveMeaning','保存',key,'primary btn-sm')}${btn('deckCancelEdit','取消','','ghost btn-sm')}</div>` : esc(item.meaningBrief || '暂无释义')}
    <div class="meta-line">${origin ? '来源：'+esc(origin)+' · ' : ''}跨天连对 ${streak(item)}/3</div></div>
    <div class="deck-item-actions">${audio(item) ? btn('speak','听发音',item.headword,'outline btn-sm','volume') : ''}
      ${mastered ? btn('deckResume','恢复待背',key,'outline btn-sm') : btn('deckMarkMastered','标为已会',key,'soft btn-sm','check')}
      ${btn('deckEditMeaning','编辑释义',key,'outline btn-sm')}${btn('deckDelete','移出',key,'ghost btn-sm')}</div></article>`
}

export function searchDeck(query) {
  s.deckQuery = query
  byId('deckList').innerHTML = rows(items())
}

export function deckActions({ render,ask }) {
  function advance() {
    s.deck.index++
    s.deck.flipped = false
    render()
  }
  async function update(key, patch, notice) {
    const [sid,canonical] = JSON.parse(key)
    const space = s.deck.spaces.find(sp => sp.subjectId === sid)
    const result = patch ? await api.patchDeck(canonical,patch,sid) : await api.deleteDeck(canonical,sid)
    if (result.item) space.items = space.items.map(x => x.canonicalKey === canonical ? result.item : x)
    else space.items = space.items.filter(x => x.canonicalKey !== canonical)
    s.deck.editingKey = null
    if (notice) toast(notice)
    if (s.deckMode === 'study') advance()
    else render()
  }
  return {
    switchDeckMode(mode) { s.deckMode = mode; resetQueue(); render() },
    setDeckSpaceFilter(id) {
      s.deckSpaceFilter = id
      if (id !== 'all') s.deck.addSubject = id
      resetQueue()
      render()
    },
    setDeckStatusFilter(id) { s.deckStatusFilter = id; s.deck.editingKey = null; render() },
    deckFlip() {
      s.deck.flipped = true
      render()
      document.querySelector('[data-action="deckRate"]')?.focus()
    },
    async deckRate(rating) {
      const item = currentDeckItem()
      const result = await api.reviewDeck(item.canonicalKey,{ rating },item.subjectId)
      Object.assign(item,result.item)
      if (result.item.status === 'mastered') toast('跨天连对 3 次，已自动标为「已会」！')
      advance()
    },
    deckSkip() {
      if (!currentDeckItem()) return
      const { studyQueue,index } = s.deck
      if (index === studyQueue.length - 1) return advance()
      studyQueue.push(...studyQueue.splice(index,1))
      s.deck.flipped = false
      render()
    },
    deckMarkMastered:key => update(key,{ status:'mastered' },'已标为已会'),
    deckResume:key => update(key,{ status:'learning' },'已恢复到待背列表'),
    deckDelete:key => update(key,null,'已移出重点速记本'),
    deckEditMeaning(key) { s.deck.editingKey = key; render(); byId('deckEditMeaning').focus() },
    deckSaveMeaning:() => update(s.deck.editingKey,{ meaningBrief:byId('deckEditMeaning').value.trim() || null },'已更新释义'),
    deckCancelEdit() { s.deck.editingKey = null; render() },
    async deckAdd() {
      const surfaceText = byId('deckAddWord').value.trim()
      if (!surfaceText) { byId('deckAddWord').focus(); return toast('请输入要速记的内容') }
      const subjectId = byId('deckAddSubject')?.value ?? s.subjectId
      const meaningBrief = byId('deckAddMeaning').value.trim() || undefined
      const { item,created } = await api.addDeck({ surfaceText,meaningBrief,source:'manual' },subjectId)
      const space = s.deck.spaces.find(sp => sp.subjectId === subjectId)
      space.items = [item,...space.items.filter(x => x.canonicalKey !== item.canonicalKey)]
      s.deck.addSubject = subjectId
      if (s.deckSpaceFilter !== 'all') s.deckSpaceFilter = subjectId
      s.deckQuery = ''
      s.deckStatusFilter = 'all'
      resetQueue()
      render()
      byId('deckAddWord').focus()
      toast((created ? '已添加：' : '已合并：')+item.headword)
    },
    deckAskAi() {
      const item = currentDeckItem()
      return ask({ subjectId:item.subjectId,workId:item.forms[0]?.workId,focusIds:item.linkedConceptIds,excerpt:item.headword })
    }
  }
}
