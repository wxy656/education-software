"""Block 5: Reusable AudioExtractor (ffmpeg), FasterWhisperTranscriber, and SrtCleaner."""
from __future__ import annotations

import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any


def get_ffmpeg_exe() -> str:
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def format_srt_ts(ms: int) -> str:
    ms = max(0, int(round(ms)))
    hours, rem = divmod(ms, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    seconds, millis = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d},{millis:03d}"


def parse_srt_ts(ts: str) -> int:
    # Repair OCR l/I -> 1 in millisecond/digit slots
    cleaned = re.sub(r"[lI]", "1", ts.strip()).replace(".", ",")
    m = re.match(r"^(\d{1,2}):(\d{2}):(\d{2}),(\d{1,3})$", cleaned)
    if not m:
        raise ValueError(f"Unparseable SRT timestamp: {ts!r}")
    h, mi, s, ms = int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4).ljust(3, "0"))
    return ((h * 60 + mi) * 60 + s) * 1000 + ms


class AudioExtractor:
    """Extracts 16kHz mono WAV/MP3 audio tracks and clips from video files using bundled ffmpeg."""

    def __init__(self, ffmpeg_exe: str | None = None):
        self.ffmpeg_exe = ffmpeg_exe or get_ffmpeg_exe()

    def extract_16k_mono_wav(self, video_path: Path, out_wav: Path, overwrite: bool = False) -> Path:
        out_wav.parent.mkdir(parents=True, exist_ok=True)
        if out_wav.exists() and not overwrite and out_wav.stat().st_size > 1000:
            return out_wav
        cmd = [
            self.ffmpeg_exe,
            "-y",
            "-v",
            "error",
            "-i",
            str(video_path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            str(out_wav),
        ]
        subprocess.run(cmd, check=True)
        return out_wav

    def slice_audio_mp3(
        self,
        media_path: Path,
        out_mp3: Path,
        start_ms: int,
        end_ms: int,
        fade_ms: int = 80,
    ) -> Path:
        out_mp3.parent.mkdir(parents=True, exist_ok=True)
        dur_s = max(0.2, (end_ms - start_ms) / 1000.0)
        fade_s = min(fade_ms / 1000.0, dur_s / 4.0)
        af = f"afade=t=in:st=0:d={fade_s:.3f},afade=t=out:st={max(0.0, dur_s - fade_s):.3f}:d={fade_s:.3f}"
        cmd = [
            self.ffmpeg_exe,
            "-y",
            "-v",
            "error",
            "-ss",
            f"{start_ms / 1000.0:.3f}",
            "-t",
            f"{dur_s:.3f}",
            "-i",
            str(media_path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "24000",
            "-af",
            af,
            "-b:a",
            "64k",
            str(out_mp3),
        ]
        subprocess.run(cmd, check=True)
        return out_mp3


@dataclass
class TranscribeResult:
    cues: list[dict[str, Any]]
    duration_ms: int
    language: str
    language_probability: float
    full_text: str
    word_count: int


class FasterWhisperTranscriber:
    """Reusable local Faster-Whisper transcriber with VAD, prompt bias, and SRT writer."""

    def __init__(
        self,
        model_size: str = "small.en",
        device: str = "cpu",
        compute_type: str = "int8",
        cpu_threads: int = 4,
        num_workers: int = 1,
    ):
        from faster_whisper import WhisperModel

        self.model_size = model_size
        self.model = WhisperModel(
            model_size,
            device=device,
            compute_type=compute_type,
            cpu_threads=cpu_threads,
            num_workers=num_workers,
        )

    @staticmethod
    def _split_words_into_sentence_cues(
        words: list[Any],
        avg_logprob: float,
        no_speech_prob: float,
        pause_gap_s: float = 0.55,
        max_cue_s: float = 7.5,
        max_words: int = 18,
    ) -> list[dict[str, Any]]:
        cues: list[dict[str, Any]] = []
        buf: list[Any] = []

        def flush() -> None:
            if not buf:
                return
            text = re.sub(r"\s+", " ", "".join(w.word for w in buf)).strip()
            if not text:
                buf.clear()
                return
            s_ms = max(0, int(round(buf[0].start * 1000)))
            e_ms = max(s_ms + 80, int(round(buf[-1].end * 1000)))
            cues.append({
                "startMs": s_ms,
                "endMs": e_ms,
                "text": text,
                "avgLogprob": round(avg_logprob, 4),
                "noSpeechProb": round(no_speech_prob, 4),
            })
            buf.clear()

        for w in words:
            if buf:
                gap = float(w.start) - float(buf[-1].end)
                span = float(w.end) - float(buf[0].start)
                if gap >= pause_gap_s or span > max_cue_s or len(buf) >= max_words:
                    flush()
            buf.append(w)
            token = (w.word or "").strip()
            if re.search(r"[.?!…][\"”’']?$", token) and len(buf) >= 2:
                flush()
        flush()
        return cues

    def transcribe_audio(
        self,
        audio_path: Path,
        language: str = "en",
        initial_prompt: str | None = None,
        beam_size: int = 5,
        word_timestamps: bool = True,
    ) -> TranscribeResult:
        segments, info = self.model.transcribe(
            str(audio_path),
            language=language,
            beam_size=beam_size,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 300},
            word_timestamps=word_timestamps,
            condition_on_previous_text=True,
            initial_prompt=initial_prompt,
        )
        cues: list[dict[str, Any]] = []
        for seg in segments:
            avg_lp = float(seg.avg_logprob)
            no_sp = float(seg.no_speech_prob)
            if word_timestamps and getattr(seg, "words", None):
                sub_cues = self._split_words_into_sentence_cues(list(seg.words), avg_lp, no_sp)
                for sc in sub_cues:
                    sc["index"] = len(cues) + 1
                    cues.append(sc)
            else:
                text = re.sub(r"\s+", " ", seg.text or "").strip()
                if not text:
                    continue
                start_ms = max(0, int(round(seg.start * 1000)))
                end_ms = max(start_ms + 50, int(round(seg.end * 1000)))
                cues.append({
                    "index": len(cues) + 1,
                    "startMs": start_ms,
                    "endMs": end_ms,
                    "text": text,
                    "avgLogprob": round(avg_lp, 4),
                    "noSpeechProb": round(no_sp, 4),
                })
        full_text = "\n".join(c["text"] for c in cues)
        wc = len(re.findall(r"[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*", full_text))
        return TranscribeResult(
            cues=cues,
            duration_ms=int(round(float(info.duration) * 1000)),
            language=str(info.language),
            language_probability=round(float(info.language_probability), 4),
            full_text=full_text,
            word_count=wc,
        )

    @staticmethod
    def write_srt(cues: list[dict[str, Any]], out_srt: Path) -> Path:
        out_srt.parent.mkdir(parents=True, exist_ok=True)
        blocks = []
        for idx, c in enumerate(cues, start=1):
            blocks.append(f"{idx}\n{format_srt_ts(c['startMs'])} --> {format_srt_ts(c['endMs'])}\n{c['text']}")
        out_srt.write_text("\n\n".join(blocks) + "\n", encoding="utf-8")
        return out_srt


class SrtCleaner:
    """Audits & normalizes SRT cue lists (BOM/HTML strip, non-monotonic/overlap/long-cue checks)."""

    HTML_TAG_RE = re.compile(r"<[^>]+>")

    @classmethod
    def clean_cues(cls, cues: list[dict[str, Any]], max_cue_ms: int = 15_000) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        cleaned: list[dict[str, Any]] = []
        anomalies: list[dict[str, Any]] = []
        prev_end = -1
        for raw in cues:
            text = cls.HTML_TAG_RE.sub("", raw.get("text", "")).replace("\ufeff", "").strip()
            text = re.sub(r"[ \t]+", " ", text)
            if not text:
                continue
            start_ms = int(raw["startMs"])
            end_ms = int(raw["endMs"])
            if end_ms <= start_ms:
                anomalies.append({"type": "non_positive_duration", "cueIndex": len(cleaned) + 1, "startMs": start_ms, "endMs": end_ms})
                end_ms = start_ms + 200
            if end_ms - start_ms > max_cue_ms:
                anomalies.append({"type": "long_cue", "cueIndex": len(cleaned) + 1, "durationMs": end_ms - start_ms, "text": text[:80]})
            if start_ms < prev_end:
                anomalies.append({"type": "timestamp_overlap", "cueIndex": len(cleaned) + 1, "prevEndMs": prev_end, "startMs": start_ms})
            prev_end = end_ms
            item = dict(raw)
            item["index"] = len(cleaned) + 1
            item["startMs"] = start_ms
            item["endMs"] = end_ms
            item["text"] = text
            cleaned.append(item)
        return cleaned, anomalies
