import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { validateContract, type BankData } from "@education-software/contracts";
import { strToU8, zipSync } from "fflate";

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOoWXkeAAOZAfXgpeisAAAAAElFTkSuQmCC",
  "base64",
);
// Two 104-byte MPEG-1 Layer III frames, 32 kbps at 44.1 kHz, mono. Zero coefficients encode silence.
const silentMp3 = new Uint8Array(208);
const frameHeader = [0xff, 0xfb, 0x10, 0xc4];
silentMp3.set(frameHeader);
silentMp3.set(frameHeader, 104);

const mediaPath = /^(?:images\/(?:[\w-][\w.-]*\/)*[\w.-]+\.png|audio\/(?:[\w-][\w.-]*\/)*[\w.-]+\.mp3)$/;

export function buildMockMultimodalBankZip(bankData: BankData): Uint8Array {
  const media: Record<string, Uint8Array> = {};
  for (const { stemImage, audio, options } of bankData.questions) {
    const paths = [stemImage, audio?.question, audio?.explanation, ...options.flatMap(({ image, audio }) => [image, audio])];
    for (const path of paths) {
      if (path === undefined) continue;
      if (path.includes("..") || !mediaPath.test(path)) throw new Error(`Invalid mock bank media path: ${path}`);
      media[path] = path.startsWith("images/") ? tinyPng : silentMp3;
    }
  }

  const { bankId, version, title, questions } = bankData;
  const manifest = {
    formatVersion: 1,
    bankId,
    version,
    name: title ?? bankId,
    description: `${questions.length} mock questions with synthetic media.`,
    questionCount: questions.length,
    resources: ["questions.json", ...Object.keys(media)],
  };
  return zipSync({
    "bank-manifest.json": strToU8(JSON.stringify(manifest)),
    "questions.json": strToU8(JSON.stringify(bankData)),
    ...media,
  }, { mtime: new Date(2000, 0, 1) });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  const fixture = new URL("../tests/fixtures/w1-english-unit7/unit7-e2e-fixture.json", import.meta.url);
  const { bankData } = JSON.parse(readFileSync(fixture, "utf8")) as { bankData: BankData };
  const { ok, errors } = validateContract("bankData", bankData);
  if (!ok) throw new Error(errors.join("\n"));

  const output = values.out === undefined
    ? fileURLToPath(new URL("../../runtime-data/mock-banks/pu1-u7-mock-v1.zip", import.meta.url))
    : resolve(values.out);
  const zip = buildMockMultimodalBankZip(bankData);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, zip);
  console.log(JSON.stringify({ output, bankId: bankData.bankId, version: bankData.version,
    questionCount: bankData.questions.length, bytes: zip.length }));
}
