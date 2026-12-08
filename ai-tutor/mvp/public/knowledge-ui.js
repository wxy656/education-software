export const skills = {
  listening_comprehension: '听力理解',
  oral_production: '口语表达',
  decoding: '拼读解码',
  written_accuracy: '书写准确',
  reading_fluency: '阅读流利度',
  general: '综合',
};

export const channels = {
  companion_voice: '伴学口语',
  paper_homework: '纸质作业',
  external_app_log: '外部读物',
};

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function link(text, href) {
  const anchor = element('a', text, 'knowledge-link');
  anchor.href = href;
  return anchor;
}

export async function requestJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

export function formatOffset(ms) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
}

export function formatAnchorLabel({ localRelPath, assetId, startMs, endMs, printedPage, pdfPage }) {
  const location = startMs !== undefined
    ? [startMs, endMs].filter(ms => ms !== undefined).map(formatOffset).join('–')
    : (printedPage || pdfPage) ? `p.${printedPage || pdfPage}` : '';
  return [localRelPath || assetId, location].filter(Boolean).join(' · ');
}

export function buildCompanionAnchorUrl({ courseId, startMs, endMs, assetId, localRelPath, printedPage, pdfPage }) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries({
    courseId, startMs, endMs, assetId, sourcePath: localRelPath, printedPage, pdfPage,
  })) {
    if (value !== undefined && value !== '') params.set(name, value);
  }
  return `/companion.html?${params}`;
}

export function anchorLinks(anchors) {
  const row = element('div', undefined, 'knowledge-row');
  for (const anchor of anchors) row.append(link(formatAnchorLabel(anchor), buildCompanionAnchorUrl(anchor)));
  return row;
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
export function timestamp(value) {
  const time = element('time', dateFormat.format(new Date(value)), 'muted');
  time.dateTime = value;
  return time;
}

export function observationItem(observation, unitTitle) {
  const { channel, polarity, note, createdAt, anchor } = observation;
  const polarities = {
    positive_signal: '正向表现', hesitation_or_hint: '犹豫或提示', confirmed_gap: '确认薄弱',
  };
  const item = element('li');
  if (unitTitle) item.append(element('strong', unitTitle));
  const meta = element('div', undefined, 'knowledge-row');
  meta.append(element('span', channels[channel], 'badge'), element('span', polarities[polarity],
    polarity === 'positive_signal' ? 'badge' : 'badge attention'), timestamp(createdAt));
  item.append(meta, element('p', note, 'observation-note'));
  if (anchor) item.append(anchorLinks([anchor]));
  return item;
}
