import type { TestContext } from 'node:test';
import type { KeyAction, PracticeTheme, Question } from '@education-software/contracts/practice';
import type { Practice, PracticeState } from '../src/practice/index';

class Node extends EventTarget {
  children: Node[] = [];
  parent?: Node;
  className = '';
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  style = Object.assign(Object.create(null), {
    setProperty: (name: string, value: string) => { this.style[name] = value; },
  });
  scrollTop = 0;
  clientHeight = 400;
  scrollIntoViewCalls = 0;
  disabled = false;
  checked = false;
  value = '';
  private text = '';

  constructor(readonly tagName: string, protected readonly focusNode: (node: Node) => void) {
    super();
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(text: string) {
    this.replaceChildren();
    this.text = text;
  }

  get classList() {
    return {
      contains: (name: string) => this.className.split(/\s+/).includes(name),
      add: (name: string) => { this.className += ` ${name}`; },
    };
  }

  append(...nodes: Node[]) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  prepend(...nodes: Node[]) {
    for (const node of nodes) node.parent = this;
    this.children.unshift(...nodes);
  }

  after(...nodes: Node[]) {
    const siblings = this.parent!.children;
    for (const node of nodes) node.parent = this.parent;
    siblings.splice(siblings.indexOf(this) + 1, 0, ...nodes);
  }

  replaceChildren(...nodes: Node[]) {
    this.text = '';
    this.children = [];
    this.append(...nodes);
  }

  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  focus() { this.focusNode(this); }
  showModal() { this.setAttribute('open', ''); }
  scrollBy({ top }: { top: number }) { this.scrollTop += top; }
  scrollIntoView() { this.scrollIntoViewCalls += 1; }
  getBoundingClientRect() {
    const top = this.tagName === 'footer' ? 300 : 0;
    return { top, bottom: top + 50 };
  }

  click() {
    if (!this.disabled) this.dispatchEvent(new Event('click'));
  }

  contains(node: Node | null): boolean {
    return this === node || this.children.some((child) => child.contains(node));
  }

  matches(selector: string): boolean {
    const [part, excluded] = selector.split(':not(');
    if (excluded && this.matches(excluded.slice(0, -1))) return false;
    const dataName = /^\[data-([a-z-]+)\]$/.exec(part)?.[1];
    if (dataName) {
      const key = dataName.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      return Object.hasOwn(this.dataset, key);
    }
    const [tag, ...classes] = part.split('.');
    return (!tag || this.tagName === tag) && classes.every((name) => this.classList.contains(name));
  }

  querySelectorAll(selector: string): Node[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
    ]);
  }

  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

class Template extends Node {
  content = { firstElementChild: null as Node | null };

  set innerHTML(markup: string) {
    const node = new Node('svg', this.focusNode);
    node.className = /class="([^"]*)"/.exec(markup)?.[1] ?? '';
    this.content.firstElementChild = node;
  }
}

