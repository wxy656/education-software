import { icon } from './icons.js'

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => entities[c])
export const attr = esc
export function fmtTime(ms) {
  if (!Number.isFinite(ms)) return '—'
  const seconds = Math.floor(ms / 1000)
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}
export const fmtPct = ratio => ratio == null ? '—' : Math.round(ratio * 100) + '%'
export const skillLabel = id => ({
  decoding_reading: '认读', listening_comprehension: '听辨', reading_comprehension: '阅读理解',
  oral_expression: '口语', written_spelling: '拼写', concept_understanding: '概念', calculation: '运算',
  modeling: '建模', reasoning: '推理', recitation: '背诵', meaning: '释义', appreciation: '鉴赏', dictation: '默写'
})[id] ?? id
export const statusLabel = id => ({
  active: '在学', available: '可选', paused: '未在队列', completed: '已完成', external_completed: '线下已学',
  pending: '待学', in_progress: '进行中', unknown: '待验证', unstable: '需巩固', mastered: '已掌握',
  review_due: '到期复习', cross_day_extracted_stable: '跨日稳定'
})[id] ?? id

export function realProgressRatio(m) {
  if (!m) return 0
  if (typeof m.catalogProgressRatio === 'number') return m.catalogProgressRatio
  if (m.catalogTotalCount > 0) return (m.catalogCompletedCount ?? 0) / m.catalogTotalCount
  const done = m.completedCount ?? 0
  return done / ((m.remainingCount ?? 0) + done || 1)
}

export function isArchivedCompleted(m) {
  return Boolean(m?.isArchivedCompleted ?? (m?.isCatalogCompleted && !(m?.status === 'active' && (m?.remainingCount ?? 0) > 0)))
}
export const genreLabel = id => ({
  authentic_video: '视听片段', graded_reader: '分级读物', chapter_book: '实体纸书', structured_textbook: '体系课程',
  course: '专题课程', systematic_course: '系统课程'
})[id] ?? id

export const buttonLabel = label => esc(label).replace(/( \([FRS]\))$/, '<span class="kbd-hint">$1</span>')
export function btn(action, label, value = '', style = 'outline', symbol) {
  return `<button type="button" class="btn btn-${esc(style)}" data-action="${esc(action)}" data-value="${esc(value)}"
    data-focus-id="${esc(action + ':' + value)}">${symbol ? icon(symbol) : ''}${buttonLabel(label)}</button>`
}

let toastTimer;
export function toast(msg, actionObj = null) {
  const el = globalThis.document?.getElementById("toast");
  if (!el) return;
  const actionHtml = actionObj?.action && actionObj?.label
    ? `<button type="button" class="toast-action" data-action="${esc(actionObj.action)}" data-value="${esc(actionObj.value ?? "")}">${esc(actionObj.label)}</button>`
    : "";
  el.innerHTML = `<div class="toast-inner"><span class="toast-message">${esc(msg)}</span>${actionHtml}</div>`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, actionHtml ? 5500 : 3800);
}

export const byId = id => document.getElementById(id)
export const checked = name => Array.from(document.getElementsByName(name)).filter(x => x.checked).map(x => x.value)
export const check = (name,value,label,on) => `<label class="choice"><input type="checkbox" name="${esc(name)}" value="${esc(value)}" ${on ? 'checked' : ''}>${esc(label)}</label>`
export const options = (pairs,current) => pairs.map(([value,label]) =>
  `<option value="${esc(value)}" ${current === value ? 'selected' : ''}>${esc(label)}</option>`).join('')
export const tabs = (action,labels,current) => `<nav class="seg-control">${Object.entries(labels).map(([id,label]) =>
  `<button type="button" aria-pressed="${id === current}" data-action="${esc(action)}" data-value="${esc(id)}"
    data-focus-id="${esc(action+':'+id)}">${esc(label)}</button>`).join('')}</nav>`

export function safeHref(url) {
  if (!url || typeof url !== 'string') return '#'
  try {
    if (['https:', 'http:'].includes(new URL(url,'https://localhost/').protocol)) return esc(url)
  } catch {}
  return '#'
}

export function zoomableImg(src, alt, cls = '') {
  return `<button type="button" class="zoom-trigger ${esc(cls)}" data-action="zoom" data-value="${esc(src)}"
    data-caption="${esc(alt)}" aria-label="放大查看 ${esc(alt)}"><img src="${esc(src)}" alt="${esc(alt)}"><span class="zoom-chip">${icon('zoomIn')} 放大</span></button>`
}

export const materialGenreLabel = (id) => id === "chapter_book" ? "实体书 · 线下阅读" : genreLabel(id);

