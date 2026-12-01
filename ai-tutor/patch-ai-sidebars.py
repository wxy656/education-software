#!/usr/bin/env python3
"""
Patch Claude Code + Codex sidebar containers for Cursor Dev Container.

What it does
------------
Claude:
  - Keeps the real Claude chat view as an Activity Bar container.
  - Removes the separate Claude sessions Activity Bar container to avoid duplicate icons.
  - Removes claude-sidebar-secondary from secondarySidebar.

Codex:
  - Forces the primary Codex container/view into the Activity Bar.
  - Removes the secondary-sidebar Codex container/view to avoid Cursor fallback into Explorer.

The script:
  - Scans every installed matching extension version under ~/.cursor-server/extensions
  - Creates package.json.sidebar-patch.bak once per extension version
  - Is safe to run repeatedly after extension updates

After patching, in Cursor run:
  1. View: Reset View Locations
  2. Developer: Reload Window

NOTE:
  "Reset View Locations" is global and will reset other manually moved views too.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path
from typing import Any

EXT_ROOT = Path.home() / ".cursor-server" / "extensions"
BACKUP_NAME = "package.json.sidebar-patch.bak"


def load_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def save_json(path: Path, data: dict[str, Any]) -> None:
    tmp = path.with_suffix(".json.sidebar-patch.tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    tmp.replace(path)


def contributes_root(pkg: dict[str, Any]) -> dict[str, Any]:
    """
    Normal VS Code extensions put viewsContainers/views under `contributes`.
    Fall back to top-level only to tolerate unusual manifests.
    """
    contributes = pkg.get("contributes")
    if isinstance(contributes, dict):
        return contributes
    return pkg


def ensure_backup(package_json: Path) -> Path:
    backup = package_json.with_name(BACKUP_NAME)
    if not backup.exists():
        shutil.copy2(package_json, backup)
    return backup


def entry_by_id(entries: list[Any], wanted_id: str) -> dict[str, Any] | None:
    for item in entries:
        if isinstance(item, dict) and item.get("id") == wanted_id:
            return dict(item)
    return None


def remove_ids(entries: list[Any], ids: set[str]) -> list[Any]:
    result = []
    for item in entries:
        if isinstance(item, dict) and item.get("id") in ids:
            continue
        result.append(item)
    return result


def patch_claude(pkg: dict[str, Any]) -> bool:
    root = contributes_root(pkg)

    containers = root.get("viewsContainers")
    views = root.get("views")
    if not isinstance(containers, dict) or not isinstance(views, dict):
        raise RuntimeError("Claude manifest does not contain expected viewsContainers/views")

    activity = containers.get("activitybar")
    secondary = containers.get("secondarySidebar")
    if not isinstance(activity, list):
        activity = []
    if not isinstance(secondary, list):
        secondary = []

    primary = (
        entry_by_id(activity, "claude-sidebar")
        or entry_by_id(secondary, "claude-sidebar")
        or {
            "id": "claude-sidebar",
            "title": "Claude Code",
            "icon": "resources/claude-logo.svg",
            "when": "claude-code:doesNotSupportSecondarySidebar",
        }
    )

    real_chat = (
        entry_by_id(activity, "claude-sidebar-secondary")
        or entry_by_id(secondary, "claude-sidebar-secondary")
        or {
            "id": "claude-sidebar-secondary",
            "title": "Claude Code",
            "icon": "resources/claude-logo.svg",
            "when": "!claude-code:doesNotSupportSecondarySidebar",
        }
    )

    # Remove all Claude-owned containers first, then add back only the two
    # mutually-exclusive real chat containers. This removes duplicate Sessions icon.
    claude_ids = {
        "claude-sidebar",
        "claude-sidebar-secondary",
        "claude-sessions-sidebar",
    }
    new_activity = remove_ids(activity, claude_ids)
    new_activity.extend([primary, real_chat])

    new_secondary = remove_ids(
        secondary,
        {"claude-sidebar", "claude-sidebar-secondary", "claude-sessions-sidebar"},
    )

    containers["activitybar"] = new_activity
    containers["secondarySidebar"] = new_secondary

    # Remove only the separate Sessions view. Keep both real chat view definitions.
    views.pop("claude-sessions-sidebar", None)

    return True


def patch_codex(pkg: dict[str, Any]) -> bool:
    root = contributes_root(pkg)

    containers = root.get("viewsContainers")
    views = root.get("views")
    if not isinstance(containers, dict) or not isinstance(views, dict):
        raise RuntimeError("Codex manifest does not contain expected viewsContainers/views")

    activity = containers.get("activitybar")
    secondary = containers.get("secondarySidebar")
    if not isinstance(activity, list):
        activity = []
    if not isinstance(secondary, list):
        secondary = []

    # Use the primary Codex container and force it visible in Activity Bar.
    primary = (
        entry_by_id(activity, "codexViewContainer")
        or entry_by_id(secondary, "codexViewContainer")
        or {
            "id": "codexViewContainer",
            "title": "Codex",
            "icon": "resources/blossom-white.svg",
        }
    )
    primary.pop("when", None)
    primary["id"] = "codexViewContainer"
    primary.setdefault("title", "Codex")
    primary.setdefault("icon", "resources/blossom-white.svg")

    codex_container_ids = {"codexViewContainer", "codexSecondaryViewContainer"}
    new_activity = remove_ids(activity, codex_container_ids)
    new_activity.append(primary)

    new_secondary = remove_ids(secondary, codex_container_ids)

    containers["activitybar"] = new_activity
    containers["secondarySidebar"] = new_secondary

    primary_views = views.get("codexViewContainer")
    if not isinstance(primary_views, list):
        primary_views = []

    sidebar_view = None
    for item in primary_views:
        if isinstance(item, dict) and item.get("id") == "chatgpt.sidebarView":
            sidebar_view = dict(item)
            break

    if sidebar_view is None:
        sidebar_view = {
            "id": "chatgpt.sidebarView",
            "type": "webview",
            "name": "Codex",
        }

    sidebar_view.pop("when", None)
    sidebar_view["id"] = "chatgpt.sidebarView"
    sidebar_view.setdefault("type", "webview")
    sidebar_view.setdefault("name", "Codex")

    # Preserve any unrelated views under codexViewContainer, but normalize the real one.
    normalized_primary_views = []
    found = False
    for item in primary_views:
        if isinstance(item, dict) and item.get("id") == "chatgpt.sidebarView":
            if not found:
                normalized_primary_views.append(sidebar_view)
                found = True
        else:
            normalized_primary_views.append(item)
    if not found:
        normalized_primary_views.append(sidebar_view)

    views["codexViewContainer"] = normalized_primary_views
    views.pop("codexSecondaryViewContainer", None)

    return True


def restore_extension(ext_dir: Path) -> bool:
    package_json = ext_dir / "package.json"
    backup = ext_dir / BACKUP_NAME
    if not backup.exists():
        print(f"[SKIP] no backup: {ext_dir.name}")
        return False
    shutil.copy2(backup, package_json)
    print(f"[RESTORED] {ext_dir.name}")
    return True


def patch_extension(ext_dir: Path, kind: str, dry_run: bool) -> bool:
    package_json = ext_dir / "package.json"
    if not package_json.is_file():
        print(f"[SKIP] package.json missing: {ext_dir}")
        return False

    pkg = load_json(package_json)
    before = json.dumps(pkg, ensure_ascii=False, sort_keys=True)

    if kind == "claude":
        patch_claude(pkg)
    elif kind == "codex":
        patch_codex(pkg)
    else:
        raise ValueError(kind)

    after = json.dumps(pkg, ensure_ascii=False, sort_keys=True)
    if before == after:
        print(f"[OK] already patched: {ext_dir.name}")
        return False

    if dry_run:
        print(f"[DRY-RUN] would patch: {ext_dir.name}")
        return True

    backup = ensure_backup(package_json)
    save_json(package_json, pkg)
    print(f"[PATCHED] {ext_dir.name}")
    print(f"          backup: {backup}")
    return True


def matching_dirs(pattern: str) -> list[Path]:
    if not EXT_ROOT.is_dir():
        return []
    return sorted(
        [p for p in EXT_ROOT.glob(pattern) if p.is_dir()],
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Patch Claude Code and Codex Activity Bar placement in Cursor Dev Container."
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Show what would be changed without writing files.",
    )
    parser.add_argument(
        "--restore",
        action="store_true",
        help=f"Restore package.json from {BACKUP_NAME} for all matching versions.",
    )
    args = parser.parse_args()

    targets: list[tuple[str, Path]] = []
    targets += [("claude", p) for p in matching_dirs("anthropic.claude-code-*")]
    targets += [("codex", p) for p in matching_dirs("openai.chatgpt-*")]

    if not targets:
        print(f"No matching Claude/Codex extensions found under: {EXT_ROOT}", file=sys.stderr)
        return 2

    print(f"Extension root: {EXT_ROOT}")
    print()

    changed = 0
    failed = 0

    for kind, ext_dir in targets:
        try:
            if args.restore:
                changed += int(restore_extension(ext_dir))
            else:
                changed += int(patch_extension(ext_dir, kind, args.dry_run))
        except Exception as exc:
            failed += 1
            print(f"[ERROR] {ext_dir.name}: {exc}", file=sys.stderr)

    print()
    if args.restore:
        print(f"Restored: {changed}; errors: {failed}")
    elif args.dry_run:
        print(f"Would change: {changed}; errors: {failed}")
    else:
        print(f"Changed: {changed}; errors: {failed}")
        print()
        print("Next in Cursor:")
        print("  1) Ctrl+Shift+P -> View: Reset View Locations")
        print("  2) Ctrl+Shift+P -> Developer: Reload Window")
        print()
        print("Warning: 'Reset View Locations' is global and resets other manually moved views.")

    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
