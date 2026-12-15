const saved = (key, fallback) => globalThis.localStorage?.getItem('v2:' + key) ?? fallback

export const state = {
  learnerId: saved('learnerId', ''),
  subjectId: saved('subjectId', 'english'),
  displayMode: saved('displayMode', 'desktop'),
  debugDrawerEnabled: saved('debugDrawerEnabled') === 'true',
  breakpoints: JSON.parse(saved('breakpoints', '{}')),
  view: 'V01', papers: null, drawer: null, stage: null, review: null, tutor: null
}

export function persist(key, value) {
  state[key] = value
  localStorage.setItem('v2:' + key, key === 'breakpoints' ? JSON.stringify(value) : value)
}
