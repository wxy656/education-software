import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, beforeEach, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY } from '@education-software/ai-core/subjects';
import type { BankData, LocalBankEntry, Question } from '@education-software/contracts/practice';
import { createAudioPlayer } from '../src/audio/index';
import { importBankJson, importBankZip } from '../src/banks/import';
import { collectBankMediaPaths, loadBank, resourceUrl } from '../src/banks/index';
import { createOffline } from '../src/offline/index';
import { renderHighlightedText, renderQuestionContent, resolvePresentationMode } from '../src/ui/presentation';

const { bankData: unit7 }: { bankData: BankData } = JSON.parse(readFileSync(
  new URL('../../ai-tutor/tests/fixtures/w1-english-unit7/unit7-e2e-fixture.json', import.meta.url), 'utf8',
));
const poetryFile = readFileSync(new URL('../public/banks/sample/shanghai-poetry/v1/questions.json', import.meta.url), 'utf8');
const poetry: BankData = JSON.parse(poetryFile);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQy5kPAAHtATKX9RKfAAAAAElFTkSuQmCC', 'base64');
// Four silent MPEG-1 Layer III frames at 32 kbps, 44.1 kHz, mono.
const mp3 = new Uint8Array(4 * 104);
for (let offset = 0; offset < mp3.length; offset += 104) mp3.set([0xff, 0xfb, 0x10, 0xc4], offset);
const media = collectBankMediaPaths(unit7);

class MemoryCache {
  #entries = new Map<string, Response>();

  async put(url: URL, response: Response) {
    this.#entries.set(url.href, response.clone());
  }
  async match(url: URL) {
    return this.#entries.get(url.href)?.clone();
  }
  async keys() {
    return [...this.#entries.keys()].map((url) => new Request(url));
  }
}

const cachesByName = new Map<string, MemoryCache>();
const catalog: LocalBankEntry[] = [];
const storage = { async saveCatalog(entry: LocalBankEntry) { catalog.push(entry); } };

class AudioStub extends EventTarget {
  static latest: AudioStub;
  src = '';
  ended = false;
  currentTime = 0;
  plays: string[] = [];

