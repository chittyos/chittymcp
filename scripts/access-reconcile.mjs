#!/usr/bin/env node
/**
 * access-reconcile.mjs — plan/apply for Cloudflare Access application settings.
 *
 * Reads the declarative config in access/apps.policy.json and compares it with
 * the live Access apps of one Cloudflare account.
 *
 *   ENFORCED tier  — the only settings this tool will ever write, and only with
 *                    --apply. Today that is `enable_binding_cookie: false` on the
 *                    listed MCP apps (canon R7: no browser-only settings on MCP).
 *   PROPOSED tier  — report only. Never written, whatever the decision field says.
 *                    Promoting an item means recording the decision in the config
 *                    and adding an enforced entry the tool knows how to apply,
 *                    through review.
 *
 * Default is a dry run: it prints the plan and exits 1 if enforced drift exists
 * or a setting's live value is unknown (field absent), so it can gate CI later.
 * `--apply` is the operator's step. It has not been run against the live API.
 *
 * The only write is PUT /accounts/{id}/access/apps/{app_id}, which is treated as
 * a full replace. Before the first write the tool refuses (writes nothing for any
 * item) when any drifted app has an attached policy that is not reusable, or
 * whose reusability cannot be determined (from the app, its policies endpoint
 * or the account's reusable policy list): an app-scoped policy dropped from the
 * body of a full replace is deleted. It also refuses app types `mcp` and
 * `mcp_portal` unless --allow-undocumented-types is given: their PUT schemas do
 * not list enable_binding_cookie. After each PUT it compares the response with
 * the pre-write read on the fields in PRESERVED_FIELDS. Each app is re-read just
 * before its PUT; the endpoint has no precondition, so a GET-to-PUT race remains.
 *
 * Credentials: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID from the
 * environment. Obtain the token from ChittyConnect / ChittySecrets per the
 * credential-access contract, not from 1Password. Neither value is ever printed;
 * the tool fails closed if either is missing.
 * Dry run needs Access: Apps and Policies Read; --apply also needs Edit.
 *
 * Exit codes: 0 in sync (or apply succeeded), 1 drift or unknown found in dry run,
 *             2 refused or failed (bad config, missing or malformed env, unresolved
 *             match, non-reusable policy, undocumented type without the flag,
 *             unknown value on --apply, post-write mismatch, API error).
 *
 * Node stdlib + global fetch only. No dependencies.
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG = resolve(__dirname, '../access/apps.policy.json');
const API_BASE = 'https://api.cloudflare.com/client/v4';
const PER_PAGE = 100;
const MAX_PAGES = 50;

/** The only setting, and the only value, the enforced tier may carry. */
export const ENFORCEABLE_SETTINGS = Object.freeze({ enable_binding_cookie: false });

/** Fields the Access API returns but does not accept on update. */
const READ_ONLY_FIELDS = ['id', 'uid', 'aud', 'created_at', 'updated_at'];

/** App types whose PUT schema does not list enable_binding_cookie (only self_hosted does). */
export const UNDOCUMENTED_TYPES = Object.freeze(['mcp', 'mcp_portal']);

/** Fields a PUT must leave unchanged; compared between the pre-write read and the response. */
export const PRESERVED_FIELDS = Object.freeze([
  'policies',
  'domain',
  'self_hosted_domains',
  'destinations',
  'session_duration',
  'allowed_idps',
  'cors_headers',
  'type',
  'name',
]);

const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/;
/** Visible ASCII only: anything else is not a valid bearer header value. */
const TOKEN_RE = /^[\x21-\x7E]+$/;

const MATCH_KEYS = ['name', 'domain', 'type'];
const OBSERVE_KEYS = ['policy', 'include', 'decision'];

// ---------------------------------------------------------------- config ----

export function loadPolicy(path = DEFAULT_CONFIG) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function validateMatch(where, match, errors) {
  if (!match || typeof match !== 'object') {
    errors.push(`${where}: match is required`);
    return;
  }
  for (const k of Object.keys(match)) {
    if (!MATCH_KEYS.includes(k)) errors.push(`${where}: unknown match key "${k}"`);
    else if (typeof match[k] !== 'string' || !match[k]) errors.push(`${where}: match.${k} must be a non-empty string`);
  }
  if (!match.name) errors.push(`${where}: match.name is required`);
  if (!match.domain && !match.type) errors.push(`${where}: match needs domain or type besides name`);
}

