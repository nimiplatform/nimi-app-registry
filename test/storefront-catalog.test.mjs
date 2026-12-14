import { SAFETY_PROFILE } from './safety-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { validatePublishedAppInfo } from '../scripts/app-info-validation.mjs';
import { projectSources, readProducts } from '../scripts/hosted-products.mjs';
import {
  loadValidators,
  validatePullRequestTransition,
  validateRegistryTree,
} from '../scripts/registry-validation.mjs';
import {
  compileCatalog,
  projectCatalog,
  validateStorefrontTaxonomyRefs,
} from '../scripts/storefront-catalog.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaRoot = path.join(projectRoot, 'schema');
const labels = { en: 'Garden', zh: '花园' };
const validators = await loadValidators(schemaRoot);

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
}

function commit(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

async function writeJson(root, relative, data) {
  const file = path.join(root, ...relative.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2) + '\n');
}

function imageRef(hexChar, width, height, mediaType = 'image/webp') {
  return {
    media_type: mediaType,
    width,
    height,
    size: 4096,
    sha256: hexChar.repeat(64),
  };
}

function storefrontReleaseRecord(product, { revision = 1, genre = 'lifestyle', tag = 'gardening', withLogo = true } = {}) {
  const tagName = `storefront-${product.slug}-v${revision}`;
  const prefix = `${product.app_id}-storefront-${revision}`;
  const repoPath = new URL(product.repository).pathname.slice(1);
  const manifestSha = '1'.repeat(64);
  const archiveSha = '2'.repeat(64);
  const review = {
    decision: 'approved',
    adjudicator_login: 'registry-maintainer',
    adjudicator_actor_id: 9876,
    reason_code: 'approved-storefront',
    decided_at: '2026-11-29T00:00:00Z',
  };
  const slot = (hex, w, h, type = 'image/webp') => ({ alt: labels, default: imageRef(hex, w, h, type) });
  const mediaSlots = {
    icon: slot('3', 512, 512, 'image/png'),
    capsule_wide: slot('4', 1280, 720),
    hero_banner: slot('5', 1920, 1080),
    ...(withLogo ? { logo_mark: slot('6', 640, 200, 'image/png') } : {}),
    showcase: [
      {
        id: 'scene-01',
        kind: 'poster',
        target_carrier: 'all',
        is_fictional_sample: false,
        title: labels,
        caption: labels,
        alt: labels,
        default: imageRef('7', 1280, 720),
      },
      {
        id: 'scene-02',
        kind: 'poster',
        target_carrier: 'all',
        is_fictional_sample: true,
        title: labels,
        caption: labels,
        alt: labels,
        default: imageRef('8', 1280, 720),
      },
    ],
  };
  return {
    active: {
      schema_version: 2,
      app_id: product.app_id,
      active_revision: revision,
      updated_at: '2026-11-29T00:00:00Z',
      review,
    },
    release: {
      schema_version: 2,
      app_id: product.app_id,
      revision,
      release: {
        tag: tagName,
        tag_protection_ref: `https://api.github.com/repos/${repoPath}/rulesets/101`,
        commit_sha: 'a'.repeat(40),
        release_id: 500 + revision,
        release_url: `${product.repository}/releases/tag/${tagName}`,
        immutable: true,
        prerelease: false,
      },
      manifest_asset: {
        asset_id: 601,
        asset_name: `${prefix}.json`,
        asset_url: `${product.repository}/releases/download/${tagName}/${prefix}.json`,
        size: 2048,
        sha256: manifestSha,
        provenance_attestation_refs: [`https://api.github.com/repos/${repoPath}/attestations/sha256:${manifestSha}`],
      },
      media_archive: {
        asset_id: 602,
        asset_name: `${prefix}-media.zip`,
        asset_url: `${product.repository}/releases/download/${tagName}/${prefix}-media.zip`,
        size: 16384,
        sha256: archiveSha,
        provenance_attestation_refs: [`https://api.github.com/repos/${repoPath}/attestations/sha256:${archiveSha}`],
      },
      summary_snapshot: {
        default_locale: 'en',
        primary_genre: genre,
        secondary_genres: [],
        tag_ids: [tag],
        brand: { accent_color: '#4F46E5', surface_tone: 'dark' },
        locales: {
          en: { display_name: product.display_name, tagline: 'Try now', summary: 'Summary en', highlights_count: 1 },
          zh: { display_name: product.display_name, tagline: '立即体验', summary: '中文简介', highlights_count: 1 },
        },
        media_slots: mediaSlots,
      },
      review,
    },
  };
}

