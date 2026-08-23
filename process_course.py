from __future__ import annotations

import argparse
import json
import os
import re
import sys
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from typing import Iterable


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


@dataclass
class TranscriptSegment:
    id: int
    start: float
    end: float
    text: str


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


def normalize_transcript_text(value: str) -> str:
    try:
        from opencc import OpenCC
        value = OpenCC("t2s").convert(value)
    except ImportError:
        pass
    corrections = {
        "何何老儿": "何何老师", "何老儿": "何老师", "何何老是": "何何老师",
        "各位十位": "个位、十位", "猪子": "珠子", "数创": "数串", "手位": "首位",
    }
    for wrong, right in corrections.items():
        value = value.replace(wrong, right)
    return value.strip()


def transcribe_video(video_path: Path, output_dir: Path, model_size: str) -> dict:
    try:
        from faster_whisper import WhisperModel
    except ImportError as exc:
        raise RuntimeError("缺少视频转写依赖，请先安装 requirements.txt") from exc

    print(f"  加载语音识别模型：{model_size}（首次运行需要下载）", flush=True)
    model = WhisperModel(model_size, device="cpu", compute_type="int8")
    stream, info = model.transcribe(
        str(video_path),
        language="zh",
        beam_size=5,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 500},
        condition_on_previous_text=True,
        initial_prompt="小学一年级数学暑假班，何何老师讲数的组成和比较，包括数字、数位、位数、个位、十位、百位、计数器、珠子、比较大小、最大数、最小数、连续数串。",
    )
    segments: list[TranscriptSegment] = []
    for index, segment in enumerate(stream, start=1):
        text = normalize_transcript_text(segment.text)
        if not text:
            continue
        segments.append(TranscriptSegment(index, round(segment.start, 3), round(segment.end, 3), text))
        if index % 20 == 0:
            print(f"  已转写到 {timestamp(segment.end)}", flush=True)

    transcript_data = {
        "source": str(video_path),
        "language": info.language,
        "language_probability": round(info.language_probability, 4),
        "duration_seconds": round(info.duration, 3),
        "model": model_size,
        "segments": [asdict(item) for item in segments],
    }
    (output_dir / "transcript.json").write_text(
        json.dumps(transcript_data, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    srt_lines: list[str] = []
    md_lines = [f"# 视频字幕：{video_path.stem}", ""]
    for number, item in enumerate(segments, start=1):
        srt_lines.extend([str(number), f"{timestamp(item.start, True)} --> {timestamp(item.end, True)}", item.text, ""])
        md_lines.append(f"[{timestamp(item.start)} - {timestamp(item.end)}] {item.text}")
    (output_dir / "transcript.srt").write_text("\n".join(srt_lines), encoding="utf-8-sig")
    (output_dir / "transcript.md").write_text("\n\n".join(md_lines), encoding="utf-8")
    return {
        "path": str(video_path),
        "duration_seconds": round(info.duration, 3),
        "segments": len(segments),
        "output": "transcript.md",
    }


def normalize_existing_transcript(output_dir: Path) -> None:
    transcript_path = output_dir / "transcript.json"
    if not transcript_path.exists():
        raise FileNotFoundError(f"找不到 {transcript_path}")
    data = json.loads(transcript_path.read_text(encoding="utf-8"))
    for item in data.get("segments", []):
        item["text"] = normalize_transcript_text(item.get("text", ""))
    data["text_normalization"] = "opencc_t2s_plus_course_glossary"
    transcript_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    srt_lines = []
    md_lines = [f"# 视频字幕：{Path(data.get('source', 'video')).stem}", ""]
    for number, item in enumerate(data.get("segments", []), start=1):
        srt_lines.extend([str(number), f"{timestamp(item['start'], True)} --> {timestamp(item['end'], True)}", item["text"], ""])
        md_lines.append(f"[{timestamp(item['start'])} - {timestamp(item['end'])}] {item['text']}")
    (output_dir / "transcript.srt").write_text("\n".join(srt_lines), encoding="utf-8-sig")
    (output_dir / "transcript.md").write_text("\n\n".join(md_lines), encoding="utf-8")


def build_course_context(lesson_name: str, output_dir: Path, sources: dict) -> None:
    handout = json.loads((output_dir / "handout.json").read_text(encoding="utf-8")) if (output_dir / "handout.json").exists() else []
    transcript = json.loads((output_dir / "transcript.json").read_text(encoding="utf-8")) if (output_dir / "transcript.json").exists() else {"segments": []}

    context = [
        f"# AI辅导课程上下文：{lesson_name}",
        "",
        "## 使用目标",
        "",
        "本文件供AI在播放课程视频时理解当前课程。AI应围绕当前时间点和当前知识点答疑，面向小学一年级学生，一次只讲一个步骤，优先使用具体物品、图形和短问题。",
        "",
        "## 辅导规则",
        "",
        "1. 先判断孩子具体卡在哪里，再进行讲解。",
        "2. 不直接公布答案；先给一级提示，仍不会再换一种表示方式。",
        "3. 孩子说‘懂了’不算通过，至少完成一道理解题和一道变式题。",
        "4. 只讨论当前知识点及必要的前置知识，明显偏题时简短回应并拉回课程。",
        "5. 讲解完成后，用一句话总结，再返回原视频时间点。",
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
        "instructions": "结合 handout.json 和 transcript.json，把每个知识点的时间范围、目标、常见错误、介入问题和验证题补充到 knowledge_points 数组。",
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
                    {"type": "理解题", "question": "", "answer": "", "hint": ""},
                    {"type": "变式题", "question": "", "answer": "", "hint": ""},
                ],
                "mastery_rule": "理解题和变式题均能独立答对",
            }
        ],
    }
    (output_dir / "knowledge_points.template.json").write_text(
        json.dumps(template, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # 这节试验课的第一版时间轴。它不是自动“认定”的教学真相，而是把讲义目录
    # 和本次转写中已观察到的章节先落成可编辑的人工审核稿。
    if "数的组成和比较" in lesson_name:
        seed = {
            "lesson": lesson_name,
            "status": "draft_needs_parent_review",
            "note": "时间点来自本次视频转写和讲义章节，首次和孩子使用前请在播放器中前后微调30-60秒。",
            "knowledge_points": [
                {
                    "id": "kp-01", "title": "数、数字、数位和位数", "video_start": "00:05:30", "video_end": "00:30:00",
                    "learning_goal": "能说出一个数由哪些数字组成、是几位数，并指出各数位上的数字。",
                    "prerequisites": ["认识1-5", "会按顺序数数"], "required_pause": True,
                    "intervention_prompt": "如果把计数器上的珠子换到十位，这个数会发生什么变化？",
                    "common_mistakes": ["把数字和数混为一谈", "把十位上的3说成3个一"],
                    "micro_practice": [
                        {"type": "理解题", "question": "35是由哪两个数字组成的？它是几位数？", "answer": "3和5；两位数", "hint": "先看有几个数位。"},
                        {"type": "变式题", "question": "计数器十位有2颗珠子、个位有7颗珠子，表示什么数？", "answer": "27", "hint": "十位的一颗代表10。"}
                    ], "mastery_rule": "两题均能独立回答，并能解释十位和个位的区别。"
                },
                {
                    "id": "kp-02", "title": "位数相同的数比较大小", "video_start": "00:29:30", "video_end": "00:53:30",
                    "learning_goal": "比较位数相同的两数时，先比高位；高位相同再依次比较下一位。",
                    "prerequisites": ["认识个位和十位"], "required_pause": True,
                    "intervention_prompt": "比较68和35时，为什么先看十位，不先看个位？",
                    "common_mistakes": ["只比较个位", "看到数字大就直接判断，不看所在数位"],
                    "micro_practice": [
                        {"type": "理解题", "question": "41和38，应该比较哪一位？哪个数大？", "answer": "先比十位；41大", "hint": "先看最左边的数位。"},
                        {"type": "变式题", "question": "27○27里填什么符号？", "answer": "=", "hint": "每一位都相同。"}
                    ], "mastery_rule": "能说出比较顺序，并正确完成两组不同数字的比较。"
                },
                {
                    "id": "kp-03", "title": "位数不同及大小关系符号", "video_start": "00:53:30", "video_end": "01:06:30",
                    "learning_goal": "知道位数多的自然数通常更大，并正确使用大于、小于、不大于、不小于。",
                    "prerequisites": ["会判断几位数"], "required_pause": True,
                    "intervention_prompt": "99和100谁大？不用逐个数，观察什么就能判断？",
                    "common_mistakes": ["把不大于理解成小于", "忽略等号可以成立"],
                    "micro_practice": [
                        {"type": "理解题", "question": "99和100谁大？为什么？", "answer": "100大，因为100是三位数、99是两位数", "hint": "先比较位数。"},
                        {"type": "变式题", "question": "‘不大于70’包括70吗？", "answer": "包括", "hint": "不大于就是小于或等于。"}
                    ], "mastery_rule": "能解释位数关系，并能用自己的话解释‘不大于’。"
                },
                {
                    "id": "kp-04", "title": "用数字卡片组成最大数和最小数", "video_start": "01:06:00", "video_end": "01:42:30",
                    "learning_goal": "组成最大数时从高位到低位放大数；组成最小数时从高位到低位放小数，并处理0不能放首位。",
                    "prerequisites": ["理解数位高低", "会比较大小"], "required_pause": True,
                    "intervention_prompt": "用3、5、0、8组成最小的三位数，0为什么不能放百位？",
                    "common_mistakes": ["最小数把0放在最高位", "选了数字但排列方向反了"],
                    "micro_practice": [
                        {"type": "理解题", "question": "用3、5、8组成最大的两位数，哪两个数字应该留下？", "answer": "8和5，组成85", "hint": "高位要尽量大。"},
                        {"type": "变式题", "question": "用3、5、0、8组成最小的三位数。", "answer": "305", "hint": "百位不能是0，先放最小的非0数字。"}
                    ], "mastery_rule": "能独立处理无0和有0两种情况。"
                },
                {
                    "id": "kp-05", "title": "按顺序划去数字组成最大或最小的数", "video_start": "01:42:30", "video_end": "01:57:00",
                    "learning_goal": "在不能改变剩余数字顺序的条件下，通过保留合适的高位数字组成最大或最小的数。",
                    "prerequisites": ["数位比较", "最大最小数"], "required_pause": True,
                    "intervention_prompt": "划去数字后，剩下的数字能不能重新排列？题目条件告诉了我们什么？",
                    "common_mistakes": ["划去后重新排序", "只看一个数字，不看后续位"],
                    "micro_practice": [
                        {"type": "理解题", "question": "38675划去两个数字组成最小三位数，剩下数字的顺序能改吗？", "answer": "不能", "hint": "先读清括号里的条件。"},
                        {"type": "变式题", "question": "从64854616中保留四位组成最大数时，优先保留哪类数字？", "answer": "尽量保留靠前的大数字", "hint": "高位比低位重要。"}
                    ], "mastery_rule": "能复述‘不改变顺序’，并在一题提示后独立完成类似题。"
                },
                {
                    "id": "kp-06", "title": "两位数连续数串", "video_start": "01:57:00", "video_end": "02:08:30",
                    "learning_goal": "理解连续数的相邻关系，并用给定数字组成连续的两位数。",
                    "prerequisites": ["两位数的组成", "个位进位的直观认识"], "required_pause": True,
                    "intervention_prompt": "19、20、21、22为什么叫连续数？相邻两个数相差多少？",
                    "common_mistakes": ["把连续理解成数字重复", "忽略个位到十位的变化"],
                    "micro_practice": [
                        {"type": "理解题", "question": "27后面的两个连续数是什么？", "answer": "28、29", "hint": "每次只增加1。"},
                        {"type": "变式题", "question": "用0、1、2、3组成最大的两位连续数串，第一组可以是什么？", "answer": "01不是两位数，应从12或23等合法组合判断", "hint": "先确认每个数必须是两位数。"}
                    ], "mastery_rule": "能说出相邻差1，并能检查组成的数是否真的连续。"
                }
            ]
        }
        (output_dir / "knowledge_points.json").write_text(json.dumps(seed, ensure_ascii=False, indent=2), encoding="utf-8")
        context_lines = ["", "## 人工审核的知识点时间轴", ""]
        for point in seed["knowledge_points"]:
            context_lines.append(
                f"- {point['id']}｜{point['title']}｜{point['video_start']} - {point['video_end']}｜"
                f"目标：{point['learning_goal']}｜主动问题：{point['intervention_prompt']}"
            )
        with (output_dir / "course_context.md").open("a", encoding="utf-8") as context_file:
            context_file.write("\n".join(context_lines) + "\n")


def process_lesson(folder: Path, output_root: Path, args: argparse.Namespace) -> dict:
    lesson_output = output_root / safe_name(folder.name)
    lesson_output.mkdir(parents=True, exist_ok=True)
    pdfs = sorted(p for p in folder.iterdir() if p.suffix.lower() in PDF_EXTENSIONS)
    videos = sorted(p for p in folder.iterdir() if p.suffix.lower() in VIDEO_EXTENSIONS)
    sources: dict = {"lesson": folder.name, "pdfs": [], "videos": []}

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
            sources["videos"].append(transcribe_video(videos[0], lesson_output, args.model))

    build_course_context(folder.name, lesson_output, sources)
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
    return parser.parse_args(argv)


def main(argv: Iterable[str] | None = None) -> int:
    load_env_file(Path(__file__).resolve().parent / ".env")
    args = parse_args(argv)
    root = args.root.resolve()
    output_root = (args.output if args.output.is_absolute() else root / args.output).resolve()
    output_root.mkdir(parents=True, exist_ok=True)
    if args.normalize_only:
        normalize_existing_transcript(output_root / "第01讲 数的组成和比较（暑01）")
        print(f"字幕规范化完成：{output_root}", flush=True)
        return 0
    lessons = find_lesson_folders(root)
    if not lessons:
        print("没有发现包含视频或PDF的课程目录。", file=sys.stderr)
        return 2
    manifests = [process_lesson(folder, output_root, args) for folder in lessons]
    (output_root / "index.json").write_text(json.dumps(manifests, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n处理完成，输出目录：{output_root}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
