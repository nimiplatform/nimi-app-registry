import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { verifyStorefrontAssets } from '../scripts/storefront-review.mjs';

test('storefront asset review requests the repository-specific digest proof and rejects an absent attestation', async t => {
  const body = Buffer.from('{}');
  const sha = createHash('sha256').update(body).digest('hex');
  const repo = 'reviewed-provider/catalog';
  const repository = 'https://github.com/' + repo;
  const asset = { asset_id: 1, asset_name: 'manifest.json', size: body.length, sha256: sha,
    asset_url: repository + '/releases/download/storefront-app-v1/manifest.json' };
  const release = { assets: [{ id: 1, name: asset.asset_name, browser_download_url: asset.asset_url,
    digest: 'sha256:' + sha, size: body.length }] };
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'https://api.github.com/repos/' + repo + '/attestations/sha256:' + sha);
    requests++;
    return Response.json({ attestations: [] });
  });
  await assert.rejects(verifyStorefrontAssets({ repository }, { manifest_asset: asset }, 'local-fixture',
    { repo, release, tag: 'storefront-app-v1', tagged: { sha: '0'.repeat(40) }, manifestBytes: body }),
    /no GitHub build provenance attestation/);
  assert.equal(requests, 1);
});
