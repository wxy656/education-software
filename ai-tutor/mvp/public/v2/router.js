export function parseRoute(hash) {
  const [name,query] = hash.slice(1).split(/\?(.*)/)
  const view = /^(v0[1-9]|v1[01]|math)$/i.test(name) ? name.toUpperCase() : 'V01'
  return { view, params:Object.fromEntries(new URLSearchParams(query)) }
}

export function syncHash(s) {
  const { view, tutor, stage } = s
  const query = new URLSearchParams()
  const put = (key,value) => { if (value) query.set(key,value) }
  if (view === 'V02') put('subjectId',s.subjectId)
  if (view === 'V03') put('minutes',s.review.targetMinutes)
  if (['V04','V05','V06'].includes(view)) put('workId',stage.work.workId)
  if (view === 'V07') {
    put('mode',tutor.mode ?? (tutor.workId ? undefined : 'free_ask'))
    for (const key of ['workId','atomId','checkinId']) put(key,tutor[key])
  }
  if (view === 'V09') put('workId',s.manage.workId)
  const hash = '#' + view.toLowerCase() + (query.size ? '?' + query : '')
  if (location.hash !== hash) history.replaceState(null,'',hash)
}