/** Returns a list of problems; empty means valid. */
export function validatePolicy(policy) {
  const errors = [];
  if (!policy || typeof policy !== 'object') return ['config must be a JSON object'];
  if (policy.version !== 1) errors.push('version must be 1');
  const ids = new Set();
  const seenId = (where, id) => {
    if (typeof id !== 'string' || !id) errors.push(`${where}: id is required`);
    else if (ids.has(id)) errors.push(`${where}: duplicate id "${id}"`);
    else ids.add(id);
  };

  if (!Array.isArray(policy.enforced)) errors.push('enforced must be an array');
  for (const [i, item] of (Array.isArray(policy.enforced) ? policy.enforced : []).entries()) {
    const where = `enforced[${i}]${typeof item?.id === 'string' && item.id ? ` (${item.id})` : ''}`;
    seenId(where, item?.id);
    validateMatch(where, item?.match, errors);
    const settings = item?.settings;
    if (!settings || typeof settings !== 'object' || !Object.keys(settings).length) {
      errors.push(`${where}: settings is required`);
    } else {
      for (const [k, v] of Object.entries(settings)) {
        if (!Object.hasOwn(ENFORCEABLE_SETTINGS, k)) errors.push(`${where}: setting "${k}" is not enforceable by this tool`);
        else if (v !== ENFORCEABLE_SETTINGS[k]) errors.push(`${where}: ${k} may only be enforced as ${JSON.stringify(ENFORCEABLE_SETTINGS[k])}`);
      }
    }
    if (typeof item?.rationale !== 'string' || !item.rationale) errors.push(`${where}: rationale is required`);
  }

  if (!Array.isArray(policy.proposed)) errors.push('proposed must be an array');
  for (const [i, item] of (Array.isArray(policy.proposed) ? policy.proposed : []).entries()) {
    const where = `proposed[${i}]${typeof item?.id === 'string' && item.id ? ` (${item.id})` : ''}`;
    seenId(where, item?.id);
    validateMatch(where, item?.match, errors);
    if (item && Object.hasOwn(item, 'settings')) errors.push(`${where}: proposed items carry no settings; they are never applied`);
    for (const f of ['finding', 'proposal', 'rationale']) {
      if (typeof item?.[f] !== 'string' || !item[f]) errors.push(`${where}: ${f} is required`);
    }
    if (!/\bR7\b/.test(item?.rationale || '')) errors.push(`${where}: rationale must cite R7`);
    if (!Array.isArray(item?.observe)) errors.push(`${where}: observe must be an array`);
    for (const [j, rule] of (Array.isArray(item?.observe) ? item.observe : []).entries()) {
      for (const k of Object.keys(rule || {})) {
        if (!OBSERVE_KEYS.includes(k)) errors.push(`${where}: observe[${j}] unknown key "${k}"`);
      }
      if (typeof rule?.policy !== 'string' || !rule.policy) errors.push(`${where}: observe[${j}].policy is required`);
    }
    const options = item?.options;
    if (!Array.isArray(options) || options.length < 2) errors.push(`${where}: options must list at least two choices`);
    const decision = item?.decision;
    if (decision === 'pending') {
      if (item.decided_by || item.decided_on) errors.push(`${where}: decided_by/decided_on must be absent while decision is pending`);
    } else if (!Array.isArray(options) || !options.includes(decision)) {
      errors.push(`${where}: decision must be "pending" or one of options`);
    } else {
      if (typeof item.decided_by !== 'string' || !item.decided_by) errors.push(`${where}: decided_by is required once decided`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(item.decided_on || '')) errors.push(`${where}: decided_on (YYYY-MM-DD) is required once decided`);
    }
  }
  return errors;
}

// -------------------------------------------------------------- matching ----

