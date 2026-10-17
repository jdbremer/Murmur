import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['scripts/stitch-eval/stitch.test.ts'],
    testTimeout: 900_000,
  },
})
