import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { compileCatalog, projectCatalog } from './storefront-catalog.mjs';

const releasePath = /^products\/([^/]+)\/storefront\/(?:active\.json|releases\/[1-9][0-9]*\.json)$/u;
const curationPath = /^(?:storefront\/(?:home|taxonomy)\.json|publishers\/[a-z0-9-]+\.json)$/u;
export const isCatalogProjection = (name) => name.startsWith('projections/catalog/v2/');
export function storefrontReviewKind(paths) {
  if (paths.some((p) => /^products\/[^/]+\/storefront\//u.test(p))) return 'storefront-release';
  if (paths.some((p) => p.startsWith('storefront/') || p.startsWith('publishers/')))
    return 'storefront-curation';
  return null;
}
function human(context) {
  if (
    !['admin', 'maintain'].includes(context.finalizerPermission) ||
    !context.actorLogin ||
    /\[bot\]$/iu.test(context.actorLogin) ||
    !Number.isSafeInteger(context.actorId)
  )
    throw new Error('Storefront admission requires a current human Registry maintainer');
}
function reviewMatches(review, context) {
  if (
    review.decision !== 'approved' ||
    review.adjudicator_login !== context.actorLogin ||
    review.adjudicator_actor_id !== context.actorId
  )
    throw new Error('Storefront review must identify its actual maintainer');
}
export async function validateStorefrontTransition(root, changes, state, index, validators, context) {
  human(context);
  const sourceChanges = changes.filter((c) => !isCatalogProjection(c.path));
  const kind = storefrontReviewKind(sourceChanges.map((c) => c.path));
  if (kind === 'storefront-curation') {
    if (!sourceChanges.every((c) => curationPath.test(c.path)))
      throw new Error('Curation must be reviewed separately from product releases and policy');
    const outputs = await compileCatalog(root, state, index, validators, { validatePlacement: true });
    await projectCatalog(root, outputs);
    return { mode: kind };
  }
  const ids = new Set();
  for (const change of sourceChanges) {
    const m = releasePath.exec(change.path);
    if (!m || change.status === 'D' || (change.path.includes('/releases/') && change.status !== 'A'))
      throw new Error('Storefront release records are immutable and reviewed independently');
    ids.add(m[1]);
  }
  if (ids.size !== 1) throw new Error('Review a single product storefront');
  const [id] = ids,
    product = state.products.get(id)?.product;
  if (!product || product.visibility !== 'public') throw new Error('Missing public storefront product');
  const activePath = 'products/' + id + '/storefront/active.json';
  if (!sourceChanges.some((c) => c.path === activePath))
    throw new Error('A storefront revision must select its active record');
  const active = JSON.parse(await readFile(path.join(root, activePath), 'utf8'));
  reviewMatches(active.review, context);
  const recordPath = 'products/' + id + '/storefront/releases/' + active.active_revision + '.json';
  if (sourceChanges.some((c) => c.path !== activePath && c.path !== recordPath))
    throw new Error('Only the selected storefront revision may be added');
  const record = JSON.parse(await readFile(path.join(root, recordPath), 'utf8'));
  if (sourceChanges.some((c) => c.path === recordPath)) reviewMatches(record.review, context);
  await projectCatalog(root, await compileCatalog(root, state, index, validators));
  return { mode: kind, product, record };
}

export async function verifyStorefrontRelease({ product, record }, token) {
  const { verifyRepository } = await import('./hosted-release-verification.mjs');
  const { requestJson, verifyTagRules } = await import('./github-candidate-validation.mjs');
  const repo = await verifyRepository(product, token),
    tag = record.release.tag;
  const [owner, name] = repo.split('/');
  const protection = await verifyTagRules(owner, name, tag, token);
  if (protection !== record.release.tag_protection_ref)
    throw new Error('Storefront tag protection differs from its reviewed ruleset');
  const api = 'https://api.github.com/repos/' + repo;
  const [tagged, release] = await Promise.all([
    requestJson(api + '/commits/' + encodeURIComponent(tag), token, 'storefront tag'),
    requestJson(api + '/releases/tags/' + encodeURIComponent(tag), token, 'storefront release'),
  ]);
  if (
    tagged.sha !== record.release.commit_sha ||
    release.tag_name !== tag ||
    release.id !== record.release.release_id ||
    release.draft !== false ||
    release.immutable !== true ||
    release.prerelease !== false
  )
    throw new Error('Storefront release identity or immutability changed');
  return verifyStorefrontAssets(product, record, token, { repo, release, tag, tagged });
}

export async function verifyStorefrontAssets(product, record, token, { repo, release, tag, tagged, manifestBytes }) {
  const { releaseAsset, downloadExact, requestJson, verifyBuildProvenance } = await import('./github-candidate-validation.mjs');
  const { verifyPublicStorefrontArchive } = await import('@nimiplatform/app-tools/storefront/verify');
  const { storefrontSummarySnapshot } = await import('@nimiplatform/app-tools/storefront/manifest');
  const api = 'https://api.github.com/repos/' + repo;
  const bytes = [];
  for (const [asset, limit] of [
    [record.manifest_asset, 1024 * 1024],
    [record.media_archive, 32 * 1024 * 1024],
  ]) {
    releaseAsset(release, asset, 'storefront asset');
    const body = asset === record.manifest_asset && manifestBytes ? manifestBytes
      : await downloadExact(asset.asset_url, asset.size, asset.sha256, 'storefront asset', limit);
    const proofs = await requestJson(
      api + '/attestations/sha256:' + asset.sha256,
      token,
      'storefront build provenance',
    );
    await verifyBuildProvenance(
      body,
      { source: { repository: product.repository }, release: { tag, commit_sha: tagged.sha } },
      { target_id: 'storefront' },
      proofs,
      token,
      'nimi-storefront-release.yml',
    );
    bytes.push(body);
  }
  const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes[0]));
  const { manifest, entries, warnings } = verifyPublicStorefrontArchive(doc, bytes[1]);
  if (
    manifest.app_id !== product.app_id ||
    manifest.revision !== record.revision ||
    !same(storefrontSummarySnapshot(manifest), record.summary_snapshot)
  )
    throw new Error('Storefront release manifest differs from the reviewed snapshot');
  return { manifest, entries, warnings };
}
