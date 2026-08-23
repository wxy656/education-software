from __future__ import annotations

import hashlib
import json
import math
import os
import re
import subprocess
import uuid
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Protocol, Sequence


SCHEMA_VERSION = "1.0.0"
ASR_TRANSCRIPT_FILE = "asr-transcript.v1.json"
ASR_REVIEW_FILE = "asr-review.v1.json"
LEGACY_TRANSCRIPT_FILE = "transcript.json"
TRANSCRIPT_SRT_FILE = "transcript.srt"
TRANSCRIPT_MARKDOWN_FILE = "transcript.md"
RULE_KINDS = {
    "course_glossary",
    "handout",
    "number_symbol",
}
PROVIDER_ID_PATTERN = re.compile(
    r"^provider_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
LOCALE_PATTERN = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$")
LOGICAL_REF_PATTERN = re.compile(
    r"^(?!file:)(?![A-Za-z]:[\\/])(?!/)[a-z][a-z0-9+.-]*://\S+$"
)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def entity_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4()}"


def stable_provider_id(name: str) -> str:
    return f"provider_{uuid.uuid5(uuid.NAMESPACE_URL, f'interactive-learning:speech:{name}')}"


def timestamp(seconds: float, srt: bool = False) -> str:
    milliseconds = max(0, round(seconds * 1000))
    hours, remainder = divmod(milliseconds, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    separator = "," if srt else "."
    return f"{hours:02d}:{minutes:02d}:{secs:02d}{separator}{millis:03d}"


@dataclass(frozen=True)
class NormalizationRule:
    source_text: str
    target_text: str
    kind: str
    source: str
    reason: str


@dataclass(frozen=True)
class CourseASRConfig:
    language: str | None = None
    initial_prompt: str | None = None
    glossary: tuple[str, ...] = ()
    rules: tuple[NormalizationRule, ...] = ()
    low_confidence_threshold: float = 0.7
    preprocess_audio: bool = False

    @property
    def prompt_terms(self) -> tuple[str, ...]:
        values = ([self.initial_prompt] if self.initial_prompt else []) + list(self.glossary)
        return tuple(dict.fromkeys(value.strip() for value in values if value.strip()))

    @property
    def legacy_corrections(self) -> dict[str, str]:
        return {rule.source_text: rule.target_text for rule in self.rules}


@dataclass(frozen=True)
class BatchASRRequest:
    audio_ref: str
    audio_path: Path
    language: str | None
    glossary: tuple[str, ...]


@dataclass(frozen=True)
class ProviderSegment:
    start_seconds: float
    end_seconds: float
    text: str
    confidence: float | None = None
    alternatives: tuple[str, ...] = ()


@dataclass(frozen=True)
class BatchASRResult:
    provider_id: str
    model_ref: str
    language: str
    duration_seconds: float | None
    segments: tuple[ProviderSegment, ...]


class BatchASRProvider(Protocol):
    provider_id: str
    model_ref: str

    def transcribe(self, request: BatchASRRequest) -> BatchASRResult: ...


class AudioPreprocessor(Protocol):
    def prepare(self, source_path: Path, output_path: Path) -> Path: ...


class FfmpegAudioPreprocessor:
    def __init__(
        self,
        executable: str = "ffmpeg",
        sample_rate: int = 16_000,
        channels: int = 1,
        runner: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
    ) -> None:
        if sample_rate < 1 or channels < 1:
            raise ValueError("Audio preprocessing sample rate and channels must be positive")
        self.executable = executable
        self.sample_rate = sample_rate
        self.channels = channels
        self._runner = runner

    def prepare(self, source_path: Path, output_path: Path) -> Path:
        if not source_path.is_file():
            raise FileNotFoundError(f"ASR source media was not found: {source_path}")
        output_path.parent.mkdir(parents=True, exist_ok=True)
        command = [
            self.executable,
            "-y",
            "-i",
            str(source_path),
            "-vn",
            "-ac",
            str(self.channels),
            "-ar",
            str(self.sample_rate),
            "-af",
            "loudnorm",
            str(output_path),
        ]
        try:
            completed = self._runner(
                command,
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
            )
        except OSError as exc:
            raise RuntimeError(f"ASR audio preprocessor is unavailable: {self.executable}") from exc
        if completed.returncode != 0 or not output_path.is_file():
            if output_path.exists():
                output_path.unlink()
            raise RuntimeError("ASR audio preprocessing failed")
        return output_path


class FasterWhisperBatchProvider:
    def __init__(
        self,
        model_size: str,
        device: str = "cpu",
        compute_type: str = "int8",
        model_factory: Callable[[str, str, str], Any] | None = None,
    ) -> None:
        if not model_size.strip():
            raise ValueError("faster-whisper model size must not be empty")
        self.provider_id = stable_provider_id("faster-whisper")
        self.model_ref = f"faster-whisper/{model_size}"
        self._model_size = model_size
        self._device = device
        self._compute_type = compute_type
        self._model_factory = model_factory
        self._model: Any | None = None

    def _load_model(self) -> Any:
        if self._model is not None:
            return self._model
        if self._model_factory is not None:
            self._model = self._model_factory(
                self._model_size,
                self._device,
                self._compute_type,
            )
            return self._model
        try:
            from faster_whisper import WhisperModel
        except ImportError as exc:
            raise RuntimeError("缺少视频转写依赖，请先安装 requirements.txt") from exc
        self._model = WhisperModel(
            self._model_size,
            device=self._device,
            compute_type=self._compute_type,
        )
        return self._model

    def transcribe(self, request: BatchASRRequest) -> BatchASRResult:
        model = self._load_model()
        stream, info = model.transcribe(
            str(request.audio_path),
            language=request.language,
            beam_size=5,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=True,
            initial_prompt="，".join(request.glossary) or None,
        )
        segments: list[ProviderSegment] = []
        for segment in stream:
            text = str(segment.text).strip()
            if not text:
                continue
            avg_logprob = getattr(segment, "avg_logprob", None)
            confidence = (
                max(0.0, min(1.0, math.exp(float(avg_logprob))))
                if avg_logprob is not None
                else None
            )
            segments.append(
                ProviderSegment(
                    start_seconds=float(segment.start),
                    end_seconds=float(segment.end),
                    text=text,
                    confidence=confidence,
                )
            )
        detected_language = getattr(info, "language", None)
        duration = getattr(info, "duration", None)
        return BatchASRResult(
            provider_id=self.provider_id,
            model_ref=self.model_ref,
            language=str(detected_language or request.language or "und"),
            duration_seconds=float(duration) if duration is not None else None,
            segments=tuple(segments),
        )


def _validate_rule(data: Any, index: int) -> NormalizationRule:
    if not isinstance(data, dict):
        raise ValueError(f"ASR normalization rule {index} must be an object")
    required = {"from", "to", "kind", "source", "reason"}
    if set(data) != required:
        raise ValueError(f"ASR normalization rule {index} must contain exactly {sorted(required)}")
    if data["kind"] not in RULE_KINDS:
        raise ValueError(f"ASR normalization rule {index} has invalid kind")
    for key in required:
        if not isinstance(data[key], str) or not data[key].strip():
            raise ValueError(f"ASR normalization rule {index}.{key} must be a non-empty string")
    if data["from"] == data["to"]:
        raise ValueError(f"ASR normalization rule {index} does not change text")
    source = data["source"].strip()
    if (
        source.startswith("file:")
        or Path(source).is_absolute()
        or re.match(r"^[A-Za-z]:[\\/]", source)
    ):
        raise ValueError(f"ASR normalization rule {index}.source must not be a local path")
    return NormalizationRule(
        source_text=data["from"],
        target_text=data["to"],
        kind=data["kind"],
        source=source,
        reason=data["reason"].strip(),
    )


def load_course_asr_config(
    path: Path | None,
    *,
    language: str | None,
    initial_prompt: str | None,
    low_confidence_threshold: float,
    preprocess_audio: bool,
) -> CourseASRConfig:
    if not 0 <= low_confidence_threshold <= 1:
        raise ValueError("ASR low-confidence threshold must be between 0 and 1")
    glossary: list[str] = []
    rules: list[NormalizationRule] = []
    if path is not None:
        if not path.is_file():
            raise FileNotFoundError(f"找不到课程转写纠错文件：{path}")
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("schemaVersion") == SCHEMA_VERSION:
            required_keys = {"schemaVersion", "glossary", "rules"}
            if set(data) != required_keys:
                raise ValueError(f"课程 ASR 配置必须包含且仅包含 {sorted(required_keys)}")
            raw_glossary = data.get("glossary", [])
            raw_rules = data.get("rules", [])
            if not isinstance(raw_glossary, list) or not all(
                isinstance(item, str) and item.strip() for item in raw_glossary
            ):
                raise ValueError("课程 ASR glossary 必须是非空字符串数组")
            if not isinstance(raw_rules, list):
                raise ValueError("课程 ASR rules 必须是数组")
            glossary.extend(item.strip() for item in raw_glossary)
            if len(set(glossary)) != len(glossary):
                raise ValueError("课程 ASR glossary 不得包含重复项")
            rules.extend(_validate_rule(item, index) for index, item in enumerate(raw_rules))
        elif isinstance(data, dict) and all(
            isinstance(key, str) and key and isinstance(value, str) and value
            for key, value in data.items()
        ):
            rules.extend(
                NormalizationRule(
                    source_text=source,
                    target_text=target,
                    kind="course_glossary",
                    source="legacy-course-corrections",
                    reason="configured course transcript correction",
                )
                for source, target in data.items()
            )
        else:
            raise ValueError(
                "课程转写纠错文件必须是字符串映射，或 schemaVersion/glossary/rules 配置"
            )
    return CourseASRConfig(
        language=language,
        initial_prompt=initial_prompt,
        glossary=tuple(dict.fromkeys(glossary)),
        rules=tuple(rules),
        low_confidence_threshold=low_confidence_threshold,
        preprocess_audio=preprocess_audio,
    )


def normalize_script(value: str) -> str:
    try:
        from opencc import OpenCC

        return OpenCC("t2s").convert(value)
    except ImportError:
        return value


def _review_reason(kind: str) -> str:
    return f"{kind}_normalization"


def normalize_with_revisions(
    original_text: str,
    rules: Sequence[NormalizationRule],
    revised_at: str,
) -> tuple[str, list[dict[str, str]], list[str]]:
    text = original_text.strip()
    revisions: list[dict[str, str]] = []
    review_reasons: list[str] = []
    script_normalized = normalize_script(text)
    if script_normalized != text:
        revisions.append(
            {
                "revisedAt": revised_at,
                "source": "automatic_normalization",
                "previousText": text,
                "revisedText": script_normalized,
                "reason": "script_conversion:opencc_t2s",
            }
        )
        text = script_normalized
    for rule in rules:
        revised = text.replace(rule.source_text, rule.target_text)
        if revised == text:
            continue
        revisions.append(
            {
                "revisedAt": revised_at,
                "source": "automatic_normalization",
                "previousText": text,
                "revisedText": revised,
                "reason": f"{rule.kind}:{rule.reason}; source={rule.source}",
            }
        )
        text = revised
        review_reasons.append(_review_reason(rule.kind))
    return text.strip(), revisions, list(dict.fromkeys(review_reasons))


def validate_provider_result(result: BatchASRResult) -> None:
    if not PROVIDER_ID_PATTERN.fullmatch(result.provider_id):
        raise ValueError("Batch ASR Provider id must be a stable provider UUID")
    if not result.model_ref.strip() or not LOCALE_PATTERN.fullmatch(result.language):
        raise ValueError("Batch ASR Provider model and language must not be empty")
    if result.duration_seconds is not None and (
        not math.isfinite(result.duration_seconds) or result.duration_seconds <= 0
    ):
        raise ValueError("Batch ASR media duration must be positive and finite")
    if not result.segments:
        raise ValueError("Batch ASR Provider returned no transcript segments")
    previous_end = 0.0
    for index, segment in enumerate(result.segments):
        if not segment.text.strip():
            raise ValueError(f"Batch ASR segment {index} has empty text")
        if not math.isfinite(segment.start_seconds) or not math.isfinite(segment.end_seconds):
            raise ValueError(f"Batch ASR segment {index} has non-finite timestamps")
        if segment.start_seconds < 0 or segment.end_seconds <= segment.start_seconds:
            raise ValueError(f"Batch ASR segment {index} has an invalid time range")
        if segment.start_seconds < previous_end:
            raise ValueError(f"Batch ASR segment {index} overlaps the previous segment")
        if result.duration_seconds is not None and segment.end_seconds > result.duration_seconds + 0.001:
            raise ValueError(f"Batch ASR segment {index} exceeds the media duration")
        if segment.confidence is not None and not 0 <= segment.confidence <= 1:
            raise ValueError(f"Batch ASR segment {index} has invalid confidence")
        if any(not alternative.strip() for alternative in segment.alternatives):
            raise ValueError(f"Batch ASR segment {index} has an empty alternative")
        previous_end = segment.end_seconds


def _existing_identity(output_dir: Path) -> tuple[str | None, list[str]]:
    path = output_dir / ASR_TRANSCRIPT_FILE
    if not path.is_file():
        return None, []
    data = json.loads(path.read_text(encoding="utf-8"))
    transcript_id = data.get("transcriptId") if isinstance(data, dict) else None
    segments = data.get("segments", []) if isinstance(data, dict) else []
    segment_ids = [
        item.get("transcriptSegmentId")
        for item in segments
        if isinstance(item, dict) and isinstance(item.get("transcriptSegmentId"), str)
    ]
    return transcript_id if isinstance(transcript_id, str) else None, segment_ids


def build_asr_transcript(
    result: BatchASRResult,
    request: BatchASRRequest,
    config: CourseASRConfig,
    output_dir: Path,
    created_at: str,
) -> dict[str, Any]:
    validate_provider_result(result)
    if not LOGICAL_REF_PATTERN.fullmatch(request.audio_ref):
        raise ValueError("Batch ASR audio_ref must be a logical reference")
    existing_transcript_id, existing_segment_ids = _existing_identity(output_dir)
    segments: list[dict[str, Any]] = []
    for index, provider_segment in enumerate(result.segments):
        final_text, revisions, review_reasons = normalize_with_revisions(
            provider_segment.text,
            config.rules,
            created_at,
        )
        if not final_text:
            raise ValueError(f"Batch ASR segment {index} became empty after normalization")
        if (
            provider_segment.confidence is not None
            and provider_segment.confidence < config.low_confidence_threshold
        ):
            review_reasons.insert(0, "low_confidence")
        review_reasons = list(dict.fromkeys(review_reasons))
        start_ms = round(provider_segment.start_seconds * 1000)
        end_ms = round(provider_segment.end_seconds * 1000)
        if end_ms <= start_ms:
            raise ValueError(f"Batch ASR segment {index} is too short for millisecond alignment")
        segment: dict[str, Any] = {
            "transcriptSegmentId": (
                existing_segment_ids[index]
                if index < len(existing_segment_ids)
                else entity_id("transcript_segment")
            ),
            "startMs": start_ms,
            "endMs": end_ms,
            "originalText": provider_segment.text.strip(),
            "finalText": final_text,
            "alternatives": list(dict.fromkeys(provider_segment.alternatives)),
            "revisions": revisions,
            "confirmation": {"status": "unconfirmed"},
            "reviewRequired": bool(review_reasons),
            "reviewReasons": review_reasons,
        }
        if provider_segment.confidence is not None:
            segment["confidence"] = round(provider_segment.confidence, 6)
        segments.append(segment)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "transcriptId": existing_transcript_id or entity_id("transcript"),
        "mode": "course_batch",
        "providerId": result.provider_id,
        "modelRef": result.model_ref,
        "audioRef": request.audio_ref,
        "language": result.language,
        "createdAt": created_at,
        "glossaryRefs": (
            [f"course-glossary://{hashlib.sha256('|'.join(config.prompt_terms).encode()).hexdigest()[:16]}"]
            if config.prompt_terms
            else []
        ),
        "segments": segments,
    }


