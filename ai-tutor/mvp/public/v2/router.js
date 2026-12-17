const legacy = {
  v01:'learn', v02:'learn', v03:'stage/review', v04:'stage/video', v05:'stage/reader',
  v06:'stage/quiz', v06b:'stage/quiz', v06a:'assess', v07:'learn', v08:'plan', v09:'plan',
  v10:'settings', v11:'settings', math:'stage/math'
}

export function parseRoute(hash = '') {
  const [raw, query] = hash.replace(/^#/, '').split(/\?(.*)/)
  const name = raw.toLowerCase()
  const path = Object.hasOwn(legacy,name) ? legacy[name] : name
  const params = Object.fromEntries(new URLSearchParams(query))
  const space = name === 'v01' ? 'all' : params.space || params.subjectId
  const route = { params, ...(space && { space }) }
  if (path === 'settings') return { ...route, layer:'L2', stageKind:'settings', category:params.category || 'members' }
  const stage = /^stage\/(video|reader|math|quiz|review)$/.exec(path)
  if (stage?.[1] === 'review') route.reviewTab = params.tab === 'deck' ? 'deck' : 'course'
  if (stage) return { ...route, layer:'L2', stageKind:stage[1] }
  const mainTab = ['assess','plan'].includes(path) ? path : 'learn'
  if (mainTab === 'plan') route.sub = name === 'v08' || (name !== 'v09' && params.sub === 'schedule') ? 'schedule' : 'insights'
  if (name === 'v07') route.openTutor = true
  return { ...route, layer:'L1', mainTab }
}

export function syncHash(s) {
  const q = new URLSearchParams()
  const put = (key,value) => { if (value) q.set(key,value) }
  let path = s.mainTab
  if (s.layer === 'L1') {
    put('space',s.spaceId)
    if (path === 'assess') {
      put('seriesId',s.assessSeriesId)
      if (typeof s.assessUnitFilter === 'string') put('unitId',s.assessUnitFilter)
    }
    if (path === 'plan') put('sub',s.planSubTab)
  } else if (s.stageKind === 'settings') {
    path = 'settings'
    put('category',s.settings.category)
  } else {
    path = 'stage/' + s.stageKind
    put('space',s.spaceId)
    const stage = s.stage
    if (s.stageKind === 'review') {
      put('minutes',s.review?.targetMinutes ?? s.reviewMinutesDraft)
      if (s.reviewTab === 'deck') put('tab','deck')
    }
    else if (s.stageKind === 'quiz' && stage?.set) put('setId',stage.set.setId)
    else if (s.stageKind === 'video' && stage?.lesson) put('lessonId',stage.lesson.lessonId)
    else if (s.stageKind !== 'math') put('workId',stage?.work?.workId)
  }
  const hash = '#' + path + (q.size ? '?' + q : '')
  if (location.hash !== hash) history.replaceState(null,'',hash)
  return hash
}