  constructor() {
    super();
    AudioStub.latest = this;
  }
  get currentSrc() { return this.src; }
  async play() {
    this.plays.push(this.src);
    this.ended = false;
  }
  pause() {}
  load() {}
  removeAttribute() { this.src = ''; }
  finish() {
    this.ended = true;
    this.currentTime = 1;
    this.dispatchEvent(new Event('ended'));
  }
}

before(() => {
  Object.assign(globalThis, {
    window: {},
    document: { baseURI: 'https://practice.test/app/' },
    localStorage: { getItem: () => null, setItem: () => {} },
    Audio: AudioStub,
    caches: {
      async open(name: string) {
        const cache = cachesByName.get(name) ?? new MemoryCache();
        cachesByName.set(name, cache);
        return cache;
      },
      async match(url: URL) {
        for (const cache of cachesByName.values()) {
          const response = await cache.match(url);
          if (response) return response;
        }
      },
      async delete(name: string) { return cachesByName.delete(name); },
    },
  });
});

beforeEach(() => {
  cachesByName.clear();
  catalog.length = 0;
});

function zipFiles(): Record<string, Uint8Array> {
  return {
    'bank-manifest.json': strToU8(JSON.stringify({
      formatVersion: 1, bankId: unit7.bankId, version: unit7.version, name: unit7.title,
    })),
    'questions.json': strToU8(JSON.stringify(unit7)),
    ...Object.fromEntries(media.imagePaths.map((path) => [path, png])),
    ...Object.fromEntries(media.audioPaths.map((path) => [path, mp3])),
  };
}

function installZip(files = zipFiles()) {
  return importBankZip(new Blob([Uint8Array.from(zipSync(files))]), storage, () => {});
}

test('weekly ZIP accepts week labels and publication timestamps', async () => {
  const files = zipFiles();
  const bankId = 'weekly-2026-W50';
  const version = '2026-12-08T09:00:00.000Z';
  files['questions.json'] = strToU8(JSON.stringify({ ...unit7, bankId, version }));
  files['bank-manifest.json'] = strToU8(JSON.stringify({ formatVersion: 1, bankId, version, name: '本周互动练习' }));
  const bank = await loadBank(await installZip(files));
  assert.equal(bank.bankId, bankId);
  assert.equal(bank.version, version);
});

test('Unit 7 ZIP preserves metadata, caches typed media and is ready offline', { timeout: 5000 }, async () => {
  const entry = await installZip();
  const bank = await loadBank(entry);
  const prefix = `_local-banks/${entry.installId}/`;
  assert.deepEqual(catalog, [entry]);
  assert.equal(entry.dataPath, `${prefix}questions.json`);
  assert.deepEqual(bank.meta, unit7.meta);
  assert.deepEqual(collectBankMediaPaths(bank), {
    audioPaths: media.audioPaths.map((path) => prefix + path),
    imagePaths: media.imagePaths.map((path) => prefix + path),
  });
  const cache = cachesByName.get(entry.cacheName);
  assert.ok(cache);
  for (const [paths, mime, bytes] of [
    [media.imagePaths, 'image/png', png], [media.audioPaths, 'audio/mpeg', mp3],
  ] as const) {
    for (const path of paths) {
      const response = await cache.match(resourceUrl(prefix + path));
      assert.ok(response, path);
      assert.equal(response.headers.get('content-type'), mime);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.from(bytes));
    }
  }

  const offline = createOffline();
  await new Promise<void>((resolve) => {
    offline.subscribe(({ questionReady, error }) => {
      if (questionReady || error) resolve();
    });
    offline.selectBank(bank);
  });
  assert.equal(offline.state.questionReady, true);
  assert.equal(offline.state.audioTotal, media.audioPaths.length);
  assert.equal(offline.state.imageTotal, media.imagePaths.length);
  assert.equal(offline.state.audioReadyCount, offline.state.audioTotal);
  assert.equal(offline.state.imageReadyCount, offline.state.imageTotal);
  assert.equal(offline.state.error, '');
});

test('ZIP rejects unsupported, oversized and missing media and removes failed caches', async () => {
  const installed = await installZip();
  const [picture, scene] = unit7.questions;
  for (const [path, bytes, error] of [
    ['images/../outside.png', png, /不支持的文件：images\/\.\.\/outside\.png/],
    ['images/bad.svg', strToU8('<svg/>'), /不支持的文件：images\/bad\.svg/],
    ['images/oversized.png', new Uint8Array(307201), /图片超过 300KB 上限/],
    [scene.stemImage!, null, /缺少图片：images\/doorway\.png/],
    [picture.options[0].image!, null, /缺少图片：images\/boots\.png/],
    [scene.options[0].audio!, null, /缺少音频：audio\/i-can-go-outside\.mp3/],
  ] as const) {
    const files = zipFiles();
    if (bytes) files[path] = bytes;
    else delete files[path];
    await assert.rejects(installZip(files), error, path);
    assert.deepEqual([...cachesByName.keys()], [installed.cacheName], path);
    assert.deepEqual(catalog, [installed], path);
  }
});

test('question audio plays twice with a 5 ms delay and stop cancels the pending replay', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const player = createAudioPlayer(() => {}, { repeatDelayMs: 5 });
  const audio = AudioStub.latest;
  const request = {
    bankId: unit7.bankId, questionId: unit7.questions[0].id, kind: 'question' as const,
    url: 'https://practice.test/question.mp3', rate: 1, automatic: true, repeatCount: unit7.questions[0].autoPlayCount,
  };

  player.play(request);
  audio.finish();
  t.mock.timers.tick(4);
  assert.deepEqual(audio.plays, [request.url]);
  t.mock.timers.tick(1);
  assert.equal(audio.currentTime, 0);
  assert.deepEqual(audio.plays, [request.url, request.url]);
  audio.finish();
  t.mock.timers.tick(5);
  assert.equal(audio.plays.length, 2);

  player.play(request);
  audio.finish();
  player.stop();
  t.mock.timers.tick(5);
  assert.equal(audio.plays.length, 3);
  assert.equal(audio.currentTime, 1);
});