export function normalizeDomain(d) {
  return String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

/** Every hostname/path an app answers on, normalized. */
export function appDomains(app) {
  const out = [];
  if (app.domain) out.push(app.domain);
  for (const d of app.self_hosted_domains || []) out.push(d);
  for (const dest of app.destinations || []) if (dest?.uri) out.push(dest.uri);
  return [...new Set(out.map(normalizeDomain))];
}

export function matchesApp(match, app) {
  if (!app || app.name !== match.name) return false;
  if (match.type && app.type !== match.type) return false;
  if (match.domain && !appDomains(app).includes(normalizeDomain(match.domain))) return false;
  return true;
}

/** Exactly one app must match, or the item is unresolved. */
export function resolveMatch(match, apps) {
  const hits = apps.filter((a) => matchesApp(match, a));
  if (hits.length === 1) return { status: 'ok', app: hits[0] };
  if (hits.length === 0) return { status: 'missing' };
  return { status: 'ambiguous', count: hits.length };
}

export function describeMatch(match) {
  return MATCH_KEYS.filter((k) => match[k]).map((k) => `${k}=${JSON.stringify(match[k])}`).join(' ');
}

// ----------------------------------------------------------------- client ----

export function createClient({ token, accountId, fetchImpl = globalThis.fetch }) {
  async function request(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${API_BASE}/accounts/${accountId}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      // A transport error message can carry request headers, the token included.
      throw new Error(`${method} ${path.split('?')[0]} request failed`);
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok || !json || json.success === false) {
      const msgs = (json?.errors || []).map((e) => `${e.code}: ${e.message}`).join('; ');
      // The path never carries the account id or the token.
      throw new Error(`${method} ${path.split('?')[0]} failed (HTTP ${res.status})${msgs ? `: ${msgs}` : ''}`);
    }
    return json;
  }
  return { request };
}

export async function listApps(client) {
  const apps = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const json = await client.request('GET', `/access/apps?page=${page}&per_page=${PER_PAGE}`);
    const batch = Array.isArray(json.result) ? json.result : [];
    apps.push(...batch);
    const totalPages = json.result_info?.total_pages;
    if (batch.length === 0) break;
    if (typeof totalPages === 'number' ? page >= totalPages : batch.length < PER_PAGE) break;
    if (page === MAX_PAGES) throw new Error(`more than ${MAX_PAGES} pages of Access apps; refusing to guess`);
  }
  return apps;
}

async function policiesOf(client, app) {
  if (Array.isArray(app.policies)) return app.policies;
  const json = await client.request('GET', `/access/apps/${app.id}/policies?per_page=1000`);
  return Array.isArray(json.result) ? json.result : [];
}

// ------------------------------------------------------------------- plan ----

export function observeRule(rule, policies) {
  return policies.some(
    (p) =>
      p?.name === rule.policy &&
      (!rule.decision || p.decision === rule.decision) &&
      (!rule.include || (p.include || []).some((r) => r && Object.hasOwn(r, rule.include))),
  );
}

/**
 * Pure: config + live apps (+ policies for proposed apps) -> plan.
 * `policiesById` maps app id -> policy array for the proposed tier.
 */
export function buildPlan(policy, apps, policiesById = {}) {
  const enforced = policy.enforced.map((item) => {
    const r = resolveMatch(item.match, apps);
    if (r.status !== 'ok') return { item, status: r.status, count: r.count };
    const changes = [];
    const unknown = [];
    for (const [key, intended] of Object.entries(item.settings)) {
      // An absent field is unknown, never assumed to be the default.
      if (!Object.hasOwn(r.app, key) || r.app[key] === undefined || r.app[key] === null) {
        unknown.push(key);
        continue;
      }
      if (r.app[key] !== intended) changes.push({ key, current: r.app[key], intended });
    }
    const status = unknown.length ? 'unknown' : changes.length ? 'drift' : 'in_sync';
    return { item, status, app: r.app, changes, unknown };
  });

  const proposed = policy.proposed.map((item) => {
    const r = resolveMatch(item.match, apps);
    if (r.status !== 'ok') return { item, status: r.status, count: r.count };
    const policies = policiesById[r.app.id] || [];
    const observations = item.observe.map((rule) => ({ rule, present: observeRule(rule, policies) }));
    return { item, status: 'found', app: r.app, policyNames: policies.map((p) => p?.name), observations };
  });

  const unresolved = enforced.filter((e) => e.status === 'missing' || e.status === 'ambiguous');
  const drift = enforced.filter((e) => e.status === 'drift');
  const unknown = enforced.filter((e) => e.status === 'unknown');
  return { enforced, proposed, unresolved, drift, unknown };
}

