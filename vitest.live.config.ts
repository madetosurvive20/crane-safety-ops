import { defineConfig } from 'vitest/config'

/** The checks that call the real model: `npm run test:live`. `npm test` does not read this file. */
export default defineConfig({
  test: {
    include: ['tests/live/**/*.live.ts'],
    // One generation can take minutes, and a draft that fails validation is generated a second time.
    testTimeout: 900_000,
    maxConcurrency: 4,
  },
})
