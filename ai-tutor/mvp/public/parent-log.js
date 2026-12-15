import { buildQuickLogPayload, suggestUnitKey } from './quick-log.js';
import {
  formatChannel, formatContent, formatObservationNote, formatPhrase, formatPolarity,
  formatUnit,
} from './workspace-labels.js';
import {
  byId, button, el, get, inputField, noteField, observationSkills,
  post, runAction, selectField, setOptions, skillOptions, pill,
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
  const quick = el('div', 'ws-stack ws-stack-sm');
  const track = selectField('系列', 'seriesId', [], '全部系列');
  const search = inputField('找一本书', 'bookFilter', { type: 'search', placeholder: '输入书名或编号', autocomplete: 'off', spellcheck: false });
  const book = selectField('读物', 'workId', [], '请选择读物');
  const content = el('div', 'ws-stack');
  const check = el('a', 'ws-btn', '直连 AI 3 分钟精准抽查');
  const { form, fields, status, save } = logForm('纸书 10 秒气泡打卡', '纸书已读完并打卡', async values => {
    const currentSheet = sheet;
    const result = await post('/api/offline/paper-read-checkin', {
      workId: values.get('workId'), atomId: sheet.selectedAtomId, stuckConceptIds: [...stuck],
      stuckPolarity: values.get('stuckPolarity'), note: values.get('note'),
    });
    await onSaved();
    if (sheet !== currentSheet) return;
    for (const atom of sheet.atoms) {
      if (atom.atomId === result.atomId) atom.completed = true;
    }
    if (result.companionQuickCheckUrl) currentSheet.companionQuickCheckUrl = result.companionQuickCheckUrl;
    renderSheet(currentSheet);
    status.textContent = `已打卡《${sheet.work.title}》，记录了 ${result.recordedStuckCount} 个卡壳词，可直接进入 AI 抽查。`;
  });
  fields.append(quick, track, search, book, content);
  save.after(check);
  const { seriesId, bookFilter, workId } = form.elements;
  workId.required = true;
  const stuck = new Set();
  let sheet;
  let request;
  let timer;

  function renderSheet(data) {
    sheet = data;
    stuck.clear();
    content.replaceChildren();
    if (data.work.genre === 'chapter_book' && data.atoms.length > 1) {
      const chapter = selectField('章节', 'atomId', data.atoms.map(a => [a.atomId, a.title + (a.completed ? ' · 已读' : '')]));
      const select = chapter.querySelector('select');
      select.value = data.selectedAtomId;
      select.onchange = () => load({ workId: workId.value, atomId: select.value });
      content.append(chapter);
    }
    const count = el('strong');
    const update = () => { count.textContent = `已点选 ${stuck.size} 个卡壳词（没卡壳可直接点打卡）`; };
    update();
    const grid = el('div', 'ws-bubble-grid');
    for (const { conceptId, displayText, meaningBrief, masteryStatus } of data.bubbles) {
      const bubble = el('button', 'ws-bubble', displayText);
      bubble.type = 'button';
      bubble.setAttribute('aria-pressed', 'false');
      if (meaningBrief) bubble.append(el('small', '', meaningBrief.length > 18 ? meaningBrief.slice(0, 18) + '…' : meaningBrief));
      if (masteryStatus === 'mastered') bubble.append(el('small', '', '✓ 已掌握'));
      bubble.onclick = () => {
        if (!stuck.delete(conceptId)) stuck.add(conceptId);
        bubble.setAttribute('aria-pressed', String(stuck.has(conceptId)));
        update();
      };
      grid.append(bubble);
    }
    content.append(count, grid, selectField('卡壳程度', 'stuckPolarity', [
      ['hesitation_or_hint', '有点卡壳 / 需提示'], ['confirmed_gap', '完全不认得 / 需重学'],
    ]), noteField('比如：读到哪里卡住了？'));
    check.href = data.companionQuickCheckUrl;
    check.hidden = false;
    save.disabled = !data.selectedAtomId;
  }

  function load(params, delay = 0) {
    clearTimeout(timer);
    request?.abort();
    sheet = undefined;
    save.disabled = check.hidden = true;
    content.replaceChildren();
    if (!params) {
      status.textContent = '';
      return;
    }
    if (!params.workId) {
      quick.replaceChildren();
      setOptions(workId, [], '请选择读物');
    }
    status.textContent = '正在加载纸书…';
    timer = setTimeout(async () => {
      const controller = new AbortController();
      request = controller;
      let data;
      try {
        data = await get('/api/offline/work-bubble-sheet?' + new URLSearchParams(params), { signal: controller.signal });
      } catch (error) {
        if (!controller.signal.aborted) status.textContent = '暂时无法加载纸书，请稍后再试。' + error.message;
        return;
      }
      if (controller.signal.aborted) return;
      status.textContent = '';
      if (params.workId) return renderSheet(data);
      setOptions(seriesId, data.series.map(s => [s.seriesId, s.title]), '全部系列');
      setOptions(workId, data.works.map(w => [w.workId, w.title]), '请选择读物');
      const active = data.works.filter(w => w.inActiveStage).slice(0, 6);
      if (active.length) quick.append(el('strong', '', '本周计划纸书'), el('div', 'ws-actions',
        ...active.map(w => button(w.title, () => {
          workId.value = w.workId;
          load({ workId: w.workId });
        }))));
      if (!data.works.length) status.textContent = '没有找到纸书，请切换系列或清空搜索。';
    }, delay);
  }
  const filter = delay => load({ seriesId: seriesId.value, q: bookFilter.value.trim() }, delay);
  seriesId.onchange = () => filter();
  bookFilter.oninput = () => filter(220);
  workId.onchange = () => workId.value ? load({ workId: workId.value }) : load();
  load({});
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
  const controls = ['纸书 10 秒打卡', '生词 / 好词块', '纸笔作业错题'].map((name, index) =>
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
