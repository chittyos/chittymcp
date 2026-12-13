import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  loadPolicy,
  validatePolicy,
  resolveMatch,
  buildPlan,
  applyPlan,
  createClient,
  listApps,
  main,
} from '../scripts/access-reconcile.mjs';

const TOKEN = 'test-token-not-a-secret';
const ACCOUNT = 'a'.repeat(32);
const ENV = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT };

/** Live state shaped like the 2026-12-13 snapshot. */
function liveApps() {
  const owner = { id: 'pol-owner', name: 'Human · Owner', decision: 'allow', include: [{ email: { email: 'x' } }], precedence: 1, reusable: true };
  return [
    { id: 'app-chode', name: 'Chode', type: 'mcp_portal', domain: 'chode.chitty.cc', enable_binding_cookie: true, session_duration: '24h', policies: [owner] },
    { id: 'app-agents', name: 'ChittyAgents', type: 'self_hosted', domain: 'agent.chitty.cc/mcp', self_hosted_domains: ['agent.chitty.cc/mcp'], enable_binding_cookie: true, policies: [owner] },
    { id: 'app-imsg', name: 'imessage', type: 'mcp', enable_binding_cookie: true, policies: [owner], created_at: '2026-01-01', aud: 'aud-1' },
    { id: 'app-mcp', name: 'ChittyMCP', type: 'mcp_portal', domain: 'mcp.chitty.cc', enable_binding_cookie: false, policies: [owner] },
    { id: 'app-amarket', name: 'ChittyAgent Market', type: 'mcp', policies: [{ id: 'p-every', name: 'Everyone', decision: 'allow', include: [{ everyone: {} }] }] },
    {
      id: 'app-market',
      name: 'ChittyMarket',
      type: 'mcp',
      policies: [
        { id: 'p1', name: 'Allow ChittyCorp', decision: 'allow', include: [{ any_valid_service_token: {} }] },
        { id: 'p2', name: 'Allow Existing', decision: 'allow', include: [{ any_valid_service_token: {} }] },
        { id: 'p3', name: 'Access', decision: 'allow', include: [] },
      ],
    },
    {
      id: 'app-ident',
      name: 'ChittyIdentity Agents',
      type: 'mcp_portal',
      domain: 'mcp.ch1tty.com',
      policies: [
        { id: 'p4', name: 'Allow VM IP', decision: 'allow', include: [{ ip: { ip: '192.0.2.1/32' } }] },
        { id: 'p5', name: 'ServiceToken', decision: 'non_identity', include: [{ any_valid_service_token: {} }] },
      ],
    },
    { id: 'app-vm', name: 'ChittyOS MCP VM', type: 'mcp_portal', domain: 'vm.ch1tty.com', policies: [{ id: 'p6', name: 'Allow VM IP', decision: 'allow', include: [] }, owner] },
    {
      id: 'app-secrets',
      name: 'ChittyConnect Secrets Portal',
      type: 'self_hosted',
      domain: 'connect.chitty.cc/secrets-portal',
      policies: [{ id: 'p7', name: 'Service token: ChittyOS MCP Admin Portal (secrets-portal write)', decision: 'non_identity', include: [] }],
    },
  ];
}

/**
 * A minimal fake of the Access apps API that records every call. PUT replaces
 * the stored app with the body (plus id), as the real endpoint is treated.
 * Options: perPage; appPolicies (app id -> GET .../policies result, default the
 * app's own policies); onPut(id, stored) to alter the stored/returned app;
 * failPut (set of app ids whose PUT returns 500); failList (list returns 403);
 * accountPolicies (GET /access/policies result, default empty);
 * failAccountPolicies (that list returns 403); beforeGet(id, n, stored) runs
 * before the nth GET of one app; storeThenFailPut (set of app ids whose PUT
 * stores the update, then returns 500).
 */
