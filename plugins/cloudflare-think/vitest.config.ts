import { defineConfig } from "vitest/config";

// The server tests run under node:test (`node --import tsx --test *.test.ts`); vitest runs only the app tests.
export default defineConfig({ test: { include: ["app.test.tsx"], maxWorkers: 2 } });
