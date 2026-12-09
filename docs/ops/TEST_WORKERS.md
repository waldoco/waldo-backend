# Test Workers

Each backend developer has their own copy of staging that takes deploys from any branch: `waldo-runtime-test-ashish` and `waldo-runtime-test-shivansh`, on the staging account. Try a change there first. Once it's approved, merge it through the gate as usual and deploy staging from `beta-mvp`.

## What a test Worker is

Its config is rebuilt from `env.staging` in `packages/runtime/wrangler.jsonc` on every deploy (`scripts/test-worker-config.mjs`), so it never drifts from staging. It runs the same entry, switches, model provider, browser and Durable Object classes, and `WALDO_ENVIRONMENT` stays `staging` so features behave the same way.

| | Test Worker | Why |
|---|---|---|
| Supabase project | staging's, shared | Sign-in, the owner directory and health data work with no extra setup. |
| Artifact bucket | staging's, shared | Bodies are keyed by random ids. |
| Durable Objects | its own | An owner starts with a fresh chat, memory and timers there. |
| Address | `https://waldo-runtime-test-<who>.piyushfulper3210.workers.dev` | `staging.heywaldo.in` stays staging. |
| Queues, workflow, recall index, counters, rate limits | its own (`waldo-ingress-test-<who>`, `waldo-backfill-test-<who>`, `waldo-recall-test-<who>`, ...) | Each is one per account, or its contents would mix with staging's. |
| Telegram, WhatsApp, Photon, Gmail push, Waldo's own mail | none | Each delivers to one address, which stays staging. Their secrets are never set here. |
| Cron | none | Staging's daily sweep already covers the shared database. |
| Traces | staging's Langfuse, release `test-<who>-<sha>` | Filter by release to see only your Worker's traces. |

Because the database is shared, what you do on your test Worker writes to staging's real data: health rows, owner settings, connection grants. A branch that adds a Supabase migration can't be tried here until that migration is on staging, through the reviewed route in [REVIEWED_STAGING_MIGRATION_ROUTE.md](REVIEWED_STAGING_MIGRATION_ROUTE.md).

## Use

From a clean checkout of your branch (the deploy refuses uncommitted changes, so traces name real code):

```sh
scripts/test-worker.sh deploy ashish
npx wrangler tail waldo-runtime-test-ashish --format json   # from packages/runtime
```

To try it from the phone, build the app with `EXPO_PUBLIC_WALDO_APP_API_ORIGIN` set to your Worker's address; the app accepts only origins on its reviewed list. The web console is at the same address.

## Promote to staging

1. Open the PR from the branch you tested and merge it through the gate on issue #1449.
2. Deploy staging from `beta-mvp` (`scripts/deploy-runtime.sh --env staging`, or the `deploy-staging` workflow) and run the [staging gate](STAGING_DEPLOY_GATE.md).

Nothing is copied from a test Worker to staging: staging gets the merged commit, and test-Worker data stays behind.

## Set one up

Once per developer, signed in to Wrangler with access to the staging account:

```sh
scripts/test-worker.sh setup ashish                     # queues and recall index
scripts/test-worker.sh deploy ashish
scripts/test-worker.sh secrets ashish ~/waldo-test.env  # after the first deploy
```

Cloudflare never shows a secret's value again, so the secrets file comes from whoever holds staging's values. It is read for this list only, so a chat channel's token can't reach a test Worker: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `BRAVE_SEARCH_API_KEY`, `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `RESEND_API_KEY`, `SMALLEST_AI_API_KEY`, `SPEND_UNLIMITED_OWNERS`, `SUPABASE_PROJECT_URL`, `SUPABASE_PUBLISHABLE_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID`, `WALDO_ROUTER_HMAC_SECRET`, `WEATHERKIT_KEY_ID`, `WEATHERKIT_PRIVATE_KEY`, `WEATHERKIT_SERVICE_ID`, `WEATHERKIT_TEAM_ID`. The Supabase pair, the router key and one model key are required. `WALDO_ROUTER_HMAC_SECRET` must be staging's value (Supabase Vault, `waldo_router_hmac`). The OAuth state and probe keys are made fresh for each Worker. Keep the file outside the repository, or as a git-ignored `.env*` file, and delete it after use.

Connecting Google from a test Worker also needs its callback, `https://waldo-runtime-test-<who>.piyushfulper3210.workers.dev/oauth/google/callback`, added to the OAuth client's redirect URIs in Google Cloud.

`scripts/test-worker.sh delete <who>` removes the Worker and its Durable Object data. The queues and the recall index stay until deleted with `wrangler queues delete` and `wrangler vectorize delete`.
