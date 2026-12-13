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
 * Default is a dry run: it prints the plan and exits 1 if enforced drift exists,
 * so it can gate CI later. `--apply` is the operator's step.
 *
 * Credentials: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID from the
 * environment. Obtain the token from ChittyConnect / ChittySecrets per the
 * credential-access contract, not from 1Password. Neither value is ever printed;
 * the tool fails closed if either is missing.
 * Dry run needs Access: Apps and Policies Read; --apply also needs Edit.
 *
 * Exit codes: 0 in sync (or apply succeeded), 1 drift found in dry run,
 *             2 refused or failed (bad config, missing env, unresolved match, API error).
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
  for (const [i, item] of (policy.enforced || []).entries()) {
    const where = `enforced[${i}]${item?.id ? ` (${item.id})` : ''}`;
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
  for (const [i, item] of (policy.proposed || []).entries()) {
    const where = `proposed[${i}]${item?.id ? ` (${item.id})` : ''}`;
    seenId(where, item?.id);
    validateMatch(where, item?.match, errors);
    if (item && Object.hasOwn(item, 'settings')) errors.push(`${where}: proposed items carry no settings; they are never applied`);
    for (const f of ['finding', 'proposal', 'rationale']) {
      if (typeof item?.[f] !== 'string' || !item[f]) errors.push(`${where}: ${f} is required`);
    }
    if (!/\bR7\b/.test(item?.rationale || '')) errors.push(`${where}: rationale must cite R7`);
    if (!Array.isArray(item?.observe)) errors.push(`${where}: observe must be an array`);
    for (const [j, rule] of (item?.observe || []).entries()) {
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
    const res = await fetchImpl(`${API_BASE}/accounts/${accountId}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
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
    for (const [key, intended] of Object.entries(item.settings)) {
      // An absent field reads as the API default, which is false for the binding cookie.
      const current = r.app[key] ?? false;
      if (current !== intended) changes.push({ key, current, intended });
    }
    return { item, status: changes.length ? 'drift' : 'in_sync', app: r.app, changes };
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
  return { enforced, proposed, unresolved, drift };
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
    } else lines.push(`${head}: ${unresolvedText(e)}`);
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
    `Summary: ${plan.drift.length} enforced drift, ${plan.unresolved.length} unresolved, ` +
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

/**
 * Writes enforced drift only. Refuses before any write if anything enforced is
 * unresolved. Re-reads each app first, re-checks its match, and changes only the
 * enforceable keys on the re-read object.
 */
export async function applyPlan(client, plan, log = () => {}) {
  if (plan.unresolved.length) {
    throw new Error(`refusing to apply: ${plan.unresolved.map((e) => e.item.id).join(', ')} unresolved`);
  }
  const results = [];
  for (const e of plan.drift) {
    const fresh = (await client.request('GET', `/access/apps/${e.app.id}`)).result;
    if (!matchesApp(e.item.match, fresh)) {
      throw new Error(`refusing to apply [${e.item.id}]: app changed since the plan was read`);
    }
    const body = toUpdateBody(fresh);
    let changed = false;
    for (const key of Object.keys(e.item.settings)) {
      const intended = ENFORCEABLE_SETTINGS[key];
      if ((fresh[key] ?? false) !== intended) {
        body[key] = intended;
        changed = true;
      }
    }
    if (!changed) {
      log(`  [${e.item.id}] already in sync on re-read; no write`);
      results.push({ id: e.item.id, written: false });
      continue;
    }
    const json = await client.request('PUT', `/access/apps/${fresh.id}`, body);
    for (const key of Object.keys(e.item.settings)) {
      if ((json.result?.[key] ?? false) !== ENFORCEABLE_SETTINGS[key]) {
        throw new Error(`[${e.item.id}] update returned ${key}=${JSON.stringify(json.result?.[key])}`);
      }
    }
    log(`  [${e.item.id}] updated`);
    results.push({ id: e.item.id, written: true });
  }
  return results;
}

// ------------------------------------------------------------------- main ----

const USAGE = `Usage: node scripts/access-reconcile.mjs [--apply] [--config <path>]

  (default)  dry run: print plan, exit 1 on enforced drift
  --apply    write enforced drift (enable_binding_cookie only); operator step
  --config   config path (default access/apps.policy.json)

Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (from ChittyConnect / ChittySecrets).`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, out = console.log, err = console.error } = {}) {
  let apply = false;
  let configPath = DEFAULT_CONFIG;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') apply = true;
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
  if (!token || !accountId) {
    err('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set (obtain via ChittyConnect / ChittySecrets). Refusing to run.');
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
    if (!apply) return plan.drift.length ? 1 : 0;
    if (!plan.drift.length) {
      out('\nNothing to apply.');
      return 0;
    }
    out('\nApplying enforced changes:');
    await applyPlan(client, plan, out);
    return 0;
  } catch (e) {
    err(`\n${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}
