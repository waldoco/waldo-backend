# Workers Traces on staging: privacy check, 30 November 2026

Ruling 17 asks for Workers Traces on staging at 100%, after a check that span attributes carry no health values, credentials or message text.

**The check fails, so traces stay off.** Automatic spans record full URLs, and three of our URL shapes carry credentials or content. Cloudflare offers no control to redact or drop one attribute; only `enabled` and `head_sampling_rate` exist. `guard-wrangler-local-bindings.mjs` already holds `traces.enabled: false` in both blocks until #205, after the 26 September incident, when persisted request URLs carried connect tickets and OAuth codes. This note adds what is new.

## What automatic spans record

Source: developers.cloudflare.com/workers/observability/traces/spans-and-attributes, read 30 Nov 2026. The traces feature is beta, and the attribute names "are not yet finalized".

| Span | Recorded | Our exposure |
|---|---|---|
| Outbound `fetch` | `url.full`, `url.path`, `url.query`, method, status, body sizes. Headers: only content-type, content-length, accept and accept-encoding. | **Credential:** `channels/telegram-api.ts:84` and `telegram-media.ts:23,28` put the bot token in the path (`api.telegram.org/bot${token}/…`). **Content:** `tools/live/web-search.ts:33` puts the model's search query in `?q=`, and a query can be the owner's words or a health question. |
| Incoming `fetch` | `url.full`, path, user agent and parsed fields, geo, ASN, accept headers. No client IP. | **Credential:** OAuth callbacks carry `?code=` and `state` (`google-oauth.ts:84`, `whoop-routes.ts:117`, `console-signin.ts:290`), and connect links carry `/c/<ticket>` in the path. The docs do not say whether `redact_query_string` applies to `url.full` in traces. |
| DO SQL (`durable_object_storage_exec`) | `db.query.text` and `cloudflare.durable_object.query.bindings` | **Unknown, and the largest risk.** The runtime has about 600 `exec` calls with bindings, and the bindings hold chat text, memory claims, mail facts and stated health readings. The docs do not say whether binding values are recorded. |
| DO KV storage (new API) | `cloudflare.durable_object.kv.query.keys` (keys only) | Keys are fixed names plus ids and nonces (`connect-app.ts:74,96`: a connect nonce and ticket hash). These are low risk, but a nonce is a one-time credential. |
| DO RPC | method name, DO id | None found. |
| Queues, alarms | queue name, batch size, scheduled time | None found. |
| Cache API | `cache.request.url` | Not used for owner content. |

## What it would take to turn traces on

1. Get credentials out of URLs (this is #205):
   - Retire Telegram from the staging Worker. It is already being retired by ruling (6 Nov). The alternative is to call it through a proxy Worker with traces off.
   - Move connect tickets out of the path.
   - Exchange OAuth codes on a route whose URL is not recorded, if Cloudflare confirms query redaction does not cover `url.full`.
2. Move search queries out of the URL: a POST body where the provider allows one, or a proxy.
3. Verify SQL bindings with a synthetic canary on a non-production Worker before staging. Staging is production. This needs the owner's go for the cloud change.
4. Then relax the guard in the same commit as the wrangler change, and re-run the canary test.

## Deeper tracing for root-cause analysis, within the fences (proposal)

Custom spans (`tracing.enterSpan`) need automatic traces on, so they wait on the steps above. Until then, the same detail fits the existing turn log, which goes to the owner's trace table and to the OTLP exporter and is joined by trace id. Every attribute is a closed list, a number or an id; there is never text, a prompt, a health value or a credential.

| Span | Attributes |
|---|---|
| `run` (one per brain run or task worker run) | trace id, run kind (owner_message, loop_wake, task, machine job kind), surface, outcome (replied, silent, held, failed, cancelled), rounds, tool calls, model ms, total ms, cost bucket, compaction yes/no |
| `model_call` | provider, model role, attempt, input and output token counts, cache read and write tokens, ms, stop reason, error code |
| `tool` | tool name, outcome code (ok, refused, card, error code), ms, `find_tools`/`use_tool` route, the grant check's result code |
| `outbox` | surface, record status (delivered, partly_delivered, surface_held, expired), parts, arrival-reported yes/no, ms to arrival |
| `ingress` | source (whatsapp, imessage, app, mail, queue), fact kind, dedupe duplicate yes/no, ms from provider timestamp |

Sampling: none, per ruling 17.
