import path from 'node:path';
import { asRecord, compileJsonSchema, CONTRACT_SCHEMA_VERSION } from '@education-software/contracts';
import asrConfigSchema from '../../contracts/course-asr-config.schema.json' with { type: 'json' };
import { jsonText, readJson, secondsToMs } from './io.js';

interface CorrectionsConfig {
  glossary: string[];
  rules: { from: string; to: string }[];
}
const validateCorrections = compileJsonSchema<CorrectionsConfig>(asrConfigSchema);

export async function loadCorrections(file?: string): Promise<CorrectionsConfig> {
  if (!file) return { glossary: [], rules: [] };
  const input = await readJson(file);
  const record = asRecord(input);
  if (record?.schemaVersion === CONTRACT_SCHEMA_VERSION) {
    if (validateCorrections(input)) return input;
  } else if (record && Object.entries(record).every(([from, to]) => from && typeof to === 'string')) {
    return { glossary: [], rules: Object.entries(record).map(([from, to]) => ({ from, to: to as string })) };
  }
  throw new Error(`Invalid transcript corrections in ${file}. Use a string map or the v1 course ASR configuration.`);
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  original_text?: string;
}

export interface Transcript extends Record<string, unknown> {
  segments: TranscriptSegment[];
}

export const CONFIGURED_CORRECTIONS = 'configured_corrections';

export function transcriptContext(transcript?: Transcript) {
  return transcript?.segments.map(({ start, end, text }) => ({ start, end, text })) ?? [];
}

export function isTimedSegment(segment: unknown): segment is TranscriptSegment {
  const item = asRecord(segment);
  return typeof item?.text === 'string' &&
    typeof item.start === 'number' && Number.isFinite(item.start) && item.start >= 0 &&
    typeof item.end === 'number' && Number.isFinite(item.end) && item.end > item.start;
}

export function readTranscript(directory: string): Promise<Transcript>;
export function readTranscript(directory: string, optional: true): Promise<Transcript | undefined>;
export async function readTranscript(directory: string, optional = false): Promise<Transcript | undefined> {
  const file = path.join(directory, 'transcript.json');
  const data = await readJson(file, optional);
  if (data === undefined) return;
  const segments = asRecord(data)?.segments;
  if (!Array.isArray(segments) || !segments.every(isTimedSegment)) throw new Error(`Invalid timed transcript: ${file}`);
  return data as Transcript;
}

function timestamp(seconds: number, separator: string) {
  const ms = secondsToMs(seconds);
  const clock = [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  return `${clock}${separator}${String(ms % 1000).padStart(3, '0')}`;
}

export function prepareTranscript(data: Transcript, { rules }: CorrectionsConfig, markdown = false) {
  const segments = data.segments.map(item => {
    const raw = item.original_text ?? item.text;
    if (typeof raw !== 'string') throw new Error('Transcript original_text must be a string');
    const confirmed = asRecord(asRecord(item)?.confirmation)?.status === 'human_confirmed';
    const text = confirmed ? item.text : rules.reduce((value, { from, to }) => value.replaceAll(from, () => to), raw).trim();
    return { ...item, original_text: raw, text };
  });
  const transcript = { ...data, segments, text_normalization: CONFIGURED_CORRECTIONS };
  const files: Record<string, string> = {
    'transcript.json': jsonText(transcript),
    'transcript.txt': segments.map(segment => segment.text).join('\n') + '\n',
    'transcript.srt': segments.map(({ start, end, text }, index) =>
      `${index + 1}\n${timestamp(start, ',')} --> ${timestamp(end, ',')}\n${text}\n\n`).join(''),
  };
  if (markdown) {
    const lines = segments.map(({ start, end, text }) => `[${timestamp(start, '.')} - ${timestamp(end, '.')}] ${text}`);
    files['transcript.md'] = ['# 视频字幕', ...lines].join('\n\n');
  }
  return { transcript, files };
}