function nativeCandidate(appId = 'publisher.example-app', version = '1.2.3') {
  return {
    app_id: appId, safety_profile: SAFETY_PROFILE,
    display_name: 'Example App',
    version,
    publisher: {
      github_namespace: 'publisher',
      namespace_kind: 'organization',
      assurance: 'pseudonymous',
      verified_domain_ref: null,
      kyc_ref: null,
    },
    source: {
      repository: 'https://github.com/publisher/example-app',
      license: {
        spdx_expression: 'MIT',
        files: [{ path: 'LICENSE', sha256: 'a'.repeat(64) }],
      },
    },
    release: {
      tag: `v${version}`,
      tag_protection_ref: 'https://api.github.com/repos/publisher/example-app/rulesets/100',
      commit_sha: 'b'.repeat(40),
      release_id: 123,
      release_url: `https://github.com/publisher/example-app/releases/tag/v${version}`,
      release_notes_url: `https://github.com/publisher/example-app/releases/tag/v${version}`,
      immutable: true,
      prerelease: false,
    },
    aggregate: {
      asset_id: 456,
      asset_name: `${appId}-${version}.candidate.json`,
      asset_url: `https://github.com/publisher/example-app/releases/download/v${version}/${appId}-${version}.candidate.json`,
      size: 1000,
      sha256: 'c'.repeat(64),
    },
    package: {
      kind: 'nimiapp',
      runtime_kind: 'native',
      registration_mode: 'app-managed',
      sandbox_ref: 'ordinary-user-process-no-sandbox',
    },
    app_access: ['runtime.consume'],
    capability_contract_refs: ['text.generate'],
    storage_policy: {
      kind: 'nimi-mediated-default',
      os_storage_disclosure: null,
    },
    update_channel: 'stable',
    rollback_marker: 'previous-admitted-release',
    support: {
      diagnostics_bundle_fields: ['app_version'],
      redaction_rules: ['credentials'],
      issue_categories: ['startup'],
      escalation_url: 'https://github.com/publisher/example-app/issues',
      kill_switch_visibility: 'visible',
      recovery_instructions: 'Restart the App from Nimi Desktop.',
    },
    targets: [
      {
        app_info: {
          asset_id: 790,
          asset_name: `${appId}-${version}-windows-x86_64.app-info.json`,
          asset_url: `https://github.com/publisher/example-app/releases/download/v${version}/${appId}-${version}-windows-x86_64.app-info.json`,
          size: 1024,
          sha256: 'e'.repeat(64),
        },
        target_id: 'windows-x86_64',
        os: 'windows',
        arch: 'x86_64',
        asset_id: 789,
        asset_name: `${appId}-${version}-windows-x86_64.nimiapp`,
        asset_url: `https://github.com/publisher/example-app/releases/download/v${version}/${appId}-${version}-windows-x86_64.nimiapp`,
        size: 2000,
        sha256: 'd'.repeat(64),
        runtime_entry: 'payload/example-app.exe',
        provenance_attestation_refs: [
          `https://api.github.com/repos/publisher/example-app/attestations/sha256:${'d'.repeat(64)}`,
        ],
        execution_profile_ref: 'windows-user-mode-as-invoker-v1',
        native_trust: {
          signing_subject: null,
          observed_subject: null,
          entitlements_ref: null,
          windows_code_signing: 'unsigned',
          macos_notarization: 'not-applicable',
          macos_developer_id_subject: null,
        },
      },
    ],
  };
}

function nativeDescriptor(candidateValue, publisherHeadSha) {
  return {
    schema_version: 1,
    descriptor_id: `${candidateValue.app_id}@${candidateValue.version}`,
    publisher_submission: {
      pull_number: 42,
      path: `submissions/${candidateValue.publisher.github_namespace}/${candidateValue.app_id}/${candidateValue.version}.json`,
      head_sha: publisherHeadSha,
    },
    admission: {
      ordinary_release_proof: true,
      trust_tier: 'community',
      build_assurance: 'developer-attested',
      dependency_assurance: {
        lockfile_reviewed: true,
        sbom_ref: null,
      },
      review: {
        decision: 'approved',
        adjudicator_login: 'registry-maintainer',
        adjudicator_actor_id: 9876,
        reason_code: 'approved-initial',
        decided_at: '2026-11-29T00:00:00Z',
      },
    },
    candidate: candidateValue,
  };
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimi-registry-storefront-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (relative, data) => writeJson(root, relative, data);
  await write('storefront/taxonomy.json', {
    schema_version: 2,
    genres: [{ id: 'lifestyle', slug: 'lifestyle', label: labels, description: labels, icon_token: 'leaf', display_order: 1 }],
    tags: [{ id: 'gardening', label: labels, group: 'experience' }],
  });
  await write('publishers/garden.json', {
    schema_version: 2,
    publisher_id: 'garden',
    github_namespaces: ['garden'],
    display_name: labels,
    website_url: 'https://example.com',
    support_url: 'https://example.com/help',
    verification_tier: 'community',
  });
  const product = {
    schema_version: 2,
    app_id: 'garden.studio',
    slug: 'studio',
    display_name: 'Garden',
    visibility: 'public',
    origin: 'community',
    publisher: 'garden',
    publisher_id: 'garden',
    repository_id: 123,
    repository: 'https://github.com/garden/studio',
    license: 'MIT',
    kill_switch: { active: false, revision: 0, reason: null },
    distribution_modes: ['bundled'],
    bundled_target: { bundled_in: 'nimi-home-desktop', min_host_version: '2.0.0' },
  };
  const state = { products: new Map([[product.app_id, { product, releases: new Map() }]]) };
  return { root, product, write, compile: (options) => compileCatalog(root, state, { apps: {} }, validators, options) };
}

