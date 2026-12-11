import { buildQuickLogPayload, suggestUnitKey } from './quick-log.js';
import {
  formatCardTitle, formatChannel, formatContent, formatObservationNote, formatPhrase, formatPolarity,
  formatUnit,
} from './workspace-labels.js';
import {
  byId, button, completeCard, el, get, inputField, noteField, observationSkills,
  openReader, post, runAction, selectField, setOptions, skillOptions, topics, pill,
} from './workspace-ui.js';

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

function logForm(title, action, submit) {
  const heading = el('h2', '', title);
  const fields = el('div', 'ws-stack');
  const status = el('p', 'ws-status ws-small');
  status.setAttribute('role', 'status');
  const save = button(action, null, 'ws-primary');
  save.type = 'submit';
  const form = el('form', 'ws-card ws-stack', heading, fields, el('div', 'ws-actions', save), status);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void runAction(save, status, () => submit(new FormData(form)));
  });
  return { form, fields, status, save };
}

function bookLog(overview, onSaved) {
  const tracks = (overview.series ?? []).filter(item => ['graded_reader', 'chapter_book'].includes(item.genre));
  const track = selectField('系列', 'track', tracks.map(item => [item.seriesId, item.title]), '全部读物');
  const search = inputField('找一本书', 'q', { type: 'search', placeholder: '输入书名或主题' });
  const book = selectField('读物', 'book', [], '请选择读物');
  const feeling = selectField('阅读表现', 'polarity', [
    ['positive_signal', '自主流畅读完'], ['hesitation_or_hint', '有生词或需要提示'],
  ]);
  const title = el('div', 'ws-stack ws-stack-sm');
  const select = book.querySelector('select');
  select.required = true;
  let books = [];
  let request;
  let timer;
  const { form, fields, status, save } = logForm('读物打卡', '完成打卡', async values => {
    const card = books.find(item => item.cardId === values.get('book'));
    await completeCard(card, overview.curriculumId, {
      polarity: values.get('polarity'),
      skillDimension: 'reading_fluency',
      displayText: formatCardTitle(card),
      note: values.get('note').trim() || `《${formatCardTitle(card)}》· ${formatPolarity(values.get('polarity'))}`,
    });
    await onSaved();
    form.elements.note.value = '';
  });
  const updateBook = () => {
    const selected = books.find(item => item.cardId === select.value);
    save.disabled = !selected;
    title.replaceChildren();
    if (selected) {
      title.append(el('strong', '', formatCardTitle(selected)), topics(selected));
      if (selected.asset?.mediaKind === 'pdf') title.append(el('div', 'ws-actions',
        button('打开绘本/听音频', () => openReader(selected), '', 'book')));
    }
  };
  async function loadBooks() {
    const controller = new AbortController();
    request = controller;
    const selectedTrack = track.querySelector('select').value;
    const params = new URLSearchParams({ q: search.querySelector('input').value.trim() });
    if (selectedTrack) params.set('trackId', selectedTrack);
    status.textContent = '正在查找读物…';
    try {
      const data = await get('/api/workspace/materials?' + params, { signal: controller.signal });
      if (controller.signal.aborted) return;
      books = data.materials.filter(item => item.asset?.mediaKind === 'pdf');
      setOptions(select, books.map(item => [item.cardId, formatCardTitle(item)]), '请选择读物');
      status.textContent = books.length ? '' : '没有找到符合条件的读物。';
    } catch {
      if (controller.signal.aborted) return;
      books = [];
      setOptions(select, [], '请选择读物');
      status.textContent = '暂时无法查找读物，请再试一次。';
    }
    updateBook();
  }
  function searchBooks(delay = 0) {
    clearTimeout(timer);
    request?.abort();
    save.disabled = true;
    select.value = '';
    title.replaceChildren();
    timer = setTimeout(loadBooks, delay);
  }
  select.addEventListener('change', updateBook);
  track.addEventListener('change', () => searchBooks());
  search.addEventListener('input', () => searchBooks(220));
  const details = el('details');
  const summary = el('summary', '', '查找与选择读物');
  details.append(summary, el('div', 'ws-stack ws-stack-sm', track, search, book));
  details.addEventListener('toggle', () => { if (details.open && !request && !timer) searchBooks(); });
  fields.append(details, title, feeling, noteField('比如：读到哪里卡住了？'));
  save.disabled = true;
  return form;
}

function phraseLog(overview, onSaved) {
  const { form, fields, status } = logForm('生词 / 好词块随手记', '保存词块', async values => {
    const key = suggestUnitKey('chunk', values.get('displayText'));
    if (!key) {
      status.textContent = '请写下要记住的英文词句。';
      return;
    }
    const [skillDimension, polarity] = values.get('feeling').split(':');
    values.set('unitKey', key);
    values.set('skillDimension', skillDimension);
    values.set('polarity', polarity);
    values.set('note', form.elements.feeling.selectedOptions[0].textContent);
    if (overview.curriculumId) values.set('curriculumId', overview.curriculumId);
    await post('/api/observations/quick-log', buildQuickLogPayload('chunk', values));
    await onSaved();
    form.reset();
  });
  fields.append(
    inputField('英文词句', 'displayText', { placeholder: '例如 put on', required: true, maxLength: 150 }),
    inputField('中文意思（选填）', 'meaningBrief', { placeholder: '例如 穿上', maxLength: 150 }),
    inputField('听到或读到的地方（选填）', 'sourceNote', { placeholder: '例如 小猪佩奇 S1E09', maxLength: 200 }),
    selectField('现在的感觉', 'feeling', [
      ['listening_comprehension:positive_signal', '听懂了'], ['oral_production:positive_signal', '会说了'],
      ['listening_comprehension:hesitation_or_hint', '还不太熟'],
    ]),
  );
  return form;
}

