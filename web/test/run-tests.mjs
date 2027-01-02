#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const webDir = path.resolve(import.meta.dirname, "..");
const userArgs = process.argv.slice(2);
const testTargets = userArgs.length > 0
  ? userArgs
  : fs.readdirSync(path.join(webDir, "test"))
      .filter((name) => name.endsWith(".test.ts"))
      .sort()
      .map((name) => path.join("test", name));

const custodyDir = fs.mkdtempSync(path.join(os.tmpdir(), "patent-web-test-custody-"));
const kmsMasterHex = process.env.PATENT_LOCAL_KMS_MASTER_KEY_HEX || randomBytes(32).toString("hex");

const hasConcurrencyArg = userArgs.some((arg) => arg === "--test-concurrency" || arg.startsWith("--test-concurrency="));
const concurrencyArgs = hasConcurrencyArg
  ? []
  : [`--test-concurrency=${process.env.PATENT_TEST_CONCURRENCY ?? "4"}`];

let status = 1;
try {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--test", ...concurrencyArgs, ...testTargets],
    {
      cwd: webDir,
      env: {
        ...process.env,
        PATENT_ALLOW_LOCAL_DB: process.env.PATENT_ALLOW_LOCAL_DB ?? "1",
        PATENT_LOCAL_KEY_CUSTODY_DIR: process.env.PATENT_LOCAL_KEY_CUSTODY_DIR ?? custodyDir,
        PATENT_LOCAL_KMS_MASTER_KEY_HEX: kmsMasterHex,
      },
      stdio: "inherit",
    },
  );
  status = result.status ?? 1;
} finally {
  fs.rmSync(custodyDir, { recursive: true, force: true });
}
process.exit(status);