test('a bundled public product is discoverable without a native descriptor, and stale projections are detected', async (t) => {
  const { root, product, compile } = await fixture(t);
  const initial = await compile();
  const catalog = initial.get('catalog.json');
  const [card] = catalog.products;
  assert.equal(card.app_id, product.app_id);
  assert.deepEqual(card.pc_targets, []);
  assert.deepEqual(card.distribution_modes, ['bundled']);
  assert.equal(card.bundled_target.min_host_version, '2.0.0');
  assert.deepEqual(initial.get('apps/studio.json').product, card);
  await projectCatalog(root, initial, true);
  await projectCatalog(root, await compile());
  product.visibility = 'hidden';
  const hidden = await compile();
  assert.deepEqual(hidden.get('catalog.json').products, []);
  assert.notEqual(catalog.revision, hidden.get('catalog.json').revision);
  await assert.rejects(projectCatalog(root, hidden), /Regenerate catalog projection/);
  await projectCatalog(root, hidden, true);
  await projectCatalog(root, await compile());
});

test('an existing placement cannot prevent an emergency suspension, and a new placement requires approved artwork', async (t) => {
  const { product, compile, write } = await fixture(t);
  await write('storefront/home.json', {
    schema_version: 2,
    hero_spotlight: [{ id: 'garden', app_id: product.app_id, eyebrow: labels, headline: labels, subheadline: labels }],
    shelves: [
      { id: 'collection', kind: 'featured', layout: 'capsule-row', title: labels, app_ids: [product.app_id], max_items: 1 },
      { id: 'latest', kind: 'new-releases', layout: 'capsule-row', title: labels, max_items: 4 },
    ],
  });
  await assert.rejects(compile({ validatePlacement: true }), /Spotlight requires a public storefront and wordmark/);
  product.kill_switch = { active: true, revision: 1, reason: 'suspended' };
  const suspended = await compile();
  assert.equal(suspended.get('catalog.json').products[0].blocked, true);
  assert.deepEqual(suspended.get('home.json').hero_spotlight, []);
  assert.deepEqual(
    suspended.get('home.json').shelves.map((s) => s.id),
    ['latest'],
  );
  await assert.rejects(compile({ validatePlacement: true }), /Spotlight requires a public storefront and wordmark/);
});

