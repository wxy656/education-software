import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { ContractSchemas } from "../src/contracts/schemas.js";

const outputDirectory = path.resolve("contracts/schemas/v1");
await mkdir(outputDirectory, { recursive: true });

for (const schema of Object.values(ContractSchemas)) {
  const schemaId = String(schema.$id);
  const fileName = schemaId.slice(schemaId.lastIndexOf("/") + 1);
  await writeFile(
    path.join(outputDirectory, fileName),
    `${JSON.stringify(schema, null, 2)}\n`,
    "utf8",
  );
}

console.log(`Exported ${Object.keys(ContractSchemas).length} contract schemas to ${outputDirectory}`);
