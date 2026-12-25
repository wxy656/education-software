import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import WebSocket from "ws";
import { resolveFfmpegBinary } from "../atoms/media-ffmpeg.js";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { StructuredReaderPage } from "@education-software/contracts";
import { optionalJson, writeJson } from "./io.js";
import { mediaFingerprint } from "./media-render.js";
import { semanticHash } from "./semantic-cache.js";

export type WordTimestamp = { startMs: number; endMs: number; word: string };
type Transcript = { words: WordTimestamp[]; durationMs: number };

// Known text + narration stays local in extract-readers. Remote ASR (local fallback
// only when unconfigured) is for unknown speech. TTS uses measured segment lengths.
// Translation, contextual glosses and digitization belong to the LLM/Vision stage.
const script = `
import json, sys
from faster_whisper import WhisperModel
model = WhisperModel(sys.argv[2], device="cpu", compute_type="int8", cpu_threads=4, local_files_only=True)
segments, info = model.transcribe(sys.argv[1], language="en", beam_size=1, best_of=1,
    condition_on_previous_text=False, vad_filter=False, word_timestamps=True)
words = [dict(word=w.word.strip(), startMs=round(w.start*1000), endMs=round(w.end*1000))
         for s in segments for w in s.words or []]
print(json.dumps(dict(words=words, durationMs=round(info.duration*1000))))
`;

