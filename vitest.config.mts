import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // The linker core is pure string processing - no DOM required.
    environment: 'node',
    coverage: {
      // Denominator is pinned to the pure core on purpose (test audit
      // T-23): without `include`, any test importing main.ts/settings.ts
      // would silently dilute the baseline. Glue stays outside coverage
      // by design (AGENTS.md pure-lib rule) and is proven via headless
      // E2E instead. Floors sit below the 2026-12-15 measured values
      // (99.0 / 96.2 / 100 / 99.0) and above the loop-contract baseline
      // (97.66 / 89.45 / 98.64 / 97.66) - lowering them needs a reason
      // recorded in the commit that does it.
      include: ['src/lib/**/*.ts', 'src/types.ts'],
      exclude: ['src/**/*.test.ts'],
      thresholds: {
        statements: 98,
        branches: 94,
        functions: 99,
        lines: 98,
      },
    },
  },
});
