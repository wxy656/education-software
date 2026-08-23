from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from batch_asr import (
    ASR_REVIEW_FILE,
    ASR_TRANSCRIPT_FILE,
    BatchASRRequest,
    BatchASRResult,
    CourseASRConfig,
    FasterWhisperBatchProvider,
    FfmpegAudioPreprocessor,
    NormalizationRule,
    ProviderSegment,
    apply_review,
    load_course_asr_config,
    transcribe_course_audio,
    validate_provider_result,
)


PROVIDER_ID = "provider_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"


class SyntheticBatchProvider:
    provider_id = PROVIDER_ID
    model_ref = "synthetic/batch-asr"

    def __init__(self) -> None:
        self.requests: list[BatchASRRequest] = []

    def transcribe(self, request: BatchASRRequest) -> BatchASRResult:
        self.requests.append(request)
        return BatchASRResult(
            provider_id=self.provider_id,
            model_ref=self.model_ref,
            language="zh-CN",
            duration_seconds=4.0,
            segments=(
                ProviderSegment(0.0, 1.8, "三拾五加号五等于四十", confidence=0.45),
                ProviderSegment(2.0, 3.8, "课程术雨", confidence=0.95),
            ),
        )


def synthetic_config(preprocess: bool = False) -> CourseASRConfig:
    return CourseASRConfig(
        language="zh-CN",
        glossary=("课程术语",),
        rules=(
            NormalizationRule(
                "三拾五",
                "35",
                "handout",
                "course-handout://synthetic/page-1",
                "confirmed by the handout",
            ),
            NormalizationRule(
                "加号",
                "+",
                "number_symbol",
                "course-glossary://synthetic/symbols",
                "normalize spoken plus sign",
            ),
            NormalizationRule(
                "等于",
                "=",
                "number_symbol",
                "course-glossary://synthetic/symbols",
                "normalize spoken equals sign",
            ),
            NormalizationRule(
                "术雨",
                "术语",
                "course_glossary",
                "course-glossary://synthetic/terms",
                "configured course term",
            ),
        ),
        low_confidence_threshold=0.7,
        preprocess_audio=preprocess,
    )


