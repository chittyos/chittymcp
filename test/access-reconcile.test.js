import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  loadPolicy,
  validatePolicy,
  resolveMatch,
  buildPlan,
  toUpdateBody,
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
  const owner = { id: 'pol-owner', name: 'Human · Owner', decision: 'allow', include: [{ email: { email: 'x' } }], precedence: 1 };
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

/** A minimal fake of the Access apps API that records every call. */
function fakeCloudflare(apps = liveApps(), { perPage } = {}) {
  const store = new Map(apps.map((a) => [a.id, structuredClone(a)]));
  const calls = [];
  const ok = (result, extra = {}) => ({ ok: true, status: 200, json: async () => ({ success: true, errors: [], result, ...extra }) });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const u = new URL(url);
    calls.push({ method, path: u.pathname, search: u.search, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    const prefix = `/client/v4/accounts/${ACCOUNT}/access/apps`;
    assert.ok(u.pathname.startsWith(prefix), `unexpected path ${u.pathname}`);
    const rest = u.pathname.slice(prefix.length);
    if (method === 'GET' && rest === '') {
      const page = Number(u.searchParams.get('page'));
      const size = perPage || Number(u.searchParams.get('per_page'));
      const all = [...store.values()];
      const total_pages = Math.max(1, Math.ceil(all.length / size));
      return ok(all.slice((page - 1) * size, page * size), { result_info: { page, per_page: size, total_pages, total_count: all.length } });
    }
    const id = rest.replace(/^\//, '');
    if (method === 'GET' && store.has(id)) return ok(structuredClone(store.get(id)));
    if (method === 'PUT' && store.has(id)) {
      const body = JSON.parse(init.body);
      const next = { ...store.get(id), ...body, id };
      store.set(id, next);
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
    await main({ argv: ['--apply'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.ok(!out.text().includes(TOKEN));
    assert.ok(!out.text().includes(ACCOUNT));
  });
});

describe('main (--apply)', () => {
  it('writes only enable_binding_cookie, only on enforced drifted apps', async () => {
    const before = new Map(liveApps().map((a) => [a.id, a]));
    const cf = fakeCloudflare();
    const out = capture();
    const code = await main({ argv: ['--apply'], env: ENV, fetchImpl: cf.fetchImpl, out: out.log, err: out.log });
    assert.equal(code, 0, out.text());

    const writes = cf.writes();
    assert.ok(writes.every((w) => w.method === 'PUT'));
    const written = writes.map((w) => w.path.split('/').pop()).sort();
    assert.deepEqual(written, ['app-agents', 'app-chode', 'app-imsg']);

    for (const w of writes) {
      const id = w.path.split('/').pop();
      const expected = toUpdateBody(before.get(id));
      expected.enable_binding_cookie = false;
      assert.deepEqual(w.body, expected, `PUT body for ${id} changes more than the binding cookie`);
      assert.equal(before.get(id).enable_binding_cookie, true);
    }
    // Each write was preceded by a re-read of that app.
    for (const w of writes) {
      const i = cf.calls.indexOf(w);
      assert.equal(cf.calls[i - 1].method, 'GET');
      assert.equal(cf.calls[i - 1].path, w.path);
    }
  });

  it('never writes a proposed app', async () => {
    const cf = fakeCloudflare();
    await main({ argv: ['--apply'], env: ENV, fetchImpl: cf.fetchImpl, out: () => {}, err: () => {} });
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
