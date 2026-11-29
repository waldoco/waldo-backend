# Proposed `WALDO_EGRESS_ALLOWLIST` for production (HEY-413)

Proposal only: the owner applies it. Nothing in `wrangler.jsonc` is changed by this document.

## What the variable gates
`WALDO_EGRESS_ALLOWLIST` (`packages/runtime/src/hooks/egress-policy.ts`) gates only egress the model chooses: the hosts an `execute_code` run may reach (`allow_hosts`) and the URLs `browse_page` and `browse_act` open. Private, loopback and metadata addresses are always blocked, `-host` entries deny a host and its subdomains for every tool, and `*` opens the public web to the two browse tools only (never to `execute_code`). Empty or unset fails closed (`allowlist_unavailable`). Production is empty today; staging is `*`.

Waldo's own adapters (Google, WHOOP, WhatsApp, the model providers and the rest listed below) call fixed hosts in code and do not pass through this variable, so listing them changes nothing.

## Proposal
Production value:

```
*
```

The same as staging: the browse tools may open any public page the owner or the model names, with private and internal addresses blocked by code, and `execute_code` reaches no host unless a named host is added. This follows Anthropic's web fetch tool, which is open by default with optional allowed and blocked domain lists, and keeps one behaviour across environments. A named list cannot cover the pages an owner asks Waldo to read, so it would turn browsing off in practice.

If the owner prefers named hosts for `execute_code` (browsing stays `*`), the value takes the form `*,api.example.com` with each host the owner wants a script to reach; none is proposed, because no shipped skill needs one.

To deny a host for every tool, append `-host` entries, for example `*,-pastebin.com`.

## Fixed hosts the code calls (for reference, not for this variable)
Model and voice: `api.openai.com`, Anthropic's API (through the SDK), `api.elevenlabs.io`, `api.smallest.ai`. Search and browsing: `api.search.brave.com`, `api.browserbase.com`, `api.stagehand.browserbase.com`, `api.browser-use.com`, `live.browser.run`, `api.cloudflare.com`. Google: `www.googleapis.com`, `gmail.googleapis.com`, `tasks.googleapis.com`, `people.googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com`, and the Workspace MCP hosts (`gmailmcp`, `calendarmcp`, `drivemcp`, `docsmcp`, `sheetsmcp`, `slidesmcp` `.googleapis.com`). Health: `api.prod.whoop.com`, `weatherkit.apple.com`. Messaging: `graph.facebook.com`, `api.telegram.org`, `exp.host`, `verify.twilio.com`, `spectrum.photon.codes`, `imessage.spectrum.photon.codes`, `app.photon.codes`. Connected apps: `mcp.slack.com`, `mcp.notion.com`, `mcp.linear.app`, `mcp.granola.ai`, `mcp-auth.granola.ai`, `api.fireflies.ai`, `api.wisprflow.ai`, `mcp-auth.wisprflow.com`, `todoist.com`, `ai.todoist.net`. Taken from `https://` literals in `packages/runtime/src` on 30 November 2026; hosts read from environment variables (Supabase, Langfuse, the OAuth proxy) are not in it.