export function browser(t: TestContext, device: 'desktop' | 'ipad' = 'desktop') {
  let activeElement: Node | null = null;
  const focusNode = (node: Node) => { activeElement = node; };
  const createElement = (tag: string) => tag === 'template' ? new Template(tag, focusNode) : new Node(tag, focusNode);
  const html = createElement('html');
  const themeMeta = Object.assign(new Node('meta', focusNode), { content: '' });
  const root = createElement('div');
  html.append(root);
  const window = Object.assign(new EventTarget(), {
    scrollTo: (_x: number, y: number) => { html.scrollTop = y; },
  });
  const document = Object.assign(new EventTarget(), {
    documentElement: html,
    scrollingElement: html,
    createElement,
    querySelector: (selector: string) => selector === 'meta[name="theme-color"]' ? themeMeta : null,
  });
  Object.defineProperty(document, 'activeElement', { get: () => activeElement });

  // Modern iPad Safari can advertise a desktop user agent.
  const globals = {
    window, document, Element: Node,
    navigator: { userAgent: 'Safari', platform: 'MacIntel', maxTouchPoints: device === 'ipad' ? 5 : 0 },
    localStorage: { getItem: () => null },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return { root, html, themeMeta, window, document };
}

export const question: Question = {
  id: 'q1', revision: 1, displayNumber: '001', type: 'multiple', stem: '选择描写春天的诗句。',
  options: [
    { id: 'a', label: 'A', text: '春眠不觉晓' },
    { id: 'b', label: 'B', text: '春江水暖鸭先知' },
  ],
  correctOptionIds: ['a', 'b'], explanation: '两句都描写春天。',
};

export function makePractice(screen: PracticeState['screen']) {
  const bank = {
    bankId: 'poetry', version: '1', name: '古诗练习', description: '按题组练习古诗。',
    questionCount: 4, dataPath: '', questions: [question],
    positionById: new Map(), positionByDisplayNumber: new Map(),
  };
  const settings: PracticeState['settings'] = {
    theme: 'warm', sessionSize: 10, fontSize: 42, soundEnabled: true,
    autoQuestion: true, autoExplanation: true, rate: 1, lastBankId: null,
    keyMap: { optionPrevious: 'ArrowUp', optionNext: 'ArrowDown', submit: 'Enter', scrollDown: 'PageDown' },
  };
  const state: PracticeState = {
    screen, bank, banks: [bank], settings, mode: 'normal', queue: [0, 1, 2, 3],
    queueIndex: 0, position: 0, optionCursor: 0, optionMoveToken: 0, sessionAnswers: {},
    drafts: {}, results: new Map(), wrong: new Map(), sessionResult: null,
    stats: { total: 4, completed: 2, remaining: 2, correct: 1, incorrect: 1, accuracy: '50.0%' },
    importing: false, importOnline: false, importCount: 0, storageStatus: '', loading: false,
    submitting: false, error: '', notice: '', audio: { status: 'idle', kind: null, message: '' },
    offline: { updateAvailable: false, available: true, questionReady: true, audioReadyCount: 0, audioTotal: 0, error: '' },
    voiceListening: false, voiceHint: '', aiLoading: false, aiExplanation: '', aiMessage: '', aiSpeaking: false,
  };
  let subscriber: (state: PracticeState) => void;
  const refresh = () => subscriber(state);
  const noOp = () => {};
  const controller: Partial<Practice> = {
    state,
    subscribe(listener) {
      subscriber = listener;
      return new Set([listener]);
    },
    currentQuestion: () => question,
    currentResult: () => state.sessionResult,
    currentDraft: () => state.drafts[question.id],
    activeWrongIndices: () => [1],
    sessionWrongIndices: () => [1],
    hasMoreAfterGroup: () => true,
    setTheme(theme: PracticeTheme) { settings.theme = theme; refresh(); },
    setSessionSize(size: number) { settings.sessionSize = size; refresh(); },
    setSoundEnabled(enabled: boolean) { settings.soundEnabled = enabled; refresh(); },
    setKeyBinding(action: KeyAction, code: string) { settings.keyMap[action] = code; refresh(); },
    selectOption(id) {
      state.drafts[question.id] = { revision: question.revision, selectedOptionIds: [id] };
      refresh();
    },
    performAction(action) {
      if (action !== 'optionNext') return;
      state.optionCursor = (state.optionCursor + 1) % question.options.length;
      state.optionMoveToken += 1;
      refresh();
    },
    openSettings() { state.screen = 'settings'; refresh(); },
    backToBanks() { state.screen = 'home'; refresh(); },
    start: noOp,
    playQuestion: noOp,
    playExplanation: noOp,
    listenForOption: async () => {},
    submit: async () => {},
    triggerAiAssist: noOp,
    redo: noOp,
    startSessionWrongPractice: noOp,
    continueNextGroup: noOp,
  };
  return { practice: controller as Practice, state, refresh };
}

export function key(target: EventTarget, code: string, key = code) {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { code, key });
  target.dispatchEvent(event);
  return event;
}

export function wheel(target: EventTarget, deltaY: number, deltaMode = 0) {
  const event = Object.assign(new Event('wheel', { cancelable: true }), { deltaY, deltaMode });
  target.dispatchEvent(event);
  return event;
}
