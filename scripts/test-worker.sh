#!/usr/bin/env bash
# A developer's test Worker, a copy of staging that takes deploys from any branch. See docs/ops/TEST_WORKERS.md.
#   scripts/test-worker.sh setup   <who>             once: its queues and recall index
#   scripts/test-worker.sh deploy  <who>             the checked-out commit, release-stamped test-<who>-<sha>
#   scripts/test-worker.sh secrets <who> <env-file>  once, after the first deploy: the secrets it shares with staging
#   scripts/test-worker.sh delete  <who>             the Worker itself; setup's resources stay
set -euo pipefail
cd "$(dirname "$0")/.."
cmd=${1:-}; who=${2:-}
[ -n "$cmd" ] && [ -n "$who" ] || { sed -n '2,6p' "$0" >&2; exit 1; }
config=$(node scripts/test-worker-config.mjs "$who")
resource() { node --input-type=module -e "import { testWorkerResources } from './scripts/test-worker-config.mjs'; console.log(testWorkerResources('$who').$1)"; }
account=$(node --input-type=module -e "import { STAGING_ACCOUNT_ID } from './scripts/test-worker-config.mjs'; console.log(STAGING_ACCOUNT_ID)")
cd packages/runtime
wrangler() { CLOUDFLARE_ACCOUNT_ID="$account" ./node_modules/.bin/wrangler "$@"; }
pnpm() { if command -v pnpm >/dev/null; then command pnpm "$@"; else npx -y pnpm@10.34.4 "$@"; fi; }
create() { local out; if out=$(wrangler "$@" 2>&1); then echo "  created"; elif grep -qiE 'already (exists|taken)|duplicate' <<<"$out"; then echo "  already there"; else echo "$out" >&2; exit 1; fi; }

case "$cmd" in
  setup)
    for queue in "$(resource deadLetterQueue)" "$(resource queue)"; do echo "queue $queue"; create queues create "$queue"; done
    index=$(resource recallIndex)
    echo "recall index $index"; create vectorize create "$index" --dimensions 768 --metric cosine
    echo "Next: scripts/test-worker.sh deploy $who"
    ;;
  deploy)
    cd ../..
    [ -z "$(git status --porcelain)" ] || { echo 'refusing to deploy a dirty tree - traces must name committed code' >&2; exit 1; }
    sha=$(git rev-parse --short HEAD)
    pnpm --filter @waldo/dashboard-app build
    pnpm --filter @waldo/dashboard-app verify:assets
    cd packages/runtime
    wrangler deploy --config "$config" --var "WALDO_RELEASE:test-${who}-${sha}"
    ;;
  secrets)
    file=${3:-}
    [ -f "$file" ] || { echo "usage: scripts/test-worker.sh secrets $who <env-file>" >&2; exit 1; }
    bulk=$(mktemp); trap 'rm -f "$bulk"' EXIT
    # Only these are read from the file, so a chat channel's token cannot reach a test Worker by mistake. Its OAuth state
    # and probe keys are its own, made here. WALDO_ROUTER_HMAC_SECRET must equal staging's: it signs every call to the
    # shared Supabase directory.
    node --input-type=module - "$file" "$bulk" <<'EOF'
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
const SHARED = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'BRAVE_SEARCH_API_KEY', 'BROWSERBASE_API_KEY', 'BROWSERBASE_PROJECT_ID',
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'RESEND_API_KEY',
  'SMALLEST_AI_API_KEY', 'SPEND_UNLIMITED_OWNERS', 'SUPABASE_PROJECT_URL', 'SUPABASE_PUBLISHABLE_KEY', 'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN', 'TWILIO_VERIFY_SERVICE_SID', 'WALDO_ROUTER_HMAC_SECRET', 'WEATHERKIT_KEY_ID', 'WEATHERKIT_PRIVATE_KEY',
  'WEATHERKIT_SERVICE_ID', 'WEATHERKIT_TEAM_ID'];
const REQUIRED = ['SUPABASE_PROJECT_URL', 'SUPABASE_PUBLISHABLE_KEY', 'WALDO_ROUTER_HMAC_SECRET'];
const [file, out] = process.argv.slice(2);
const values = {};
for (const line of readFileSync(file, 'utf8').split('\n')) {
  const match = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (!match || !SHARED.includes(match[1])) continue;
  const raw = match[2];
  values[match[1]] = /^(["']).*\1$/s.test(raw) ? raw.slice(1, -1).replace(/\\n/g, '\n') : raw;
}
const missing = REQUIRED.filter(name => !values[name]);
if (missing.length) { console.error(`missing from the file: ${missing.join(', ')}`); process.exit(1); }
if (!values.ANTHROPIC_API_KEY && !values.OPENAI_API_KEY) { console.error('missing from the file: a model key (ANTHROPIC_API_KEY or OPENAI_API_KEY)'); process.exit(1); }
values.WALDO_OAUTH_STATE_SECRET = randomBytes(32).toString('hex');
values.WALDO_PROBE_TOKEN = randomBytes(32).toString('hex');
writeFileSync(out, JSON.stringify(values), { mode: 0o600 });
console.log(`setting ${Object.keys(values).length} secrets: ${Object.keys(values).join(' ')}`);
console.log(`left out (not in the file): ${SHARED.filter(name => !(name in values)).join(' ') || 'none'}`);
EOF
    wrangler secret bulk "$bulk" --name "waldo-runtime-test-$who"
    ;;
  delete)
    wrangler delete --config "$config"
    ;;
  *) sed -n '2,6p' "$0" >&2; exit 1 ;;
esac