class BatchASRTests(unittest.TestCase):
    def test_provider_neutral_pipeline_preserves_raw_text_and_revision_sources(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary)
            video = output / "synthetic-video.bin"
            video.write_bytes(b"synthetic media")
            provider = SyntheticBatchProvider()
            transcript = transcribe_course_audio(
                provider,
                video,
                output,
                "course-media://synthetic/video/main",
                synthetic_config(),
                created_at="2026-08-24T00:00:00Z",
            )

            first = transcript["segments"][0]
            second = transcript["segments"][1]
            self.assertEqual(first["originalText"], "三拾五加号五等于四十")
            self.assertEqual(first["finalText"], "35+五=四十")
            self.assertEqual(
                first["reviewReasons"],
                ["low_confidence", "handout_normalization", "number_symbol_normalization"],
            )
            self.assertTrue(first["reviewRequired"])
            self.assertEqual(len(first["revisions"]), 3)
            self.assertTrue(
                all(item["source"] == "automatic_normalization" for item in first["revisions"])
            )
            self.assertIn("source=course-handout://synthetic/page-1", first["revisions"][0]["reason"])
            self.assertEqual(second["originalText"], "课程术雨")
            self.assertEqual(second["finalText"], "课程术语")
            self.assertEqual(second["reviewReasons"], ["course_glossary_normalization"])
            self.assertEqual(provider.requests[0].glossary, ("课程术语",))

            legacy = json.loads((output / "transcript.json").read_text(encoding="utf-8"))
            review = json.loads((output / ASR_REVIEW_FILE).read_text(encoding="utf-8"))
            self.assertEqual(legacy["segments"][0]["original_text"], first["originalText"])
            self.assertEqual(legacy["segments"][0]["text"], first["finalText"])
            self.assertEqual(review["segments"][0]["reviewStatus"], "pending")
            self.assertNotIn(str(output), json.dumps(transcript, ensure_ascii=False))

            initial_ids = [item["transcriptSegmentId"] for item in transcript["segments"]]
            replay = transcribe_course_audio(
                provider,
                video,
                output,
                "course-media://synthetic/video/main",
                synthetic_config(),
                created_at="2026-08-24T00:01:00Z",
            )
            self.assertEqual(replay["transcriptId"], transcript["transcriptId"])
            self.assertEqual(
                [item["transcriptSegmentId"] for item in replay["segments"]],
                initial_ids,
            )

    def test_invalid_timeline_and_millisecond_collapse_are_rejected(self) -> None:
        overlap = BatchASRResult(
            PROVIDER_ID,
            "synthetic/model",
            "zh-CN",
            2.0,
            (
                ProviderSegment(0.0, 1.0, "first"),
                ProviderSegment(0.9, 1.5, "second"),
            ),
        )
        with self.assertRaisesRegex(ValueError, "overlaps"):
            validate_provider_result(overlap)

        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary)
            video = output / "media.bin"
            video.write_bytes(b"media")

            class TooShortProvider(SyntheticBatchProvider):
                def transcribe(self, request: BatchASRRequest) -> BatchASRResult:
                    return BatchASRResult(
                        self.provider_id,
                        self.model_ref,
                        "en",
                        1.0,
                        (ProviderSegment(0.0001, 0.0004, "short"),),
                    )

            with self.assertRaisesRegex(ValueError, "millisecond alignment"):
                transcribe_course_audio(
                    TooShortProvider(),
                    video,
                    output,
                    "course-media://synthetic/video/main",
                    CourseASRConfig(language="en"),
                )

    def test_ffmpeg_preprocessor_uses_argument_array_and_reports_failure(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "source.bin"
            target = root / "prepared.wav"
            source.write_bytes(b"source")
            calls: list[list[str]] = []

            def successful_runner(command: list[str], **_: object) -> subprocess.CompletedProcess[str]:
                calls.append(command)
                Path(command[-1]).write_bytes(b"prepared")
                return subprocess.CompletedProcess(command, 0, "", "")

            preprocessor = FfmpegAudioPreprocessor(runner=successful_runner)
            self.assertEqual(preprocessor.prepare(source, target), target)
            self.assertEqual(calls[0][0], "ffmpeg")
            self.assertEqual(calls[0][calls[0].index("-ac") + 1], "1")
            self.assertEqual(calls[0][calls[0].index("-ar") + 1], "16000")
            self.assertIn("loudnorm", calls[0])

            def failed_runner(command: list[str], **_: object) -> subprocess.CompletedProcess[str]:
                return subprocess.CompletedProcess(command, 1, "", "private failure")

            with self.assertRaisesRegex(RuntimeError, "preprocessing failed"):
                FfmpegAudioPreprocessor(runner=failed_runner).prepare(
                    source, root / "failed.wav"
                )

    def test_faster_whisper_is_a_replaceable_provider_with_injected_model(self) -> None:
        factory_calls: list[tuple[str, str, str]] = []
        transcribe_calls: list[dict[str, object]] = []

        class FakeModel:
            def transcribe(self, audio_path: str, **options: object):
                transcribe_calls.append({"audio_path": audio_path, **options})
                segment = SimpleNamespace(
                    start=0.2,
                    end=1.4,
                    text=" synthetic ",
                    avg_logprob=math_log(0.8),
                )
                return iter([segment]), SimpleNamespace(language="en", duration=2.0)

        def model_factory(size: str, device: str, compute_type: str) -> FakeModel:
            factory_calls.append((size, device, compute_type))
            return FakeModel()

        provider = FasterWhisperBatchProvider("medium", model_factory=model_factory)
        request = BatchASRRequest(
            "course-media://synthetic/video/main",
            Path("synthetic-media.bin"),
            "en",
            ("course term",),
        )
        first = provider.transcribe(request)
        provider.transcribe(request)
        self.assertEqual(factory_calls, [("medium", "cpu", "int8")])
        self.assertEqual(first.model_ref, "faster-whisper/medium")
        self.assertAlmostEqual(first.segments[0].confidence or 0, 0.8)
        self.assertEqual(transcribe_calls[0]["initial_prompt"], "course term")

    def test_human_review_is_validated_atomic_and_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary)
            video = output / "media.bin"
            video.write_bytes(b"media")
            transcript = transcribe_course_audio(
                SyntheticBatchProvider(),
                video,
                output,
                "course-media://synthetic/video/main",
                synthetic_config(),
                created_at="2026-08-24T00:00:00Z",
            )
            review_path = output / ASR_REVIEW_FILE
            review = json.loads(review_path.read_text(encoding="utf-8"))
            review["reviewedAt"] = "2026-08-24T00:05:00Z"
            review["segments"][0]["reviewStatus"] = "corrected"
            review["segments"][0]["humanText"] = "35 + 5 = 40"
            review["segments"][1]["reviewStatus"] = "accepted"
            review_path.write_text(json.dumps(review, ensure_ascii=False), encoding="utf-8")

            applied = apply_review(output)
            first = applied["segments"][0]
            self.assertEqual(first["originalText"], transcript["segments"][0]["originalText"])
            self.assertEqual(first["finalText"], "35 + 5 = 40")
            self.assertEqual(first["confirmation"]["status"], "human_confirmed")
            self.assertFalse(first["reviewRequired"])
            self.assertEqual(first["revisions"][-1]["source"], "human_reviewer")
            revision_count = len(first["revisions"])

            replay = apply_review(output)
            self.assertEqual(len(replay["segments"][0]["revisions"]), revision_count)
            legacy = json.loads((output / "transcript.json").read_text(encoding="utf-8"))
            self.assertEqual(legacy["segments"][0]["text"], "35 + 5 = 40")

            broken_review = json.loads(review_path.read_text(encoding="utf-8"))
            broken_review["segments"].append(dict(broken_review["segments"][0]))
            review_path.write_text(
                json.dumps(broken_review, ensure_ascii=False), encoding="utf-8"
            )
            before = (output / ASR_TRANSCRIPT_FILE).read_text(encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "duplicate"):
                apply_review(output)
            self.assertEqual(
                (output / ASR_TRANSCRIPT_FILE).read_text(encoding="utf-8"), before
            )

    def test_extended_and_legacy_course_configuration_are_supported(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            extended_path = root / "extended.json"
            extended_path.write_text(
                json.dumps(
                    {
                        "schemaVersion": "1.0.0",
                        "glossary": ["configured term"],
                        "rules": [
                            {
                                "from": "wrong",
                                "to": "right",
                                "kind": "handout",
                                "source": "course-handout://synthetic/page-1",
                                "reason": "handout confirmation",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            config = load_course_asr_config(
                extended_path,
                language="en",
                initial_prompt="prompt term",
                low_confidence_threshold=0.6,
                preprocess_audio=True,
            )
            self.assertEqual(config.prompt_terms, ("prompt term", "configured term"))
            self.assertEqual(config.rules[0].kind, "handout")
            self.assertTrue(config.preprocess_audio)

            legacy_path = root / "legacy.json"
            legacy_path.write_text(json.dumps({"wrong": "right"}), encoding="utf-8")
            legacy = load_course_asr_config(
                legacy_path,
                language="en",
                initial_prompt=None,
                low_confidence_threshold=0.7,
                preprocess_audio=False,
            )
            self.assertEqual(legacy.legacy_corrections, {"wrong": "right"})


def math_log(value: float) -> float:
    import math

    return math.log(value)


if __name__ == "__main__":
    unittest.main()
