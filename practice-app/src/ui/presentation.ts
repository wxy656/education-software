import type { HighlightSpan, Question, QuestionPresentationMode } from '@education-software/contracts/practice';

const optionLayouts: Record<QuestionPresentationMode, string> = {
  text_default: '',
  audio_to_image_choice: 'options-image-grid',
  scene_context_choice: 'options-scene-list',
  phonics_listening_choice: 'options-phonics-grid',
  image_to_word_sentence: 'options-sentence-list',
};

export function resolvePresentationMode(question: Question): QuestionPresentationMode {
  return question.presentationMode ?? 'text_default';
}

export function renderHighlightedText(container: HTMLElement, text: string, spans?: HighlightSpan[], doc: Document = document) {
  const sorted = Array.isArray(spans) ? spans
    .filter((span) => Number.isInteger(span?.start) && Number.isInteger(span.end))
    .sort((a, b) => a.start - b.start) : [];
  let cursor = 0;
  for (const span of sorted) {
    const start = Math.max(cursor, span.start);
    const end = Math.min(text.length, span.end);
    if (end <= start) continue;
    if (start > cursor) container.append(doc.createTextNode(text.slice(cursor, start)));
    const mark = doc.createElement('mark');
    mark.className = 'phonics-highlight';
    mark.textContent = text.slice(start, end);
    container.append(mark);
    cursor = end;
  }
  if (cursor < text.length) container.append(doc.createTextNode(text.slice(cursor)));
}

interface RenderOptions {
  selectedOptionIds: readonly string[];
  optionCursor: number;
  submitting: boolean;
  onSelectOption: (optionId: string) => void;
  resolveMediaUrl: (path: string) => string;
  doc?: Document;
}

export function renderQuestionContent(container: HTMLElement, question: Question, {
  selectedOptionIds, optionCursor, submitting, onSelectOption, resolveMediaUrl, doc = document,
}: RenderOptions) {
  const mode = resolvePresentationMode(question);
  const layout = optionLayouts[mode];
  container.classList.add(`mode-${mode}`);

  function image(path: string, alt: string, className: string) {
    const img = doc.createElement('img');
    img.className = className;
    img.alt = alt;
    img.loading = 'eager';
    img.decoding = 'async';
    img.src = resolveMediaUrl(path);
    return img;
  }

  if (question.stemImage) {
    const figure = doc.createElement('figure');
    figure.className = 'question-stem-figure';
    figure.append(image(question.stemImage, '', 'question-stem-image'));
    container.append(figure);
  }

  const stem = doc.createElement('p');
  stem.className = 'question-stem';
  stem.textContent = question.stem;
  container.append(stem);

  const list = doc.createElement('ul');
  list.className = layout ? `question-options ${layout}` : 'question-options';
  for (const [index, option] of question.options.entries()) {
    const selected = selectedOptionIds.includes(option.id);
    const choice = doc.createElement('button');
    choice.type = 'button';
    choice.disabled = submitting;
    choice.className = 'question-option';
    choice.classList.toggle('selected', selected);
    choice.classList.toggle('cursor', optionCursor === index);
    choice.dataset.focusKey = `${option.label}. ${option.text}`;
    choice.setAttribute('aria-pressed', String(selected));
    choice.addEventListener('click', () => onSelectOption(option.id));

    if (!layout) {
      choice.textContent = choice.dataset.focusKey;
    } else {
      const badge = doc.createElement('span');
      badge.className = 'option-badge';
      badge.textContent = option.label;
      choice.append(badge);
      if (option.image && (mode === 'audio_to_image_choice' || mode === 'scene_context_choice')) {
        choice.append(image(option.image, option.text, 'option-image'));
      }
      if (mode === 'phonics_listening_choice') {
        const word = doc.createElement('span');
        word.className = 'phonics-word';
        renderHighlightedText(word, option.text, option.highlightSpans, doc);
        choice.append(word);
      } else if (option.text) {
        const caption = doc.createElement('span');
        caption.className = 'option-caption';
        caption.textContent = option.text;
        choice.append(caption);
      }
      if (mode === 'scene_context_choice' && option.audio) {
        const icon = doc.createElement('span');
        icon.className = 'option-audio-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = '🔊';
        choice.append(icon);
      }
    }

    const item = doc.createElement('li');
    item.append(choice);
    list.append(item);
  }
  container.append(list);
}
