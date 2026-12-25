const saved = (key, fallback) => globalThis.localStorage?.getItem('v2:' + key) ?? fallback

export const state = {
  learnerId: saved('learnerId', ''),
  spaceId: saved('spaceId', saved('subjectId', 'english')),
  get subjectId() { return activeSubjectId() },
  set subjectId(id) { this.spaceId = id },
  displayMode: saved('displayMode', 'desktop'),
  debugDrawerEnabled: saved('debugDrawerEnabled') === 'true',
  breakpoints: JSON.parse(saved('breakpoints', '{}')),
  mainTab:'learn', planSubTab:'insights', layer:'L1', stageKind:null, returnTab:'learn',
  scheduleGroup:'active', scheduleTrack:'', pulseScheduleTab:null, pulseSeriesId:null,
  catalogSubjectId:'', catalogStage:'', catalogApplyShift:true, catalogSourceFilter:'all', catalogIncludeNext:false,
  catalogQuery:'', catalogSearchHits:null, catalogTrackFilters:{ reading:'all', audiovisual:'all' },
  catalogExpandedFamilies:{}, catalogExpandedRefs:{}, catalogHighlightId:null, catalogData:null, advisorContext:null,
  assessSpaceFilter:'all', assessSeriesId:'', assessUnitFilter:undefined, assessStatusFilter:'all',
  insightsSpaceFilter:'all', insightsStatusFilter:'all', analyticsWindow:'7d',
  insightsMode:'atlas', atlasSubjectId:'', atlasSeriesId:'all', atlasModuleId:'', atlasGroupId:'',
  atlasStatusFilter:'all', atlasQuery:'', atlasZoom:1, atlasData:null, atlasModuleData:null,
  atlasOverlay:'', atlasMistakes:false, atlasMatches:null, atlasPlatform:'', atlasWord:'',
  atlasNode:null, atlasScan:null, atlasReplay:null, atlasSources:null, atlasQuizReturn:null,
  reviewTab:'course', deckMode:'study', deckStatusFilter:'all', deckQuery:'', deckSpaceFilter:'all', deck:null,
  reviewMinutesDraft:5, focusAdvisorInput:false, members:[], home:null, subject:null, spaceHomes:{},
  papers:null, manage:null, stage:null, review:null,
  math:{ step:1, value:'', correct:false, hinted:false, solved:false, slip:false, variantVal:'' },
  settings:{ category:'members', data:null }, drawer:null, confirm:null, tutor:null, advisorState:null, gradeDraft:null
}

export function activeSubjectId() {
  return state.spaceId === 'all' ? (state.home?.learner?.enabledSubjects?.[0] ?? 'english') : state.spaceId
}

export function subjectIds() {
  return state.spaceId === 'all' ? state.home?.learner?.enabledSubjects ?? [] : [state.spaceId]
}

export function persist(key, value) {
  if (key === 'subjectId') key = 'spaceId'
  state[key] = value
  globalThis.localStorage?.setItem('v2:' + key, key === 'breakpoints' ? JSON.stringify(value) : value)
}