function unresolvedText(e) {
  return e.status === 'ambiguous' ? `AMBIGUOUS (${e.count} apps match)` : 'MISSING (no app matches)';
}

export function formatPlan(plan, { apply = false } = {}) {
  const lines = [];
  lines.push(`Access reconcile — ${apply ? 'APPLY' : 'dry run (no writes)'}`);
  lines.push('');
  lines.push('ENFORCED (written only with --apply):');
  for (const e of plan.enforced) {
    const head = `  [${e.item.id}] ${describeMatch(e.item.match)}`;
    if (e.status === 'in_sync') lines.push(`${head}: in sync`);
    else if (e.status === 'drift') {
      lines.push(`${head}: DRIFT`);
      for (const c of e.changes) lines.push(`      ${c.key}: ${JSON.stringify(c.current)} -> ${JSON.stringify(c.intended)}`);
    } else if (e.status === 'unknown') {
      lines.push(`${head}: UNKNOWN`);
      for (const k of e.unknown) lines.push(`      ${k}: not returned by the API (live value unknown)`);
    } else lines.push(`${head}: ${unresolvedText(e)}`);
    if ((e.status === 'drift' || e.status === 'unknown') && UNDOCUMENTED_TYPES.includes(e.app.type)) {
      lines.push(`      note: type "${e.app.type}" PUT schema does not list enable_binding_cookie; --apply needs --allow-undocumented-types`);
    }
  }
  lines.push('');
  lines.push('PROPOSED (report only; never applied):');
  for (const p of plan.proposed) {
    lines.push(`  [${p.item.id}] ${describeMatch(p.item.match)} — decision: ${p.item.decision}`);
    if (p.status !== 'found') {
      lines.push(`      app ${unresolvedText(p)}`);
    } else {
      for (const o of p.observations) {
        const what = [`policy ${JSON.stringify(o.rule.policy)}`];
        if (o.rule.include) what.push(`include ${o.rule.include}`);
        if (o.rule.decision) what.push(`decision ${o.rule.decision}`);
        lines.push(`      ${what.join(', ')}: ${o.present ? 'still present' : 'not found'}`);
      }
    }
    lines.push(`      proposal: ${p.item.proposal}`);
    lines.push(`      options: ${p.item.options.join(' | ')}`);
  }
  lines.push('');
  lines.push(
    `Summary: ${plan.drift.length} enforced drift, ${plan.unknown.length} unknown, ${plan.unresolved.length} unresolved, ` +
      `${plan.proposed.filter((p) => p.item.decision === 'pending').length} proposed pending decision.`,
  );
  return lines.join('\n');
}

// ------------------------------------------------------------------ apply ----

/** The re-read app as an update body, with only read-only fields dropped. */
export function toUpdateBody(app) {
  const body = structuredClone(app);
  for (const f of READ_ONLY_FIELDS) delete body[f];
  if (Array.isArray(body.policies)) {
    // Keep the attached policies by reference, in their current order.
    body.policies = body.policies.map((p) =>
      typeof p === 'string' ? p : { id: p.id, ...(p.precedence !== undefined && { precedence: p.precedence }) },
    );
  }
  return body;
}

/** An apply failure. `written` lists item ids whose PUT returned success. */
export class ApplyError extends Error {
  constructor(message, written = [], uncertain = null) {
    super(message);
    this.name = 'ApplyError';
    this.written = written;
    this.uncertain = uncertain;
  }
}

function policyId(p) {
  return typeof p === 'string' ? p : p?.id;
}

/**
 * Ids of the account's reusable policies, from GET /access/policies across every
 * page. Throws when the list cannot be read in full.
 */
