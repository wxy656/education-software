import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import { outputPath } from "../output-path.js";
import { optionalJson, writeJson } from "./io.js";

const script = `
import json, subprocess, sys
try:
    import av
except ImportError:
    av = None

def duration(path):
    if av:
        with av.open(path) as container:
            if container.duration is not None and container.duration > 0:
                return round(container.duration / 1000)
            durations = [float(s.duration * s.time_base) for s in container.streams if s.duration and s.time_base]
            if durations:
                return round(max(durations) * 1000)
    output = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                      "-of", "default=noprint_wrappers=1:nokey=1", path], text=True)
    return round(float(output) * 1000)

result = {}
for key, path in json.load(sys.stdin).items():
    try:
        result[key] = duration(path)
    except Exception as error:
        sys.exit(f"{path}: {error}")
print(json.dumps(result))
`;

function measure(files: Record<string, string>): Record<string, number> {
  const probe = spawnSync("python3", ["-c", script], {
    input: JSON.stringify(files), encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  });
  if (probe.error || probe.status !== 0) {
    throw new Error(`Media duration probe failed: ${probe.error?.message ?? probe.stderr.trim()}`);
  }
  return JSON.parse(probe.stdout);
}

export function probeDurationMs(path: string) {
  return measure({ audio: path }).audio;
}

export function probeDurations(
  assets: readonly ResourceAsset[], mediaRoot: string, outDir: string,
  readonlyRoots: readonly string[] = [mediaRoot],
): Map<string, number> {
  const path = outputPath(join(outDir, "duration-cache.json"), readonlyRoots);
  const cache = optionalJson<Record<string, number>>(path) ?? {};
  const keyFor = (asset: ResourceAsset) => JSON.stringify([asset.assetId, asset.localRelPath, asset.sha256, asset.sizeBytes]);
  const pending = new Map<string, string>();
  for (const asset of assets) {
    const key = keyFor(asset);
    if (!(cache[key] > 0) && !(asset.durationMs && asset.durationMs > 0)) {
      pending.set(key, join(mediaRoot, asset.localRelPath));
    }
  }
  if (pending.size) {
    Object.assign(cache, measure(Object.fromEntries(pending)));
    writeJson(path, cache, readonlyRoots);
  }
  return new Map(assets.map(asset => [asset.assetId, cache[keyFor(asset)] ?? asset.durationMs!]));
}
