import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { publishRealmSnapshot } from '../scripts/publish-realm-snapshot.mjs';

const snapshot = {
  schema_version: 1,
  clients: {
    'example.photo.web': {
      kind: 'web', source_revision: 1, status: 'active',
      app_access: ['runtime.consume'], capability_contract_refs: ['image.generate'],
      role: 'app', origin: 'https://photo.nimi.xyz', redirect_uri: 'https://photo.nimi.xyz/',
      app_id: 'example.photo', display_name: '相册', publisher: 'example',
      review: {
        decision: 'approved', adjudicator_login: 'reviewer', adjudicator_actor_id: 42,
        reason_code: 'reviewed-source', decided_at: '2026-12-01T00:00:00Z',
      },
    },
  },
};
const env = {
  GITHUB_SHA: 'a'.repeat(40),
  CLOUDFLARE_ACCOUNT_ID: 'f'.repeat(32),
  CLOUDFLARE_REGISTRY_BUCKET: 'registry-test',
  CLOUDFLARE_REGISTRY_PUBLIC_URL: 'https://registry.nimi.ai/realm/snapshot.json',
  CLOUDFLARE_R2_ACCESS_KEY_ID: 'testid',
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'testsecret',
};
const now = new Date('2026-12-15T01:23:45.000Z');

async function transport(t, { putStatus = 200, readStatus = 200, transform = body => body } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    res.statusCode = req.method === 'PUT' ? putStatus : readStatus;
    if (res.statusCode === 307) res.setHeader('Location', '/redirect');
    res.end(req.method === 'GET' ? transform(requests[0].body) : undefined);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const urls = [];
  const request = (url, init) => {
    urls.push(url.href);
    return fetch(`http://127.0.0.1:${server.address().port}${url.pathname}`, init);
  };
  return { requests, urls, request };
}

test('SigV4 authenticates the exact R2 object and metadata, then checks the anonymous public bytes', async t => {
  const { request, requests, urls } = await transport(t);
  await publishRealmSnapshot(snapshot, env, { request, now });
  assert.deepEqual(urls, [
    'https://' + env.CLOUDFLARE_ACCOUNT_ID + '.r2.cloudflarestorage.com/registry-test/realm/snapshot.json',
    env.CLOUDFLARE_REGISTRY_PUBLIC_URL,
  ]);
  const [put, read] = requests;
  assert.equal(put.method, 'PUT');
  assert.equal(put.path, '/registry-test/realm/snapshot.json');
  assert.equal(put.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(put.headers['cache-control'], 'no-cache');
  assert.equal(put.headers['x-amz-date'], '20261215T012345Z');
  // Independently signed with curl --aws-sigv4 aws:amz:auto:s3 for this fixed payload and time.
  assert.equal(put.headers['x-amz-content-sha256'], '48b49c587fea15579ffad7351608e284f622d35acc66bca32238f2ec6914e425');
  assert.equal(put.headers.authorization,
    'AWS4-HMAC-SHA256 Credential=testid/20261215/auto/s3/aws4_request, ' +
    'SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, ' +
    'Signature=44f17b0a2ecf4b981c12ab54b33a3beb509628e718e4378f431dce7f1f3b0316');
  assert.deepEqual(JSON.parse(put.body), {
    ...snapshot, repository: 'nimiplatform/nimi-app-registry', revision: env.GITHUB_SHA,
  });
  assert.equal(read.method, 'GET');
  assert.equal(read.path, '/realm/snapshot.json');
  assert.equal(read.headers['cache-control'], 'no-cache');
  assert.equal(read.headers.authorization, undefined);
  assert.equal(read.headers['x-amz-date'], undefined);
});

test('a failed or redirected upload or public read, stale body, or partial response fails publication', async t => {
  for (const [options, expected, count] of [
    [{ putStatus: 403 }, /upload failed with HTTP 403/, 1],
    [{ putStatus: 307 }, /fetch failed/, 1],
    [{ readStatus: 404 }, /read failed with HTTP 404/, 2],
    [{ readStatus: 307 }, /fetch failed/, 2],
    [{ transform: body => body.toString().replace(env.GITHUB_SHA, 'b'.repeat(40)) }, /differs/, 2],
    [{ transform: body => body.subarray(0, -1) }, /truncated/, 2],
    [{ transform: body => body.toString() + 'x' }, /differs/, 2],
  ]) {
    const { request, requests } = await transport(t, options);
    await assert.rejects(publishRealmSnapshot(snapshot, env, { request, now }), expected);
    assert.equal(requests.length, count);
  }
});

test('invalid public input and configuration fail before any request', async () => {
  const request = () => assert.fail('unexpected network call');
  for (const clients of [{}, [], null, { 'example.dev': { kind: 'android-dev-scheme' } }])
    await assert.rejects(publishRealmSnapshot({ ...snapshot, clients }, env, { request }), /snapshot|client/);
  for (const extra of [{ schema_version: 2 }, { adopted_at: 0 }, { origins: {} }, { revision: env.GITHUB_SHA }])
    await assert.rejects(publishRealmSnapshot({ ...snapshot, ...extra }, env, { request }), /snapshot/);
  const oversized = structuredClone(snapshot);
  oversized.clients['example.photo.web'].display_name = '字'.repeat(1_400_000);
  await assert.rejects(publishRealmSnapshot(oversized, env, { request }), /4 MiB/);
  for (const patch of [
    { GITHUB_SHA: 'a'.repeat(39) }, { GITHUB_SHA: 'z'.repeat(40) },
    { CLOUDFLARE_REGISTRY_PUBLIC_URL: 'http://registry.nimi.ai/realm/snapshot.json' },
    { CLOUDFLARE_REGISTRY_PUBLIC_URL: 'https://user@registry.nimi.ai/realm/snapshot.json' },
    { CLOUDFLARE_REGISTRY_PUBLIC_URL: env.CLOUDFLARE_REGISTRY_PUBLIC_URL + '?token=x' },
    { CLOUDFLARE_REGISTRY_BUCKET: '../other' }, { CLOUDFLARE_ACCOUNT_ID: 'evil.example/' },
    { CLOUDFLARE_R2_ACCESS_KEY_ID: '' }, { CLOUDFLARE_R2_SECRET_ACCESS_KEY: '' },
  ]) await assert.rejects(publishRealmSnapshot(snapshot, { ...env, ...patch }, { request }), /GITHUB_SHA|CLOUDFLARE|credentials/);
});
