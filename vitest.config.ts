import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
    // Keep tests away from the real ~/.a2a (tokens, certs, peers).
    env: { A2A_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-test-')) },
    fileParallelism: false,
  },
});