test('real Git native release finalization PR allows regenerated catalog projections while rejecting publisher projection edits', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimi-registry-native-proj-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Registry Test');
  git(root, 'config', 'user.email', 'registry-test@example.invalid');
  git(root, 'config', 'core.autocrlf', 'false');

  await writeJson(root, 'index.json', { schema_version: 1, apps: {} });
  await writeJson(root, 'storefront/taxonomy.json', {
    schema_version: 2,
    genres: [{ id: 'lifestyle', slug: 'lifestyle', label: labels, description: labels, icon_token: 'leaf', display_order: 1 }],
    tags: [{ id: 'gardening', label: labels, group: 'experience' }],
  });
  await writeJson(root, 'publishers/publisher.json', {
    schema_version: 2,
    publisher_id: 'publisher',
    github_namespaces: ['publisher'],
    display_name: labels,
    website_url: 'https://example.com',
    support_url: 'https://example.com/help',
    verification_tier: 'community',
  });
  const baseState = await readProducts(root, validators);
  await projectSources(root, baseState.snapshot, true);
  const baseIndex = JSON.parse(await readFile(path.join(root, 'index.json'), 'utf8'));
  await projectCatalog(root, await compileCatalog(root, baseState, baseIndex, validators), true);
  const baseSha = commit(root, 'base with storefront taxonomy and catalog projections');

  // 1. Clean publisher commit adding only the submission file.
  const cand = nativeCandidate();
  const submissionPath = `submissions/${cand.publisher.github_namespace}/${cand.app_id}/${cand.version}.json`;
  await writeJson(root, submissionPath, { schema_version: 1, candidate: cand });
  const publisherHeadSha = commit(root, 'publisher submission');

  const submissionResult = await validatePullRequestTransition({
    root,
    gitRoot: root,
    schemaRoot,
    baseSha,
    headSha: publisherHeadSha,
    context: { headOwner: 'publisher' },
  });
  assert.equal(submissionResult.mode, 'publisher-submission');

  // 2. Maintainer finalization commit updating descriptor, index, new product, and regenerated catalog projections.
  const desc = nativeDescriptor(cand, publisherHeadSha);
  const descriptorPath = `descriptors/${cand.app_id}/${cand.version}.json`;
  const nextIndex = {
    schema_version: 1,
    apps: {
      [cand.app_id]: {
        display_name: cand.display_name,
        visibility: 'public',
        admission_status: 'approved',
        origin: 'community',
        kill_switch: { active: false, reason: null, revision: 0 },
        latest_admitted_release_by_target: {
          'windows-x86_64': {
            descriptor_id: desc.descriptor_id,
            path: descriptorPath,
          },
        },
      },
    },
  };
  await rm(path.join(root, ...submissionPath.split('/')));
  await writeJson(root, descriptorPath, desc);
  await writeJson(root, `products/${cand.app_id}/product.json`, {
    app_id: cand.app_id,
    slug: 'example-app',
    display_name: cand.display_name,
    publisher: cand.publisher.github_namespace,
    repository: cand.source.repository,
    repository_id: 101,
    owner_id: 11,
    license: 'MIT',
    schema_version: 2, publisher_id: 'publisher', distribution_modes: ['desktop'],
    visibility: 'public',
    origin: 'community',
    kill_switch: { active: false, reason: null, revision: 0 },
  });
  await writeJson(root, 'index.json', nextIndex);

  // First prove omitting catalog projection regeneration fails closed.
  const staleHeadSha = commit(root, 'maintainer finalization without catalog projection');
  const finalizerContext = {
    pullNumber: 42,
    actorLogin: 'registry-maintainer',
    actorId: 9876,
    finalizerPermission: 'maintain',
    candidateCheckPassed: true,
  };
  await assert.rejects(
    validatePullRequestTransition({
      root,
      gitRoot: root,
      schemaRoot,
      baseSha,
      headSha: staleHeadSha,
      context: finalizerContext,
    }),
    /Regenerate catalog projection/u,
  );

  // Now regenerate catalog projections cleanly on top of publisherHeadSha.
  git(root, 'reset', '--soft', publisherHeadSha);
  const nextState = await readProducts(root, validators);
  await projectCatalog(root, await compileCatalog(root, nextState, nextIndex, validators), true);
  const finalHeadSha = commit(root, 'maintainer finalization with regenerated catalog projections');

  const finalResult = await validatePullRequestTransition({
    root,
    gitRoot: root,
    schemaRoot,
    baseSha,
    headSha: finalHeadSha,
    context: finalizerContext,
  });
  assert.equal(finalResult.mode, 'maintainer-finalization');
  assert.equal(finalResult.descriptorPath, descriptorPath);
  const projectedApp = JSON.parse(await readFile(path.join(root, 'projections/catalog/v2/apps/example-app.json'), 'utf8'));
  assert.deepEqual(projectedApp.product.pc_targets, ['windows-x86_64']);

  // 3. Prove a publisher commit touching projections/catalog/v2/** is REJECTED at both submission and finalization stages.
  git(root, 'checkout', '-b', 'bad-publisher-pr', baseSha);
  await writeJson(root, submissionPath, { schema_version: 1, candidate: cand });
  const catalogPath = path.join(root, 'projections/catalog/v2/catalog.json');
  const tampered = JSON.parse(await readFile(catalogPath, 'utf8'));
  tampered.revision = '0'.repeat(64);
  await writeJson(root, 'projections/catalog/v2/catalog.json', tampered);
  const badPublisherSha = commit(root, 'publisher tampers with catalog projection');

  await assert.rejects(
    validatePullRequestTransition({
      root,
      gitRoot: root,
      schemaRoot,
      baseSha,
      headSha: badPublisherSha,
      context: { headOwner: 'publisher' },
    }),
    /publisher candidate PR must add exactly one submission file/u,
  );

  // Even if maintainer finalizes and fixes the projection, publisher's base..publisherHeadSha diff is still rejected.
  const badDesc = nativeDescriptor(cand, badPublisherSha);
  await rm(path.join(root, ...submissionPath.split('/')));
  await writeJson(root, descriptorPath, badDesc);
  await writeJson(root, `products/${cand.app_id}/product.json`, {
    app_id: cand.app_id,
    slug: 'example-app',
    display_name: cand.display_name,
    publisher: cand.publisher.github_namespace,
    repository: cand.source.repository,
    repository_id: 101,
    owner_id: 11,
    license: 'MIT',
    schema_version: 2, publisher_id: 'publisher', distribution_modes: ['desktop'],
    visibility: 'public',
    origin: 'community',
    kill_switch: { active: false, reason: null, revision: 0 },
  });
  await writeJson(root, 'index.json', nextIndex);
  const badNextState = await readProducts(root, validators);
  await projectCatalog(root, await compileCatalog(root, badNextState, nextIndex, validators), true);
  const badFinalSha = commit(root, 'maintainer finalization over bad publisher commit');

  await assert.rejects(
    validatePullRequestTransition({
      root,
      gitRoot: root,
      schemaRoot,
      baseSha,
      headSha: badFinalSha,
      context: finalizerContext,
    }),
    /checked publisher candidate changed unexpected paths/u,
  );
});

