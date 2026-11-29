export default {
  // This mutation lane covers the admission left after the one loop (trigger fence, expiry, once-ever dedupe) and the
  // once-ever counter it reads and writes.
  mutate: [
    'src/delivery-gate/gate.ts:33:1-46:2',
    'src/delivery-gate/store.ts:11:1-17:4',
    'src/delivery-gate/store.ts:28:1-35:4',
  ],
  plugins: ['@stryker-mutator/vitest-runner'],
  testRunner: 'vitest',
  coverageAnalysis: 'off',
  // Worker-test DO fixtures share the local harness process, so mutation cases must stay serial.
  concurrency: 1,
  vitest: {
    configFile: 'vitest.delivery-gate.config.ts',
    related: false,
  },
  reporters: ['clear-text'],
  thresholds: {
    high: 100,
    low: 100,
    break: 100,
  },
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
};