function paperLog(overview, onSaved) {
  const unitIds = overview.unitIds.length ? overview.unitIds : [...new Set(overview.paperTasks.map(task => task.unitId).filter(Boolean))];
  const unit = selectField('单元', 'unitId', unitIds.map(id => [id, formatUnit(id)]), '请选择单元');
  const search = inputField('查找词句', 'q', { type: 'search', placeholder: '输入中文或英文' });
  const target = selectField('需要巩固的词句', 'unit', [], '请选择词句');
  const unitSelect = unit.querySelector('select');
  const targetSelect = target.querySelector('select');
  unitSelect.required = targetSelect.required = true;
  let matches = [];
  let request;
  let timer;
  const { form, fields, status, save } = logForm('纸笔作业错题', '记录薄弱点', async values => {
    const item = matches.find(unit => unit.unitKey === values.get('unit'));
    const skill = values.get('skillDimension');
    if (skill === 'listening_comprehension' && item.expectedSkills.includes('listening')) {
      values.set('skillDimension', 'listening');
    }
    values.set('unitKey', item.unitKey);
    values.set('polarity', 'confirmed_gap');
    values.set('note', values.get('note').trim() || '纸笔作业中需要再练一练。');
    await post('/api/observations/quick-log', buildQuickLogPayload('paper', values));
    await onSaved();
    form.elements.note.value = '';
  });
  save.disabled = true;
  async function loadMatches() {
    if (!unitSelect.value) return;
    const controller = new AbortController();
    request = controller;
    const params = new URLSearchParams({ scope: 'all', unitId: unitSelect.value, limit: '40', q: search.querySelector('input').value.trim() });
    status.textContent = '正在查找词句…';
    try {
      const data = await get('/api/workspace/ledger?' + params, { signal: controller.signal });
      if (controller.signal.aborted) return;
      matches = data.items;
      setOptions(targetSelect, matches.map(item => [item.unitKey, formatPhrase(item) || '学习词句']), '请选择词句');
      status.textContent = data.total > matches.length ? '输入更多关键词可缩小范围。'
        : matches.length ? '' : '没有找到符合条件的词句。';
    } catch {
      if (!controller.signal.aborted) status.textContent = '暂时无法查找词句，请再试一次。';
    }
  }
  function searchUnits(delay = 0) {
    clearTimeout(timer);
    request?.abort();
    setOptions(targetSelect, [], '请选择词句');
    save.disabled = true;
    status.textContent = '';
    timer = setTimeout(loadMatches, delay);
  }
  unit.addEventListener('change', () => searchUnits());
  search.addEventListener('input', () => searchUnits(220));
  targetSelect.addEventListener('change', () => { save.disabled = !targetSelect.value; });
  fields.append(unit, search, target,
    selectField('能力维度', 'skillDimension', skillOptions(observationSkills)),
    noteField('例如：第 3 页写漏 be 动词'));
  return form;
}

export function setupLogs(overview, onSaved) {
  const sections = [bookLog(overview, onSaved), phraseLog(overview, onSaved), paperLog(overview, onSaved)];
  const selectors = el('div', 'ws-tabs');
  selectors.setAttribute('aria-label', '记录类型');
  const controls = ['读物打卡', '生词 / 好词块', '纸笔作业错题'].map((name, index) =>
    button(name, () => select(index)));
  function select(index) {
    sections.forEach((form, i) => {
      form.hidden = i !== index;
      controls[i].setAttribute('aria-pressed', String(i === index));
    });
  }
  selectors.append(...controls);
  byId('logForms').replaceChildren(selectors, ...sections);
  select(0);
  sections[0].querySelector('details').open = true;
}

export function renderRecent(observations) {
  byId('recentLog').replaceChildren(...(observations.length ? observations.map(item => {
    const title = formatContent(item.unitDisplayText, '学习记录');
    const note = formatObservationNote(item.note);
    const time = Object.assign(el('time', 'ws-meta', dateFormat.format(new Date(item.createdAt))), { dateTime: item.createdAt });
    return el('li', 'ws-stack ws-stack-sm', el('strong', '', title),
      el('div', 'ws-row', pill(formatChannel(item.channel)),
        pill(formatPolarity(item.polarity), item.polarity === 'positive_signal' ? 'ws-pine' : 'ws-warn'), time),
      ...(note ? [el('p', 'ws-small ws-muted', note)] : []));
  }) : [el('li', 'ws-muted ws-small', '还没有学习记录。完成一次打卡后会显示在这里。')]));
}