test('app-info localization requires canonical en default_locale in locales and allows optional non-default introduction_markdown', () => {
  function buildAppInfo(localization) {
    const declaration = {
      app_id: 'publisher.example-app',
      version: '1.2.3',
      display_name: 'Example',
      app_access: [],
      capability_contract_refs: [],
      storage_policy: { kind: 'nimi-mediated-default', os_storage_disclosure: null },
    };
    const info = {
      ...declaration,
      format: 'nimi.app-info/v1',
      target_id: 'macos-aarch64',
      summary: 'An example application.',
      carriers: ['native'],
      surface_tone: 'dark',
      access_mode: 'auth-required',
      ai_slots: [],
      icon: {
        media_type: 'image/png',
        data_base64: PNG.sync.write({ width: 128, height: 128, data: Buffer.alloc(128 * 128 * 4, 255) }).toString('base64'),
      },
      readme_markdown: 'Use the App.',
      release_notes_markdown: 'Initial release.',
      license: { identifier: 'MIT', text: 'MIT license text' },
      author: '',
      homepage_url: '',
      support_url: '',
      ...(localization !== undefined ? { localization } : {}),
    };
    const raw = Buffer.from(JSON.stringify(info));
    const candidate = { ...declaration, source: { license: { spdx_expression: 'MIT' } } };
    const target = {
      target_id: 'macos-aarch64',
      app_info: { size: raw.length, sha256: createHash('sha256').update(raw).digest('hex') },
    };
    return { raw, candidate, target };
  }

  // Non-default locale may omit introduction_markdown while canonical en includes it.
  {
    const { raw, candidate, target } = buildAppInfo({
      default_locale: 'en',
      locales: {
        en: { display_name: 'Example App', summary: 'English summary', introduction_markdown: 'Full English intro.' },
        zh: { display_name: '示例应用', summary: '中文简介' },
      },
    });
    const parsed = validatePublishedAppInfo(raw, candidate, target);
    assert.equal(parsed.localization.default_locale, 'en');
    assert.equal(parsed.localization.locales.zh.introduction_markdown, undefined);
  }

  // Non-default locale may also supply a valid introduction_markdown.
  {
    const { raw, candidate, target } = buildAppInfo({
      default_locale: 'en',
      locales: {
        en: { display_name: 'Example App', summary: 'English summary', introduction_markdown: 'Full English intro.' },
        zh: { display_name: '示例应用', summary: '中文简介', introduction_markdown: '完整中文介绍。' },
      },
    });
    assert.equal(validatePublishedAppInfo(raw, candidate, target).localization.locales.zh.introduction_markdown, '完整中文介绍。');
  }

  // Non-en default_locale must be rejected under v2 single-track localization.
  {
    const { raw, candidate, target } = buildAppInfo({
      default_locale: 'zh',
      locales: {
        zh: { display_name: '示例应用', summary: '中文简介', introduction_markdown: '完整中文介绍。' },
        en: { display_name: 'Example App', summary: 'English summary', introduction_markdown: 'Full English intro.' },
      },
    });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /App info localization is invalid/u);
  }

  // Missing en key in locales must be rejected.
  {
    const { raw, candidate, target } = buildAppInfo({
      default_locale: 'en',
      locales: {
        zh: { display_name: '示例应用', summary: '中文简介', introduction_markdown: '完整中文介绍。' },
      },
    });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /localization default_locale/u);
  }

  // Default en locale missing introduction_markdown must be rejected.
  {
    const { raw, candidate, target } = buildAppInfo({
      default_locale: 'en',
      locales: {
        en: { display_name: 'Example App', summary: 'English summary' },
        zh: { display_name: '示例应用', summary: '中文简介', introduction_markdown: '完整中文介绍。' },
      },
    });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /localized introduction/u);
  }

  // Invalid (empty or null) non-default introduction_markdown must still be rejected.
  for (const badIntro of ['', null]) {
    const { raw, candidate, target } = buildAppInfo({
      default_locale: 'en',
      locales: {
        en: { display_name: 'Example App', summary: 'English summary', introduction_markdown: 'Full English intro.' },
        zh: { display_name: '示例应用', summary: '中文简介', introduction_markdown: badIntro },
      },
    });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /localized introduction/u);
  }
});

