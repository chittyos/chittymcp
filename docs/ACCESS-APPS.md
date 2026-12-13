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

`--apply` has not been run against the live Cloudflare API. It has been tested
only against a fake of the API in `test/access-reconcile.test.js`.

Exit codes: `0` in sync or applied, `1` enforced drift or an unknown value in a
dry run (usable as a CI gate), `2` refused or failed (see below, plus invalid
config, missing or malformed credentials, unresolved match, API error).
`CLOUDFLARE_ACCOUNT_ID` must be 32 lowercase hex characters; a whitespace-only
token or account id counts as missing; a token with any character outside
visible ASCII (a space, a line break, a non-ASCII character) is refused without
being printed. In all these cases the tool makes no request. A request that
fails in transport is reported only as method, path and "request failed".

A live app that does not return `enable_binding_cookie` is reported as
`UNKNOWN`, never as in sync. A dry run exits `1`; `--apply` refuses with `2`.

## What `--apply` writes, and when it refuses

The only write is `PUT /accounts/{id}/access/apps/{app_id}`, treated as a full
replace: the tool re-reads the app and sends it back with read-only fields
dropped and only `enable_binding_cookie` changed.

Before the first write, the tool checks every drifted app. If any check fails
for any app, it exits `2`, names the app and the reason, and writes nothing for
any item:

- **App-scoped policies.** A policy item `{id, precedence}` in the body links a
  reusable policy. App-scoped (legacy, `reusable: false`) policies are a
  different variant, and Cloudflare deletes a legacy policy that is removed from
  the application. So every policy attached to the app must be reusable. The
  tool uses the re-read app's `policies` array when each entry carries
  `reusable`, and otherwise reads `GET .../access/apps/{app_id}/policies`. A
  policy that neither marks `reusable: true` is looked up in the account's
  reusable policy list, `GET .../access/policies`, read across every page. If any
  policy is marked `reusable: false`, is in neither source, or the list cannot
  be read in full, the app is refused.
- **Undocumented app types.** The PUT schemas for app types `mcp` and
  `mcp_portal` do not list `enable_binding_cookie`; only `self_hosted` does. How
  those types handle the field is undocumented. `--apply` refuses them unless
  `--allow-undocumented-types` is given. Test that flag on one app first (for
  example a config with a single enforced item) before running it on the rest.
  A dry run still reports these apps, with a note.
- **Changed or unknown on re-read.** The app no longer matches its item, or the
  re-read does not return `enable_binding_cookie`.

An app whose re-read already has every enforced setting at its target value is
left alone and is not subject to the type or policy checks.

Each app is read once more just before its PUT. If any field of the prepared
body other than `enable_binding_cookie` differs from that read, the app is not
written and the run stops. The PUT endpoint takes no precondition (no ETag or
version), so a change made in the moment between that read and the PUT can
still be overwritten.

After each PUT, the tool compares the response with the pre-write read on policy
ids and precedence, `domain`, `self_hosted_domains`, `destinations`,
`session_duration`, `allowed_idps` (in any order), `cors_headers`, `type` and
`name`, and checks
that `enable_binding_cookie` came back `false`. Any difference stops the run with
exit `2` and names the app and the fields (field names only, no values).

On any failure after the first write, the tool prints which items were already
written. If a PUT request itself failed, it also says that item may or may not
have been written; run a dry run to see the live state. "Nothing was written"
is printed only for a refusal before any write; when no write was confirmed but
one is uncertain, it prints "No writes were confirmed" instead.

Tests: `node --test test/access-reconcile.test.js` (also part of `npm test`).
