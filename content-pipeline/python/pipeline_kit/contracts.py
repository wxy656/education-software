"""Block 1: Shared data-cleaning contracts, deterministic IDs, and strict validation."""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

ABS_PATH_RE = re.compile(r"^(/data/|/home/|/tmp/|/mnt/|/opt/|/usr/|[A-Za-z]:\\)")
ASSET_ID_KEYS = {
    "assetId",
    "videoAssetId",
    "srtAssetId",
    "pdfAssetId",
    "audioAssetId",
    "testAssetId",
    "answerAssetId",
    "transcriptAssetId",
    "duplicateOfAssetId",
}
ASSET_ID_LIST_KEYS = {"linkedAssetIds", "audioAssetIds"}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def to_posix_relpath(path: Path, raw_root: Path) -> str:
    rel = path.resolve().relative_to(raw_root.resolve()).as_posix()
    if rel.startswith("/") or ABS_PATH_RE.match(rel):
        raise ValueError(f"Non-relative path produced: {rel}")
    return rel


def make_asset_id(local_rel_path: str) -> str:
    return "asset_" + hashlib.sha256(local_rel_path.encode("utf-8")).hexdigest()[:16]


@dataclass
class SourceAnchor:
    assetId: str
    localRelPath: str
    unitOrBookId: str | None = None
    printedPage: str | None = None
    pdfPage: int | None = None
    startMs: int | None = None
    endMs: int | None = None
    originalItemNo: str | None = None
    quote: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {k: v for k, v in asdict(self).items() if v is not None}


@dataclass
class ValidationReport:
    files_checked: int = 0
    absolute_path_errors: list[tuple[str, str]] = field(default_factory=list)
    missing_asset_ids: list[tuple[str, str, str]] = field(default_factory=list)
    fabricated_human_verified: list[str] = field(default_factory=list)
    parse_errors: list[tuple[str, str]] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not (
            self.absolute_path_errors
            or self.missing_asset_ids
            or self.fabricated_human_verified
            or self.parse_errors
        )


class ContractValidator:
    """Validates cleaned/extracted JSON outputs against inventory & path invariants."""

    def __init__(self, inventory_path: Path):
        data = json.loads(inventory_path.read_text(encoding="utf-8"))
        self.assets_by_id: dict[str, dict[str, Any]] = {
            a["assetId"]: a for a in data["assets"]
        }
        self.assets_by_relpath: dict[str, dict[str, Any]] = {
            a["localRelPath"]: a for a in data["assets"]
        }

    def validate_files(self, json_paths: Iterable[Path]) -> ValidationReport:
        report = ValidationReport()
        for path in json_paths:
            report.files_checked += 1
            try:
                doc = json.loads(path.read_text(encoding="utf-8"))
            except Exception as exc:
                report.parse_errors.append((path.name, str(exc)))
                continue
            self._walk(path.name, doc, report)
        return report

    def _walk(self, label: str, node: Any, report: ValidationReport) -> None:
        if isinstance(node, dict):
            for k, v in node.items():
                if k in ASSET_ID_KEYS and isinstance(v, str) and v not in self.assets_by_id:
                    report.missing_asset_ids.append((label, k, v))
                elif k in ASSET_ID_LIST_KEYS and isinstance(v, list):
                    for item in v:
                        if isinstance(item, str) and item not in self.assets_by_id:
                            report.missing_asset_ids.append((label, k, item))
                elif k == "trustStatus" and v == "human_verified":
                    report.fabricated_human_verified.append(label)
                self._walk(label, v, report)
        elif isinstance(node, list):
            for item in node:
                self._walk(label, item, report)
        elif isinstance(node, str):
            if ABS_PATH_RE.match(node):
                report.absolute_path_errors.append((label, node[:100]))