test('English uses its voice locale and AI policy while poetry uses Chinese defaults', async () => {
  const { resolveBankLocale, resolvePracticeAiContext } = await import('../src/ai/index');
  assert.equal(resolveBankLocale(unit7.meta), 'en-GB');
  assert.equal(resolveBankLocale(undefined, unit7.questions[0]), 'en-GB');
  assert.deepEqual(resolvePracticeAiContext(unit7.meta), {
    subjectId: 'english', languagePolicy: ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY,
  });
  assert.equal(resolveBankLocale(poetry.meta, poetry.questions[0]), 'zh-CN');
  assert.deepEqual(resolvePracticeAiContext(poetry.meta), {});
});

class TextStub {
  constructor(readonly textContent: string) {}
}

class ElementStub extends EventTarget {
  children: Array<ElementStub | TextStub> = [];
  className = '';
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classList = {
    add: (name: string) => { this.classList.toggle(name, true); },
    toggle: (name: string, enabled: boolean) => {
      const classes = new Set(this.className.split(' ').filter(Boolean));
      if (enabled) classes.add(name);
      else classes.delete(name);
      this.className = [...classes].join(' ');
    },
  };
  disabled = false;
  type = '';
  src = '';
  alt = '';
  loading = '';
  decoding = '';

  constructor(readonly tag: string) { super(); }
  append(...nodes: Array<ElementStub | TextStub>) { this.children.push(...nodes); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  get textContent(): string { return this.children.map((node) => node.textContent).join(''); }
  set textContent(value: string) { this.children = [new TextStub(value)]; }
  set innerHTML(_value: string) { assert.fail('question text must use DOM nodes'); }

  findAll(selector: string): ElementStub[] {
    return this.children.flatMap((node) => {
      if (!(node instanceof ElementStub)) return [];
      const matches = selector.startsWith('.') ? node.className.split(' ').includes(selector.slice(1)) : node.tag === selector;
      return [...(matches ? [node] : []), ...node.findAll(selector)];
    });
  }
}

const doc = {
  createElement: (tag: string) => new ElementStub(tag),
  createTextNode: (text: string) => new TextStub(text),
} as unknown as Document;

function render(question: Question, submitting = false) {
  const container = new ElementStub('section');
  const selected: string[] = [];
  renderQuestionContent(container as unknown as HTMLElement, question, {
    selectedOptionIds: [question.options[0].id], optionCursor: 0, submitting,
    onSelectOption: (id) => selected.push(id), resolveMediaUrl: (path) => resourceUrl(path).href, doc,
  });
  return { container, selected };
}

test('all four TV modes render their media, badges, text and accessible button state', () => {
  const [picture, scene, phonics, sentence] = unit7.questions;
  const fourPictures = { ...picture, options: [
    ...picture.options, { id: 'c', label: 'C', text: '', image: 'images/umbrella.png' },
    { id: 'd', label: 'D', text: 'Hat', image: 'images/hat.png' },
  ] };
  const { container: pictureDom, selected } = render(fourPictures);
  assert.equal(pictureDom.className, 'mode-audio_to_image_choice');
  assert.equal(pictureDom.findAll('.options-image-grid')[0].children.length, 4);
  assert.deepEqual(pictureDom.findAll('img').map(({ src, alt, loading, decoding }) => [src, alt, loading, decoding]),
    fourPictures.options.map((option) => [resourceUrl(option.image!).href, option.text, 'eager', 'async']));
  assert.deepEqual(pictureDom.findAll('.option-caption').map((node) => node.textContent), ['Boots', 'Coat', 'Hat']);
  const [first, second] = pictureDom.findAll('button');
  assert.equal(first.className, 'question-option selected cursor');
  assert.equal(first.type, 'button');
  assert.equal(first.disabled, false);
  assert.equal(first.attributes.get('aria-pressed'), 'true');
  assert.equal(second.attributes.get('aria-pressed'), 'false');
  assert.equal(first.dataset.focusKey, 'A. Boots');
  second.dispatchEvent(new Event('click'));
  assert.deepEqual(selected, ['b']);

  const sceneWithThumbnail = { ...scene, options: [
    { ...scene.options[0], image: 'images/doorway.png' }, ...scene.options.slice(1),
  ] };
  const sceneDom = render(sceneWithThumbnail, true).container;
  assert.equal(sceneDom.findAll('.options-scene-list').length, 1);
  assert.equal(sceneDom.findAll('figure')[0].findAll('img')[0].src, resourceUrl(scene.stemImage!).href);
  assert.equal(sceneDom.findAll('.option-image')[0].alt, scene.options[0].text);
  const [icon] = sceneDom.findAll('.option-audio-icon');
  assert.equal(icon.textContent, '🔊');
  assert.equal(icon.attributes.get('aria-hidden'), 'true');
  assert.ok(sceneDom.findAll('button').every(({ disabled }) => disabled));

  const phonicsDom = render(phonics).container;
  assert.equal(phonicsDom.findAll('.options-phonics-grid').length, 1);
  const [word] = phonicsDom.findAll('.phonics-word');
  assert.equal(word.textContent, 'shop');
  assert.equal(word.findAll('mark')[0].className, 'phonics-highlight');
  assert.equal(word.findAll('mark')[0].textContent, 'sh');
  assert.deepEqual(word.children[1], new TextStub('op'));

  const sentenceDom = render(sentence).container;
  assert.equal(sentenceDom.findAll('.options-sentence-list').length, 1);
  assert.equal(sentenceDom.findAll('.question-stem-image')[0].src, resourceUrl(sentence.stemImage!).href);
  assert.deepEqual(sentenceDom.findAll('.option-badge').map((node) => node.textContent), ['A', 'B']);
  assert.equal(sentenceDom.findAll('.option-caption')[1].textContent, 'She is jumping in the puddle.');
});

test('highlight spans clamp, sort and preserve literal HTML as text nodes', () => {
  const container = new ElementStub('span');
  const text = '<script>shop';
  renderHighlightedText(container as unknown as HTMLElement, text, [
    { start: 8, end: 10 }, { start: -3, end: 2 }, { start: 9, end: 99 },
    { start: 3, end: 3 }, { start: 7, end: 2 }, { start: Infinity, end: 8 }, { start: 99, end: 101 },
  ], doc);
  assert.equal(container.textContent, text);
  assert.deepEqual(container.findAll('mark').map((node) => node.textContent), ['<s', 'sh', 'op']);
  assert.deepEqual(container.children[1], new TextStub('cript>'));
  assert.deepEqual(container.findAll('script'), []);

  const unmarked = new ElementStub('span');
  renderHighlightedText(unmarked as unknown as HTMLElement, '<script>', undefined, doc);
  assert.deepEqual(unmarked.children, [new TextStub('<script>')]);
});

test('all 50 Shanghai poetry samples retain the plain-text rendering and have no image paths', async () => {
  const bank = await loadBank(await importBankJson(poetryFile, storage));
  assert.equal(bank.questions.length, 50);
  assert.deepEqual(collectBankMediaPaths(bank).imagePaths, []);
  for (const question of bank.questions) {
    assert.equal(resolvePresentationMode(question), 'text_default');
    const { container } = render(question);
    assert.equal(container.className, 'mode-text_default');
    assert.equal(container.findAll('.question-stem')[0].textContent, question.stem);
    assert.equal(container.findAll('ul')[0].className, 'question-options');
    assert.deepEqual(container.findAll('button').map((button) => button.textContent),
      question.options.map((option) => `${option.label}. ${option.text}`));
  }
  const explicitDefault = render({ ...bank.questions[0], presentationMode: 'text_default' }).container;
  assert.equal(explicitDefault.findAll('ul')[0].className, 'question-options');
  assert.deepEqual(explicitDefault.findAll('img'), []);
});
