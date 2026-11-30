import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const positiveRevision = /^[1-9][0-9]*$/u;
const slug = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const checked = (validate, value, filename) => {
  if (!validate(value)) throw new Error(filename + ': ' + JSON.stringify(validate.errors));
  return value;
};
async function children(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}
async function jsonAt(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('Invalid storefront record: ' + file);
  return JSON.parse(await readFile(file, 'utf8'));
}
function unique(values, label) {
  if (new Set(values).size !== values.length) throw new Error('Duplicate ' + label);
  return new Set(values);
}

export function validateStorefrontTaxonomyRefs(taxonomy, snapshot, appId) {
  const genres = new Set(taxonomy.genres.map((g) => g.id));
  const tags = new Set(taxonomy.tags.map((t) => t.id));
  if (
    !genres.has(snapshot.primary_genre) ||
    snapshot.secondary_genres.some((g) => !genres.has(g) || g === snapshot.primary_genre) ||
    snapshot.tag_ids.some((t) => !tags.has(t))
  ) {
    throw new Error('Storefront references an unknown genre or tag: ' + appId);
  }
}

export function verifyStorefrontAssetNames(product, release, monorepo) {
  const id = product.app_id,
    rev = release.revision,
    prefix = id + '-storefront-' + rev;
  const tag = monorepo ? 'storefront-' + product.slug + '-v' + rev : 'storefront-v' + rev;
  const base = product.repository + '/releases/';
  if (
    release.app_id !== id ||
    release.release.tag !== tag ||
    release.release.release_url !== base + 'tag/' + tag
  )
    throw new Error('Storefront release identity mismatch: ' + id);
  for (const [asset, name] of [
    [release.manifest_asset, prefix + '.json'],
    [release.media_archive, prefix + '-media.zip'],
  ]) {
    if (asset.asset_name !== name || asset.asset_url !== base + 'download/' + tag + '/' + name)
      throw new Error('Storefront asset locator differs: ' + id);
    const proof =
      'https://api.github.com/repos/' +
      new URL(product.repository).pathname.slice(1) +
      '/attestations/sha256:' +
      asset.sha256;
    if (!asset.provenance_attestation_refs.includes(proof))
      throw new Error('Storefront asset lacks its exact attestation locator: ' + name);
  }
}

async function storefrontHistory(root, product, validators, monorepo, taxonomy) {
  const dir = path.join(root, 'products', product.app_id, 'storefront');
  const listing = await children(dir);
  if (!listing.length) return null;
  if (
    listing.some(
      (f) => !(f.name === 'active.json' && f.isFile()) && !(f.name === 'releases' && f.isDirectory()),
    )
  )
    throw new Error('Unexpected storefront member: ' + product.app_id);
  const active = checked(
    validators.storefrontActive,
    await jsonAt(path.join(dir, 'active.json')),
    'active.json',
  );
  if (active.app_id !== product.app_id) throw new Error('Wrong active storefront identity');
  let selected, firstPublishedAt;
  for (const f of await children(path.join(dir, 'releases'))) {
    const rev = f.name.replace(/\.json$/u, '');
    if (!f.isFile() || !f.name.endsWith('.json') || !positiveRevision.test(rev))
      throw new Error('Invalid storefront revision filename');
    const record = checked(
      validators.storefrontRelease,
      await jsonAt(path.join(dir, 'releases', f.name)),
      f.name,
    );
    if (String(record.revision) !== rev) throw new Error('Wrong storefront revision for ' + f.name);
    verifyStorefrontAssetNames(product, record, monorepo);
    if (!firstPublishedAt || Date.parse(record.review.decided_at) < Date.parse(firstPublishedAt))
      firstPublishedAt = record.review.decided_at;
    if (record.revision === active.active_revision) selected = record;
  }
  if (!selected) throw new Error('Active storefront revision has no reviewed release: ' + product.app_id);
  validateStorefrontTaxonomyRefs(taxonomy, selected.summary_snapshot, product.app_id);
  return { active, selected, firstPublishedAt };
}

