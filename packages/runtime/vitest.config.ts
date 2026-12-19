import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

// Tests hold synthetic credentials, so a call that reaches a provider can only be rejected; answer it here with the
// provider's own rejection. Both are non-retryable 401s: the OpenAI SDK retries a 5xx twice with backoff, and inside
// the owner DO's serial queue that wait lands on whichever request comes next.
const rejections: Readonly<Record<string, object>> = {
  'api.openai.com': { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', param: null, code: 'invalid_api_key' } },
  'graph.facebook.com': { error: { message: 'Invalid OAuth access token - Cannot parse access token', type: 'OAuthException', code: 190 } },
};
const blockedEgress = (request: Request): Response => {
  const host = new URL(request.url).host, rejection = rejections[host];
  const headers = { 'x-waldo-test-egress': 'blocked' };
  return rejection ? Response.json(rejection, { status: 401, headers }) : new Response(`The test pool blocks egress to ${host}.`, { status: 502, headers });
};

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // memory-forget-do-provider runs in the fictional-binding owner-ingress config (CI + local).
    // scenario-harness belongs to vitest.scenarios.config.ts (plain node): its run-l1 import of
    // node:sqlite externalizes mid-load in the workers pool and workerd can segfault under CI.
    exclude: ['test/lazy-entry.test.ts', 'test/google-recovery-journey.test.ts', 'test/google-task-writes.test.ts', 'test/live-memory.test.ts', 'test/console-member-ticket-routing.test.ts', 'test/browser-synthetic-commands.test.ts', 'test/cloudflare-public-read.test.ts', 'test/browser-owner-host.test.ts', 'test/public-fixture-browser.test.ts', 'test/browser-task-continuity.test.ts', 'test/browser-task-handler.test.ts', 'test/memory-forget-do-provider.test.ts', 'test/task-worker-owner-do.test.ts', 'test/console-signin-browser.test.ts', 'test/telegram-link-routing-do.test.ts', 'test/alarm-lane-backoff.test.ts', 'test/schedule-pause-end.test.ts', 'test/telegram-relink-owner-do.test.ts', 'test/run-fence-owner-do.test.ts', 'test/google-account-projection.test.ts', 'test/communication-coverage.test.ts', 'test/browser-workspace-fixture.test.ts', 'test/owner-do-ingress-isolation.test.ts', 'test/scenario-harness.test.ts', 'test/waldo-native-suite.test.ts', 'test/reference-judgments.test.ts', 'test/grading-contract.test.ts', 'test/outcome-grader.test.ts', 'test/isolated-capture.test.ts', 'test/trial-provenance.test.ts', 'test/trial-result.test.ts', 'test/native-manifest.test.ts', 'test/isolated-telegram-ingress.test.ts', 'test/isolated-source-world.test.ts', 'test/isolated-google-client.test.ts', 'test/devices-e2e.test.ts', 'test/devices-command-e2e.test.ts', 'test/devices-console-dashboard.test.ts', 'test/mac-result-recovery.test.ts', 'test/imessage-bridge-store.test.ts', 'test/imessage-bridge-do.test.ts', 'test/imessage-e2e.test.ts', 'test/imessage-final-outbox.test.ts', 'test/imessage-shared.test.ts', 'test/imessage-console-dashboard.test.ts', 'test/imessage-photon-console.test.ts', 'test/schedule-failure-notice.test.ts', 'test/schedule-failure-notice-app.test.ts', 'test/nightly-eval-*.test.ts', 'test/owner-lookup-scenario.test.ts', 'test/scribe-redos.test.ts', 'test/imessage-media.test.ts', 'test/imessage-reactions.test.ts', 'test/imessage-tapbacks-unit.test.ts', 'test/imessage-replies.test.ts', 'test/imessage-skills.test.ts', 'test/imessage-second-message.test.ts', 'test/imessage-compaction.test.ts', 'test/imessage-owner-chain.test.ts'],
    // Runtime fakes intentionally keep process-local state across DO eviction; keep files serial
    // so per-test resets cannot race another file's fake-sink assertions.
    fileParallelism: false,
    // Tests here run real Durable Objects in workerd; the first use of an owner object alone can pass vitest's 5 s default.
    testTimeout: 20_000,
  },
  plugins: [
    cloudflareTest({
      main: './test/support/worker-entry.ts',
      miniflare: {
        outboundService: blockedEgress,
        durableObjects: { TEST_STORAGE_DO: { className: 'TestStorageDO', useSQLite: true } },
        bindings: {
          WALDO_ENV: 'test',
          RUN_LOOP_PROVIDER_MODE: 'fake',
          RUN_LOOP_LOCAL_INGRESS_TOKEN: 'test-run-loop-local-token-000000000000',
          RESPONSIBILITY_INGRESS_HMAC_SECRET: 'test-responsibility-ingress-hmac-secret-000000000000',
          // WhatsApp text turns start at once here; the quiet window has its own tests.
          WHATSAPP_QUIET_MS: '0',
        },
      },
      wrangler: { configPath: './wrangler.jsonc' },
    }),
  ],
});