def _automatic_text(segment: dict[str, Any]) -> str:
    text = str(segment.get("originalText", ""))
    for revision in segment.get("revisions", []):
        if revision.get("source") == "automatic_normalization":
            text = str(revision.get("revisedText", text))
    return text


def review_fingerprint(transcript: dict[str, Any]) -> str:
    stable = [
        {
            "id": segment.get("transcriptSegmentId"),
            "startMs": segment.get("startMs"),
            "endMs": segment.get("endMs"),
            "confidence": segment.get("confidence"),
            "original": segment.get("originalText"),
            "automatic": _automatic_text(segment),
        }
        for segment in transcript.get("segments", [])
    ]
    payload = json.dumps(stable, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return f"sha256:{hashlib.sha256(payload.encode('utf-8')).hexdigest()}"


def build_review_artifact(transcript: dict[str, Any]) -> dict[str, Any]:
    return {
        "schemaVersion": SCHEMA_VERSION,
        "transcriptId": transcript["transcriptId"],
        "sourceFingerprint": review_fingerprint(transcript),
        "reviewedAt": None,
        "instructions": (
            "Set reviewStatus to accepted or corrected. corrected requires humanText. "
            "Set reviewedAt to an ISO date-time before applying."
        ),
        "segments": [
            {
                "transcriptSegmentId": segment["transcriptSegmentId"],
                "originalText": segment["originalText"],
                "proposedText": segment["finalText"],
                "reviewRequired": segment.get("reviewRequired", False),
                "reviewReasons": segment.get("reviewReasons", []),
                "reviewStatus": "pending" if segment.get("reviewRequired") else "not_required",
                "humanText": None,
            }
            for segment in transcript["segments"]
        ],
    }


def legacy_projection(transcript: dict[str, Any]) -> dict[str, Any]:
    return {
        "source": transcript["audioRef"],
        "language": transcript["language"],
        "model": transcript["modelRef"],
        "asr_transcript": ASR_TRANSCRIPT_FILE,
        "segments": [
            {
                "id": index,
                "start": segment["startMs"] / 1000,
                "end": segment["endMs"] / 1000,
                "original_text": segment["originalText"],
                "text": segment["finalText"],
                **(
                    {"confidence": segment["confidence"]}
                    if "confidence" in segment
                    else {}
                ),
                "review_required": segment.get("reviewRequired", False),
                "review_reasons": segment.get("reviewReasons", []),
                "revisions": segment.get("revisions", []),
                "confirmation": segment.get("confirmation", {"status": "unconfirmed"}),
            }
            for index, segment in enumerate(transcript["segments"], start=1)
        ],
    }


def render_projections(transcript: dict[str, Any]) -> dict[str, str]:
    legacy = legacy_projection(transcript)
    srt_lines: list[str] = []
    markdown_lines = ["# 视频字幕", ""]
    for index, segment in enumerate(transcript["segments"], start=1):
        start_seconds = segment["startMs"] / 1000
        end_seconds = segment["endMs"] / 1000
        srt_lines.extend(
            [
                str(index),
                f"{timestamp(start_seconds, True)} --> {timestamp(end_seconds, True)}",
                segment["finalText"],
                "",
            ]
        )
        markdown_lines.append(
            f"[{timestamp(start_seconds)} - {timestamp(end_seconds)}] {segment['finalText']}"
        )
    return {
        LEGACY_TRANSCRIPT_FILE: json.dumps(legacy, ensure_ascii=False, indent=2) + "\n",
        TRANSCRIPT_SRT_FILE: "\n".join(srt_lines),
        TRANSCRIPT_MARKDOWN_FILE: "\n\n".join(markdown_lines),
    }


def _atomic_write_many(output_dir: Path, contents: dict[str, str]) -> None:
    temporary: list[tuple[Path, Path]] = []
    try:
        for name, content in contents.items():
            target = output_dir / name
            temp = output_dir / f".{name}.{uuid.uuid4().hex}.tmp"
            temp.write_text(content, encoding="utf-8")
            temporary.append((temp, target))
        for temp, target in temporary:
            os.replace(temp, target)
    finally:
        for temp, _ in temporary:
            if temp.exists():
                temp.unlink()


def write_batch_artifacts(
    output_dir: Path,
    transcript: dict[str, Any],
    *,
    replace_review: bool = True,
) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    contents = {
        ASR_TRANSCRIPT_FILE: json.dumps(transcript, ensure_ascii=False, indent=2) + "\n",
        **render_projections(transcript),
    }
    review_path = output_dir / ASR_REVIEW_FILE
    if replace_review or not review_path.exists():
        contents[ASR_REVIEW_FILE] = (
            json.dumps(build_review_artifact(transcript), ensure_ascii=False, indent=2) + "\n"
        )
    _atomic_write_many(output_dir, contents)


def transcribe_course_audio(
    provider: BatchASRProvider,
    video_path: Path,
    output_dir: Path,
    audio_ref: str,
    config: CourseASRConfig,
    *,
    preprocessor: AudioPreprocessor | None = None,
    created_at: str | None = None,
) -> dict[str, Any]:
    provider_path = video_path
    if config.preprocess_audio:
        if preprocessor is None:
            raise RuntimeError("ASR audio preprocessing was requested but no preprocessor is configured")
        provider_path = preprocessor.prepare(video_path, output_dir / "batch-asr-audio.wav")
    request = BatchASRRequest(
        audio_ref=audio_ref,
        audio_path=provider_path,
        language=config.language,
        glossary=config.prompt_terms,
    )
    result = provider.transcribe(request)
    transcript = build_asr_transcript(
        result,
        request,
        config,
        output_dir,
        created_at or utc_now(),
    )
    write_batch_artifacts(output_dir, transcript)
    return transcript


def _validate_review(
    transcript: dict[str, Any], review: Any
) -> tuple[str, dict[str, dict[str, Any]]]:
    if not isinstance(review, dict) or review.get("schemaVersion") != SCHEMA_VERSION:
        raise ValueError("ASR review has an unsupported schema version")
    if review.get("transcriptId") != transcript.get("transcriptId"):
        raise ValueError("ASR review targets another transcript")
    if review.get("sourceFingerprint") != review_fingerprint(transcript):
        raise ValueError("ASR review is stale for the current automatic transcript")
    reviewed_at = review.get("reviewedAt")
    entries = review.get("segments")
    if not isinstance(entries, list):
        raise ValueError("ASR review segments must be an array")
    by_id: dict[str, dict[str, Any]] = {}
    any_decision = False
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("transcriptSegmentId"), str):
            raise ValueError("ASR review contains an invalid segment")
        segment_id = entry["transcriptSegmentId"]
        if segment_id in by_id:
            raise ValueError(f"ASR review contains duplicate segment {segment_id}")
        status = entry.get("reviewStatus")
        if status not in {"pending", "not_required", "accepted", "corrected"}:
            raise ValueError(f"ASR review segment {segment_id} has invalid reviewStatus")
        if status == "corrected" and (
            not isinstance(entry.get("humanText"), str) or not entry["humanText"].strip()
        ):
            raise ValueError(f"ASR review segment {segment_id} requires humanText")
        if status in {"accepted", "corrected"}:
            any_decision = True
        by_id[segment_id] = entry
    transcript_ids = {segment["transcriptSegmentId"] for segment in transcript.get("segments", [])}
    if set(by_id) != transcript_ids:
        raise ValueError("ASR review segment IDs do not match the transcript")
    if any_decision:
        if not isinstance(reviewed_at, str):
            raise ValueError("ASR review decisions require an ISO reviewedAt value")
        try:
            parsed_reviewed_at = datetime.fromisoformat(reviewed_at.replace("Z", "+00:00"))
        except ValueError as exc:
            raise ValueError("ASR review decisions require an ISO reviewedAt value") from exc
        if parsed_reviewed_at.tzinfo is None:
            raise ValueError("ASR review decisions require an ISO reviewedAt value")
    return reviewed_at or utc_now(), by_id


