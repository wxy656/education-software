import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { StructuredReaderPage } from "@education-software/contracts";
import { writeMediaAtomically } from "../../../atoms/media-ffmpeg.js";
import { alignPagesToWordTimestamps, resolveAudioTranscript, type AudioTranscript } from "../../align-audio.js";
import { probeDurationMs } from "../../duration-probe.js";
import { transcodeVideoToH264 } from "../../prepare-videos.js";
import type { AtomicCapability, ExecutorKind, MaterialInspection } from "../types.js";

export { transcribeAudioDoubao } from "../../align-audio.js";

export async function alignKnownAudio(pages: StructuredReaderPage[], audioPath: string, cacheDir?: string) {
  const transcript = await resolveAudioTranscript({ audioPath, cacheDir, knownText: pages.map(p => p.text).join(" ") });
  return transcript && { durationMs: transcript.durationMs,
    pages: alignPagesToWordTimestamps(pages, transcript.words, transcript.durationMs) };
}

export function speechDefaults(provider: "doubao" | "openai", voice?: string) {
  return provider === "doubao"
    ? { voice: voice ?? "multi_female_tuanzi_v3_uranus_bigtts", model: "doubao-seed-tts-3.0" }
    : { voice: voice ?? "alloy", model: "gpt-4o-mini-tts" };
}

export async function synthesizeSpeechWithTiming({ provider, text, outputPath, apiKey, baseUrl, voice: selected, fetchImpl = fetch }: {
  provider: "doubao" | "openai"; text: string; outputPath: string; apiKey?: string; baseUrl?: string;
  voice?: string; fetchImpl?: typeof fetch;
}): Promise<AudioTranscript> {
  const doubao = provider === "doubao";
  const { voice, model } = speechDefaults(provider, selected);
  const url = baseUrl ?? (doubao ? "https://voice.cn-beijing.volces.com/api/v3" : "https://api.openai.com/v1");
  const key = apiKey || (doubao ? process.env.DOUBAO_TTS_API_KEY || process.env.DOUBAO_ASR_API_KEY : process.env.OPENAI_API_KEY);
  if (!key) throw new Error(`Missing ${provider} TTS API key`);
  const endpoint = doubao ? `/text-to-speech/${encodeURIComponent(voice)}/streaming` : "/audio/speech";
  const response = await fetchImpl(url.replace(/\/+$/, "") + endpoint, {
    method: "POST", signal: AbortSignal.timeout(120_000),
    headers: { "Content-Type": "application/json", [doubao ? "X-Api-Key" : "Authorization"]: doubao ? key : `Bearer ${key}` },
    body: JSON.stringify(doubao ? { text, model_id: model, enable_subtitle: false } : { model, voice, input: text, response_format: "mp3" }),
  });
  if (!response.ok) throw new Error(`TTS HTTP ${response.status}`);
  const bytes = doubao ? Buffer.concat((await response.text()).split(/\r?\n/).filter(line => line.trim()).flatMap(line => {
    const event = JSON.parse(line);
    if (event.event === "error" || event.error) throw new Error("Doubao TTS failed");
    return event.audio ? [Buffer.from(event.audio, "base64")] : [];
  })) : Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error("Empty TTS audio");
  await mkdir(dirname(outputPath), { recursive: true });
  await writeMediaAtomically(outputPath, "speech.mp3", file => writeFile(file, bytes));
  // Providers without word offsets give one measured segment. Never invent word boundaries.
  let durationMs = 0;
  try { durationMs = probeDurationMs(outputPath); } catch { /* Audio-only consumers can still use the file. */ }
  return { text, durationMs, words: durationMs ? [{ word: text, startMs: 0, endMs: durationMs }] : [], source: "remote_tts" };
}

export async function executeMediaStep(id: string, input: {
  video?: { sourcePath: string; targetPath: string };
  narration?: { pages: StructuredReaderPage[]; audioPath: string; cacheDir?: string };
  audio?: Parameters<typeof resolveAudioTranscript>[0];
  speech?: Parameters<typeof synthesizeSpeechWithTiming>[0];
}, executor?: ExecutorKind) {
  switch (id) {
    case "video_compat_transcode": return transcodeVideoToH264(input.video!.sourcePath, input.video!.targetPath);
    case "audio_align_known_text": {
      const { pages, audioPath, cacheDir } = input.narration!;
      return alignKnownAudio(pages, audioPath, cacheDir);
    }
    case "audio_asr_transcribe": return resolveAudioTranscript({
      ...input.audio!, asrConfig: executor === "local_align" ? undefined : input.audio!.asrConfig,
    });
    case "audio_tts_synthesize": return synthesizeSpeechWithTiming(input.speech!);
    default: throw new Error(`Unknown media capability ${id}`);
  }
}

const hasReadingText = (i: MaterialInspection) => (i.genre === "graded_reader" || i.genre === "chapter_book")
  && (i.pageTextReady || i.hasPdfTextLayer || i.isScannedPdf || i.hasSubtitles);

export const mediaCapabilities: AtomicCapability[] = [
  { id: "video_compat_transcode", goal: "media_compat", granularity: "media_file", inputKey: "video",
    requires: [], produces: ["compatibleVideo"], resolveExecutor: () => "local_media",
    applicable: i => i.videoNeedsTranscode, isSatisfied: i => i.videoCacheReady },
  { id: "audio_asr_transcribe", goal: "media_compat", granularity: "audio_stream", inputKey: "audio",
    requires: ["compatibleVideo"], produces: ["transcript"], resolveExecutor: (_, r) => r.hasRemoteAsr ? "remote_asr" : "local_align",
    applicable: i => i.hasAudio && !i.hasSubtitles && (i.genre === "authentic_video" || (!i.hasVideo && !i.pageTextReady && !i.isScannedPdf && !i.hasPdfTextLayer)),
    isSatisfied: i => i.transcriptReady },
  { id: "audio_align_known_text", goal: "reader_pack", granularity: "audio_stream", inputKey: "narration",
    requires: ["pageText"], produces: ["audioTimings"], resolveExecutor: () => "local_align",
    applicable: i => i.hasAudio && hasReadingText(i),
    isSatisfied: i => i.audioTimingsReady },
  { id: "audio_tts_synthesize", goal: "reader_pack", granularity: "audio_stream", inputKey: "speech",
    requires: ["pageText", "assessmentsDigitized"], produces: ["synthesizedSpeech"], resolveExecutor: () => "remote_tts",
    additionalGoal: i => i.missingListeningAudioCount ? "assessment_pack" : undefined,
    applicable: i => i.missingListeningAudioCount > 0 || (!i.hasAudio && hasReadingText(i)),
    isSatisfied: i => !i.missingListeningAudioCount && i.audioTimingsReady },
];