export async function listReusablePolicyIds(client) {
  const ids = new Set();
  // Ids the account list explicitly marks reusable: false. Kept so a conflicting
  // reusable: true elsewhere cannot outvote them (fail closed).
  ids.notReusable = new Set();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const json = await client.request('GET', `/access/policies?page=${page}&per_page=${PER_PAGE}`);
    if (!Array.isArray(json.result)) throw new Error('GET /access/policies returned no list');
    for (const p of json.result) {
      if (typeof p?.id !== 'string' || !p.id) continue;
      if (p.reusable === false) ids.notReusable.add(p.id);
      else ids.add(p.id);
    }
    const totalPages = json.result_info?.total_pages;
    if (typeof totalPages === 'number') {
      if (page >= totalPages) return ids;
      if (json.result.length === 0) throw new Error(`GET /access/policies page ${page} of ${totalPages} was empty`);
    } else if (json.result.length < PER_PAGE) return ids;
  }
  throw new Error(`more than ${MAX_PAGES} pages of Access policies; refusing to guess`);
}

/**
 * Checks that every policy attached to `app` is reusable. Uses the app's own
 * `policies` array when every entry carries a boolean `reusable`; otherwise
 * reads GET /access/apps/{id}/policies, and for any policy still not marked
 * `reusable: true` by either, the account's reusable policy list (read through
 * `accountReusableIds`). A policy marked `reusable: false` anywhere is refused.
 * Returns a reason string when the app must be refused, or null when every
 * attached policy is established as reusable.
 */
export async function nonReusableReason(client, app, accountReusableIds = () => listReusablePolicyIds(client)) {
  const attached = Array.isArray(app.policies) ? app.policies : null;
  if (attached && attached.every((p) => p && typeof p === 'object' && typeof p.reusable === 'boolean')) {
    const bad = attached.filter((p) => p.reusable !== true).map(policyId);
    return bad.length ? `attached policy not reusable (app-scoped): ${bad.join(', ')}` : null;
  }
  const json = await client.request('GET', `/access/apps/${app.id}/policies?per_page=1000`);
  const listed = Array.isArray(json.result) ? json.result : null;
  if (!listed || (typeof json.result_info?.total_pages === 'number' && json.result_info.total_pages > 1)) {
    return 'reusability of attached policies could not be determined';
  }
  const seen = new Map();
  let missingId = false;
  for (const p of [...(attached || []), ...listed]) {
    const id = policyId(p);
    if (typeof id !== 'string' || !id) {
      missingId = true;
      continue;
    }
    if (!seen.has(id)) seen.set(id, new Set());
    if (p && typeof p === 'object' && typeof p.reusable === 'boolean') seen.get(id).add(p.reusable);
  }
  const bad = [...seen].filter(([, flags]) => flags.has(false)).map(([id]) => id);
  if (bad.length) return `attached policy not reusable (app-scoped): ${bad.join(', ')}`;
  let undetermined = [...seen].filter(([, flags]) => !flags.has(true)).map(([id]) => id);
  if (undetermined.length) {
    let known;
    try {
      known = await accountReusableIds();
    } catch (e) {
      return `reusability of attached policies could not be determined (account policy list unreadable: ${e.message}): ${undetermined.join(', ')}`;
    }
    const notReusable = known.notReusable instanceof Set ? known.notReusable : new Set();
    const conflicting = [...seen.keys()].filter((id) => notReusable.has(id));
    if (conflicting.length) return `attached policy not reusable (app-scoped): ${conflicting.join(', ')}`;
    undetermined = undetermined.filter((id) => !known.has(id));
  }
  if (missingId) undetermined.push('(no id)');
  if (undetermined.length) return `reusability of attached policies could not be determined: ${undetermined.join(', ')}`;
  return null;
}

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

