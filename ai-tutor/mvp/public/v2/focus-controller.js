const selector = '[data-focusable],.focus-row,summary,button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]'
const arrows = { ArrowUp: [0,-1], ArrowDown: [0,1], ArrowLeft: [-1,0], ArrowRight: [1,0] }

export function collectFocusable(root = document) {
  const scope = root.querySelector('.drawer-panel') ?? root
  return [...scope.querySelectorAll(selector)].filter(el =>
    !el.disabled && !el.closest('[hidden],[inert]') && (el.checkVisibility?.({ visibilityProperty: true }) ?? true))
}

export function nearestIndex(rects, index, key) {
  const [dx, dy] = arrows[key]
  const from = rects[index]
  if (!from) return 0
  if (!from.width && !from.height) return Math.max(0, Math.min(rects.length - 1, index + dx + dy))
  let best = Infinity, result = index
  rects.forEach((r, i) => {
    const x = r.left - from.left + (r.width - from.width) / 2
    const y = r.top - from.top + (r.height - from.height) / 2
    const forward = dx*x + dy*y
    const cross = dx*y - dy*x
    const score = forward*forward + 3*cross*cross
    if (forward > 1 && score < best) {
      best = score
      result = i
    }
  })
  return result
}

export function shortcut(key, layer, stageKind, drawer) {
  if (key === 'Escape') return drawer ? 'closeDrawer' : layer === 'L2' ? 'exitStage' : undefined
  key = key.toLowerCase()
  if (key === 't') return 'tv'
  if (drawer) return
  if (key === 'a') return 'openTutor'
  if (layer !== 'L2') return
  if (key === 'r') return 'replayMedia'
  if (key === 's') return { review:'skip',video:'rewind',math:'mathNextStep' }[stageKind]
}

export function createFocusController(state, dispatch) {
  let opener
  function primary(items) {
    return items.find(el => el.matches('[data-primary]')) ??
      items.find(el => el.matches('main .btn-primary,.drawer-panel .btn-primary')) ?? items[0]
  }
  function keydown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
    const current = document.activeElement
    if (current?.matches?.('input:not([type=checkbox]),textarea,select,[contenteditable=true]') && !['Escape','Tab'].includes(e.key)) return
    const action = shortcut(e.key, state.layer, state.stageKind, state.drawer)
    if (action) {
      e.preventDefault()
      if (!e.repeat) dispatch(action)
      return
    }
    if (!(e.key in arrows || e.key === 'Enter' || (e.key === 'Tab' && state.drawer))) return
    const items = collectFocusable()
    if (!items.length) return
    e.preventDefault()
    const index = items.indexOf(current)
    if (e.key === 'Enter') {
      const target = items[index] ?? primary(items)
      if (!e.repeat) (target.matches('.focus-row:not([data-action])') ? target.querySelector('button') : target)?.click()
    } else if (e.key === 'Tab') {
      items[(index + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus()
    } else {
      items[nearestIndex(items.map(el => el.getBoundingClientRect()), index, e.key)].focus()
    }
  }
  document.addEventListener('keydown', keydown)
  return {
    saveOpener() {
      opener = { el: document.activeElement, id: document.activeElement?.dataset?.focusId, y: scrollY, x: scrollX }
    },
    restoreOpener() {
      if (!opener) return
      if (opener.el?.isConnected) opener.el.focus({ preventScroll: true })
      else this.restore(opener.id)
      scrollTo(opener.x, opener.y)
      opener = null
    },
    restore(id) {
      const items = collectFocusable()
      const match = id && items.find(el => el.dataset.focusId === id)
      const target = match || (state.drawer || state.displayMode === 'tv' ? primary(items) : null)
      target?.focus({ preventScroll: true })
    },
    destroy() { document.removeEventListener('keydown', keydown) }
  }
}
