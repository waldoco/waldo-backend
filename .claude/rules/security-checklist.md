<!-- MIRRORED FROM waldo-brain/.claude/rules/security-checklist.md @ ede8b92cb3fc (Pin4sf/waldo-brain#72) -->
<!-- Do not edit locally. Edit canonical in waldo-brain, then resync. -->
<!-- Sync ritual: see waldo-brain/.claude/rules/MIRROR-SYNC.md -->

# Security Checklist — Universal

> **Canonical source:** `waldo-brain/.claude/rules/security-checklist.md`.
> Mirrored verbatim into the three code repos. Edit canonical only; remirror downstream.

> RFC2119 keywords (**MUST**, **SHOULD**, **MAY**, etc.) apply per [`posture.md`](posture.md).

> Adapted from the Atlan `AGENTS.md` security baseline. Applies to every change in every Waldo repo, regardless of stack. Composes with each repo's repo-specific NEVER list in `CLAUDE.md`.

> **Tags:** `[MUST]` = required · `[REDLINE]` = forbidden · `[SHOULD]` = best practice.

---

## How to use this file

1. **Every change:** apply the 5 Always-Check Invariants.
2. **Based on what you're changing:** apply the relevant Conditional Checks.
3. **When you find issues:** use the Severity & Response rules.

---

## Always-Check Invariants — every change

These five **MUST** pass on every change. No exceptions.

1. **[MUST] No secrets** in code, config, logs, CI output, or `.env` files in version control.
2. **[MUST] Authentication & authorization must be real** — every protected endpoint **MUST** verify identity (JWT, OAuth, API key, session token, OIDC, or whatever mechanism the service uses) and enforce permissions. No "phantom auth" (imported but unused middleware).
3. **[MUST] No wildcards** — no `CORS: *`, no `Action:"*"`, no RBAC `resources:["*"]`, no GitHub `write-all`.
4. **[MUST] No untrusted execution** — no `eval`, no unsafe deserialisation, no command injection, no untrusted input in CI `run:` blocks.
5. **[MUST] Pin supply chain** — GitHub Actions pinned to full SHA, container images pinned to version/SHA, no `latest`. Verify deps exist and are reputable.

---

## Conditional Checks

Apply when the described pattern is present in the change:

| When you see... | Check |
|---|---|
| **DB queries** | **[MUST]** Parameterised only; scoped to tenant/user/org. **[REDLINE]** String concatenation with user input. |
| **Auth/session code** | **[MUST]** Validate credentials properly (JWT signature + claims, API key lookup, OAuth token introspection, session validity). **[MUST]** Tokens/sessions **MUST** expire. **[SHOULD]** httpOnly + secure + sameSite cookies for browser sessions. **[SHOULD]** Use established auth libraries, not hand-rolled crypto. |
| **New API endpoint** | **[MUST]** Ships with authentication, authorisation, input validation, and rate limiting — not as a follow-up. Add tenant/user scoping if multi-tenant. |
| **Error responses** | **[MUST]** Generic to clients. **[REDLINE]** Stack traces, SQL, file paths, internal IPs in client responses. |
| **Outbound HTTP with user input** | **[MUST]** Allowlist hosts; block internal/metadata IPs (10.x, 172.16-31.x, 192.168.x, 169.254.169.254, localhost). |
| **Logging code** | **[REDLINE]** Never log tokens, cookies, secrets, Authorization headers, full request/response bodies, raw health values (HRV, HR, SpO2, sleep hours, weight, BP). **[SHOULD]** Include contextual identifiers (user, request ID) in structured logs for audit. |
| **Metrics / traces / observability** | **[MUST]** Metric labels are bounded and low-cardinality. **[REDLINE]** Raw health values, prompt text, request IDs, run IDs, trace IDs, user IDs, file paths, URLs, SQL, table names, payload hashes, IPs, or hostnames in metric labels. Put high-cardinality detail in logs/traces after redaction, not labels. |
| **Error handling** | **[MUST]** Preserve cause/chain for internal debugging and return generic client errors. **[MUST]** Re-raise by default unless the failure is explicitly noncritical. **[REDLINE]** `catch {}` / bare suppressions without logging and justification. |
| **Dependency changes** | **[MUST]** Block CRITICAL/HIGH CVEs; flag MEDIUM. Check for typosquatting (new package, low downloads, similar name). Verify lockfile matches manifest. |
| **`.env` files** | **[MUST]** In `.gitignore`. `.env.example` carries placeholders only. Block real secrets at PR time. |
| **Env var changes** | **[MUST]** New env vars documented in `.env.example` / deploy docs. **[MUST]** Removed or renamed env vars get a deprecation note or startup warning where practical. **[REDLINE]** Silent rename that makes production fall back to insecure defaults. |
| **CI/CD workflows** | **[MUST]** Pin actions to SHA. Minimum permissions. **[REDLINE]** PR metadata interpolated in `run:` blocks; `pull_request_target` with secrets + PR checkout; `write-all` permissions. |
| **Helm/K8s manifests** (where applicable — backend infra) | **[MUST]** `runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, `drop: ["ALL"]`. Least-privilege RBAC. **[REDLINE]** Secrets in `values.yaml`; `privileged: true`; `latest` tags. |
| **Shell scripts** | **[MUST]** `set -euo pipefail`. Quote variables. `mktemp` + cleanup trap. **[REDLINE]** `eval` with user input; `curl ... \| bash`; secrets in CLI args. |
| **Frontend code (waldo-app)** | **[REDLINE]** `dangerouslySetInnerHTML` / `v-html` / `innerHTML` with user-controlled data. **[MUST]** No tokens/secrets in `AsyncStorage` / `MMKV` / plain SQLite — SQLCipher only for health data. **[MUST]** Validate redirect targets against allowlist (prevent open redirects). **[MUST]** Sanitise rich text with a vetted library before rendering. **[SHOULD]** No source maps in production. **[SHOULD]** No PII, internal IDs, or debug data in client state/URLs. **[SHOULD]** `rel="noopener noreferrer"` on external links with `target="_blank"`. |
| **IaC (Terraform/Cloudflare config)** | **[MUST]** No public buckets. Encrypt at rest. Least-privilege IAM (no `Action:"*"`). **[SHOULD]** Minimise `0.0.0.0/0` ingress. |
| **AI/LLM code** | **[MUST]** No raw user input in system/privileged prompts — clear delimiters between instructions and user content. **[MUST]** Never send secrets or credentials to any LLM. The owner's own data, health included, reaches the model in full within the owner's authorization and health-processing consent; do not mask, blank, drop or cut it (owner rulings, 29 Nov and 1 Dec 2026; each repo's CLAUDE.md holds the closed list of fences). Fences are that closed list only; a review may flag a risk but does not add a fence. **[MUST]** Sanitise model output before rendering in UI (XSS risk). **[MUST]** Do not use LLM output for auth/authz decisions. **[MUST]** Do not send customer data to external LLMs without explicit consent + DPA. **[REDLINE]** Passing LLM output directly to `eval`, SQL, shell commands, or `innerHTML` — leads to code injection / command injection / SQLi / XSS. **[SHOULD]** Validate/filter model outputs before downstream use. **[SHOULD]** Log categories of data sent to LLMs (not raw content). **[SHOULD]** Rate-limit LLM API calls to prevent abuse + cost overrun. |
| **Agent tools / MCP tools** | **[MUST]** Tool inputs validated with schemas and least privilege. **[MUST]** Search/read before create/update/delete to prevent duplicates or wrong target mutation. **[MUST]** Present pagination/count context for search results. **[SHOULD]** Prefer OAuth/short-lived tokens over long-lived API keys. **[SHOULD]** Feature-flag high-risk tools (write, query, delete, execute). |
| **Shared contracts** | **[MUST]** No removed, renamed, or retyped exported schema/API/event/tool fields without migration plan, downstream validation, and rollback. **[MUST]** New fields are backwards-compatible with defaults or optional handling. |
| **Docker / containers** | **[MUST]** Non-root user. Pin base image versions. **[REDLINE]** Secrets in build layers; `privileged: true`. |
| **Code references / imports** | **[MUST]** All code in approved GitHub org (Pin4sf for Waldo). Flag personal repos or non-org imports. |

---

## Conformance gate expectations

Security rules that can be checked deterministically **SHOULD** graduate from prose to conformance checks in `agent-rules` or repo-local CI.

Use this lifecycle:

1. **Specify** the rule in markdown or ADR.
2. **Warn** with a deterministic check while false positives are measured.
3. **Block** once the check is stable and the cost of violation is high.
4. **Suppress** only with local justification and owner-visible audit.

No rule is silently `off`. If a rule is too noisy, it stays `warn` with examples and a cleanup plan.

High-value conformance candidates:

- Secret scanning and credentials-in-logs scanning.
- Unpinned external GitHub Actions.
- Missing auth/rate-limit/input validation on new endpoints.
- Raw health values in logs, metric labels, eval fixtures or plain client storage (staging traces for opted-in testers are allowed by owner ruling; production traces carry no text).
- Contract drift in `@pin4sf/waldo-types` schemas and agent tool outputs.
- High-cardinality metric labels.
- Swallowed exceptions and client-visible internal errors.

---

## Severity & Response

| Severity | Criteria | Action |
|---|---|---|
| **CRITICAL** | RCE · data breach · cross-user data access · credential exposure · full auth bypass · CRITICAL CVE | **Block.** Fix immediately. No opt-out. |
| **HIGH** | Endpoint auth bypass · privilege escalation · user-isolation gap · HIGH CVE | **Block.** Fix before merge. No opt-out. |
| **MEDIUM** | Info disclosure via errors · weak config · CORS issues · missing controls | **Flag** with fix. Can be follow-up if a separate ticket is opened. |
| **LOW** | Best-practice gaps · defence-in-depth | **Note** briefly. |

### Review format (MEDIUM+)

```
🔒 SECURITY REVIEW
Issue: [description]
Severity: CRITICAL | HIGH | MEDIUM
Location: [file:line]
Risk: [what an attacker gains — Waldo-specific impact]
Fix: [concrete fix — implement immediately for CRITICAL/HIGH]
```

### Quick format (LOW)

```
⚡ Security note: [risk] → [fix]
```

---

## Handling existing violations

- **In your diff:** fix or flag with the 🔒 format above.
- **Outside your diff:** note briefly. **MUST NOT** refactor without explicit approval — opens a follow-up ticket instead.
- **MUST NEVER** use existing violations to justify new ones.

---

## User-data security (Waldo-specific overlay)

Waldo handles GDPR Art-9 special-category health data. The data plane has stricter rules than typical applications:

- **Health values** (HRV, HR, SpO2, sleep duration, weight, blood pressure, calorie burn, etc.):
  - **MAY** reach the model and the owner's own channels end to end, and stay in conversation context and in memory files or the life model, numbers included (owner rulings, 1 Dec 2026). Synced series are read live from the health plane rather than mirrored.
  - **MUST NEVER** appear in `agent_logs`, application logs, metric labels, Sentry breadcrumbs, R2 archive, or eval fixtures (use synthetic values); production traces carry no text.
  - **MUST NEVER** go to another person unless the owner asks to share that item (a send to anyone else needs the owner's card).
- **Synced health readings** have their system of record in Supabase Postgres with RLS `auth.uid() = user_id` on every row.
- **Storage on the device** (waldo-app) **MUST** use SQLCipher for health values — never `AsyncStorage`, never `MMKV`, never plain SQLite.
- **OAuth tokens** for health providers (WHOOP, Oura, Google, Apple) **MUST** be stored in Supabase Vault — never in env vars, never in code, never logged.
- **The service-role key** is used ONLY by `build-intelligence` and audit-write code paths. **MUST NEVER** leave that boundary.

These overlay the universal checklist; they don't replace it.

---

## New API endpoint checklist

Every new endpoint **MUST** have before merging:

- [ ] Authentication (JWT / API key / OAuth / session — service-appropriate)
- [ ] Authorisation (user/role permissions verified; tenant/user scoping if multi-user)
- [ ] Input validation (schema, allowlists, length limits — Zod for TS code)
- [ ] Rate limiting (keyed by user/IP as appropriate; return 429 + `Retry-After`)
- [ ] Error responses that don't leak internals
- [ ] Health values only to the owner they belong to (owner-scoped auth), never to another user

---

## Security review checklist — universal

**Always:**

- [ ] No secrets in code / config / logs / CI output
- [ ] Client errors don't expose internals
- [ ] Existing security patterns reused (no new auth flows without review)

**Data access:**

- [ ] User scoping enforced from auth context
- [ ] Input validated; parameterised queries only
- [ ] Auth + authz enforced; rate limiting on sensitive endpoints

**Infrastructure:**

- [ ] Containers non-root; minimal capabilities; images pinned
- [ ] RBAC least privilege; secrets managed externally (CF Secrets Store, Supabase Vault)
- [ ] TLS enforced; network exposure minimised

**CI/CD:**

- [ ] Actions pinned to SHAs; minimum permissions; no injection patterns

**Frontend:**

- [ ] No unsafe HTML rendering; tokens not in `AsyncStorage` / `MMKV` / plain SQLite
- [ ] Redirects validated against allowlist; CSP headers configured
- [ ] CSRF protection on state-changing requests (if cookie-based auth)

---

## When to escalate

Reach out to the user (`#bu-security-and-it` Slack channel for Atlan-context work; direct ping for Waldo) **before merging** when changes touch:

- Auth/authz flows or user-isolation logic
- Secrets management or new external integrations
- New public-facing endpoints or services
- Anything where you're unsure about security impact

---

## References

- OWASP Top 10 — https://owasp.org/www-project-top-ten/
- OWASP API Security Top 10 — https://owasp.org/www-project-api-security/
- STRIDE Threat Model — https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats
- GitHub Actions Hardening — https://docs.github.com/en/actions/security-for-github-actions/security-hardening-for-github-actions
- Kubernetes Security — https://kubernetes.io/docs/concepts/security/
- SLSA — https://slsa.dev/
- OpenSSF Scorecard — https://securityscorecards.dev/