def apply_review(output_dir: Path) -> dict[str, Any]:
    transcript_path = output_dir / ASR_TRANSCRIPT_FILE
    review_path = output_dir / ASR_REVIEW_FILE
    if not transcript_path.is_file() or not review_path.is_file():
        raise FileNotFoundError("ASR transcript and review files are required")
    transcript = json.loads(transcript_path.read_text(encoding="utf-8"))
    review = json.loads(review_path.read_text(encoding="utf-8"))
    reviewed_at, by_id = _validate_review(transcript, review)
    updated = deepcopy(transcript)
    for segment in updated["segments"]:
        entry = by_id[segment["transcriptSegmentId"]]
        status = entry["reviewStatus"]
        if status not in {"accepted", "corrected"}:
            continue
        proposed_text = _automatic_text(segment)
        desired_text = (
            entry["humanText"].strip() if status == "corrected" else proposed_text
        )
        if segment["finalText"] != desired_text:
            revision = {
                "revisedAt": reviewed_at,
                "source": "human_reviewer",
                "previousText": segment["finalText"],
                "revisedText": desired_text,
                "reason": "human transcript review",
            }
            if not segment["revisions"] or segment["revisions"][-1] != revision:
                segment["revisions"].append(revision)
            segment["finalText"] = desired_text
        segment["confirmation"] = {
            "status": "human_confirmed",
            "confirmedAt": reviewed_at,
        }
        segment["reviewRequired"] = False
        segment["reviewReasons"] = []
    write_batch_artifacts(output_dir, updated, replace_review=False)
    return updated