export const SPACE_CONFIGS = [
  { spaceId: "english", label: "英语", code: "EN", desc: "主题视听、分级绘本与听说读写验证", engineHint: "视听 + 绘本阅读 + 测评" },
  { spaceId: "math", label: "数学", code: "数", desc: "图解建模、阶梯推演与变式巩固", engineHint: "阶梯讲练 + 单元卷" },
  { spaceId: "classical_poetry", label: "古诗文", code: "诗", desc: "吟诵赏析、意象理解与名句默写", engineHint: "居中吟诵 + 背诵默写" }
];
export const FUTURE_SPACES_PREVIEW = [
  { spaceId: "science", label: "科学探索（扩展预留）", code: "科", desc: "可复用同一套视听、长文精读与阶梯推演引擎" }
];

export const spaceConfig = id => SPACE_CONFIGS.find(sp => sp.spaceId === id)
  ?? { spaceId:id, label:id === 'all' ? '全部空间总览' : id, code:id === 'all' ? '全' : id }
export const spaceCode = id => spaceConfig(id).code

const covers = {
  'series:pu1':'series-pu1', 'series:raz_f':'series-raz-f', 'series:flyguy':'series-flyguy',
  'series:peppa_s1':'series-peppa-s1', 'series:peppa_s2':'series-peppa-s2'
}