function policyRefs(policies) {
  if (!Array.isArray(policies)) return policies;
  return policies
    .map((p) => ({ id: policyId(p), precedence: typeof p === 'object' ? p?.precedence : undefined }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function comparable(field, v) {
  if (field === 'policies') return policyRefs(v);
  // Identity provider order carries no meaning; membership does.
  if (field === 'allowed_idps' && Array.isArray(v)) return v.map(canonical).sort();
  return v;
}

/** Field names (never values) that differ between the pre-write read and the PUT response. */
export function changedFields(before, after) {
  return PRESERVED_FIELDS.filter((f) => canonical(comparable(f, before?.[f])) !== canonical(comparable(f, after?.[f])));
}

/** Update-body field names (never values) that differ, ignoring `ignore`. */
function bodyDiff(a, b, ignore) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => !ignore.includes(k) && canonical(a[k]) !== canonical(b[k])).sort();
}

/**
 * Writes enforced drift only. Refuses before any write if anything enforced is
 * unresolved or unknown. Then, for every drifted item and before the first
 * write, re-reads the app and re-checks its match; an app already at every
 * target value is left alone, and any other has its type and the reusability
 * of its attached policies checked. Any refusal stops the run with nothing
 * written. Only then writes, changing only the enforceable keys on the re-read
 * object: each app is read once more just before its PUT and refused (stopping
 * the run) if anything else in the body changed. The endpoint takes no
 * precondition, so a change between that read and the PUT can still be
 * overwritten. Each PUT response is compared with the re-read on PRESERVED_FIELDS.
 */
export async function applyPlan(client, plan, log = () => {}, { allowUndocumentedTypes = false } = {}) {
  if (plan.unresolved.length) {
    throw new ApplyError(`refusing to apply: ${plan.unresolved.map((e) => e.item.id).join(', ')} unresolved`);
  }
  if (plan.unknown?.length) {
    throw new ApplyError(
      `refusing to apply: live value unknown for ${plan.unknown.map((e) => `[${e.item.id}] app ${JSON.stringify(e.app.name)}`).join(', ')}`,
    );
  }

  // Preflight: every check for every drifted item, before the first write.
  const prepared = [];
  const refusals = [];
  let reusableIds = null;
  const accountReusableIds = () => (reusableIds ??= listReusablePolicyIds(client));
  for (const e of plan.drift) {
    const label = `[${e.item.id}] app ${JSON.stringify(e.app.name)}`;
    const fresh = (await client.request('GET', `/access/apps/${e.app.id}`)).result;
    if (!fresh || !matchesApp(e.item.match, fresh)) {
      refusals.push(`${label}: app changed since the plan was read`);
      continue;
    }
    const keys = Object.keys(e.item.settings);
    const unknown = keys.filter((k) => fresh[k] === undefined || fresh[k] === null);
    if (unknown.length) {
      refusals.push(`${label}: live value unknown on re-read for ${unknown.join(', ')}`);
      continue;
    }
    if (keys.every((k) => fresh[k] === ENFORCEABLE_SETTINGS[k])) {
      // Already in sync: no PUT, so neither the type nor the policy check applies.
      prepared.push({ e, label, fresh, keys, changed: false });
      continue;
    }
    if (UNDOCUMENTED_TYPES.includes(fresh.type) && !allowUndocumentedTypes) {
      refusals.push(`${label}: type "${fresh.type}" PUT schema does not list enable_binding_cookie; pass --allow-undocumented-types to write it`);
      continue;
    }
    const reason = await nonReusableReason(client, fresh, accountReusableIds);
    if (reason) {
      refusals.push(`${label}: ${reason}; a full-replace PUT could delete it`);
      continue;
    }
    const body = toUpdateBody(fresh);
    for (const key of keys) body[key] = ENFORCEABLE_SETTINGS[key];
    prepared.push({ e, label, fresh, keys, body, changed: true });
  }
  if (refusals.length) {
    throw new ApplyError(`refusing to apply; nothing written:\n  ${refusals.join('\n  ')}`);
  }

  const results = [];
  const written = [];
  let inFlight = null;
  try {
    for (const { e, label, fresh, keys, body, changed } of prepared) {
      if (!changed) {
        log(`  [${e.item.id}] already in sync on re-read; no write`);
        results.push({ id: e.item.id, written: false });
        continue;
      }
      const current = (await client.request('GET', `/access/apps/${fresh.id}`)).result;
      const moved = current && typeof current === 'object' ? bodyDiff(body, toUpdateBody(current), keys) : ['(app not returned)'];
      if (moved.length) {
        throw new ApplyError(`${label}: app changed between the pre-write read and the write on: ${moved.join(', ')}; not written`, written);
      }
      inFlight = e.item.id;
      const json = await client.request('PUT', `/access/apps/${fresh.id}`, body);
      inFlight = null;
      written.push(e.item.id);
      const result = json.result;
      const wrong = Object.keys(e.item.settings).filter((k) => result?.[k] !== ENFORCEABLE_SETTINGS[k]);
      const differs = changedFields(fresh, result);
      if (wrong.length || differs.length) {
        const parts = [];
        if (wrong.length) parts.push(`not set as intended: ${wrong.join(', ')}`);
        if (differs.length) parts.push(`differs from the pre-write read on: ${differs.join(', ')}`);
        throw new ApplyError(`${label}: PUT response ${parts.join('; ')}`, written);
      }
      log(`  [${e.item.id}] updated`);
      results.push({ id: e.item.id, written: true });
    }
  } catch (err) {
    if (err instanceof ApplyError) throw err;
    throw new ApplyError(err.message, written, inFlight);
  }
  return results;
}

// ------------------------------------------------------------------- main ----

const USAGE = `Usage: node scripts/access-reconcile.mjs [--apply [--allow-undocumented-types]] [--config <path>]

  (default)  dry run: print plan, exit 1 on enforced drift or unknown value
  --apply    write enforced drift (enable_binding_cookie only); operator step.
             Each app is re-read just before its PUT, but the endpoint takes no
             precondition: a change made between that read and the PUT is lost.
  --allow-undocumented-types
             with --apply, also write apps of type mcp / mcp_portal, whose PUT
             schema does not list enable_binding_cookie. Test on one app first.
  --config   config path (default access/apps.policy.json)

Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (from ChittyConnect / ChittySecrets).`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, out = console.log, err = console.error } = {}) {
  let apply = false;
  let allowUndocumentedTypes = false;
  let configPath = DEFAULT_CONFIG;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') apply = true;
    else if (a === '--allow-undocumented-types') allowUndocumentedTypes = true;
    else if (a === '--config') configPath = argv[++i];
    else if (a === '--help' || a === '-h') {
      out(USAGE);
      return 0;
    } else {
      err(`unknown argument: ${a}\n${USAGE}`);
      return 2;
    }
  }
  if (!configPath) {
    err('--config needs a path');
    return 2;
  }

  let policy;
  try {
    policy = loadPolicy(configPath);
  } catch (e) {
    err(`cannot read config: ${e.message}`);
    return 2;
  }
  const problems = validatePolicy(policy);
  if (problems.length) {
    err(`config invalid:\n  ${problems.join('\n  ')}`);
    return 2;
  }

  const token = env.CLOUDFLARE_API_TOKEN;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  if (typeof token !== 'string' || !token.trim() || typeof accountId !== 'string' || !accountId.trim()) {
    err('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set (obtain via ChittyConnect / ChittySecrets). Refusing to run.');
    return 2;
  }
  if (!TOKEN_RE.test(token)) {
    err('CLOUDFLARE_API_TOKEN contains characters not allowed in an HTTP header (only visible ASCII, no spaces or line breaks). Refusing to run.');
    return 2;
  }
  if (!ACCOUNT_ID_RE.test(accountId)) {
    err('CLOUDFLARE_ACCOUNT_ID must be 32 lowercase hex characters. Refusing to run.');
    return 2;
  }
  if (typeof fetchImpl !== 'function') {
    err('global fetch is unavailable; Node 18+ is required');
    return 2;
  }

  const client = createClient({ token, accountId, fetchImpl });
  try {
    const apps = await listApps(client);
    const policiesById = {};
    for (const item of policy.proposed) {
      const r = resolveMatch(item.match, apps);
      if (r.status === 'ok' && !policiesById[r.app.id]) policiesById[r.app.id] = await policiesOf(client, r.app);
    }
    const plan = buildPlan(policy, apps, policiesById);
    out(formatPlan(plan, { apply }));

    if (plan.unresolved.length) {
      err('\nRefusing: enforced items must each match exactly one app. Fix the config or the dashboard first.');
      return 2;
    }
    if (!apply) return plan.drift.length || plan.unknown.length ? 1 : 0;
    if (!plan.drift.length && !plan.unknown.length) {
      out('\nNothing to apply.');
      return 0;
    }
    out('\nApplying enforced changes:');
    await applyPlan(client, plan, out, { allowUndocumentedTypes });
    return 0;
  } catch (e) {
    err(`\n${e.message}`);
    if (e instanceof ApplyError) {
      if (e.written.length) err(`Written before the failure: ${e.written.join(', ')}`);
      else err(e.uncertain ? 'No writes were confirmed.' : 'Nothing was written.');
      if (e.uncertain) err(`[${e.uncertain}] may or may not have been written; run a dry run to see live state.`);
    }
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}
