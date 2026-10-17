import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['scripts/latency-eval/latency.test.ts'],
    testTimeout: 900_000,
  },
})