function genrePlaceholderSvg(item) {
  const subject = item?.subjectId
  const genre = item?.genre
  const palette = subject === 'math'
    ? { bg1:'#fff4ed', bg2:'#ffe5d4', accent:'#d65a1f', soft:'#ffd2ba', ink:'#7c2d12', tag:'数学' }
    : subject === 'classical_poetry'
      ? { bg1:'#f5f1ff', bg2:'#e8e0ff', accent:'#6344d4', soft:'#d7cbff', ink:'#3b248c', tag:'古诗文' }
      : genre === 'authentic_video'
        ? { bg1:'#eef6ff', bg2:'#dcebff', accent:'#1d6be0', soft:'#bfd9ff', ink:'#163a78', tag:'视听动画' }
        : genre === 'graded_reader'
          ? { bg1:'#ecfaf4', bg2:'#d7f3e7', accent:'#0f8a62', soft:'#aee4cf', ink:'#0c543c', tag:'分级读物' }
          : genre === 'chapter_book'
            ? { bg1:'#f0f9fc', bg2:'#dff2f8', accent:'#0e7490', soft:'#b8e3f0', ink:'#164e63', tag:'章节桥梁' }
            : { bg1:'#eef2ff', bg2:'#dfe7ff', accent:'#2554e8', soft:'#c2d4ff', ink:'#16338a', tag:'体系课程' }
  const glyph = subject === 'math'
    ? `<rect x="44" y="42" width="32" height="32" rx="7" fill="none" stroke="${palette.accent}" stroke-width="4.5"/><path d="M98 44l18 30H80z" fill="${palette.soft}" stroke="${palette.accent}" stroke-width="4" stroke-linejoin="round"/><line x1="52" y1="98" x2="108" y2="98" stroke="${palette.accent}" stroke-width="4" stroke-linecap="round"/>`
    : subject === 'classical_poetry'
      ? `<path d="M54 38h52v68H54z" rx="6" fill="#fff" stroke="${palette.accent}" stroke-width="4"/><path d="M46 42v60a6 6 0 0 0 6 6h4V36h-4a6 6 0 0 0-6 6zm68 0v60a6 6 0 0 1-6 6h-4V36h4a6 6 0 0 1 6 6z" fill="${palette.soft}" stroke="${palette.accent}" stroke-width="3.5"/><line x1="68" y1="54" x2="68" y2="90" stroke="${palette.accent}" stroke-width="3.5" stroke-linecap="round"/><line x1="80" y1="54" x2="80" y2="90" stroke="${palette.accent}" stroke-width="3.5" stroke-linecap="round"/><line x1="92" y1="54" x2="92" y2="82" stroke="${palette.accent}" stroke-width="3.5" stroke-linecap="round"/>`
      : genre === 'authentic_video'
        ? `<rect x="34" y="42" width="92" height="62" rx="12" fill="#fff" stroke="${palette.accent}" stroke-width="4"/><polygon points="72,58 98,73 72,88" fill="${palette.accent}"/><line x1="48" y1="114" x2="112" y2="114" stroke="${palette.soft}" stroke-width="5" stroke-linecap="round"/>`
        : genre === 'graded_reader'
          ? `<path d="M40 46c14-6 28-4 40 4 12-8 26-10 40-4v62c-14-6-28-4-40 4-12-8-26-10-40-4V46z" fill="#fff" stroke="${palette.accent}" stroke-width="4" stroke-linejoin="round"/><line x1="80" y1="50" x2="80" y2="112" stroke="${palette.accent}" stroke-width="3.5"/><line x1="52" y1="68" x2="70" y2="68" stroke="${palette.soft}" stroke-width="4" stroke-linecap="round"/><line x1="90" y1="68" x2="108" y2="68" stroke="${palette.soft}" stroke-width="4" stroke-linecap="round"/>`
          : genre === 'chapter_book'
            ? `<rect x="46" y="36" width="68" height="78" rx="9" fill="#fff" stroke="${palette.accent}" stroke-width="4"/><path d="M90 36v28l8-6 8 6V36" fill="${palette.soft}" stroke="${palette.accent}" stroke-width="3.5" stroke-linejoin="round"/><line x1="58" y1="74" x2="96" y2="74" stroke="${palette.soft}" stroke-width="4" stroke-linecap="round"/><line x1="58" y1="88" x2="86" y2="88" stroke="${palette.soft}" stroke-width="4" stroke-linecap="round"/>`
            : `<rect x="42" y="38" width="76" height="74" rx="10" fill="#fff" stroke="${palette.accent}" stroke-width="4"/><line x1="56" y1="38" x2="56" y2="112" stroke="${palette.soft}" stroke-width="4"/><line x1="68" y1="60" x2="104" y2="60" stroke="${palette.accent}" stroke-width="4" stroke-linecap="round"/><line x1="68" y1="76" x2="98" y2="76" stroke="${palette.soft}" stroke-width="4" stroke-linecap="round"/><line x1="68" y1="92" x2="90" y2="92" stroke="${palette.soft}" stroke-width="4" stroke-linecap="round"/>`
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${palette.bg1}"/><stop offset="100%" stop-color="${palette.bg2}"/></linearGradient></defs><rect width="160" height="160" rx="18" fill="url(#g)"/>${glyph}<rect x="42" y="124" width="76" height="22" rx="11" fill="${palette.soft}"/><text x="80" y="139" text-anchor="middle" font-family="sans-serif" font-size="11.5" font-weight="700" fill="${palette.ink}">${palette.tag}</text></svg>`
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
}

export function thumbUrlFor(item, size) {
  if (item?.thumbnailUrl) return item.thumbnailUrl
  if (item?.coverRelPath) return '/api/v2/content/' + item.coverRelPath
  const paper = (item?.genre === 'structured_textbook' || item?.seriesId === 'series:pu1') && (item.setKind === 'unit_paper' || size === 'paper')
  if (paper) return '/v2/thumbs/paper-pu1.webp'
  if (item?.seriesId && covers[item.seriesId]) return '/v2/thumbs/' + covers[item.seriesId] + '.webp'
  if (item?.subjectId === 'math' && !item?.genre) return '/v2/thumbs/space-math.webp'
  if (item?.subjectId === 'classical_poetry' && !item?.genre) return '/v2/thumbs/space-poetry.webp'
  return genrePlaceholderSvg(item)
}

export function resourceThumb(item, size = 'track') {
  const src = thumbUrlFor(item, size), label = item?.title ?? '学习资料'
  return `<span class="resource-thumb resource-thumb--${esc(size)}"><img src="${esc(src)}" alt="${esc(label)} 封面插图" loading="lazy"></span>`
}

export function pills(action, pairs, current, label, cls = '') {
  return `<div class="space-filter ${esc(cls)}" role="group" aria-label="${esc(label)}">${pairs.map(([id,text]) =>
    `<button type="button" class="btn btn-sm btn-outline" data-action="${esc(action)}" data-value="${esc(id)}" data-focus-id="${esc(action+':'+id)}" aria-pressed="${current === id}">${esc(text)}</button>`
  ).join('')}</div>`
}

export const spacePills = (action, ids, current) => pills(action,
  [['all','全部空间'], ...ids.map(id => [id,spaceConfig(id).label])], current, '空间筛选')

export const deckSubtitle = id => ({
  english:'生词本', math:'公式概念本', classical_poetry:'名句实词本'
})[id] ?? ''
export function deckLabel(id) {
  const subtitle = deckSubtitle(id)
  return subtitle ? '重点速记本（' + subtitle + '）' : '重点速记本'
}
export const subtypeLabel = id => ({
  lexeme:'词汇', chunk:'词块', sight_word:'高频词', grammar:'语法', phonics:'拼读', pragmatics:'语用'
})[id] ?? ''
export const evidenceSourceLabel = id => ({
  self_rating:'翻卡自评', unprompted_recall:'独立回忆', human_verified:'家长核验', validated_quiz:'独立作答',
  assisted_correct:'提示后答对', tutor_followup:'AI 追问练习', parent_offline_graded:'线下拍照批改', oral_retell:'口语复述'
})[id] ?? id
export const timelineKindLabel = kind => ({
  exercise_set:'电子练习', observation:'学习观察', mastery:'掌握度更新', lookup:'阅读查词'
})[kind] ?? kind
export const deckStatusLabel = status => ({ new:'新加入', learning:'巩固中', mastered:'已会' })[status] ?? status

export function fmtDateTime(iso) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return ''
  const date = new Date(iso)
  const pad = n => String(n).padStart(2,'0')
  return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formChips(forms, label = '变形') {
  return forms?.length ? `<div class="deck-forms">${esc(label)}：${forms.map(form =>
    `<span class="deck-form-chip">${esc(form)}</span>`).join(' · ')}</div>` : ''
}
