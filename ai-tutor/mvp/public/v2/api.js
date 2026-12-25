import { state } from './state.js'

const enc = encodeURIComponent
const v2 = '/api/v2/'
const subject = (path, sid = state.subjectId) => v2 + 'subjects/' + enc(sid) + '/' + path
const session = id => '/api/companion/sessions/' + enc(id)
const member = body => (state.learnerId ? { learnerId: state.learnerId, ...body } : { ...body })
const context = (body, sid = body?.subjectId ?? state.subjectId) => member({ ...body, subjectId: sid })

async function request(url, method, data, signal) {
  const options = { method, signal }
  if (method === 'GET') {
    const query = new URLSearchParams(Object.entries(data ?? {}).filter(([,v]) => v != null && v !== ''))
    if (query.size) url += '?' + query
  } else if (data instanceof Blob) {
    options.headers = { 'Content-Type': data.type || 'audio/mp4' }
    options.body = data
  } else {
    options.headers = { 'Content-Type': 'application/json' }
    options.body = JSON.stringify(data)
  }
  const response = await fetch(url, options)
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({}))
    const reason = { 409: '数据已更新，请刷新后重试', 503: '服务暂不可用' }[response.status]
    throw Object.assign(new Error([response.status, reason, error || response.statusText].filter(Boolean).join(' · ')),
      { status: response.status })
  }
  return response
}
const json = async (url, method = 'GET', data) => (await request(url, method, data)).json()
const get = (url, params) => json(url, 'GET', member(params))
const post = (url, body) => json(url, 'POST', member(body))
const sound = async (url, text) => (await request(url, 'POST', { text })).blob()

export async function stream(url, body, receive, signal) {
  const response = await request(url, 'POST', body, signal)
  if (response.headers.get('content-type')?.includes('application/json')) {
    return receive({ type: 'complete', state: await response.json() })
  }
  let buffer = ''
  function emit(block) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n')
    if (data && data !== '[DONE]') receive(JSON.parse(data))
  }
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const blocks = (buffer + chunk).split(/\r?\n\r?\n/)
    buffer = blocks.pop()
    blocks.forEach(emit)
  }
  emit(buffer)
}

export const api = {
  atlas: (params,sid) => get(subject('atlas',sid),params),
  atlasSearch: (params,sid) => get(subject('atlas/search',sid),params),
  atlasModule: (id,params,sid) => get(subject('atlas/modules/'+enc(id),sid),params),
  atlasNode: (id,params,sid) => get(subject('atlas/nodes/'+enc(id),sid),params),
  atlasConceptSources: (id,seriesId,sid) => get(subject('atlas/concepts/'+enc(id)+'/sources',sid),{ seriesId }),
  atlasMarks: (body,sid) => json(subject('atlas/marks',sid),'PUT',member(body)),
  atlasReset: (body,sid) => post(subject('atlas/reset',sid),body),
  atlasQuiz: (body,sid) => post(subject('atlas/quiz',sid),body),
  deck: (params,sid) => get(subject('deck',sid),params),
  addDeck: (body,sid) => post(subject('deck',sid),body),
  addDeckBatch: (body,sid) => post(subject('deck/batch',sid),body),
  reviewDeck: (key,body,sid) => post(subject('deck/'+enc(key)+'/review',sid),body),
  patchDeck: (key,body,sid) => json(subject('deck/'+enc(key),sid),'PATCH',member(body)),
  deleteDeck: (key,sid) => json(subject('deck/'+enc(key),sid),'DELETE',member({})),
  members: () => json(v2 + 'members'),
  saveMember: body => json(v2 + 'members', 'POST', body),
  home: () => get(v2 + 'home'),
  subjectHome: (sid) => get(subject('home', sid)),
  stageCatalog: (params, sid) => get(v2 + 'curriculum/stage-catalog', { subjectId: sid ?? state.subjectId, ...params }),
  curriculumSearch: (params, sid) => get(v2 + 'curriculum/search', { subjectId: sid ?? state.subjectId, ...params }),
  playlists: (filters, sid) => get(subject('playlists', sid), filters),
  playlist: (id, sid) => get(subject('playlists/' + enc(id), sid)),
  patch: (id, body, sid) => json(subject('playlists/' + enc(id), sid), 'PATCH', member(body)),
  extend: (id, body, sid) => post(subject('playlists/' + enc(id) + '/extend', sid), body),
  work: id => get(v2 + 'works/' + enc(id)),
  reader: id => get(v2 + 'readers/' + enc(id)),
  lookup: (id, body) => post(v2 + 'readers/' + enc(id) + '/word-lookup', body),
  explainPhrase: (id, body) => post(v2 + 'readers/' + enc(id) + '/explain-phrase', body),
  complete: body => post(v2 + 'items/complete', context(body)),
  batch: (minutes, sid) => get(subject('review/batch', sid), { minutes }),
  submit: (body, sid) => post(subject('review/submit', sid), body),
  humanPass: (body, sid) => post(subject('mastery/human-pass', sid), body),
  tutor: body => post(v2 + 'tutor/sessions', context(body)),
  followup: body => post(v2 + 'tutor/followup-attempt', body),
  turns: (body, receive, signal) => stream('/api/companion/turns', body, receive, signal),
  events: id => new EventSource(session(id) + '/events'),
  frame: (id, imageDataUrl) => json(session(id) + '/frame', 'POST', { imageDataUrl }),
  speak: text => sound('/api/speak', text),
  transcribe: blob => json('/api/transcribe', 'POST', blob),
  advisor: (body, receive, signal, sid) => stream(v2 + 'advisor/chat', context(body, sid), receive, signal),
  proposal: (sessionId, sid) => get(v2 + 'advisor/proposal', context({ sessionId }, sid)),
  apply: (body, sid) => post(v2 + 'advisor/apply', context(body, sid)),
  lesson: id => get(v2 + 'lessons/' + enc(id)),
  papers: (sid) => get(subject('papers', sid)),
  exerciseSet: id => get(v2 + 'exercise-sets/' + enc(id)),
  evaluateSpeech: (id, body) => post(v2 + 'exercise-sets/' + enc(id) + '/evaluate-speech', body),
  submitOnline: (id, body) => post(v2 + 'exercise-sets/' + enc(id) + '/submit-online', body),
  photoAnalyze: (id, body) => post(v2 + 'exercise-sets/' + enc(id) + '/photo-grade/analyze', body),
  photoConfirm: (id, body) => post(v2 + 'exercise-sets/' + enc(id) + '/photo-grade/confirm', body),
  paper: body => post(v2 + 'offline/paper-checkin', body),
  external: body => post(v2 + 'offline/external-completed', body),
  analytics: (window, sid) => get(subject('analytics', sid), { window }),
  tristate: (id, sid) => get(subject('concepts/' + enc(id) + '/tristate', sid)),
  practice: (body, sid) => post(subject('analytics/generate-targeted-practice', sid), body),
  providers: () => json(v2 + 'settings/providers'),
  saveProviders: body => json(v2 + 'settings/providers', 'PUT', body),
  preview: text => sound(v2 + 'settings/tts-preview', text),
  traces: sessionId => get(v2 + 'debug/traces', { sessionId, debug: 1 }),
  pipeline: (path, method, data) => json('/api/pipeline/' + path, method, data),
  overview: () => json('/api/workspace/overview'),
  publishBank: body => json('/api/workspace/review/publish-bank', 'POST', body)
}
