import { api } from './api.js'
import { state as s } from './state.js'
import { byId, toast } from './dom.js'
import { scoreItem } from './questions.js'
import { readPhotos } from './views-papers.js'
import { record, speak } from './tutor.js'

function shuffle(items = []) {
  const rows = [...items]
  for (let i = rows.length-1; i > 0; i--) {
    const j = Math.floor(Math.random()*(i+1))
    const tmp = rows[i]
    rows[i] = rows[j]
    rows[j] = tmp
  }
  return rows
}

export async function exerciseStage(setId) {
  const { set,attempt,conceptLabels } = await api.exerciseSet(setId)
  const questions = set.sections.flatMap(section => section.items.map(q => ({
    ...q, audioUrl:q.audioUrl ?? section.audioUrl, instruction:q.instruction ?? section.instruction
  })))
  const prior = new Set(Object.keys(attempt?.itemOutcomes ?? {}))
  const drafts = questions.map(q => ({ atlas:setId.startsWith('atlas-quiz:'), pairs:new Map(), cards:shuffle(q.wordCards), rights:shuffle(q.matchingPairs), used:[] }))
  return { set, conceptLabels, work:set, segments:[], mediaItems:[], questions, drafts, prior, results:new Map(),
    questionIndex:Math.max(0,questions.findIndex(q => !prior.has(q.itemKey))) }
}

export async function loadSet(setId,continuation = {}) {
  s.stage = { ...await exerciseStage(setId), ...continuation }
  s.review = null
}

export const activeExercise = () => s.atlasScan?.quiz ?? s.stage

export function exerciseActions(renderStage,dispatch,showCard,scored) {
  const render = () => s.atlasScan?.quiz ? showCard() : renderStage()
  const current = () => activeExercise().drafts[activeExercise().questionIndex]
  const item = () => activeExercise().questions[activeExercise().questionIndex]
  function go(index) {
    activeExercise().questionIndex = +index
    render()
    document.querySelector('.question button,.question input:not([hidden])')?.focus()
  }
  function resetWords() {
    Object.assign(current(),{ text:'',used:[],evaluation:null })
    render()
  }
  async function evaluate() {
    const d = current(), input = byId('response')
    const transcript = input.value.trim()
    if (!transcript) return toast('请先口述或输入答案')
    d.text = transcript
    const result = await api.evaluateSpeech(activeExercise().set.setId,{ itemKey:item().itemKey,transcript })
    if (!input.isConnected || input.value.trim() !== transcript) return
    Object.assign(d,{ evaluation:result,text:result.transcript })
    render()
    if (result.feedbackZh) return speak([result.feedbackZh,result.followUpHintZh].filter(Boolean).join(' '))
  }
  async function submitOnline() {
    const t = activeExercise()
    const outcomes = [...t.results.values()]
    if (!outcomes.length) return toast('请先提交一道答案')
    const result = await api.submitOnline(t.set.setId,{ outcomes, markCompleted:true })
    if (t === s.atlasScan?.quiz) return scored(result)
    if (t !== s.stage) return
    t.completion = result
    if (!('nextItem' in t)) t.nextItem = result.nextItem
    render()
  }
  return {
    async saveProgress() {
      const t = s.stage
      if (t?.set && !t.set.setId.startsWith('atlas-quiz:') && !t.completion && t.results.size)
        await api.submitOnline(t.set.setId,{ outcomes:[...t.results.values()],markCompleted:false })
    },
    goItem:go, goSection:go, resetWords, evaluate,
    'pair-left'(id) {
      const d = current()
      d.pairs.delete(id)
      d.left = id
      render()
    },
    'pair-right'(id) {
      const d = current()
      if (!d.left) return toast('请先选左边')
      for (const [left,right] of d.pairs) if (right === id) d.pairs.delete(left)
      d.pairs.set(d.left,id)
      d.left = null
      render()
    },
    wordCard(index) {
      const d = current()
      d.used.push(+index)
      d.text = (byId('response').value+' '+d.cards[index]).trim()
      d.evaluation = null
      render()
      document.querySelector('[data-action=wordCard], [data-action=evaluate]')?.focus()
    },
    voiceAnswer:(_,el) => record(el,activeExercise(),byId('response'),() => dispatch('evaluate')),
    handwriting:() => byId('handwriting').click(),
    async checkWriting(_,el) {
      const q = item(), input = byId('response')
      const { items,summaryZh } = await api.photoAnalyze(s.stage.set.setId,{ photos:await readPhotos([...el.files]) })
      if (!input.isConnected) return
      const row = items.find(i => i.itemKey === q.itemKey)
      if (row?.detectedAnswer) current().text = input.value = row.detectedAnswer
      byId('handwritingResult').textContent = row?.errorReasonZh || summaryZh || '请核对识别文字，必要时手动修改'
      input.focus()
    },
    async saveAnswer() {
      const t = activeExercise(), q = item(), d = current()
      if (byId('response')) d.text = byId('response').value
      if (['asr_speech','ai_oral_retell'].includes(q.modality) && d.evaluation?.transcript !== d.text) return evaluate()
      const outcome = scoreItem(q,d)
      if (!outcome) return toast('请先完成本题')
      t.results.set(q.itemKey,{ ...outcome,assisted:!!d.assisted })
      for (let n = 1; n <= t.questions.length; n++) {
        const i = (t.questionIndex+n)%t.questions.length, key = t.questions[i].itemKey
        if (!t.prior.has(key) && !t.results.has(key)) return go(i)
      }
      return submitOnline()
    },
    async confirmConcept(index,el) {
      const id = s.stage.completion.coachingContext.focusConceptIds[index]
      const q = s.stage.questions.find(q => q.conceptIds?.includes(id))
      await api.humanPass({ conceptId:id, skillDimension:q?.skillDimensionIds?.[0] ?? 'decoding_reading', confirmedBy:'parent' },s.stage.work.subjectId ?? s.stage.series?.subjectId)
      el.textContent = '已确认过关'
      el.disabled = true
    }
  }
}