test('bundled v2 products project bundled distribution_modes, home filters blocked/withdrawn apps, and shelves enforce carrier eligibility', async (t) => {
  // 1. Self-contained temp-dir fixture verifying bundled v2 schema, projection, and validateRegistryTree.
  const bundledRoot = await mkdtemp(path.join(os.tmpdir(), 'nimi-registry-bundled-v2-'));
  t.after(() => rm(bundledRoot, { recursive: true, force: true }));
  await writeJson(bundledRoot, 'index.json', { schema_version: 1, apps: {} });
  await writeJson(bundledRoot, 'storefront/taxonomy.json', {
    schema_version: 2,
    genres: [{ id: 'lifestyle', slug: 'lifestyle', label: labels, description: labels, icon_token: 'leaf', display_order: 1 }],
    tags: [{ id: 'gardening', label: labels, group: 'experience' }],
  });
  await writeJson(bundledRoot, 'publishers/nimi-official.json', {
    schema_version: 2,
    publisher_id: 'nimi-official',
    github_namespaces: ['nimiplatform'],
    display_name: { en: 'Nimi', zh: 'Nimi 官方' },
    website_url: 'https://nimi.ai',
    support_url: 'https://github.com/nimiplatform',
    verification_tier: 'first-party',
    avatar: null,
  });
  const bundledFixture = {
    schema_version: 2,
    app_id: 'nimi.bundled-demo',
    slug: 'bundled-demo',
    display_name: 'Bundled Demo',
    publisher: 'nimiplatform',
    publisher_id: 'nimi-official',
    repository: 'https://github.com/nimiplatform/nimi',
    license: 'MIT',
    visibility: 'public',
    distribution_modes: ['bundled'],
    bundled_target: { bundled_in: 'nimi-home-desktop', min_host_version: '0.2.5-rc.0+build.1' },
    kill_switch: { active: false, revision: 0, reason: null },
    repository_id: 1165639035,
    owner_id: 263632129,
    origin: 'nimi-official',
  };
  assert.equal(validators.product(bundledFixture), true);
  assert.equal(validators.product({ ...bundledFixture, summary: labels }), false);
  await writeJson(bundledRoot, 'products/nimi.bundled-demo/product.json', bundledFixture);

  const bundledState = await readProducts(bundledRoot, validators);
  await projectSources(bundledRoot, bundledState.snapshot, true);
  const bundledIndex = JSON.parse(await readFile(path.join(bundledRoot, 'index.json'), 'utf8'));
  const bundledOutputs = await compileCatalog(bundledRoot, bundledState, bundledIndex, validators);
  await projectCatalog(bundledRoot, bundledOutputs, true);
  assert.deepEqual(await validateRegistryTree(bundledRoot, { schemaRoot }), {
    descriptors: 0,
    submissions: 0,
    apps: 0,
  });

  const bundledDetail = JSON.parse(
    await readFile(path.join(bundledRoot, 'projections/catalog/v2/apps/bundled-demo.json'), 'utf8'),
  );
  assert.deepEqual(bundledDetail.product.distribution_modes, ['bundled']);
  assert.deepEqual(bundledDetail.product.bundled_target, {
    bundled_in: 'nimi-home-desktop',
    min_host_version: '0.2.5-rc.0+build.1',
  });
  const bundledCatalog = JSON.parse(
    await readFile(path.join(bundledRoot, 'projections/catalog/v2/catalog.json'), 'utf8'),
  );
  const bundledCard = bundledCatalog.products.find((p) => p.app_id === 'nimi.bundled-demo');
  assert.deepEqual(bundledCard?.distribution_modes, ['bundled']);
  assert.deepEqual(bundledCard?.bundled_target, {
    bundled_in: 'nimi-home-desktop',
    min_host_version: '0.2.5-rc.0+build.1',
  });

  // 2. Multi-carrier curation + blocked/withdrawn projection filtering.
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimi-registry-shelves-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeJson(root, 'storefront/taxonomy.json', {
    schema_version: 2,
    genres: [{ id: 'lifestyle', slug: 'lifestyle', label: labels, description: labels, icon_token: 'leaf', display_order: 1 }],
    tags: [{ id: 'gardening', label: labels, group: 'experience' }],
  });
  await writeJson(root, 'publishers/garden.json', {
    schema_version: 2,
    publisher_id: 'garden',
    github_namespaces: ['garden'],
    display_name: labels,
    website_url: 'https://example.com',
    support_url: 'https://example.com/help',
    verification_tier: 'community',
  });

  const bundledApp = {
    schema_version: 2,
    app_id: 'garden.bundled',
    slug: 'bundled',
    display_name: 'Bundled App',
    visibility: 'public',
    origin: 'community',
    publisher: 'garden',
    publisher_id: 'garden',
    repository_id: 201,
    repository: 'https://github.com/garden/bundled',
    license: 'MIT',
    kill_switch: { active: false, revision: 0, reason: null },
    distribution_modes: ['bundled'],
    bundled_target: { bundled_in: 'nimi-home-desktop', min_host_version: '0.2.5-rc.15' },
  };
  const webApp = {
    schema_version: 2,
    app_id: 'garden.web',
    slug: 'web',
    display_name: 'Web App',
    visibility: 'public',
    origin: 'community',
    publisher: 'garden',
    publisher_id: 'garden',
    repository_id: 202,
    repository: 'https://github.com/garden/web',
    license: 'MIT',
    kill_switch: { active: false, revision: 0, reason: null },
    distribution_modes: ['hosted-web'],
  };
  const suspendedApp = {
    schema_version: 2,
    app_id: 'garden.paused',
    slug: 'paused',
    display_name: 'Paused App',
    visibility: 'public',
    origin: 'community',
    publisher: 'garden',
    publisher_id: 'garden',
    repository_id: 203,
    repository: 'https://github.com/garden/paused',
    license: 'MIT',
    kill_switch: { active: false, revision: 0, reason: null },
    distribution_modes: ['bundled'],
    bundled_target: { bundled_in: 'nimi-home-desktop', min_host_version: '0.2.5-rc.15' },
  };

  for (const prod of [bundledApp, webApp, suspendedApp]) {
    const sf = storefrontReleaseRecord(prod);
    await writeJson(root, `products/${prod.app_id}/storefront/active.json`, sf.active);
    await writeJson(root, `products/${prod.app_id}/storefront/releases/1.json`, sf.release);
  }

  const state = {
    products: new Map([
      [bundledApp.app_id, { product: bundledApp, releases: new Map() }],
      [webApp.app_id, { product: webApp, hosted: { capability_contract_refs: [] }, releases: new Map([['1.0.0', {}]]) }],
      [suspendedApp.app_id, { product: suspendedApp, releases: new Map() }],
    ]),
  };

  // Mismatched carrier in instant-web-play must fail validatePlacement.
  await writeJson(root, 'storefront/home.json', {
    schema_version: 2,
    hero_spotlight: [{ id: 'spot-1', app_id: bundledApp.app_id, eyebrow: labels, headline: labels, subheadline: labels }],
    shelves: [
      { id: 'web-shelf', kind: 'instant-web-play', layout: 'capsule-row', title: labels, app_ids: [bundledApp.app_id], max_items: 4 },
    ],
  });
  await assert.rejects(
    compileCatalog(root, state, { apps: {} }, validators, { validatePlacement: true }),
    /Instant web shelf requires hosted-web carrier/u,
  );

  // Mismatched carrier in bundled-core must fail validatePlacement.
  await writeJson(root, 'storefront/home.json', {
    schema_version: 2,
    hero_spotlight: [{ id: 'spot-1', app_id: bundledApp.app_id, eyebrow: labels, headline: labels, subheadline: labels }],
    shelves: [
      { id: 'bundled-shelf', kind: 'bundled-core', layout: 'capsule-row', title: labels, app_ids: [webApp.app_id], max_items: 4 },
    ],
  });
  await assert.rejects(
    compileCatalog(root, state, { apps: {} }, validators, { validatePlacement: true }),
    /Bundled shelf requires bundled carrier/u,
  );

  // Matching carriers pass validatePlacement, and suspending one app filters it cleanly out of projected home.json.
  await writeJson(root, 'storefront/home.json', {
    schema_version: 2,
    hero_spotlight: [
      { id: 'spot-active', app_id: bundledApp.app_id, eyebrow: labels, headline: labels, subheadline: labels },
      { id: 'spot-paused', app_id: suspendedApp.app_id, eyebrow: labels, headline: labels, subheadline: labels },
    ],
    shelves: [
      { id: 'web-shelf', kind: 'instant-web-play', layout: 'capsule-row', title: labels, app_ids: [webApp.app_id], max_items: 4 },
      { id: 'bundled-shelf', kind: 'bundled-core', layout: 'capsule-row', title: labels, app_ids: [bundledApp.app_id, suspendedApp.app_id], max_items: 4 },
      { id: 'paused-only', kind: 'featured', layout: 'capsule-row', title: labels, app_ids: [suspendedApp.app_id], max_items: 2 },
      { id: 'dynamic-new', kind: 'new-releases', layout: 'capsule-row', title: labels, max_items: 6 },
    ],
  });

  const clean = await compileCatalog(root, state, { apps: {} }, validators, { validatePlacement: true });
  assert.equal(clean.get('home.json').hero_spotlight.length, 2);
  assert.equal(clean.get('home.json').shelves.length, 4);

  // Emergency suspension of suspendedApp (validatePlacement: false):
  suspendedApp.kill_switch = { active: true, revision: 1, reason: 'emergency' };
  const filtered = await compileCatalog(root, state, { apps: {} }, validators);
  const home = filtered.get('home.json');
  assert.deepEqual(
    home.hero_spotlight.map((s) => s.app_id),
    [bundledApp.app_id],
  );
  assert.deepEqual(
    home.shelves.map((s) => ({ id: s.id, app_ids: s.app_ids })),
    [
      { id: 'web-shelf', app_ids: [webApp.app_id] },
      { id: 'bundled-shelf', app_ids: [bundledApp.app_id] },
      { id: 'dynamic-new', app_ids: undefined },
    ],
  );
});

