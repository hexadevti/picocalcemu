import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/{board,storage,web,esp32p4}/**/*.spec.ts', 'packages/rp-core/src/peripherals/ssi.spec.ts', 'packages/rp-core/src/multicore.spec.ts'],
    testTimeout: 120_000,
  },
});
