import { element, observationItem, requestJson } from './knowledge-ui.js';

const captureTypes = {
  book: {
    channel: 'external_app_log', unitType: 'book_progress', tier: 'tier3_exposure', skillDimension: 'reading_fluency',
  },
  chunk: { channel: 'companion_voice', unitType: 'chunk', tier: 'tier2_receptive' },
  paper: { channel: 'paper_homework' },
};

function slug(text) {
  return text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join('_') ?? '';
}

export function suggestUnitKey(tab, text, series) {
  const name = slug(text);
  if (!name) return '';
  if (tab === 'chunk') return `en.chunk.${name}`;
  const seriesKey = slug(series);
  return seriesKey ? `en.book.${seriesKey}.${name}` : '';
}

export function buildQuickLogPayload(tab, fields) {
  const value = name => fields.get(name)?.trim();
  const source = tab === 'chunk' && value('sourceNote');
  const payload = {
    ...captureTypes[tab], subjectId: 'english', unitKey: value('unitKey'), polarity: value('polarity'),
    note: [value('note'), source && `来源：${source}`].filter(Boolean).join('\n'),
  };
  for (const name of ['displayText', 'curriculumId', 'unitId', 'meaningBrief', 'trapId', 'skillDimension']) {
    if (value(name)) payload[name] = value(name);
  }
  return payload;
}

function initQuickLog() {
  const $ = id => document.getElementById(id);
  const form = $('quickLogForm');
  const fields = $('captureFields');
  const note = $('observationNote');
  const status = $('quickLogStatus');
  const tabs = Object.keys(captureTypes);
  const noteHints = {
    book: '记录阅读进度或需要提示的地方',
    chunk: '记录听懂、说出或需要提示的情境',
    paper: '记录页码、题号和错误表现',
  };
  let activeTab;

  function activate(tab) {
    activeTab = tab;
    for (const name of tabs) {
      const selected = tab === name;
      const button = $(`${name}Tab`);
      const panel = $(`${name}Panel`);
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
      panel.hidden = panel.firstElementChild.disabled = !selected;
    }
    note.placeholder = noteHints[tab];
    status.textContent = '';
  }

  tabs.forEach((tab, index) => {
    const button = $(`${tab}Tab`);
    button.addEventListener('click', () => activate(tab));
    button.addEventListener('keydown', event => {
      const next = {
        ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
        Home: 0, End: tabs.length - 1,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      activate(tabs[next]);
      $(`${tabs[next]}Tab`).focus();
    });
  });

  function autoSuggest(input, generate) {
    let previous = '';
    return () => {
      const next = generate();
      if (!input.value.trim() || input.value === previous) input.value = next;
      previous = next;
    };
  }

  const series = $('bookSeries');
  const custom = $('customSeries');
  const updateBookKey = autoSuggest($('bookUnitKey'), () => {
    const isCustom = series.value === 'custom';
    $('customSeriesField').hidden = !isCustom;
    custom.required = isCustom;
    return suggestUnitKey('book', $('bookTitle').value, isCustom ? custom.value : series.value);
  });
  series.addEventListener('change', updateBookKey);
  custom.addEventListener('input', updateBookKey);
  $('bookTitle').addEventListener('input', updateBookKey);
  $('chunkPhrase').addEventListener('input', autoSuggest($('chunkUnitKey'),
    () => suggestUnitKey('chunk', $('chunkPhrase').value)));

  const lookup = $('unitLookup');
  const options = $('unitOptions');
  const suggestions = $('unitSuggestions');
  const lookupStatus = $('lookupStatus');
  let found = [];
  let lookupTimer;
  let lookupRequest;

  function pickUnit(unit) {
    found = [];
    lookup.value = unit.displayText;
    $('paperUnitKey').value = unit.unitKey;
    $('paperDisplayText').value = unit.displayText;
    options.replaceChildren();
    suggestions.hidden = true;
    lookupStatus.textContent = `已选：${unit.displayText}`;
  }

  lookup.addEventListener('input', () => {
    const query = lookup.value.trim();
    const exact = found.find(unit => unit.unitKey === query);
    clearTimeout(lookupTimer);
    lookupRequest?.abort();
    if (exact) return pickUnit(exact);
    found = [];
    options.replaceChildren();
    suggestions.hidden = true;
    lookupStatus.textContent = '';
    if (!query) return;

    lookupTimer = setTimeout(async () => {
      const request = lookupRequest = new AbortController();
      lookupStatus.textContent = '正在查找…';
      try {
        const { units } = await requestJson(`/api/knowledge/units?${new URLSearchParams({ q: query })}`, {
          signal: request.signal,
        });
        if (request.signal.aborted) return;
        found = units.slice(0, 8);
        options.replaceChildren(...found.map(unit => new Option(unit.displayText, unit.unitKey)));
        suggestions.replaceChildren(...found.map(unit => {
          const button = element('button', `${unit.displayText} · ${unit.unitKey}`);
          button.type = 'button';
          button.addEventListener('click', () => {
            pickUnit(unit);
            $('paperUnitKey').focus();
          });
          return button;
        }));
        suggestions.hidden = !found.length;
        lookupStatus.textContent = found.length ? '' : '未找到知识单元，可以直接填写单元键。';
      } catch (error) {
        if (!request.signal.aborted) lookupStatus.textContent = `查找失败：${error.message}`;
      }
    }, 200);
  });

  let recentRequest;
  async function refreshRecent() {
    recentRequest?.abort();
    const request = recentRequest = new AbortController();
    const recentStatus = $('recentStatus');
    recentStatus.textContent = '正在加载最近记录…';
    try {
      const { knowledgeUnits, observations } = await requestJson('/api/learner/ledger', { signal: request.signal });
      if (request.signal.aborted) return;
      const titles = new Map(knowledgeUnits.map(unit => [unit.unitKey, unit.displayText]));
      $('recentObservations').replaceChildren(...observations.slice(0, 10)
        .map(observation => observationItem(observation, titles.get(observation.unitKey) ?? observation.unitKey)));
      recentStatus.textContent = observations.length ? '' : '暂无记录。';
    } catch (error) {
      if (!request.signal.aborted) recentStatus.textContent = `无法加载最近记录：${error.message}`;
    }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (fields.disabled) return;
    const data = new FormData(form);
    const payload = buildQuickLogPayload(activeTab, data);
    const missing = [...form.querySelectorAll('[required]:enabled')].find(input => !input.value.trim());
    if (missing) {
      status.dataset.error = '';
      status.textContent = '请填写必填字段，内容不能只包含空格。';
      missing.focus();
      return;
    }
    fields.disabled = true;
    delete status.dataset.error;
    status.textContent = '正在保存…';
    try {
      await requestJson('/api/observations/quick-log', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      note.value = '';
      status.textContent = '记录已保存。';
      void refreshRecent();
    } catch (error) {
      status.dataset.error = '';
      status.textContent = `保存失败：${error.message}`;
    } finally {
      fields.disabled = false;
    }
  });

  const params = new URLSearchParams(window.location.search);
  const tab = params.get('tab');
  activate(tabs.includes(tab) ? tab : params.has('unitKey') ? 'paper' : 'book');
  $('paperUnitKey').value = params.get('unitKey') ?? '';
  $('paperDisplayText').value = params.get('displayText') ?? '';
  void refreshRecent();
}

if (typeof document !== 'undefined') initQuickLog();