test('refactored storefront schemas enforce optional-not-nullable shelf fields, length caps, and taxonomy checks', () => {
  assert.equal(
    validators.storefrontHome({
      schema_version: 2,
      hero_spotlight: [{ id: 'spot', app_id: 'garden.studio', eyebrow: labels, headline: labels, subheadline: labels }],
      shelves: [{ id: 'shelf', kind: 'featured', layout: 'capsule-row', title: labels, max_items: 4 }],
    }),
    true,
  );
  assert.equal(
    validators.storefrontHome({
      schema_version: 2,
      hero_spotlight: [{ id: 'spot', app_id: 'garden.studio', eyebrow: labels, headline: labels, subheadline: labels }],
      shelves: [{ id: 'shelf', kind: 'featured', layout: 'capsule-row', title: labels, genre_id: null, max_items: 4 }],
    }),
    false,
  );
  assert.equal(
    validators.storefrontHome({
      schema_version: 2,
      hero_spotlight: [{ id: 'spot', app_id: 'garden.studio', eyebrow: labels, headline: labels, subheadline: labels }],
      shelves: [{ id: 'shelf', kind: 'featured', layout: 'capsule-row', title: labels, subtitle: null, max_items: 4 }],
    }),
    false,
  );
  assert.equal(
    validators.storefrontHome({
      schema_version: 2,
      hero_spotlight: [{ id: 'spot', app_id: 'garden.studio', eyebrow: { en: 'x'.repeat(61), zh: '长' }, headline: labels, subheadline: labels }],
      shelves: [{ id: 'shelf', kind: 'featured', layout: 'capsule-row', title: labels, max_items: 4 }],
    }),
    false,
  );

  const taxonomy = { genres: [{ id: 'ai-games' }, { id: 'lifestyle' }], tags: [{ id: 'local-first' }] };
  validateStorefrontTaxonomyRefs(taxonomy, { primary_genre: 'ai-games', secondary_genres: ['lifestyle'], tag_ids: ['local-first'] }, 'demo.app');
  assert.throws(
    () => validateStorefrontTaxonomyRefs(taxonomy, { primary_genre: 'unknown', secondary_genres: [], tag_ids: ['local-first'] }, 'demo.app'),
    /unknown genre or tag/u,
  );
  assert.throws(
    () => validateStorefrontTaxonomyRefs(taxonomy, { primary_genre: 'ai-games', secondary_genres: ['ai-games'], tag_ids: ['local-first'] }, 'demo.app'),
    /unknown genre or tag/u,
  );
  assert.throws(
    () => validateStorefrontTaxonomyRefs(taxonomy, { primary_genre: 'ai-games', secondary_genres: [], tag_ids: ['missing-tag'] }, 'demo.app'),
    /unknown genre or tag/u,
  );
});