export async function transcribeWordTimestamps(audioPath: string, { cacheDir, model = "small.en" }:
  { cacheDir?: string; model?: string } = {}): Promise<Transcript | null> {
  const fingerprint = await mediaFingerprint(audioPath);
  if (!fingerprint) return null;
  const path = cacheDir && join(cacheDir, "whisper-words", semanticHash([model, fingerprint]) + ".json");
  const valid = (data?: Transcript) => data && Number.isInteger(data.durationMs) && data.durationMs > 0
    && Array.isArray(data.words) && data.words.length && data.words.every(w => typeof w?.word === "string"
      && Number.isInteger(w.startMs) && Number.isInteger(w.endMs) && w.startMs >= 0 && w.endMs >= w.startMs);
  if (path) {
    try {
      const saved = optionalJson<Transcript>(path);
      if (valid(saved)) return saved!;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  let data: Transcript;
  try {
    const { stdout } = await promisify(execFile)("python3", ["-c", script, audioPath, model],
      { maxBuffer: 32 * 1024 * 1024, timeout: 1800000 });
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!valid(data)) return null;
  if (path) writeJson(path, data);
  return data;
}

const numbers = "zero one two three four five six seven eight nine ten".split(" ");
function normalize(word: string) {
  const token = word.toLowerCase().replace(/[^a-z0-9]/g, "");
  return /^\d+$/.test(token) ? numbers[Number(token)] ?? token : token;
}

function similarity(a: string, b: string): number {
  if (a === b) return 4;
  if (a.length > b.length) return similarity(b, a);
  if (a.length >= 3 && b.startsWith(a) && b.length - a.length <= 3) return 3;
  if (a.length < 4 || b.length - a.length > 1) return 0;
  let i = 0;
  while (a[i] === b[i]) i++;
  return a.slice(i + Number(a.length === b.length)) === b.slice(i + 1) ? 2 : 0;
}

type Sentence = StructuredReaderPage["sentences"][number];

// Weighted longest common subsequence. Skipping speech is free. Prefer adjacent
// matches so a repeated word in the publisher intro doesn't pull the story forward.
function match(sentences: Sentence[], words: readonly WordTimestamp[]) {
  const tokens = sentences.flatMap((s, index) => (s.text.match(/[a-z0-9]+(?:['’][a-z]+)*/gi) ?? [])
    .map(word => ({ index, token: normalize(word) })));
  const spoken = words.map(w => normalize(w.word));
  const width = words.length + 1;
  const trace = new Uint8Array((tokens.length + 1) * width);
  let prev = new Int32Array(width), row = new Int32Array(width);
  for (let i = 1; i <= tokens.length; i++) {
    for (let j = 1; j < width; j++) {
      const k = i * width + j;
      const score = similarity(tokens[i - 1].token, spoken[j - 1]);
      const adjacent = trace[k - width - 1] === 2;
      const follows = score && i < tokens.length && j < spoken.length && similarity(tokens[i].token, spoken[j]);
      const paired = prev[j - 1] + score * 4 + Number(adjacent) + Number(!!follows);
      row[j] = Math.max(row[j - 1], prev[j]);
      if (score && paired > row[j]) {
        trace[k] = 2;
        row[j] = paired;
      } else if (prev[j] > row[j - 1]) trace[k] = 1;
    }
    [prev, row] = [row, prev];
  }
  for (let i = tokens.length, j = words.length; i && j;) {
    const step = trace[i * width + j];
    if (step === 2) {
      const s = sentences[tokens[--i].index], w = words[--j];
      s.startMs = w.startMs;
      s.endMs ??= w.endMs;
    } else if (step) i--;
    else j--;
  }
}

// Fill runs of unmatched sentences between anchors before padding, so short
// gaps are available to missing lines and illustration-only pages.
function timeSentences(sentences: Sentence[], duration: number, floor = 0) {
  for (let i = 0; i < sentences.length;) {
    if (sentences[i].startMs !== undefined) { i++; continue; }
    const from = sentences[i - 1]?.endMs ?? floor;
    let next = i + 1;
    while (next < sentences.length && sentences[next].startMs === undefined) next++;
    const step = ((sentences[next]?.startMs ?? duration) - from) / (next - i);
    const first = i;
    for (; i < next; i++) {
      sentences[i].startMs = Math.round(from + step * (i - first));
      sentences[i].endMs = Math.round(from + step * (i - first + 1));
    }
  }
  let cursor = floor;
  for (const [i, s] of sentences.entries()) {
    const limit = Math.min(duration - (sentences.length - 1 - i) * 2, (sentences[i + 1]?.startMs ?? duration + 1) - 1);
    s.startMs = Math.max(cursor, Math.min(limit - 1, s.startMs! - 100));
    s.endMs = Math.max(s.startMs + 1, Math.min(limit, s.endMs! + 250));
    cursor = s.endMs + 1;
  }
}

export function alignPagesToWordTimestamps(pages: readonly StructuredReaderPage[], words: readonly WordTimestamp[], durationMs: number) {
  const result = pages.map(page => ({ ...page, sentences: page.sentences.map(({ startMs, endMs, ...s }): Sentence => s) }));
  const cover = result.find(p => p.isCover);
  const storyPages = result.filter(p => !p.isCover);
  const groups = storyPages.map(p => p.sentences.length ? p.sentences : [{ text: "", sentenceIndex: 0 } as Sentence]);
  const story = groups.flat();
  const coverSentences = cover?.sentences ?? [];
  match([...coverSentences, ...story], words);
  const first = story.find(s => s.startMs !== undefined);
  const missing = first ? story.indexOf(first) : story.length;
  const storyStart = Math.floor((first?.startMs ?? durationMs) / (missing + 1));
  const floor = cover ? Math.max(coverSentences.length * 2, missing ? storyStart : 0) : 0;
  timeSentences(story, durationMs, floor);
  for (const [i, page] of storyPages.entries()) {
    page.audioStartMs = groups[i][0].startMs;
    page.audioEndMs = groups[i].at(-1)!.endMs;
  }
  if (cover) {
    const available = story[0]?.startMs ?? durationMs;
    for (const s of cover.sentences) {
      if (s.startMs !== undefined && s.startMs >= available) {
        delete s.startMs;
        delete s.endMs;
      }
    }
    if (!cover.sentences.some(s => s.startMs !== undefined)) {
      match(cover.sentences, words.filter(w => w.startMs < storyStart));
    }
    timeSentences(cover.sentences, available);
    const last = cover.sentences.at(-1)?.endMs ?? 0;
    cover.audioStartMs = 0;
    cover.audioEndMs = Math.min(available, Math.max(last + 400, Math.min(storyStart - 150, last + 1500)));
  }
  return result;
}

export type AudioTranscript = Transcript & {
  text: string;
  source: "local_whisper" | "remote_asr" | "remote_tts";
};

export interface AsrConfig {
  provider?: "openai" | "doubao"; resourceId?: string;
  baseUrl?: string; apiKey: string; model?: string; cacheDir?: string; fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
}

function toDoubaoTranscript(result: DoubaoResult, durationMs: number): AudioTranscript {
  const timed = (span: SpeechSpan) => (span.start_time ?? 0) >= 0 && span.end_time >= (span.start_time ?? 0);
  const spans = result.utterances.flatMap(u => {
    const words = u.words?.filter(w => w.text.trim());
    return words?.length && words.every(timed) ? words : [u];
  });
  if (!spans.every(timed)) throw new Error("Invalid Doubao ASR timestamps");
  const words = spans.map(span => ({ word: span.text.trim(), startMs: span.start_time ?? 0, endMs: span.end_time }));
  return {
    source: "remote_asr", words, durationMs: durationMs || (words.at(-1)?.endMs ?? 0),
    text: result.text || result.utterances.map(u => u.text).join(" "),
  };
}

async function encodeAudioForAuc(audioPath: string): Promise<{ base64: string; format: string }> {
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) {
    const raw = await readFile(audioPath);
    const ext = audioPath.split(".").pop()?.toLowerCase() ?? "mp3";
    return { base64: raw.toString("base64"), format: ["mp3", "wav", "ogg", "raw"].includes(ext) ? ext : "mp3" };
  }
  const chunks: Buffer[] = [];
  const child = spawn(ffmpeg, ["-v", "error", "-i", audioPath, "-ar", "16000", "-ac", "1", "-b:a", "32k", "-f", "mp3", "pipe:1"],
    { stdio: ["ignore", "pipe", "inherit"] });
  for await (const chunk of child.stdout) chunks.push(chunk as Buffer);
  if ((await once(child, "close"))[0] !== 0) throw new Error("ffmpeg MP3 conversion failed");
  return { base64: Buffer.concat(chunks).toString("base64"), format: "mp3" };
}

export async function transcribeAudioDoubaoAuc(audioPath: string, {
  apiKey, baseUrl, model = "bigmodel", resourceId = "volc.seedasr.auc", cacheDir, fetchImpl = fetch, pollIntervalMs = 2000,
}: AsrConfig): Promise<AudioTranscript> {
  const submitUrl = (baseUrl || "https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit").replace(/\/+$/, "");
  const queryUrl = submitUrl.endsWith("/submit") ? submitUrl.replace(/\/submit$/, "/query") : submitUrl + "/query";
  const hash = semanticHash(["doubao-auc", submitUrl, model, resourceId, await mediaFingerprint(audioPath)]);
  const path = cacheDir && join(cacheDir, "asr-transcripts", hash + ".json");
  const cached = path && optionalJson<AudioTranscript>(path);
  if (cached) return cached;

  const { base64, format } = await encodeAudioForAuc(audioPath);
  const requestId = randomUUID();
  const baseHeaders = {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "X-Api-Resource-Id": resourceId,
    "X-Api-Request-Id": requestId,
  };
  const submitRes = await fetchImpl(submitUrl, {
    method: "POST",
    headers: { ...baseHeaders, "X-Api-Sequence": "-1" },
    body: JSON.stringify({
      user: { uid: "content-pipeline" },
      audio: { data: base64, format, codec: "raw", rate: 16000, bits: 16, channel: 1 },
      request: {
        model_name: model, enable_itn: true, enable_punc: true, enable_ddc: false,
        enable_speaker_info: false, enable_channel_split: false, show_utterances: true,
        vad_segment: false, sensitive_words_filter: "",
      },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const submitCode = submitRes.headers.get("x-api-status-code");
  const submitMsg = submitRes.headers.get("x-api-message") || "";
  if (!submitRes.ok || (submitCode && submitCode !== "20000000")) {
    throw new Error(`Doubao AUC ASR submit failed (${submitRes.status}/${submitCode}): ${submitMsg || (await submitRes.text()).slice(0, 200)}`);
  }

  const deadline = Date.now() + 600_000;
  for (;;) {
    const queryRes = await fetchImpl(queryUrl, {
      method: "POST",
      headers: baseHeaders,
      body: "{}",
      signal: AbortSignal.timeout(60_000),
    });
    const code = queryRes.headers.get("x-api-status-code");
    const msg = queryRes.headers.get("x-api-message") || "";
    if (!queryRes.ok) throw new Error(`Doubao AUC ASR query HTTP ${queryRes.status}: ${msg}`);
    if (code === "20000001" || code === "20000002") {
      if (Date.now() >= deadline) throw new Error("Doubao AUC ASR timed out waiting for result");
      await delay(pollIntervalMs);
      continue;
    }
    if (code && code !== "20000000") throw new Error(`Doubao AUC ASR ${code}: ${msg}`);
    const payload = await queryRes.json() as { audio_info?: { duration?: number }; result?: DoubaoResult };
    if (!payload.result?.utterances?.length) throw new Error("Doubao AUC ASR returned no timed speech");
    const transcript = toDoubaoTranscript(payload.result, Math.round(payload.audio_info?.duration ?? 0));
    if (path) writeJson(path, transcript);
    return transcript;
  }
}

function doubaoFrame(type: number, sequence: number, payload: Buffer) {
  const body = gzipSync(payload);
  const header = Buffer.from([0x11, type, 0x11, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  header.writeInt32BE(sequence, 4);
  header.writeUInt32BE(body.length, 8);
  return Buffer.concat([header, body]);
}

type SpeechSpan = { text: string; start_time?: number; end_time: number };
type DoubaoResult = { text: string; utterances: (SpeechSpan & { words?: SpeechSpan[] })[] };

function doubaoResponse(frame: Buffer) {
  const flags = frame[1] & 15;
  let offset = (frame[0] & 15) * 4 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
  const error = frame[1] >> 4 === 15;
  const code = error ? frame.readUInt32BE(offset) : 0;
  if (error) offset += 4;
  const size = frame.readUInt32BE(offset);
  const bytes = frame.subarray(offset + 4);
  if (bytes.length !== size) throw new Error("Invalid Doubao ASR frame size");
  const body = (size && (frame[2] & 15) === 1 ? gunzipSync(bytes) : bytes).toString();
  if (error) throw new Error(`Doubao ASR ${code}: ${body}`);
  return { last: !!(flags & 2), result: body ? JSON.parse(body).result as DoubaoResult : undefined };
}

export async function transcribeAudioDoubao(audioPath: string, config: AsrConfig): Promise<AudioTranscript> {
  const url = config.baseUrl || "https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit";
  if (/^https?:\/\//i.test(url)) return transcribeAudioDoubaoAuc(audioPath, { ...config, baseUrl: url });
  const { apiKey, model = "bigmodel", resourceId = "volc.seedasr.sauc.duration", cacheDir } = config;
  const hash = semanticHash(["doubao", url, model, resourceId, await mediaFingerprint(audioPath)]);
  const path = cacheDir && join(cacheDir, "asr-transcripts", hash + ".json");
  const cached = path && optionalJson<AudioTranscript>(path);
  if (cached) return cached;

  const socket = new WebSocket(url, { headers: {
    "X-Api-Key": apiKey, "X-Api-Resource-Id": resourceId, "X-Api-Request-Id": randomUUID(),
  } });
  const timer = setTimeout(() => socket.terminate(), 120_000);
  let bytes = 0;
  async function stream() {
    const ffmpeg = spawn(resolveFfmpegBinary() ?? "ffmpeg", ["-v", "error", "-i", audioPath,
      "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"], { stdio: ["ignore", "pipe", "inherit"] });
    socket.once("close", () => ffmpeg.kill());
    const exit = once(ffmpeg, "close");
    let sequence = 2;
    let pending = Buffer.alloc(0);
    async function send(audio: Buffer) {
      const frame = doubaoFrame(0x21, sequence++, audio);
      await new Promise<void>((resolve, reject) => socket.send(frame, err => err ? reject(err) : resolve()));
      await delay(20);
    }
    for await (const chunk of ffmpeg.stdout) {
      bytes += chunk.length;
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 6400) {
        await send(pending.subarray(0, 6400));
        pending = pending.subarray(6400);
      }
      timer.refresh();
    }
    if ((await exit)[0] !== 0) throw new Error("ffmpeg PCM conversion failed");
    if (pending.length) await send(pending);
    socket.send(doubaoFrame(0x23, -sequence, Buffer.alloc(0)));
  }
  try {
    const result = await new Promise<DoubaoResult>((resolve, reject) => {
      let ready = false;
      let latest: DoubaoResult | undefined;
      socket.on("error", reject);
      socket.on("close", () => reject(new Error("Doubao ASR closed before final response")));
      socket.on("open", () => socket.send(doubaoFrame(0x11, 1, Buffer.from(JSON.stringify({
        user: { uid: "content-pipeline" }, audio: { format: "pcm", codec: "raw", rate: 16000, bits: 16, channel: 1 },
        request: { model_name: model, enable_nonstream: true, enable_itn: true, enable_punc: true,
          show_utterances: true, result_type: "full" },
      })))));
      socket.on("message", (frame: Buffer) => {
        try {
          timer.refresh();
          const response = doubaoResponse(frame);
          if (response.result?.utterances?.length) latest = response.result;
          if (response.last) {
            if (!latest) throw new Error("Doubao ASR returned no timed speech");
            resolve(latest);
          } else if (!ready) {
            ready = true;
            stream().catch(reject);
          }
        } catch (error) { reject(error); }
      });
    });
    const transcript = toDoubaoTranscript(result, Math.round(bytes / 32));
    if (path) writeJson(path, transcript);
    return transcript;
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

export async function transcribeAudioRemote(audioPath: string, {
  baseUrl = "https://api.openai.com/v1", apiKey, model = "whisper-1", cacheDir, fetchImpl = fetch,
}: AsrConfig): Promise<AudioTranscript> {
  const hash = semanticHash([baseUrl, model, await mediaFingerprint(audioPath)]);
  const path = cacheDir && join(cacheDir, "asr-transcripts", hash + ".json");
  const cached = path && optionalJson<AudioTranscript>(path);
  if (cached) return cached;

  const body = new FormData();
  body.set("file", new Blob([await readFile(audioPath)]), basename(audioPath));
  body.set("model", model);
  body.set("response_format", "verbose_json");
  body.set("timestamp_granularities[]", "word");
  const response = await fetchImpl(baseUrl.replace(/\/+$/, "") + "/audio/transcriptions", {
    method: "POST", headers: { Authorization: `Bearer ${apiKey}` }, body, signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`ASR HTTP ${response.status}`);
  const data = await response.json() as {
    text: string; duration?: number; words: { word: string; start: number; end: number }[];
  };
  if (!data.text?.trim() || !data.words?.length) throw new Error("ASR returned no timed speech");
  const words = data.words.map(({ word, start, end }) => {
    if (!word.trim() || !(start >= 0 && end >= start)) throw new Error("Invalid ASR word timing");
    return { word: word.trim(), startMs: Math.round(start * 1000), endMs: Math.round(end * 1000) };
  });
  const durationMs = Math.round((data.duration ?? data.words.at(-1)!.end) * 1000);
  const result: AudioTranscript = { text: data.text, words, durationMs, source: "remote_asr" };
  if (path) writeJson(path, result);
  return result;
}

export async function resolveAudioTranscript({ audioPath, knownText, hasSubtitles, asrConfig, cacheDir, model }: {
  audioPath: string; knownText?: string; hasSubtitles?: boolean; asrConfig?: AsrConfig; cacheDir?: string; model?: string;
}): Promise<AudioTranscript | null> {
  if (!knownText?.trim() && !hasSubtitles && asrConfig) {
    const transcribe = asrConfig.provider === "doubao" ? transcribeAudioDoubao : transcribeAudioRemote;
    return transcribe(audioPath, { ...asrConfig, cacheDir: cacheDir ?? asrConfig.cacheDir });
  }
  const local = await transcribeWordTimestamps(audioPath, { cacheDir, model });
  return local && { ...local, source: "local_whisper", text: knownText?.trim() || local.words.map(w => w.word).join(" ") };
}
