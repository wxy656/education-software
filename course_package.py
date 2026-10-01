from __future__ import annotations

import hashlib
import json
import os
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import quote


CONTRACT_SCHEMA_VERSION = "1.0.0"
COURSE_PACKAGE_FILE = "course-package.v1.json"
COURSE_IDENTITY_FILE = "course-package.identity.v1.json"
COURSE_CATALOG_SCHEMA_VERSION = "1.0.0"
ASR_TRANSCRIPT_FILE = "asr-transcript.v1.json"
ASR_REVIEW_FILE = "asr-review.v1.json"


def entity_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4()}"


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def content_hash(path: Path) -> str | None:
    if not path.exists() or not path.is_file():
        return None
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return f"sha256:{digest.hexdigest()}"


def parse_time_ms(value: Any) -> int:
    if isinstance(value, (int, float)):
        return max(0, round(float(value) * 1000))
    parts = str(value or "").strip().split(":")
    if len(parts) not in {2, 3}:
        raise ValueError(f"Invalid course timestamp: {value!r}")
    try:
        numbers = [float(part) for part in parts]
    except ValueError as exc:
        raise ValueError(f"Invalid course timestamp: {value!r}") from exc
    seconds = numbers[-1] + numbers[-2] * 60
    if len(numbers) == 3:
        seconds += numbers[0] * 3600
    return max(0, round(seconds * 1000))


def logical_ref(scheme: str, course_id: str, suffix: str) -> str:
    encoded = "/".join(quote(part, safe="-._~") for part in suffix.split("/"))
    return f"{scheme}://{course_id}/{encoded}"


def source_reference(
    kind: str,
    ref: str,
    path: Path | None = None,
    revision: str | None = None,
) -> dict[str, Any]:
    result: dict[str, Any] = {"kind": kind, "ref": ref}
    if revision:
        result["revision"] = revision
    if path is not None:
        digest = content_hash(path)
        if digest:
            result["contentHash"] = digest
    return result


def load_json(path: Path, fallback: Any = None) -> Any:
    if not path.exists():
        return fallback
    return json.loads(path.read_text(encoding="utf-8"))


def preserve_available_original_transcript(path: Path) -> None:
    data = load_json(path)
    if not isinstance(data, dict) or not isinstance(data.get("segments"), list):
        return
    changed = False
    for segment in data["segments"]:
        if isinstance(segment, dict) and "original_text" not in segment:
            segment["original_text"] = segment.get("text", "")
            changed = True
    if changed:
        data["original_text_migration"] = "preserved_available_text_before_course_package_v1"
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def source_path(manifest: dict[str, Any], collection: str) -> Path | None:
    items = manifest.get("sources", {}).get(collection, [])
    if not items or not items[0].get("path"):
        return None
    return Path(items[0]["path"]).resolve()


