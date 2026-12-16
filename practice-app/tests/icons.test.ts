import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { iconSvg, type IconName } from '../src/ui/icons';

const emoji = /\p{Extended_Pictographic}|\uFE0F/u;
const sampleIcons: IconName[] = [
  'book', 'settings', 'back', 'forward', 'play', 'audio', 'mute', 'stop',
  'mic', 'spark', 'check', 'cross', 'trophy', 'eye', 'keyboard', 'cursor',
];

test('icons render accessible inline SVG without emoji', () => {
  for (const name of sampleIcons) {
    const svg = iconSvg(name);
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'), name);
    assert.ok(svg.includes('aria-hidden="true"'), name);
    assert.doesNotMatch(svg, emoji, name);
  }
  assert.ok(iconSvg('check', 'option-check').includes('class="icon option-check"'));
});

test('UI controls contain no raw emoji glyphs', () => {
  const ui = readFileSync(new URL('../src/ui/index.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(ui, emoji);
});
