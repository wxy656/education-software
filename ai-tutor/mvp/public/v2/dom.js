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
  active: '在学', available: '可选', paused: '挂起', completed: '已完成', external_completed: '线下已学',
  pending: '待学', in_progress: '进行中', unknown: '待验证', unstable: '需巩固', mastered: '已掌握',
  review_due: '到期复习', cross_day_extracted_stable: '跨日稳定'
})[id] ?? id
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
export function thumbUrlFor(item, size) {
  if (item?.thumbnailUrl) return item.thumbnailUrl
  if (item?.coverRelPath) return '/api/v2/content/' + item.coverRelPath
  const paper = (item?.genre === 'structured_textbook' || item?.seriesId === 'series:pu1') && (item.setKind === 'unit_paper' || size === 'paper')
  const fallback = item?.subjectId === 'math' ? 'space-math' :
    item?.subjectId === 'classical_poetry' ? 'space-poetry' : 'series-pu1'
  return '/v2/thumbs/' + (paper ? 'paper-pu1' : covers[item?.seriesId] ?? fallback) + '.webp'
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
