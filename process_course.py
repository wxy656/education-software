from __future__ import annotations

import argparse
import json
import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Iterable

from batch_asr import (
    ASR_REVIEW_FILE,
    ASR_TRANSCRIPT_FILE,
    CourseASRConfig,
    FasterWhisperBatchProvider,
    FfmpegAudioPreprocessor,
    apply_review,
    load_course_asr_config,
    transcribe_course_audio,
)
from course_package import ensure_course_identity, migrate_course_output, write_course_catalog


VIDEO_EXTENSIONS = {".mp4", ".mkv", ".mov", ".avi", ".m4v"}
PDF_EXTENSIONS = {".pdf"}


def load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
            value = value[1:-1]
        if key:
            os.environ.setdefault(key, value)


@dataclass(frozen=True)
class CourseProcessingProfile:
    asr: CourseASRConfig
    knowledge_seed_file: Path | None


def optional_path(value: str | None, base: Path) -> Path | None:
    if not value:
        return None
    path = Path(value)
    return (path if path.is_absolute() else base / path).resolve()


def timestamp(seconds: float, srt: bool = False) -> str:
    milliseconds = max(0, round(seconds * 1000))
    hours, remainder = divmod(milliseconds, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    separator = "," if srt else "."
    return f"{hours:02d}:{minutes:02d}:{secs:02d}{separator}{millis:03d}"


def safe_name(name: str) -> str:
    cleaned = re.sub(r"[<>:\"/\\|?*]+", "_", name).strip(" .")
    return cleaned or "course"


def find_lesson_folders(root: Path) -> list[Path]:
    candidates = [root] + [p for p in root.iterdir() if p.is_dir()]
    lessons: list[Path] = []
    for folder in candidates:
        files = [p for p in folder.iterdir() if p.is_file()]
        if any(p.suffix.lower() in VIDEO_EXTENSIONS | PDF_EXTENSIONS for p in files):
            lessons.append(folder)
    return lessons


def render_and_ocr_pdf(pdf_path: Path, output_dir: Path, dpi: int) -> dict:
    try:
        import fitz
        from rapidocr_onnxruntime import RapidOCR
    except ImportError as exc:
        raise RuntimeError("缺少PDF/OCR依赖，请先安装 requirements.txt") from exc

    pages_dir = output_dir / "handout_pages"
    pages_dir.mkdir(parents=True, exist_ok=True)
    document = fitz.open(pdf_path)
    ocr = RapidOCR()
    pages: list[dict] = []
    markdown: list[str] = [f"# 讲义文字稿：{pdf_path.stem}", ""]
    zoom = dpi / 72

    for index, page in enumerate(document, start=1):
        image_path = pages_dir / f"page-{index:03d}.png"
        pixmap = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        pixmap.save(image_path)

        native_text = page.get_text("text").strip()
        method = "embedded_text"
        confidence = None
        if native_text:
            text = native_text
        else:
            method = "ocr"
            result, _ = ocr(str(image_path))
            lines = []
            confidences = []
            if result:
                # RapidOCR返回 [box, text, confidence]，按纵坐标和横坐标恢复阅读顺序。
                result = sorted(result, key=lambda item: (min(p[1] for p in item[0]), min(p[0] for p in item[0])))
                for _, line_text, score in result:
                    line_text = str(line_text).strip()
                    if line_text:
                        lines.append(line_text)
                        confidences.append(float(score))
            text = "\n".join(lines)
            confidence = round(sum(confidences) / len(confidences), 4) if confidences else None

        relative_image = image_path.relative_to(output_dir).as_posix()
        pages.append(
            {
                "page": index,
                "text": text,
                "extraction_method": method,
                "mean_confidence": confidence,
                "image": relative_image,
            }
        )
        markdown.extend([f"## 第 {index} 页", "", f"![第{index}页]({relative_image})", "", text or "（未识别出文字）", ""])
        print(f"  讲义第 {index}/{len(document)} 页处理完成", flush=True)

    (output_dir / "handout.json").write_text(json.dumps(pages, ensure_ascii=False, indent=2), encoding="utf-8")
    (output_dir / "handout.md").write_text("\n".join(markdown), encoding="utf-8")
    return {"path": str(pdf_path), "pages": len(pages), "output": "handout.md"}


def normalize_transcript_text(value: str, corrections: dict[str, str] | None = None) -> str:
    try:
        from opencc import OpenCC
        value = OpenCC("t2s").convert(value)
    except ImportError:
        pass
    for wrong, right in (corrections or {}).items():
        value = value.replace(wrong, right)
    return value.strip()


def transcribe_video(
    video_path: Path,
    output_dir: Path,
    profile: CourseProcessingProfile,
    provider: FasterWhisperBatchProvider,
    preprocessor: FfmpegAudioPreprocessor,
    audio_ref: str,
) -> dict:
    print(f"  加载课程 Batch ASR Provider：{provider.model_ref}（首次运行可能需要下载）", flush=True)
    transcript = transcribe_course_audio(
        provider,
        video_path,
        output_dir,
        audio_ref,
        profile.asr,
        preprocessor=preprocessor,
    )
    last_end_ms = transcript["segments"][-1]["endMs"]
    return {
        "path": str(video_path),
        "duration_seconds": round(last_end_ms / 1000, 3),
        "segments": len(transcript["segments"]),
        "provider": transcript["providerId"],
        "model": transcript["modelRef"],
        "asr_transcript": ASR_TRANSCRIPT_FILE,
        "review": ASR_REVIEW_FILE,
        "output": "transcript.md",
    }


def normalize_existing_transcript(output_dir: Path, corrections: dict[str, str]) -> None:
    if (output_dir / ASR_TRANSCRIPT_FILE).exists():
        raise ValueError(
            "normalize-only 只适用于旧字幕；已有 ASR Transcript 时请重新运行 Batch ASR 或编辑复核文件"
        )
    transcript_path = output_dir / "transcript.json"
    if not transcript_path.exists():
        raise FileNotFoundError(f"找不到 {transcript_path}")
    data = json.loads(transcript_path.read_text(encoding="utf-8"))
    for item in data.get("segments", []):
        original_text = item.get("original_text", item.get("text", ""))
        item["original_text"] = original_text
        item["text"] = normalize_transcript_text(original_text, corrections)
    data["text_normalization"] = "opencc_t2s_plus_configured_corrections"
    transcript_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    srt_lines = []
    md_lines = [f"# 视频字幕：{Path(data.get('source', 'video')).stem}", ""]
    for number, item in enumerate(data.get("segments", []), start=1):
        srt_lines.extend([str(number), f"{timestamp(item['start'], True)} --> {timestamp(item['end'], True)}", item["text"], ""])
        md_lines.append(f"[{timestamp(item['start'])} - {timestamp(item['end'])}] {item['text']}")
    (output_dir / "transcript.srt").write_text("\n".join(srt_lines), encoding="utf-8-sig")
    (output_dir / "transcript.md").write_text("\n\n".join(md_lines), encoding="utf-8")


def build_course_context(
    lesson_name: str,
    output_dir: Path,
    sources: dict,
    profile: CourseProcessingProfile,
) -> None:
    handout = json.loads((output_dir / "handout.json").read_text(encoding="utf-8")) if (output_dir / "handout.json").exists() else []
    transcript = json.loads((output_dir / "transcript.json").read_text(encoding="utf-8")) if (output_dir / "transcript.json").exists() else {"segments": []}

    context = [
        f"# 课程事实上下文：{lesson_name}",
        "",
        "## 讲义OCR内容",
        "",
    ]
    for page in handout:
        context.extend([f"### 第 {page['page']} 页", "", page.get("text") or "（无文字）", ""])

    context.extend(["## 视频时间轴字幕", ""])
    for segment in transcript.get("segments", []):
        context.append(f"[{timestamp(segment['start'])}] {segment['text']}")

    (output_dir / "course_context.md").write_text("\n".join(context), encoding="utf-8")

    template = {
        "lesson": lesson_name,
        "instructions": "结合 handout.json 和 transcript.json，补充知识点、章节范围、学习目标、前置关系和可观察证据。每个知识点另设 question_cue：atMs 为精确毫秒提问点，question 为问题，reason 为选点依据，evidenceStartMs/evidenceEndMs/quote 为对应字幕证据。选择讲解完成或适合思考的时刻，不把整个章节当触发区间；未确认时省略 question_cue。教学行为由 Tutor Profile 和 Session Plan 决定。",
        "knowledge_points": [
            {
                "id": "kp-001",
                "title": "待确认知识点",
                "video_start": "00:00:00",
                "video_end": "00:00:00",
                "learning_goal": "",
                "prerequisites": [],
                "required_pause": False,
                "intervention_prompt": "",
                "explanation_primary": "",
                "explanation_alternative": "",
                "common_mistakes": [],
                "micro_practice": [
                    {"type": "understanding_check", "question": "", "answer": "", "hint": ""},
                    {"type": "transfer_check", "question": "", "answer": "", "hint": ""},
                ],
                "mastery_rule": "",
            }
        ],
    }
    (output_dir / "knowledge_points.template.json").write_text(
        json.dumps(template, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    knowledge_points_path = output_dir / "knowledge_points.json"
    if profile.knowledge_seed_file is not None:
        if not profile.knowledge_seed_file.exists():
            raise FileNotFoundError(f"找不到课程知识点 seed：{profile.knowledge_seed_file}")
        seed = json.loads(profile.knowledge_seed_file.read_text(encoding="utf-8"))
        if not isinstance(seed, dict) or not isinstance(seed.get("knowledge_points"), list):
            raise ValueError("课程知识点 seed 必须包含 knowledge_points 数组")
        knowledge_points_path.write_text(json.dumps(seed, ensure_ascii=False, indent=2), encoding="utf-8")

    if knowledge_points_path.exists():
        reviewed = json.loads(knowledge_points_path.read_text(encoding="utf-8"))
        context_lines = ["", "## 已配置的知识点时间轴", ""]
        for point in reviewed.get("knowledge_points", []):
            context_lines.append(
                f"- {point.get('id', '')}｜{point.get('title', '')}｜"
                f"{point.get('video_start', '')} - {point.get('video_end', '')}"
            )
        with (output_dir / "course_context.md").open("a", encoding="utf-8") as context_file:
            context_file.write("\n".join(context_lines) + "\n")


def process_lesson(
    folder: Path,
    output_root: Path,
    args: argparse.Namespace,
    profile: CourseProcessingProfile,
    provider: FasterWhisperBatchProvider,
    preprocessor: FfmpegAudioPreprocessor,
) -> dict:
    lesson_output = output_root / safe_name(folder.name)
    lesson_output.mkdir(parents=True, exist_ok=True)
    pdfs = sorted(p for p in folder.iterdir() if p.suffix.lower() in PDF_EXTENSIONS)
    videos = sorted(p for p in folder.iterdir() if p.suffix.lower() in VIDEO_EXTENSIONS)
    sources: dict = {"lesson": folder.name, "pdfs": [], "videos": []}
    identity = ensure_course_identity(lesson_output)
    audio_ref = f"course-media://{identity['courseId']}/video/main"

    print(f"\n处理课程：{folder.name}", flush=True)
    if pdfs:
        if args.skip_pdf:
            sources["pdfs"].append({"path": str(pdfs[0]), "processed": (lesson_output / "handout.json").exists()})
        else:
            sources["pdfs"].append(render_and_ocr_pdf(pdfs[0], lesson_output, args.dpi))
    if videos:
        if args.skip_video:
            sources["videos"].append({"path": str(videos[0]), "processed": (lesson_output / "transcript.json").exists()})
        else:
            sources["videos"].append(
                transcribe_video(
                    videos[0],
                    lesson_output,
                    profile,
                    provider,
                    preprocessor,
                    audio_ref,
                )
            )

    build_course_context(folder.name, lesson_output, sources, profile)
    manifest = {
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "lesson": folder.name,
        "source_folder": str(folder),
        "sources": sources,
        "files": {
            "ai_context": "course_context.md",
            "handout": "handout.md",
            "handout_data": "handout.json",
            "subtitles": "transcript.srt",
            "transcript": "transcript.md",
            "transcript_data": "transcript.json",
            "asr_transcript": ASR_TRANSCRIPT_FILE,
            "asr_review": ASR_REVIEW_FILE,
            "knowledge_point_template": "knowledge_points.template.json",
            "knowledge_points": "knowledge_points.json",
        },
    }
    (lesson_output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


def parse_args(argv: Iterable[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="把课程视频和扫描讲义处理成AI辅导课程包")
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(os.environ.get("COURSE_SCAN_ROOT", Path.cwd())),
        help="课程项目目录；默认读取 .env 的 COURSE_SCAN_ROOT",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(os.environ.get("COURSE_OUTPUT_ROOT", "output/course")),
        help="输出目录；默认读取 .env 的 COURSE_OUTPUT_ROOT",
    )
    parser.add_argument("--model", default="small", help="faster-whisper模型，如 base、small、medium")
    parser.add_argument("--dpi", type=int, default=150, help="讲义页面渲染DPI")
    parser.add_argument("--skip-pdf", action="store_true", help="跳过讲义处理")
    parser.add_argument("--skip-video", action="store_true", help="跳过视频转写")
    parser.add_argument("--normalize-only", action="store_true", help="只对已有字幕做繁简转换和课程术语校正")
    parser.add_argument(
        "--apply-asr-review",
        action="store_true",
        help="应用 package-dir 中人工编辑的 asr-review.v1.json",
    )
    parser.add_argument(
        "--asr-language",
        default=os.environ.get("COURSE_ASR_LANGUAGE") or None,
        help="课程语音语言代码；为空时自动检测，默认读取 .env 的 COURSE_ASR_LANGUAGE",
    )
    parser.add_argument(
        "--asr-initial-prompt",
        default=os.environ.get("COURSE_ASR_INITIAL_PROMPT") or None,
        help="课程专用 ASR 初始提示；默认读取 .env 的 COURSE_ASR_INITIAL_PROMPT",
    )
    parser.add_argument(
        "--asr-low-confidence-threshold",
        type=float,
        default=float(os.environ.get("COURSE_ASR_LOW_CONFIDENCE_THRESHOLD", "0.7")),
        help="低置信分段复核阈值；默认读取 COURSE_ASR_LOW_CONFIDENCE_THRESHOLD",
    )
    parser.add_argument(
        "--asr-preprocess",
        action=argparse.BooleanOptionalAction,
        default=os.environ.get("COURSE_ASR_PREPROCESS", "").lower() in {"1", "true", "yes"},
        help="转写前使用 FFmpeg 生成单声道 16kHz 规范化音频",
    )
    parser.add_argument(
        "--ffmpeg",
        default=os.environ.get("FFMPEG_PATH", "ffmpeg"),
        help="FFmpeg 可执行文件；默认读取 FFMPEG_PATH",
    )
    parser.add_argument(
        "--transcript-corrections",
        type=Path,
        default=Path(os.environ["COURSE_TRANSCRIPT_CORRECTIONS_FILE"])
        if os.environ.get("COURSE_TRANSCRIPT_CORRECTIONS_FILE")
        else None,
        help="课程专用转写纠错 JSON；默认读取 .env 的 COURSE_TRANSCRIPT_CORRECTIONS_FILE",
    )
    parser.add_argument(
        "--knowledge-seed",
        type=Path,
        default=Path(os.environ["COURSE_KNOWLEDGE_SEED_FILE"])
        if os.environ.get("COURSE_KNOWLEDGE_SEED_FILE")
        else None,
        help="课程知识点 seed JSON；默认读取 .env 的 COURSE_KNOWLEDGE_SEED_FILE",
    )
    parser.add_argument(
        "--package-dir",
        type=Path,
        default=Path(os.environ["COURSE_PACKAGE_DIR"])
        if os.environ.get("COURSE_PACKAGE_DIR")
        else None,
        help="normalize-only 的目标课程包；默认读取 .env 的 COURSE_PACKAGE_DIR",
    )
    parser.add_argument(
        "--index",
        type=Path,
        default=Path(os.environ["COURSE_INDEX_FILE"])
        if os.environ.get("COURSE_INDEX_FILE")
        else None,
        help="版本化课程索引输出文件；默认读取 .env 的 COURSE_INDEX_FILE",
    )
    parser.add_argument(
        "--migrate-existing",
        action="store_true",
        help="只迁移 package-dir 中已有的课程产物并合并到课程索引",
    )
    parser.add_argument(
        "--course-subject",
        default=os.environ.get("COURSE_SUBJECT", "unspecified"),
        help="中立课程学科标签；默认读取 .env 的 COURSE_SUBJECT",
    )
    parser.add_argument(
        "--course-level",
        default=os.environ.get("COURSE_LEVEL") or None,
        help="可选课程层次；默认读取 .env 的 COURSE_LEVEL",
    )
    parser.add_argument(
        "--course-language",
        default=os.environ.get("COURSE_LANGUAGE") or None,
        help="课程主要语言；默认读取 .env 的 COURSE_LANGUAGE",
    )
    return parser.parse_args(argv)


def main(argv: Iterable[str] | None = None) -> int:
    load_env_file(Path(__file__).resolve().parent / ".env")
    args = parse_args(argv)
    project_root = Path(__file__).resolve().parent
    root = args.root.resolve()
    output_root = (args.output if args.output.is_absolute() else root / args.output).resolve()
    output_root.mkdir(parents=True, exist_ok=True)
    index_path = optional_path(
        str(args.index) if args.index else None,
        project_root,
    ) or (output_root / "index.json")
    corrections_file = optional_path(
        str(args.transcript_corrections) if args.transcript_corrections else None,
        project_root,
    )
    knowledge_seed_file = optional_path(
        str(args.knowledge_seed) if args.knowledge_seed else None,
        project_root,
    )
    course_language = args.course_language or args.asr_language or "und"
    if args.apply_asr_review:
        package_dir = optional_path(str(args.package_dir) if args.package_dir else None, project_root)
        if package_dir is None:
            raise ValueError("apply-asr-review 需要通过 --package-dir 或 COURSE_PACKAGE_DIR 指定目录")
        apply_review(package_dir)
        manifest_path = package_dir / "manifest.json"
        if manifest_path.exists():
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            migrated = migrate_course_output(
                package_dir,
                manifest,
                subject=args.course_subject,
                level=args.course_level,
                language=course_language,
            )
            write_course_catalog(index_path, [migrated], merge=True)
        print(f"人工 ASR 复核已应用：{package_dir}", flush=True)
        return 0
    asr_config = load_course_asr_config(
        corrections_file,
        language=args.asr_language,
        initial_prompt=args.asr_initial_prompt,
        low_confidence_threshold=args.asr_low_confidence_threshold,
        preprocess_audio=args.asr_preprocess,
    )
    profile = CourseProcessingProfile(
        asr=asr_config,
        knowledge_seed_file=knowledge_seed_file,
    )
    if args.normalize_only:
        package_dir = optional_path(str(args.package_dir) if args.package_dir else None, project_root) or output_root
        normalize_existing_transcript(package_dir, profile.asr.legacy_corrections)
        print(f"字幕规范化完成：{package_dir}", flush=True)
        return 0
    if args.migrate_existing:
        package_dir = optional_path(
            str(args.package_dir) if args.package_dir else None,
            project_root,
        )
        if package_dir is None:
            raise ValueError("migrate-existing 需要通过 --package-dir 或 COURSE_PACKAGE_DIR 指定目录")
        manifest_path = package_dir / "manifest.json"
        if not manifest_path.exists():
            raise FileNotFoundError(f"找不到已有课程 manifest：{manifest_path}")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        migrated = migrate_course_output(
            package_dir,
            manifest,
            subject=args.course_subject,
            level=args.course_level,
            language=course_language,
        )
        write_course_catalog(index_path, [migrated], merge=True)
        print("已有课程产物已迁移到 Course Package v1。", flush=True)
        return 0
    lessons = find_lesson_folders(root)
    if not lessons:
        print("没有发现包含视频或PDF的课程目录。", file=sys.stderr)
        return 2
    provider = FasterWhisperBatchProvider(args.model)
    preprocessor = FfmpegAudioPreprocessor(executable=args.ffmpeg)
    manifests = [
        process_lesson(folder, output_root, args, profile, provider, preprocessor)
        for folder in lessons
    ]
    migrated_courses = [
        migrate_course_output(
            output_root / safe_name(folder.name),
            manifest,
            subject=args.course_subject,
            level=args.course_level,
            language=course_language,
        )
        for folder, manifest in zip(lessons, manifests)
    ]
    write_course_catalog(index_path, migrated_courses)
    print(f"\n处理完成，输出目录：{output_root}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