def identity_key(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def load_or_create_identity(output_dir: Path) -> dict[str, Any]:
    identity_path = output_dir / COURSE_IDENTITY_FILE
    identity = load_json(identity_path)
    if identity is None:
        identity = {
            "schemaVersion": CONTRACT_SCHEMA_VERSION,
            "courseId": entity_id("course"),
            "lessonId": entity_id("lesson"),
            "materials": {},
            "concepts": {},
            "segments": {},
        }
    required = {"courseId", "lessonId", "materials", "concepts", "segments"}
    if not isinstance(identity, dict) or not required.issubset(identity):
        raise ValueError(f"Invalid Course Package identity file: {identity_path}")
    return identity


def ensure_course_identity(output_dir: Path) -> dict[str, Any]:
    identity = load_or_create_identity(output_dir)
    identity_path = output_dir / COURSE_IDENTITY_FILE
    identity_path.write_text(
        json.dumps(identity, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return identity


def stable_id(mapping: dict[str, str], key: str, prefix: str) -> str:
    current = mapping.get(key)
    if current:
        return current
    current = entity_id(prefix)
    mapping[key] = current
    return current


def validate_legacy_points(data: Any, path: Path) -> list[dict[str, Any]]:
    if not isinstance(data, dict) or not isinstance(data.get("knowledge_points"), list):
        raise ValueError(f"Course knowledge file must contain knowledge_points: {path}")
    points = data["knowledge_points"]
    if not points:
        raise ValueError(f"Course knowledge file contains no reviewed points: {path}")
    seen: set[str] = set()
    for index, point in enumerate(points):
        if not isinstance(point, dict):
            raise ValueError(f"Knowledge point {index} must be an object")
        legacy_id = str(point.get("id") or f"point-{index + 1}").strip()
        title = str(point.get("title") or "").strip()
        if not title:
            raise ValueError(f"Knowledge point {legacy_id} has no title")
        if legacy_id in seen:
            raise ValueError(f"Duplicate legacy knowledge point id: {legacy_id}")
        seen.add(legacy_id)
        start_ms = parse_time_ms(point.get("video_start"))
        end_ms = parse_time_ms(point.get("video_end"))
        if end_ms <= start_ms:
            raise ValueError(f"Knowledge point {legacy_id} has an invalid time range")
    return points


def migrate_course_output(
    output_dir: Path,
    manifest: dict[str, Any],
    subject: str = "unspecified",
    level: str | None = None,
    language: str = "und",
) -> dict[str, Any]:
    output_dir = output_dir.resolve()
    knowledge_path = output_dir / "knowledge_points.json"
    knowledge_data = load_json(knowledge_path)
    points = validate_legacy_points(knowledge_data, knowledge_path)
    video_path = source_path(manifest, "videos")
    if video_path is None:
        raise ValueError(f"Course output has no video source binding: {output_dir}")

    transcript_path = output_dir / "transcript.json"
    asr_transcript_path = output_dir / ASR_TRANSCRIPT_FILE
    asr_review_path = output_dir / ASR_REVIEW_FILE
    handout_path = output_dir / "handout.json"
    if transcript_path.exists():
        preserve_available_original_transcript(transcript_path)
    identity = load_or_create_identity(output_dir)
    course_id = identity["courseId"]
    lesson_id = identity["lessonId"]
    material_ids: dict[str, str] = identity["materials"]
    concept_ids: dict[str, str] = identity["concepts"]
    segment_ids: dict[str, str] = identity["segments"]

    video_source_ref = logical_ref("course-source", course_id, "video/original")
    video_media_ref = logical_ref("course-media", course_id, "video/main")
    knowledge_ref = logical_ref("course-artifact", course_id, "knowledge/reviewed")
    legacy_transcript_ref = logical_ref("course-artifact", course_id, "transcript/raw")
    asr_transcript_ref = logical_ref("course-artifact", course_id, "transcript/asr-v1")
    asr_review_ref = logical_ref("course-artifact", course_id, "transcript/review-v1")
    transcript_ref = asr_transcript_ref if asr_transcript_path.exists() else legacy_transcript_ref
    handout_ref = logical_ref("course-artifact", course_id, "handout/ocr")

    video_source = source_reference("video", video_source_ref)
    knowledge_source = source_reference(
        "manual_annotation", knowledge_ref, knowledge_path, revision="reviewed"
    )
    sources = [video_source, knowledge_source]
    materials = [
        {
            "materialId": stable_id(material_ids, "video", "material"),
            "title": f"{manifest.get('lesson') or output_dir.name} video",
            "kind": "video",
            "mediaRef": video_media_ref,
            "source": video_source,
        }
    ]
    bindings = [
        {"ref": video_media_ref, "kind": "video", "path": str(video_path)},
        {
            "ref": video_source_ref,
            "kind": "source_material",
            "path": str(video_path),
        },
        {"ref": knowledge_ref, "kind": "knowledge", "path": str(knowledge_path)},
    ]

    if transcript_path.exists():
        legacy_transcript_source = source_reference(
            "subtitle",
            legacy_transcript_ref,
            transcript_path,
            revision="asr-v1-compatibility-projection" if asr_transcript_path.exists() else "raw-and-normalized",
        )
        sources.append(legacy_transcript_source)
        transcript_source = legacy_transcript_source
        if asr_transcript_path.exists():
            transcript_source = source_reference(
                "subtitle", asr_transcript_ref, asr_transcript_path, revision="asr-transcript-v1"
            )
            sources.append(transcript_source)
        materials.append(
            {
                "materialId": stable_id(material_ids, "transcript", "material"),
                "title": f"{manifest.get('lesson') or output_dir.name} transcript",
                "kind": "subtitle",
                "mediaRef": transcript_ref,
                "source": transcript_source,
            }
        )
        bindings.append(
            {"ref": legacy_transcript_ref, "kind": "transcript", "path": str(transcript_path)}
        )
        if asr_transcript_path.exists():
            bindings.append(
                {
                    "ref": asr_transcript_ref,
                    "kind": "asr_transcript",
                    "path": str(asr_transcript_path),
                }
            )
        if asr_review_path.exists():
            review_source = source_reference(
                "manual_annotation", asr_review_ref, asr_review_path, revision="editable-review-v1"
            )
            sources.append(review_source)
            bindings.append(
                {"ref": asr_review_ref, "kind": "asr_review", "path": str(asr_review_path)}
            )

    handout_source_path = source_path(manifest, "pdfs")
    if handout_path.exists() and handout_source_path is not None:
        handout_source_ref = logical_ref("course-source", course_id, "handout/original")
        handout_source = source_reference("handout", handout_source_ref)
        sources.append(handout_source)
        materials.append(
            {
                "materialId": stable_id(material_ids, "handout", "material"),
                "title": f"{manifest.get('lesson') or output_dir.name} handout",
                "kind": "handout",
                "mediaRef": handout_ref,
                "source": handout_source,
            }
        )
        bindings.extend(
            [
                {"ref": handout_ref, "kind": "handout", "path": str(handout_path)},
                {
                    "ref": handout_source_ref,
                    "kind": "source_material",
                    "path": str(handout_source_path),
                },
            ]
        )

    title = str(knowledge_data.get("lesson") or manifest.get("lesson") or output_dir.name)
    existing_package = load_json(output_dir / COURSE_PACKAGE_FILE, {})
    existing_profile = (
        existing_package.get("course", {}).get("profile", {})
        if isinstance(existing_package, dict)
        else {}
    )
    if subject == "unspecified" and existing_profile.get("subject"):
        subject = existing_profile["subject"]
    if level is None and existing_profile.get("level"):
        level = existing_profile["level"]
    if language == "und" and existing_profile.get("primaryLanguage"):
        language = existing_profile["primaryLanguage"]
    profile: dict[str, Any] = {
        "subject": subject or "unspecified",
        "primaryLanguage": language or "und",
        "tags": [],
    }
    if level:
        profile["level"] = level

    concept_records: list[dict[str, Any]] = []
    lesson_concept_ids: list[str] = []
    legacy_lookup: dict[str, str] = {}
    for index, point in enumerate(points):
        legacy_id = str(point.get("id") or f"point-{index + 1}").strip()
        concept_id = stable_id(concept_ids, f"knowledge:{legacy_id}", "concept")
        lesson_concept_ids.append(concept_id)
        legacy_lookup[legacy_id] = concept_id
        legacy_lookup[str(point["title"]).strip()] = concept_id

    prerequisite_titles: list[str] = []
    for point in points:
        for prerequisite in point.get("prerequisites") or []:
            prerequisite_title = str(prerequisite).strip()
            if prerequisite_title and prerequisite_title not in legacy_lookup:
                prerequisite_titles.append(prerequisite_title)
    for prerequisite_title in dict.fromkeys(prerequisite_titles):
        key = f"prerequisite:{identity_key(prerequisite_title)}"
        prerequisite_id = stable_id(concept_ids, key, "concept")
        legacy_lookup[prerequisite_title] = prerequisite_id
        concept_records.append(
            {
                "conceptId": prerequisite_id,
                "title": prerequisite_title,
                "description": "Prerequisite knowledge retained from the reviewed course data.",
                "learningObjectives": [f"Recall prerequisite knowledge: {prerequisite_title}"],
                "prerequisiteConceptIds": [],
                "sourceRefs": [knowledge_ref],
            }
        )

    media_segments: list[dict[str, Any]] = []
    video_material_id = material_ids["video"]
    for index, point in enumerate(points):
        legacy_id = str(point.get("id") or f"point-{index + 1}").strip()
        concept_id = legacy_lookup[legacy_id]
        prerequisites = [
            legacy_lookup[str(value).strip()]
            for value in point.get("prerequisites") or []
            if str(value).strip() in legacy_lookup
        ]
        objective = str(point.get("learning_goal") or point["title"]).strip()
        concept_records.append(
            {
                "conceptId": concept_id,
                "title": str(point["title"]).strip(),
                "description": objective,
                "learningObjectives": [objective],
                "prerequisiteConceptIds": list(dict.fromkeys(prerequisites)),
                "sourceRefs": [knowledge_ref],
            }
        )
        start_ms = parse_time_ms(point.get("video_start"))
        end_ms = parse_time_ms(point.get("video_end"))
        transcript_refs = (
            [
                f"{transcript_ref}#range={start_ms}-{end_ms}"
            ]
            if transcript_path.exists()
            else []
        )
        media_segments.append(
            {
                "mediaSegmentId": stable_id(
                    segment_ids, f"knowledge:{legacy_id}", "segment"
                ),
                "lessonId": lesson_id,
                "materialId": video_material_id,
                "startMs": start_ms,
                "endMs": end_ms,
                "conceptIds": [concept_id],
                "transcriptRefs": transcript_refs,
            }
        )

        cue = point.get("question_cue")
        if cue is not None:
            if not isinstance(cue, dict) or set(cue) != {"atMs", "question", "reason", "evidenceStartMs", "evidenceEndMs", "quote"}:
                raise ValueError(f"Invalid question_cue for {legacy_id}")
            if any(type(cue[key]) is not int for key in ("atMs", "evidenceStartMs", "evidenceEndMs")):
                raise ValueError(f"Question timestamps must be integer milliseconds: {legacy_id}")
            if not start_ms <= cue["atMs"] <= end_ms or not start_ms <= cue["evidenceStartMs"] < cue["evidenceEndMs"] <= end_ms:
                raise ValueError(f"Question cue outside chapter: {legacy_id}")
            if any(not isinstance(cue[key], str) or not cue[key].strip() for key in ("question", "reason", "quote")):
                raise ValueError(f"Question cue missing content evidence: {legacy_id}")
            media_segments[-1]["questionCue"] = cue

    package = {
        "schemaVersion": CONTRACT_SCHEMA_VERSION,
        "course": {
            "courseId": course_id,
            "title": title,
            "profile": profile,
        },
        "lessons": [
            {
                "lessonId": lesson_id,
                "courseId": course_id,
                "title": title,
                "order": 0,
                "conceptIds": lesson_concept_ids,
                "mediaSegmentIds": [item["mediaSegmentId"] for item in media_segments],
                "materialIds": [item["materialId"] for item in materials],
            }
        ],
        "concepts": concept_records,
        "mediaSegments": media_segments,
        "materials": materials,
        "generatedAt": iso_now(),
        "sources": sources,
    }

    (output_dir / COURSE_PACKAGE_FILE).write_text(
        json.dumps(package, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (output_dir / COURSE_IDENTITY_FILE).write_text(
        json.dumps(identity, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return {
        "courseId": course_id,
        "lessonId": lesson_id,
        "title": title,
        "packageFile": output_dir / COURSE_PACKAGE_FILE,
        "bindings": bindings,
    }


def load_existing_catalog_entries(index_path: Path) -> list[dict[str, Any]]:
    existing = load_json(index_path)
    if not isinstance(existing, dict):
        return []
    if existing.get("schemaVersion") != COURSE_CATALOG_SCHEMA_VERSION:
        return []
    entries = existing.get("courses")
    if not isinstance(entries, list):
        return []
    return [
        entry
        for entry in entries
        if isinstance(entry, dict)
        and isinstance(entry.get("packagePath"), str)
        and (index_path.parent / entry["packagePath"]).resolve().is_file()
    ]


def write_course_catalog(
    index_path: Path,
    migrated_courses: Iterable[dict[str, Any]],
    merge: bool = False,
) -> dict[str, Any]:
    index_path = index_path.resolve()
    index_path.parent.mkdir(parents=True, exist_ok=True)
    entries = load_existing_catalog_entries(index_path) if merge else []
    by_course_id = {entry.get("courseId"): entry for entry in entries}
    for migrated in migrated_courses:
        package_file = Path(migrated["packageFile"]).resolve()
        package_path = Path(
            re.sub(r"\\", "/", os.path.relpath(package_file, index_path.parent))
        ).as_posix()
        by_course_id[migrated["courseId"]] = {
            "courseId": migrated["courseId"],
            "lessonId": migrated["lessonId"],
            "title": migrated["title"],
            "packagePath": package_path,
            "bindings": migrated["bindings"],
        }
    catalog = {
        "schemaVersion": COURSE_CATALOG_SCHEMA_VERSION,
        "generatedAt": iso_now(),
        "courses": sorted(by_course_id.values(), key=lambda item: (item["title"], item["courseId"])),
    }
    index_path.write_text(json.dumps(catalog, ensure_ascii=False, indent=2), encoding="utf-8")
    return catalog
