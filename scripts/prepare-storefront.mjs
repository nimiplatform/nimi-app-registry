import path from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadValidators } from './registry-validation.mjs';
import { verifyRepository } from './hosted-release-verification.mjs';
import { downloadExact, requestJson, verifyTagRules } from './github-candidate-validation.mjs';
import { verifyStorefrontRelease } from './storefront-review.mjs';
import { validateStorefrontTaxonomyRefs, verifyStorefrontAssetNames } from './storefront-catalog.mjs';
import { readPublicStorefront, storefrontSummarySnapshot } from '@nimiplatform/app-tools/storefront/manifest';

const { values } = parseArgs({ options: { product: { type: 'string' }, rev: { type: 'string' } } });
if (
  !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(values.product ?? '') ||
  !/^[1-9][0-9]*$/u.test(values.rev ?? '') ||
  !Number.isSafeInteger(Number(values.rev))
)
  throw new Error('Provide --product <app_id> --rev <positive integer>');
const root = process.cwd(),
  revision = Number(values.rev),
  token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const read = async (file) => JSON.parse(await readFile(file, 'utf8'));
const products = await Promise.all(
  (await readdir(path.join(root, 'products'))).map((id) =>
    read(path.join(root, 'products', id, 'product.json')),
  ),
);
const product = products.find((p) => p.app_id === values.product);
if (!product || product.visibility !== 'public') throw new Error('Expected an existing public product');
const monorepo = products.filter((p) => p.repository_id === product.repository_id).length > 1;
const tag = 'storefront-' + (monorepo ? product.slug + '-' : '') + 'v' + revision;
const repo = await verifyRepository(product, token),
  [owner, name] = repo.split('/'),
  api = 'https://api.github.com/repos/' + repo;
const [commit, gh, protection] = await Promise.all([
  requestJson(api + '/commits/' + tag, token, 'storefront tag'),
  requestJson(api + '/releases/tags/' + tag, token, 'storefront release'),
  verifyTagRules(owner, name, tag, token),
]);
if (gh.draft || gh.prerelease || !gh.immutable)
  throw Error('Storefront publisher Release must be final and immutable');
const prefix = product.app_id + '-storefront-' + revision;
function asset(suffix) {
  const name = prefix + suffix,
    a = gh.assets.filter((a) => a.name === name);
  if (a.length !== 1 || !/^sha256:[a-f0-9]{64}$/u.test(a[0].digest ?? ''))
    throw Error('Missing immutable release asset ' + name);
  const sha256 = a[0].digest.slice(7);
  return {
    asset_id: a[0].id,
    asset_name: name,
    asset_url: a[0].browser_download_url,
    size: a[0].size,
    sha256,
    provenance_attestation_refs: [api + '/attestations/sha256:' + sha256],
  };
}
const manifest_asset = asset('.json'),
  media_archive = asset('-media.zip');
const body = await downloadExact(
  manifest_asset.asset_url,
  manifest_asset.size,
  manifest_asset.sha256,
  'storefront manifest',
  1048576,
);
const { manifest } = readPublicStorefront(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
const record = {
  schema_version: 2,
  app_id: product.app_id,
  revision,
  release: {
    tag,
    tag_protection_ref: protection,
    commit_sha: commit.sha,
    release_id: gh.id,
    release_url: gh.html_url,
    immutable: true,
    prerelease: false,
  },
  manifest_asset,
  media_archive,
  summary_snapshot: storefrontSummarySnapshot(manifest),
};
const validation = await loadValidators();
if (!validation.storefrontManifest(manifest))
  throw Error(
    'Storefront manifest differs from Registry schema: ' +
      JSON.stringify(validation.storefrontManifest.errors),
  );
const taxonomy = await read(path.join(root, 'storefront/taxonomy.json'));
if (!validation.storefrontTaxonomy(taxonomy))
  throw Error('Invalid storefront taxonomy: ' + JSON.stringify(validation.storefrontTaxonomy.errors));
validateStorefrontTaxonomyRefs(taxonomy, manifest, product.app_id);
verifyStorefrontAssetNames(product, record, monorepo);
await verifyStorefrontRelease({ product, record }, token);
// The maintainer adds their own review to the exact revision and its active selection.
process.stdout.write(JSON.stringify(record, null, 2) + '\n');
