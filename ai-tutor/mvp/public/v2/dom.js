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
  decoding_reading: '认读', listening_comprehension: '听力理解', reading_comprehension: '阅读理解',
  oral_expression: '口语', written_spelling: '拼写', concept_understanding: '概念', calculation: '运算',
  modeling: '建模', reasoning: '推理', recitation: '背诵', meaning: '释义', appreciation: '鉴赏', dictation: '默写'
})[id] ?? id
export const statusLabel = id => ({
  active: '在学', available: '可选', paused: '暂停', completed: '已完成', external_completed: '校外已学',
  pending: '待学', in_progress: '进行中', unknown: '待验证', unstable: '需巩固', mastered: '已掌握',
  review_due: '到期复习', cross_day_extracted_stable: '跨日稳定'
})[id] ?? id
export const genreLabel = id => ({
  authentic_video: '原版视听', graded_reader: '分级阅读', chapter_book: '章节书', structured_textbook: '教材',
  course: '课程', systematic_course: '系统课程'
})[id] ?? id

export function btn(action, label, value = '', style = 'outline', symbol) {
  return `<button type="button" class="btn btn-${esc(style)}" data-action="${esc(action)}" data-value="${esc(value)}"
    data-focus-id="${esc(action + ':' + value)}">${symbol ? icon(symbol) : ''}${esc(label)}</button>`
}

let timer
export function toast(message) {
  const el = document.querySelector('#toast')
  el.textContent = message
  el.hidden = false
  clearTimeout(timer)
  timer = setTimeout(() => el.hidden = true, 4000)
}

export const byId = id => document.getElementById(id)
export const checked = name => Array.from(document.getElementsByName(name)).filter(x => x.checked).map(x => x.value)
export const check = (name,value,label,on) => `<label class="choice"><input type="checkbox" name="${esc(name)}" value="${esc(value)}" ${on ? 'checked' : ''}>${esc(label)}</label>`
export const options = (pairs,current) => pairs.map(([value,label]) =>
  `<option value="${esc(value)}" ${current === value ? 'selected' : ''}>${esc(label)}</option>`).join('')
export const tabs = (action,labels,current) => `<nav class="tabs">${Object.entries(labels).map(([id,label]) =>
  `<button class="tab-btn ${id === current ? 'active' : ''}" data-action="${esc(action)}" data-value="${esc(id)}"
    data-focus-id="${esc(action+':'+id)}">${esc(label)}</button>`).join('')}</nav>`

export function safeHref(url) {
  try {
    if (['https:', 'http:'].includes(new URL(url,'https://localhost/').protocol)) return esc(url)
  } catch {}
  return '#'
}

export function zoomableImg(src, alt, cls = '') {
  return `<button type="button" class="zoom-trigger ${esc(cls)}" data-action="zoom" data-value="${esc(src)}"
    data-caption="${esc(alt)}" aria-label="放大查看 ${esc(alt)}"><img src="${esc(src)}" alt="${esc(alt)}"><span class="zoom-chip">${icon('zoomIn')} 放大</span></button>`
}
