# Cloudflare Access apps as code

`access/apps.policy.json` declares the intended Cloudflare Access settings for
the ChittyOS MCP surface. `scripts/access-reconcile.mjs` compares it with the
live account and prints a plan. It follows canon rule R7 (proposed in
chittyfoundation/chittycanon#118, `specs/MCP_SURFACE_LAYER_MODEL.md`): Access is
human-only at the edge, machine callers use service bindings via ChittyConnect,
and MCP apps carry no browser-only settings such as the binding cookie.

## Two tiers

| Tier | What it holds | What the tool does |
|------|---------------|--------------------|
| **enforced** | Settings the tool may write. Today only `enable_binding_cookie: false` on Chode, ChittyAgents, imessage and ChittyMCP. | Plans the change; writes it only with `--apply`. |
| **proposed** | Findings that need the operator's decision: open, service-token, IP and non_identity policies on the MCP apps. Each has `options` and `decision: pending`. | Reports whether each finding is still present. Never writes, whatever the decision says. |

The validator only accepts `enable_binding_cookie: false` in the enforced tier.
To act on a proposed item, record the decision in the config (`decision` set to
one of its `options`, plus `decided_by` and `decided_on`) and make the change
through review; a new kind of enforced change also needs the tool extended and
tested first.

## Matching

Each item names an app by exact `name` plus `domain` (compared without scheme,
case or a trailing slash, against `domain`, `self_hosted_domains` and
`destinations`) or plus `type` where the app has no domain (imessage). An
enforced item must match exactly one app. If any enforced item matches none or
more than one, the tool refuses and writes nothing.

## Running it

Applying is the operator's step. Get a Cloudflare API token from
ChittyConnect / ChittySecrets (per the credential-access contract, not
1Password) with Access: Apps and Policies Read, plus Edit for `--apply`.

```bash
export CLOUDFLARE_ACCOUNT_ID=...   # ChittyCorp LLC account
export CLOUDFLARE_API_TOKEN=...    # from ChittyConnect / ChittySecrets

node scripts/access-reconcile.mjs           # dry run: plan + proposed report
node scripts/access-reconcile.mjs --apply   # write enforced drift only
```

Exit codes: `0` in sync or applied, `1` enforced drift in a dry run (usable as a
CI gate), `2` refused or failed (invalid config, missing credentials,
unresolved match, API error).

On `--apply` the tool re-reads each drifted app, checks it still matches, and
sends it back with only `enable_binding_cookie` changed. Read-only fields are
dropped and attached policies are kept by `{id, precedence}` reference.

Tests: `node --test test/access-reconcile.test.js` (also part of `npm test`).
