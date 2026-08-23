#!/usr/bin/env python3
"""Small faster-whisper adapter for the provider-neutral ASR evaluator."""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Evaluate one audio sample with faster-whisper")
    parser.add_argument("--audio", required=True)
    parser.add_argument("--language", default="")
    parser.add_argument("--keywords-json", default="[]")
    parser.add_argument("--model", default="medium")
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--compute-type", default="int8")
    return parser.parse_args()


def failed(error_code: str) -> None:
    print(json.dumps({"status": "failed", "errorCode": error_code}, ensure_ascii=False))


def main() -> None:
    args = parse_args()
    audio_path = Path(args.audio)
    if not audio_path.is_file():
        failed("audio_not_found")
        return

    try:
        keywords = json.loads(args.keywords_json)
        if not isinstance(keywords, list) or not all(isinstance(item, str) for item in keywords):
            raise ValueError("keywords must be strings")
    except (json.JSONDecodeError, ValueError):
        failed("invalid_keywords")
        return

    try:
        from faster_whisper import WhisperModel
    except ImportError:
        failed("provider_dependency_missing")
        return

    started = time.perf_counter()
    try:
        model = WhisperModel(args.model, device=args.device, compute_type=args.compute_type)
        stream, _ = model.transcribe(
            str(audio_path),
            language=(args.language.split("-", 1)[0] or None),
            beam_size=5,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=True,
            initial_prompt="，".join(keywords) or None,
        )
        text_parts: list[str] = []
        confidences: list[float] = []
        first_result_latency_ms: int | None = None
        first_segment_start_ms: int | None = None
        last_segment_end_ms: int | None = None
        for segment in stream:
            text = str(segment.text).strip()
            if not text:
                continue
            if first_result_latency_ms is None:
                first_result_latency_ms = round((time.perf_counter() - started) * 1000)
                first_segment_start_ms = round(float(segment.start) * 1000)
            text_parts.append(text)
            last_segment_end_ms = round(float(segment.end) * 1000)
            confidences.append(max(0.0, min(1.0, math.exp(float(segment.avg_logprob)))))
        text = "".join(text_parts).strip()
        if not text:
            failed("empty_transcript")
            return
        final_latency_ms = round((time.perf_counter() - started) * 1000)
        result: dict[str, object] = {
            "status": "success",
            "text": text,
            "finalResultLatencyMs": final_latency_ms,
        }
        if first_result_latency_ms is not None:
            result["firstResultLatencyMs"] = first_result_latency_ms
        if first_segment_start_ms is not None and last_segment_end_ms is not None:
            result["startMs"] = first_segment_start_ms
            result["endMs"] = last_segment_end_ms
        if confidences:
            result["confidence"] = round(sum(confidences) / len(confidences), 6)
        print(json.dumps(result, ensure_ascii=False))
    except Exception:
        failed("provider_execution_failed")


if __name__ == "__main__":
    main()
