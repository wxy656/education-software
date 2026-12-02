import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { validateContract } from "@education-software/contracts";

const execFileAsync = promisify(execFile);

test("Python Batch ASR output satisfies the shared ASR Transcript contract", async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "batch-asr-contract-"));
  try {
    const script = `
import json
import sys
from pathlib import Path
from batch_asr import BatchASRRequest, BatchASRResult, CourseASRConfig, ProviderSegment, build_asr_transcript

output = Path(sys.argv[1])
request = BatchASRRequest("course-media://synthetic/video/main", output / "media.bin", "zh-CN", ("术语",))
result = BatchASRResult(
    "provider_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "synthetic/batch-asr",
    "zh-CN",
    2.0,
    (ProviderSegment(0.0, 1.5, "合成术雨", 0.4),),
)
config = CourseASRConfig(
    language="zh-CN",
    glossary=("术语",),
    rules=(),
    low_confidence_threshold=0.7,
)
print(json.dumps(build_asr_transcript(result, request, config, output, "2026-08-24T00:00:00Z"), ensure_ascii=False))
`;
    const { stdout } = await execFileAsync("python3", ["-c", script, temporaryDirectory], {
      cwd: path.resolve("."),
    });
    const transcript = JSON.parse(stdout) as Record<string, unknown>;
    const validation = validateContract("asrTranscript", transcript);
    assert.equal(validation.ok, true, validation.errors.join("\n"));
    assert.equal(JSON.stringify(transcript).includes(temporaryDirectory), false);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
