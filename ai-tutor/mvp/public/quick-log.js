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
  if (tab === 'chunk') {
    const name = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[a-z0-9]+/g)?.join('_');
    return name ? `custom:${name}` : '';
  }
  const name = slug(text);
  if (!name) return '';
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
