export function parseRoute(hash) {
  const [name,query] = hash.slice(1).split(/\?(.*)/)
  const route = /^(v0[1-9]|v06[ab]|v1[01]|math)$/i.test(name) ? name.toUpperCase() : 'V01'
  const view = route === 'V06' ? 'V06B' : route === 'V11' ? 'V10' : route
  return { view, params:Object.fromEntries(new URLSearchParams(query)) }
}

export function syncHash(s) {
  const { view, tutor, stage } = s
  const query = new URLSearchParams()
  const put = (key,value) => { if (value) query.set(key,value) }
  if (view === 'V02') put('subjectId',s.subjectId)
  if (view === 'V03') put('minutes',s.review.targetMinutes)
  if (view === 'V04') put('lessonId',stage.lesson?.lessonId ?? stage.work.workId)
  if (view === 'V05') put('workId',stage.work.workId)
  if (view === 'V06A') {
    put('seriesId',s.papers.seriesId)
    put('unitId',s.papers.unitId)
  }
  if (view === 'V06B') {
    if (stage.set) put('setId',stage.set.setId)
    else put('workId',stage.work.workId)
  }
  if (view === 'V07') {
    put('mode',tutor.mode ?? (tutor.workId ? undefined : 'free_ask'))
    for (const key of ['workId','atomId','checkinId']) put(key,tutor[key])
  }
  const hash = '#' + view.toLowerCase() + (query.size ? '?' + query : '')
  if (location.hash !== hash) history.replaceState(null,'',hash)
}