function fakeCloudflare(
  apps = liveApps(),
  { perPage, appPolicies = {}, onPut, failPut = new Set(), failList = false, accountPolicies = [], failAccountPolicies = false, beforeGet, storeThenFailPut = new Set() } = {},
) {
  const store = new Map(apps.map((a) => [a.id, structuredClone(a)]));
  const calls = [];
  const gets = new Map();
  const ok = (result, extra = {}) => ({ ok: true, status: 200, json: async () => ({ success: true, errors: [], result, ...extra }) });
  const fail = (status, message) => ({ ok: false, status, json: async () => ({ success: false, errors: [{ code: status, message }] }) });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const u = new URL(url);
    calls.push({ method, path: u.pathname, search: u.search, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    if (u.pathname === `/client/v4/accounts/${ACCOUNT}/access/policies` && method === 'GET') {
      if (failAccountPolicies) return fail(403, 'Authentication error');
      const page = Number(u.searchParams.get('page'));
      const size = perPage || Number(u.searchParams.get('per_page'));
      const total_pages = Math.max(1, Math.ceil(accountPolicies.length / size));
      return ok(structuredClone(accountPolicies.slice((page - 1) * size, page * size)), { result_info: { page, per_page: size, total_pages } });
    }
    const prefix = `/client/v4/accounts/${ACCOUNT}/access/apps`;
    assert.ok(u.pathname.startsWith(prefix), `unexpected path ${u.pathname}`);
    const rest = u.pathname.slice(prefix.length);
    if (method === 'GET' && rest === '') {
      if (failList) return fail(403, 'Authentication error');
      const page = Number(u.searchParams.get('page'));
      const size = perPage || Number(u.searchParams.get('per_page'));
      const all = [...store.values()];
      const total_pages = Math.max(1, Math.ceil(all.length / size));
      return ok(all.slice((page - 1) * size, page * size), { result_info: { page, per_page: size, total_pages, total_count: all.length } });
    }
    const polMatch = rest.match(/^\/([^/]+)\/policies$/);
    if (method === 'GET' && polMatch && store.has(polMatch[1])) {
      const pid = polMatch[1];
      return ok(structuredClone(appPolicies[pid] ?? store.get(pid).policies ?? []), { result_info: { page: 1, total_pages: 1 } });
    }
    const id = rest.replace(/^\//, '');
    if (method === 'GET' && store.has(id)) {
      const n = (gets.get(id) || 0) + 1;
      gets.set(id, n);
      if (beforeGet) beforeGet(id, n, store.get(id));
      return ok(structuredClone(store.get(id)));
    }
    if (method === 'PUT' && store.has(id)) {
      if (failPut.has(id)) return fail(500, 'internal error');
      const next = { ...JSON.parse(init.body), id };
      if (onPut) onPut(id, next);
      store.set(id, next);
      if (storeThenFailPut.has(id)) return fail(500, 'internal error');
      return ok(structuredClone(next));
    }
    return { ok: false, status: 404, json: async () => ({ success: false, errors: [{ code: 404, message: 'not found' }] }) };
  };
  return { fetchImpl, calls, store, writes: () => calls.filter((c) => c.method !== 'GET') };
}

function capture() {
  const lines = [];
  return { lines, log: (s) => lines.push(String(s)), text: () => lines.join('\n') };
}

describe('config', () => {
  it('the committed access/apps.policy.json is valid', () => {
    assert.deepEqual(validatePolicy(loadPolicy()), []);
  });

  it('every proposed item is pending and cites R7', () => {
    for (const p of loadPolicy().proposed) {
      assert.equal(p.decision, 'pending', p.id);
      assert.match(p.rationale, /\bR7\b/);
    }
  });

  it('rejects an enforced setting the tool cannot apply', () => {
    const policy = loadPolicy();
    policy.enforced[0].settings = { enable_binding_cookie: false, session_duration: '1h' };
    assert.ok(validatePolicy(policy).some((e) => /not enforceable/.test(e)));
    policy.enforced[0].settings = { enable_binding_cookie: true };
    assert.ok(validatePolicy(policy).some((e) => /may only be enforced as false/.test(e)));
  });

  it('rejects a decided proposal without who and when, and a decision outside the options', () => {
    const policy = loadPolicy();
    policy.proposed[0].decision = policy.proposed[0].options[0];
    assert.ok(validatePolicy(policy).some((e) => /decided_by is required/.test(e)));
    policy.proposed[0].decided_by = 'operator';
    policy.proposed[0].decided_on = '2026-12-14';
    assert.deepEqual(validatePolicy(policy), []);
    policy.proposed[0].decision = 'something-else';
    assert.ok(validatePolicy(policy).some((e) => /one of options/.test(e)));
  });

  it('reports non-array enforced, proposed and observe values as errors instead of throwing', () => {
    for (const key of ['enforced', 'proposed']) {
      const policy = loadPolicy();
      policy[key] = {};
      let errors;
      assert.doesNotThrow(() => { errors = validatePolicy(policy); });
      assert.ok(errors.some((e) => new RegExp(`${key} must be an array`).test(e)));
    }
    const policy = loadPolicy();
    policy.proposed[0].observe = {};
    let errors;
    assert.doesNotThrow(() => { errors = validatePolicy(policy); });
    assert.ok(errors.some((e) => /observe must be an array/.test(e)));
  });

  it('reports a non-string id without throwing, labelling the item by index', () => {
    const policy = loadPolicy();
    policy.enforced[0].id = { toString: null };
    policy.proposed[0].id = { toString: null };
    let errors;
    assert.doesNotThrow(() => { errors = validatePolicy(policy); });
    assert.ok(errors.includes('enforced[0]: id is required'), errors.join('\n'));
    assert.ok(errors.includes('proposed[0]: id is required'), errors.join('\n'));
  });

  it('rejects settings on a proposed item', () => {
    const policy = loadPolicy();
    policy.proposed[0].settings = { enable_binding_cookie: false };
    assert.ok(validatePolicy(policy).some((e) => /never applied/.test(e)));
  });
});

describe('matching', () => {
  it('matches by name and domain, tolerating case, scheme and trailing slash', () => {
    const r = resolveMatch({ name: 'ChittyAgents', domain: 'https://Agent.chitty.cc/mcp/' }, liveApps());
    assert.equal(r.status, 'ok');
    assert.equal(r.app.id, 'app-agents');
  });

  it('matches imessage by name and type', () => {
    const r = resolveMatch({ name: 'imessage', type: 'mcp' }, liveApps());
    assert.equal(r.status, 'ok');
    assert.equal(r.app.id, 'app-imsg');
  });

  it('does not match on name alone when the domain differs', () => {
    assert.equal(resolveMatch({ name: 'ChittyMCP', domain: 'mcp.ch1tty.com' }, liveApps()).status, 'missing');
  });

  it('reports ambiguity when two apps match', () => {
    const apps = liveApps();
    apps.push({ ...apps[2], id: 'app-imsg-2' });
    assert.deepEqual(resolveMatch({ name: 'imessage', type: 'mcp' }, apps), { status: 'ambiguous', count: 2 });
  });

  it('follows pagination', async () => {
    const cf = fakeCloudflare(liveApps(), { perPage: 2 });
    const apps = await listApps(createClient({ token: TOKEN, accountId: ACCOUNT, fetchImpl: cf.fetchImpl }));
    assert.equal(apps.length, liveApps().length);
    assert.ok(cf.calls.filter((c) => c.method === 'GET').length >= 5);
  });
});

describe('plan', () => {
  it('shows drift on the three apps with the cookie on and none on ChittyMCP', () => {
    const plan = buildPlan(loadPolicy(), liveApps(), Object.fromEntries(liveApps().map((a) => [a.id, a.policies])));
    assert.deepEqual(plan.drift.map((e) => e.item.id).sort(), ['chittyagents', 'chode', 'imessage']);
    assert.equal(plan.enforced.find((e) => e.item.id === 'chittymcp').status, 'in_sync');
    const market = plan.proposed.find((p) => p.item.id === 'chittymarket-service-token');
    assert.deepEqual(market.observations.map((o) => o.present), [true, true]);
  });
});

describe('main (dry run)', () => {
  it('never writes and exits 1 on drift', async () => {
    const cf = fakeCloudflare();
    const out = capture();
    const code = await main({ argv: [], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 1);
    assert.equal(cf.writes().length, 0);
    assert.match(out.text(), /\[chode\].*DRIFT/);
    assert.match(out.text(), /PROPOSED \(report only; never applied\)/);
  });

  it('exits 0 when in sync', async () => {
    const apps = liveApps().map((a) => ({ ...a, enable_binding_cookie: false }));
    const cf = fakeCloudflare(apps);
    const out = capture();
    assert.equal(await main({ argv: [], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log }), 0);
    assert.equal(cf.writes().length, 0);
  });

  it('fails closed without credentials and never calls the API', async () => {
    let called = false;
    const out = capture();
    const code = await main({ argv: [], env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, fetchImpl: async () => { called = true; }, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.equal(called, false);
  });

  it('never prints the token or the account id', async () => {
    const cf = fakeCloudflare();
    const out = capture();
    await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.ok(!out.text().includes(TOKEN));
    assert.ok(!out.text().includes(ACCOUNT));
  });

  it('reports a missing enable_binding_cookie as unknown and exits 1, never in sync', async () => {
    const apps = liveApps().map((a) => ({ ...a, enable_binding_cookie: false }));
    delete apps.find((a) => a.id === 'app-agents').enable_binding_cookie;
    const cf = fakeCloudflare(apps);
    const out = capture();
    const code = await main({ argv: [], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 1);
    assert.match(out.text(), /\[chittyagents\].*: UNKNOWN/);
    assert.doesNotMatch(out.text(), /\[chittyagents\].*in sync/);
    assert.equal(cf.writes().length, 0);
  });

  it('notes undocumented types in the dry run without refusing it', async () => {
    const cf = fakeCloudflare();
    const out = capture();
    assert.equal(await main({ argv: [], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log }), 1);
    assert.match(out.text(), /type "mcp_portal" PUT schema does not list enable_binding_cookie/);
    assert.match(out.text(), /type "mcp" PUT schema does not list enable_binding_cookie/);
  });

  it('exits 2 on an API error without printing the token or account id', async () => {
    const cf = fakeCloudflare(liveApps(), { failList: true });
    const out = capture();
    const code = await main({ argv: [], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.match(out.text(), /HTTP 403/);
    assert.ok(!out.text().includes(TOKEN));
    assert.ok(!out.text().includes(ACCOUNT));
  });

  it('refuses a malformed account id or whitespace-only credentials without calling the API', async () => {
    const envs = [
      { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: 'not-an-account-id' },
      { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: 'A'.repeat(32) },
      { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: `${ACCOUNT}\n` },
      { CLOUDFLARE_API_TOKEN: '   ', CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
      { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ' \t ' },
    ];
    for (const env of envs) {
      let called = false;
      const out = capture();
      const code = await main({ argv: [], env, fetchImpl: async () => { called = true; }, out: out.log, err: out.log });
      assert.equal(code, 2, JSON.stringify(env));
      assert.equal(called, false, JSON.stringify(env));
      assert.ok(!out.text().includes(TOKEN));
    }
  });

  it('refuses a token that is not a valid header value, without calling the API or printing it', async () => {
    for (const token of ['tokpartone\ntokparttwo', 'tokpartone\r\ntokparttwo', 'tokpartone tokparttwo', 'tokpartone\u00e9tokparttwo']) {
      let called = false;
      const out = capture();
      const code = await main({ argv: [], env: { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, fetchImpl: async () => { called = true; }, out: out.log, err: out.log });
      assert.equal(code, 2, JSON.stringify(token));
      assert.equal(called, false, JSON.stringify(token));
      assert.ok(!out.text().includes('tokpartone') && !out.text().includes('tokparttwo'), out.text());
    }
  });

  it('never prints a transport error message, which may carry the token', async () => {
    const out = capture();
    const fetchImpl = async (url, init) => {
      throw new TypeError(`Invalid header value: ${init.headers.Authorization}`);
    };
    const code = await main({ argv: [], env: ENV, fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.ok(!out.text().includes(TOKEN), out.text());
    assert.match(out.text(), /GET \/access\/apps request failed/);
  });
});

describe('main (--apply)', () => {
  it('writes only enable_binding_cookie, only on enforced drifted apps, keeping every other field', async () => {
    // Expected PUT bodies written out from the fixture: read-only fields dropped,
    // policies as {id, precedence}, everything else as read, cookie set false.
    const ownerRef = [{ id: 'pol-owner', precedence: 1 }];
    const expected = {
      'app-chode': { name: 'Chode', type: 'mcp_portal', domain: 'chode.chitty.cc', enable_binding_cookie: false, session_duration: '24h', policies: ownerRef },
      'app-agents': {
        name: 'ChittyAgents',
        type: 'self_hosted',
        domain: 'agent.chitty.cc/mcp',
        self_hosted_domains: ['agent.chitty.cc/mcp'],
        enable_binding_cookie: false,
        policies: ownerRef,
      },
      'app-imsg': { name: 'imessage', type: 'mcp', enable_binding_cookie: false, policies: ownerRef },
    };
    const cf = fakeCloudflare();
    const out = capture();
    const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 0, out.text());

    const writes = cf.writes();
    assert.ok(writes.every((w) => w.method === 'PUT'));
    const written = writes.map((w) => w.path.split('/').pop()).sort();
    assert.deepEqual(written, ['app-agents', 'app-chode', 'app-imsg']);
    for (const w of writes) {
      const id = w.path.split('/').pop();
      assert.deepEqual(w.body, expected[id], `PUT body for ${id} changes more than the binding cookie`);
    }
    // Every re-read and policy check happened before the first write.
    const firstWrite = cf.calls.findIndex((c) => c.method === 'PUT');
    for (const id of ['app-chode', 'app-agents', 'app-imsg']) {
      const reread = cf.calls.findIndex((c) => c.method === 'GET' && c.path.endsWith(`/apps/${id}`));
      assert.ok(reread >= 0 && reread < firstWrite, `${id} re-read before the first write`);
    }
  });

  it('refuses app types mcp and mcp_portal without --allow-undocumented-types, writing nothing', async () => {
    const cf = fakeCloudflare();
    const out = capture();
    const code = await main({ argv: ['--apply'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.equal(cf.writes().length, 0, 'the self_hosted app is not written either');
    assert.match(out.text(), /\[chode\] app "Chode": type "mcp_portal"/);
    assert.match(out.text(), /\[imessage\] app "imessage": type "mcp"/);
    assert.match(out.text(), /Nothing was written/);
  });

  it('applies to a self_hosted app without the flag', async () => {
    const apps = liveApps().map((a) => (a.type === 'self_hosted' ? a : { ...a, enable_binding_cookie: false }));
    const cf = fakeCloudflare(apps);
    const out = capture();
    const code = await main({ argv: ['--apply'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 0, out.text());
    assert.deepEqual(cf.writes().map((w) => w.path.split('/').pop()), ['app-agents']);
  });

  it('refuses before any write when a drifted app has an app-scoped policy', async () => {
    const apps = liveApps();
    const agents = apps.find((a) => a.id === 'app-agents');
    agents.policies = [...agents.policies, { id: 'pol-legacy', name: 'Legacy', decision: 'allow', include: [], precedence: 2, reusable: false }];
    const cf = fakeCloudflare(apps);
    const out = capture();
    const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.equal(cf.writes().length, 0, 'chode precedes chittyagents in the config and is not written either');
    assert.match(out.text(), /\[chittyagents\] app "ChittyAgents": attached policy not reusable \(app-scoped\): pol-legacy/);
    assert.match(out.text(), /Nothing was written/);
  });

  it('reads the policies endpoint when the app does not say, and refuses when reusability is unknown', async () => {
    const strip = (apps) =>
      apps.map((a) => (a.id === 'app-imsg' ? { ...a, policies: a.policies.map(({ reusable, ...p }) => p) } : a));
    // Endpoint says reusable: allowed.
    let cf = fakeCloudflare(strip(liveApps()), { appPolicies: { 'app-imsg': [{ id: 'pol-owner', reusable: true }] } });
    let out = capture();
    assert.equal(await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log }), 0, out.text());
    assert.ok(cf.calls.some((c) => c.method === 'GET' && c.path.endsWith('/apps/app-imsg/policies')));
    // Endpoint does not say either: refused, nothing written.
    cf = fakeCloudflare(strip(liveApps()));
    out = capture();
    assert.equal(await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log }), 2);
    assert.equal(cf.writes().length, 0);
    assert.match(out.text(), /\[imessage\] app "imessage": reusability of attached policies could not be determined/);
    // Endpoint lists an app-scoped policy the app array did not carry: refused.
    cf = fakeCloudflare(strip(liveApps()), { appPolicies: { 'app-imsg': [{ id: 'pol-owner', reusable: true }, { id: 'pol-x', reusable: false }] } });
    out = capture();
    assert.equal(await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log }), 2);
    assert.equal(cf.writes().length, 0);
    assert.match(out.text(), /not reusable \(app-scoped\): pol-x/);
  });

  describe('reusability from the account reusable policy list', () => {
    // imessage's attached policy carries no reusable flag, in the app or on its policies endpoint.
    const unflagged = () =>
      liveApps().map((a) => (a.id === 'app-imsg' ? { ...a, policies: a.policies.map(({ reusable, ...p }) => p) } : a));
    const appPolicies = { 'app-imsg': [{ id: 'pol-owner', name: 'Human · Owner' }] };

    it('treats a policy listed in GET /access/policies as reusable, following pagination', async () => {
      const cf = fakeCloudflare(unflagged(), { perPage: 1, appPolicies, accountPolicies: [{ id: 'pol-other', reusable: true }, { id: 'pol-owner', reusable: true }] });
      const out = capture();
      const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
      assert.equal(code, 0, out.text());
      assert.ok(cf.writes().some((w) => w.path.endsWith('/apps/app-imsg')));
      const listReads = cf.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/access/policies'));
      assert.deepEqual(listReads.map((c) => new URLSearchParams(c.search).get('page')), ['1', '2']);
    });

    it('refuses a policy that is neither flagged nor listed, writing nothing', async () => {
      const cf = fakeCloudflare(unflagged(), { appPolicies, accountPolicies: [{ id: 'pol-other', reusable: true }] });
      const out = capture();
      const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
      assert.equal(code, 2);
      assert.equal(cf.writes().length, 0);
      assert.match(out.text(), /\[imessage\] app "imessage": reusability of attached policies could not be determined: pol-owner/);
      assert.match(out.text(), /Nothing was written/);
    });

    it('refuses a policy flagged reusable elsewhere that the account list marks reusable: false', async () => {
      const cf = fakeCloudflare(unflagged(), {
        appPolicies: { 'app-imsg': [{ id: 'pol-owner', name: 'Human · Owner' }, { id: 'pol-flagged', reusable: true }] },
        accountPolicies: [{ id: 'pol-owner', reusable: true }, { id: 'pol-flagged', reusable: false }],
      });
      const out = capture();
      const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
      assert.equal(code, 2);
      assert.equal(cf.writes().length, 0);
      assert.match(out.text(), /\[imessage\] app "imessage": attached policy not reusable \(app-scoped\): pol-flagged/);
    });

    it('refuses when the account policy list cannot be read, writing nothing', async () => {
      const cf = fakeCloudflare(unflagged(), { appPolicies, accountPolicies: [{ id: 'pol-owner', reusable: true }], failAccountPolicies: true });
      const out = capture();
      const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
      assert.equal(code, 2);
      assert.equal(cf.writes().length, 0);
      assert.match(out.text(), /\[imessage\] app "imessage": reusability of attached policies could not be determined \(account policy list unreadable/);
      assert.match(out.text(), /Nothing was written/);
    });
  });

  it('skips the type and policy checks for an app already in sync on re-read', async () => {
    const cf = fakeCloudflare();
    const client = createClient({ token: TOKEN, accountId: ACCOUNT, fetchImpl: cf.fetchImpl });
    const plan = buildPlan(loadPolicy(), await listApps(client));
    // Chode (mcp_portal, with an app-scoped policy) and imessage (mcp) reach the target before apply.
    const chode = cf.store.get('app-chode');
    chode.enable_binding_cookie = false;
    chode.policies = [...chode.policies, { id: 'pol-legacy', reusable: false }];
    cf.store.get('app-imsg').enable_binding_cookie = false;
    const results = await applyPlan(client, plan);
    assert.deepEqual(results, [
      { id: 'chode', written: false },
      { id: 'chittyagents', written: true },
      { id: 'imessage', written: false },
    ]);
    assert.deepEqual(cf.writes().map((w) => w.path.split('/').pop()), ['app-agents']);
  });

  it('refuses an app whose other fields changed between preflight and its PUT, and stops', async () => {
    const cf = fakeCloudflare(liveApps(), {
      beforeGet: (id, n, stored) => {
        if (id === 'app-agents' && n === 2) stored.session_duration = '1h';
      },
    });
    const out = capture();
    const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.match(out.text(), /\[chittyagents\] app "ChittyAgents": app changed between the pre-write read and the write on: session_duration; not written/);
    assert.match(out.text(), /Written before the failure: chode$/m);
    assert.deepEqual(cf.writes().map((w) => w.path.split('/').pop()), ['app-chode']);
    assert.equal(cf.store.get('app-agents').session_duration, '1h');
  });

  it('compares allowed_idps without regard to order, but fails on an added or removed provider', async () => {
    const apps = () => liveApps().map((a) => (a.id === 'app-chode' ? { ...a, allowed_idps: ['idp-a', 'idp-b'] } : a));
    const run = async (onPut) => {
      const cf = fakeCloudflare(apps(), { onPut: (id, stored) => id === 'app-chode' && onPut(stored) });
      const out = capture();
      const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
      return { code, text: out.text() };
    };
    const reordered = await run((s) => { s.allowed_idps = ['idp-b', 'idp-a']; });
    assert.equal(reordered.code, 0, reordered.text);
    for (const idps of [['idp-a', 'idp-b', 'idp-c'], ['idp-b']]) {
      const r = await run((s) => { s.allowed_idps = idps; });
      assert.equal(r.code, 2);
      assert.match(r.text, /\[chode\] app "Chode": PUT response differs from the pre-write read on: allowed_idps/);
    }
  });

  it('says no writes were confirmed when a PUT that stored its update then failed', async () => {
    const cf = fakeCloudflare(liveApps(), { storeThenFailPut: new Set(['app-chode']) });
    const out = capture();
    const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.equal(cf.store.get('app-chode').enable_binding_cookie, false, 'the store did change');
    assert.match(out.text(), /\[chode\] may or may not have been written/);
    assert.match(out.text(), /No writes were confirmed\./);
    assert.doesNotMatch(out.text(), /Nothing was written/);
    assert.equal(cf.writes().length, 1, 'no later PUT runs');
  });

  it('refuses --apply when an enforced value is unknown, writing nothing', async () => {
    const apps = liveApps();
    delete apps.find((a) => a.id === 'app-agents').enable_binding_cookie;
    const cf = fakeCloudflare(apps);
    const out = capture();
    const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.equal(cf.writes().length, 0);
    assert.match(out.text(), /live value unknown for \[chittyagents\]/);
  });

  it('exits 2 naming the app and fields, not values, when the PUT response differs from the re-read', async () => {
    const cf = fakeCloudflare(liveApps(), {
      onPut: (id, stored) => {
        if (id === 'app-chode') {
          stored.session_duration = '1h';
          stored.policies = [];
        }
      },
    });
    const out = capture();
    const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.match(out.text(), /\[chode\] app "Chode": PUT response differs from the pre-write read on: policies, session_duration/);
    assert.match(out.text(), /Written before the failure: chode/);
    assert.ok(!out.text().includes('24h') && !out.text().includes('1h'), 'no field values printed');
    assert.equal(cf.writes().length, 1, 'stops after the first mismatch');
  });

  it('on a failure partway through, reports the items already written', async () => {
    const cf = fakeCloudflare(liveApps(), { failPut: new Set(['app-agents']) });
    const out = capture();
    const code = await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.match(out.text(), /Written before the failure: chode$/m);
    assert.match(out.text(), /\[chittyagents\] may or may not have been written/);
    assert.deepEqual(cf.writes().map((w) => w.path.split('/').pop()), ['app-chode', 'app-agents']);
    assert.equal(cf.store.get('app-imsg').enable_binding_cookie, true);
  });

  it('never writes a proposed app', async () => {
    const cf = fakeCloudflare();
    await main({ argv: ['--apply', '--allow-undocumented-types'], env: ENV, fetchImpl: cf.fetchImpl, out: () => {}, err: () => {} });
    const proposedIds = ['app-amarket', 'app-market', 'app-ident', 'app-vm', 'app-secrets'];
    assert.ok(cf.writes().every((w) => !proposedIds.includes(w.path.split('/').pop())));
    for (const id of proposedIds) assert.deepEqual(cf.store.get(id), liveApps().find((a) => a.id === id));
  });

  it('still writes nothing for proposed items once a decision is recorded', async () => {
    const policy = loadPolicy();
    for (const p of policy.proposed) Object.assign(p, { decision: p.options[0], decided_by: 'operator', decided_on: '2026-12-14' });
    const apps = liveApps().map((a) => ({ ...a, enable_binding_cookie: false }));
    const cf = fakeCloudflare(apps);
    const plan = buildPlan(policy, apps, {});
    const results = await applyPlan(createClient({ token: TOKEN, accountId: ACCOUNT, fetchImpl: cf.fetchImpl }), plan);
    assert.deepEqual(results, []);
    assert.equal(cf.writes().length, 0);
  });

  it('refuses before any write when an enforced match is ambiguous', async () => {
    const apps = liveApps();
    apps.push({ ...apps[0], id: 'app-chode-dup' });
    const cf = fakeCloudflare(apps);
    const out = capture();
    const code = await main({ argv: ['--apply'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.equal(cf.writes().length, 0);
    assert.match(out.text(), /\[chode\].*AMBIGUOUS/);
  });

  it('refuses before any write when an enforced app is missing', async () => {
    const cf = fakeCloudflare(liveApps().filter((a) => a.id !== 'app-imsg'));
    const out = capture();
    const code = await main({ argv: ['--apply'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 2);
    assert.equal(cf.writes().length, 0);
    assert.match(out.text(), /\[imessage\].*MISSING/);
  });

  it('refuses when the app changed between plan and re-read', async () => {
    const cf = fakeCloudflare();
    const client = createClient({ token: TOKEN, accountId: ACCOUNT, fetchImpl: cf.fetchImpl });
    const plan = buildPlan(loadPolicy(), await listApps(client));
    cf.store.get('app-chode').domain = 'elsewhere.chitty.cc';
    await assert.rejects(applyPlan(client, plan), /changed since the plan/);
    assert.ok(cf.writes().every((w) => !w.path.endsWith('app-chode')));
  });
});