export async function compileCatalog(root, state, index, validators, { validatePlacement = false } = {}) {
  const taxonomy = checked(
    validators.storefrontTaxonomy,
    await jsonAt(path.join(root, 'storefront/taxonomy.json')),
    'taxonomy.json',
  );
  const genres = unique(
      taxonomy.genres.map((g) => g.id),
      'genre ID',
    ),
    tags = unique(
      taxonomy.tags.map((t) => t.id),
      'tag ID',
    );
  unique(
    taxonomy.genres.map((g) => g.slug),
    'genre slug',
  );
  const publishers = new Map(),
    namespaces = new Map();
  for (const f of await children(path.join(root, 'publishers'))) {
    if (!f.isFile() || !f.name.endsWith('.json')) throw new Error('Invalid publisher entry');
    const record = checked(validators.publisher, await jsonAt(path.join(root, 'publishers', f.name)), f.name);
    if (record.publisher_id + '.json' !== f.name) throw new Error('Publisher filename differs from identity');
    publishers.set(record.publisher_id, record);
    for (const ns of record.github_namespaces) {
      if (namespaces.has(ns)) throw new Error('A publisher namespace cannot map to two publisher records');
      namespaces.set(ns, record.publisher_id);
    }
  }
  const repositories = new Map();
  for (const { product } of state.products.values())
    repositories.set(product.repository_id, (repositories.get(product.repository_id) ?? 0) + 1);
  const products = [],
    details = new Map(),
    descriptors = new Map();
  for (const [id, item] of [...state.products].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const p = item.product,
      row = index.apps[id],
      publisherId = p.publisher_id ?? namespaces.get(p.publisher) ?? null;
    const publisher = publishers.get(publisherId);
    if (p.schema_version === 2 && (!publisher || !publisher.github_namespaces.includes(p.publisher)))
      throw new Error('Unknown publisher namespace for ' + id);
    const pc = {},
      assets = {},
      caps = new Set(item.hosted?.capability_contract_refs ?? []);
    for (const [targetId, pointer] of Object.entries(row?.latest_admitted_release_by_target ?? {}).sort(
      ([a], [b]) => a.localeCompare(b),
    )) {
      if (!descriptors.has(pointer.path))
        descriptors.set(pointer.path, await jsonAt(path.join(root, pointer.path)));
      const d = descriptors.get(pointer.path),
        c = d.candidate,
        t = c.targets.find((t) => t.target_id === targetId);
      if (!t || c.app_id !== id) throw new Error('Inconsistent native projection: ' + id);
      pc[targetId] = {
        version: c.version,
        size: t.size,
        os: t.os,
        arch: t.arch,
        runtime_kind: c.package.runtime_kind,
      };
      assets[targetId] = {
        version: c.version,
        app_info: t.app_info,
        trust_tier: d.admission.trust_tier,
        safety_declared: Boolean(c.safety_profile),
      };
      for (const cap of c.capability_contract_refs ?? []) caps.add(cap);
    }
    const pcTargets = Object.keys(pc);
    const modes = p.distribution_modes ?? [
      ...(pcTargets.length ? ['desktop'] : []),
      ...(item.hosted && item.releases.size ? ['hosted-web'] : []),
    ];
    if (
      p.schema_version === 2 &&
      (modes.includes('desktop') !== Boolean(pcTargets.length) ||
        modes.includes('hosted-web') !== Boolean(item.hosted && item.releases.size))
    )
      throw new Error('Distribution modes differ from reviewed carriers: ' + id);
    const history = await storefrontHistory(
      root,
      p,
      validators,
      repositories.get(p.repository_id) > 1,
      taxonomy,
    );
    if (p.visibility !== 'public') continue;
    const s = history?.selected.summary_snapshot,
      texts = s?.locales ?? {};
    const localized = (field) => Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, v[field]]));
    const card = {
      app_id: id,
      slug: p.slug,
      publisher_id: publisherId,
      display_name: p.display_name,
      names: localized('display_name'),
      taglines: localized('tagline'),
      summaries: s ? localized('summary') : (p.summary ?? {}),
      default_locale: s?.default_locale ?? null,
      origin: p.origin,
      upstream: p.upstream ?? null,
      distribution_modes: modes,
      bundled_target: p.bundled_target ?? null,
      pc_targets: pcTargets,
      pc_target_releases: pc,
      capabilities: [...caps].sort(),
      primary_genre: s?.primary_genre ?? null,
      secondary_genres: s?.secondary_genres ?? [],
      tag_ids: s?.tag_ids ?? [],
      accent_color: s?.brand.accent_color ?? null,
      surface_tone: s?.brand.surface_tone ?? null,
      has_storefront: Boolean(s),
      active_revision: history?.selected.revision ?? null,
      updated_at: history?.active.updated_at ?? null,
      published_at: history?.firstPublishedAt ?? null,
      blocked: p.kill_switch.active,
    };
    products.push(card);
    details.set(p.slug, {
      schema_version: 2,
      product: card,
      publisher: publisher ?? null,
      license: p.license,
      repository: p.repository,
      native_info: assets,
      storefront_release: history?.selected ?? null,
    });
  }
  products.sort((a, b) => a.slug.localeCompare(b.slug, 'en'));
  let home = null;
  try {
    home = checked(
      validators.storefrontHome,
      await jsonAt(path.join(root, 'storefront/home.json')),
      'home.json',
    );
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  let projectedSpotlights = [];
  let projectedShelves = [];
  if (home) {
    unique(
      home.hero_spotlight.map((s) => s.id),
      'spotlight ID',
    );
    unique(
      home.shelves.map((s) => s.id),
      'shelf ID',
    );
    const available = new Map(
      products.filter((p) => !p.blocked && p.has_storefront).map((p) => [p.app_id, p]),
    );
    const withdrawn = (id) => {
      const product = state.products.get(id)?.product;
      return Boolean(
        !validatePlacement && product && (product.visibility !== 'public' || product.kill_switch.active),
      );
    };
    for (const spot of home.hero_spotlight) {
      if (withdrawn(spot.app_id)) continue;
      const card = available.get(spot.app_id);
      if (!card || !details.get(card.slug).storefront_release.summary_snapshot.media_slots.logo_mark)
        throw new Error('Spotlight requires a public storefront and wordmark: ' + spot.app_id);
      if (spot.starts_at && spot.ends_at && Date.parse(spot.starts_at) >= Date.parse(spot.ends_at))
        throw new Error('Invalid spotlight schedule');
      projectedSpotlights.push(spot);
    }
    for (const shelf of home.shelves) {
      if (shelf.genre_id && !genres.has(shelf.genre_id))
        throw new Error('Unknown genre or ineligible product in shelf ' + shelf.id);
      if (shelf.kind === 'genre-spotlight' && !shelf.genre_id)
        throw new Error('Genre shelf must identify a genre');
      if (Array.isArray(shelf.app_ids)) {
        const activeIds = [];
        for (const id of shelf.app_ids) {
          if (withdrawn(id)) continue;
          const card = available.get(id);
          if (!card) throw new Error('Unknown genre or ineligible product in shelf ' + shelf.id);
          if (validatePlacement) {
            if (shelf.kind === 'instant-web-play' && !card.distribution_modes.includes('hosted-web')) {
              throw new Error('Instant web shelf requires hosted-web carrier: ' + id);
            }
            if (shelf.kind === 'bundled-core' && !card.distribution_modes.includes('bundled')) {
              throw new Error('Bundled shelf requires bundled carrier: ' + id);
            }
          }
          activeIds.push(id);
        }
        if (activeIds.length) projectedShelves.push({ ...shelf, app_ids: activeIds });
      } else {
        projectedShelves.push(shelf);
      }
    }
  }
  const projectedHome = {
    hero_spotlight: projectedSpotlights,
    shelves: projectedShelves,
  };
  const revision = createHash('sha256')
    .update(JSON.stringify([taxonomy, projectedHome, [...details]]))
    .digest('hex');
  const outputs = new Map([
    ['catalog.json', { schema_version: 2, revision, products }],
    [
      'home.json',
      {
        schema_version: 2,
        revision,
        taxonomy,
        hero_spotlight: projectedHome.hero_spotlight,
        shelves: projectedHome.shelves,
      },
    ],
  ]);
  for (const [key, value] of details) outputs.set('apps/' + key + '.json', value);
  return outputs;
}

export async function projectCatalog(root, outputs, write = false) {
  const base = path.join(root, 'projections/catalog/v2');
  if (write) await mkdir(path.join(base, 'apps'), { recursive: true });
  for (const f of await children(base)) {
    if (f.name === 'apps' && f.isDirectory()) continue;
    if (!f.isFile() || !['catalog.json', 'home.json'].includes(f.name))
      throw new Error('Unexpected root catalog projection: ' + f.name);
  }
  for (const [name, data] of outputs) {
    const f = path.join(base, name);
    if (write) await writeFile(f, JSON.stringify(data, null, 2) + '\n');
    else if (!isDeepStrictEqual(await jsonAt(f), data))
      throw new Error('Regenerate catalog projection ' + name);
  }
  for (const f of await children(path.join(base, 'apps'))) {
    if (!f.isFile() || !f.name.endsWith('.json') || !slug.test(f.name.slice(0, -5)))
      throw new Error('Invalid catalog projection filename');
    if (outputs.has('apps/' + f.name)) continue;
    if (!write) throw new Error('Obsolete catalog projection ' + f.name);
    await unlink(path.join(base, 'apps', f.name));
  }
}
