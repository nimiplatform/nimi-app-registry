import { seedCatalog, refreshCatalog } from './catalog-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateHostedTransition } from '../scripts/hosted-review.mjs';
import { loadValidators, validatePullRequestTransition } from '../scripts/registry-validation.mjs';
import { classifyChangedPaths, validatePullRequestCli } from '../scripts/validate-registry.mjs';

test('product and index schemas require origin and enforce origin and upstream pairing', async () => {
  const validators = await loadValidators();
  const baseProduct = {
    app_id: 'nimi.shijing',
    slug: 'shijing',
    display_name: '时镜',
    publisher: 'nimiplatform',
    repository: 'https://github.com/nimiplatform/nimiapp-shijing',
    owner_id: 1,
    repository_id: 2,
    license: 'MIT',
    schema_version: 2, publisher_id: 'nimi-official', distribution_modes: ['desktop'],
    visibility: 'public',
    kill_switch: { active: false, reason: null, revision: 0 },
  };
  assert.equal(validators.product(baseProduct), false);
  assert.equal(validators.product({ ...baseProduct, origin: 'nimi-official' }), true);
  for (const slug of ['www', 'docs', 'send', 'avatar', 'admin', 'auth', 'login', 'account', 'realm', 'registry', 'status']) {
    assert.equal(validators.product({ ...baseProduct, slug, origin: 'nimi-official' }), false, slug);
  }
  assert.equal(validators.product({ ...baseProduct, origin: 'open-source-adapted' }), false);
  assert.equal(
    validators.product({
      ...baseProduct,
      origin: 'open-source-adapted',
      upstream: { name: 'Upstream', url: 'https://github.com/org/repo' },
    }),
    true,
  );
  assert.equal(
    validators.product({
      ...baseProduct,
      origin: 'nimi-official',
      upstream: { name: 'Upstream', url: 'https://github.com/org/repo' },
    }),
    false,
  );
});

test('hosted review supports controlled multi-product origin projection and blocks native product summary edits', async () => {
  const prodBase = {
    app_id: 'nimi.shijing',
    slug: 'shijing',
    display_name: '时镜',
    publisher: 'nimiplatform',
    repository: 'https://github.com/nimiplatform/nimiapp-shijing',
    owner_id: 1,
    repository_id: 2,
    license: 'MIT',
    schema_version: 2, publisher_id: 'nimi-official', distribution_modes: ['desktop'],
    visibility: 'public',
    kill_switch: { active: false, reason: null, revision: 0 },
  };
  const prodNext = { ...prodBase, origin: 'nimi-official' };
  const idxBase = {
    schema_version: 1,
    apps: {
      'nimi.shijing': {
        display_name: '时镜',
        visibility: 'public',
        admission_status: 'approved',
        kill_switch: { active: false, reason: null, revision: 0 },
        latest_admitted_release_by_target: {
          'windows-x86_64': { descriptor_id: 'nimi.shijing@0.1.10', path: 'descriptors/nimi.shijing/0.1.10.json' },
        },
      },
    },
  };
  const idxNext = structuredClone(idxBase);
  idxNext.apps['nimi.shijing'].origin = 'nimi-official';
  const context = { finalizerPermission: 'maintain', actorLogin: 'alice', actorId: 7 };
  const state = { products: new Map([['nimi.shijing', { product: prodNext, sources: new Map(), releases: new Map() }]]) };

  const result = validateHostedTransition(
    [{ status: 'M', path: 'products/nimi.shijing/product.json' }, { status: 'M', path: 'index.json' }],
    state,
    context,
    (name) => (name === 'index.json' ? structuredClone(idxBase) : structuredClone(prodBase)),
    (name) => (name === 'index.json' ? structuredClone(idxNext) : structuredClone(prodNext)),
  );
  assert.equal(result.mode, 'attribution-projection');
  assert.deepEqual(result.attributed, ['nimi.shijing']);

  // The product schema alone owns this boundary; presentation copy belongs to the reviewed revision.
  const validators = await loadValidators();
  assert.equal(validators.product({ ...prodNext, summary: { en: 'Independent edit' } }), false);
});

test('validatePullRequestCli dispatches attribution-projection without reading a candidate or hitting GitHub Releases', async (t) => {
  const repoDir = await mkdtemp(path.join(tmpdir(), 'nimi-reg-attr-cli-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  const schemaSrc = path.resolve(import.meta.dirname, '..', 'schema');
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const writeJson = async (rel, data) => {
    const file = path.join(repoDir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(data, null, 2) + '\n');
  };

  git('init', '-qb', 'main');
  git('config', 'user.name', 'Maintainer');
  git('config', 'user.email', 'maintainer@nimi.ai');
  seedCatalog(repoDir, 'nimiplatform');
  await cp(schemaSrc, path.join(repoDir, 'schema'), { recursive: true });

  const prodBase = {
    app_id: 'nimi.shijing',
    slug: 'shijing',
    display_name: '时镜',
    publisher: 'nimiplatform',
    repository: 'https://github.com/nimiplatform/nimiapp-shijing',
    owner_id: 1,
    repository_id: 2,
    license: 'MIT',
    schema_version: 2, publisher_id: 'nimiplatform', distribution_modes: [],
    visibility: 'hidden',
    origin: 'community',
    kill_switch: { active: false, reason: null, revision: 0 },
  };
  await writeJson('products/nimi.shijing/product.json', prodBase);
  await writeJson('index.json', {
    schema_version: 1,
    apps: {},
  });
  refreshCatalog(repoDir);
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');

  await writeJson('products/nimi.shijing/product.json', { ...prodBase, origin: 'nimi-official' });
  git('add', '.');
  git('commit', '-qm', 'backfill origin');
  const headSha = git('rev-parse', 'HEAD');

  assert.equal(classifyChangedPaths(['products/nimi.shijing/product.json', 'index.json']), 'hosted-review');

  const cliResult = await validatePullRequestCli(
    { root: repoDir, gitRoot: repoDir, schemaRoot: path.join(repoDir, 'schema'), base: baseSha, head: headSha },
    {
      pullRequestContext: async () => ({
        pullNumber: 1,
        headOwner: 'nimiplatform',
        actorLogin: 'alice',
        actorId: 7,
        finalizerPermission: 'maintain',
        candidateCheckPassed: false,
        token: '',
      }),
      validatePullRequestTransition,
      validatePublishedGitHubCandidate: async () => {
        throw new Error('attribution-projection must never fetch a publisher Release candidate');
      },
    },
  );
  assert.equal(cliResult.ok, true);
  assert.equal(cliResult.mode, 'attribution-projection');
  assert.equal(cliResult.external, null);
  assert.deepEqual(cliResult.transition.attributed, ['nimi.shijing']);
});

test('submission schema rejects retired v1 storefront_media and required_standardized_feature_refs fields', async () => {
  const validators = await loadValidators();
  const baseCandidate = {
    app_id: 'publisher.example-app',
    display_name: 'Example App',
    version: '1.2.3',
    publisher: {
      github_namespace: 'publisher',
      namespace_kind: 'organization',
      assurance: 'pseudonymous',
      verified_domain_ref: null,
      kyc_ref: null,
    },
    source: {
      repository: 'https://github.com/publisher/example-app',
      license: { spdx_expression: 'MIT', files: [{ path: 'LICENSE', sha256: 'a'.repeat(64) }] },
    },
    release: {
      tag: 'v1.2.3',
      tag_protection_ref: 'https://api.github.com/repos/publisher/example-app/rulesets/100',
      commit_sha: 'b'.repeat(40),
      release_id: 123,
      release_url: 'https://github.com/publisher/example-app/releases/tag/v1.2.3',
      release_notes_url: 'https://github.com/publisher/example-app/releases/tag/v1.2.3',
      immutable: true,
      prerelease: false,
    },
    aggregate: {
      asset_id: 456,
      asset_name: 'publisher.example-app-1.2.3.candidate.json',
      asset_url: 'https://github.com/publisher/example-app/releases/download/v1.2.3/publisher.example-app-1.2.3.candidate.json',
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
    storage_policy: { kind: 'nimi-mediated-default', os_storage_disclosure: null },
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
    targets: [{
      app_info: {
        asset_id: 790,
        asset_name: 'publisher.example-app-1.2.3-windows-x86_64.app-info.json',
        asset_url: 'https://github.com/publisher/example-app/releases/download/v1.2.3/publisher.example-app-1.2.3-windows-x86_64.app-info.json',
        size: 1024,
        sha256: 'e'.repeat(64),
      },
      target_id: 'windows-x86_64',
      os: 'windows',
      arch: 'x86_64',
      asset_id: 789,
      asset_name: 'publisher.example-app-1.2.3-windows-x86_64.nimiapp',
      asset_url: 'https://github.com/publisher/example-app/releases/download/v1.2.3/publisher.example-app-1.2.3-windows-x86_64.nimiapp',
      size: 2000,
      sha256: 'd'.repeat(64),
      runtime_entry: 'payload/example-app.exe',
      provenance_attestation_refs: [`https://api.github.com/repos/publisher/example-app/attestations/sha256:${'d'.repeat(64)}`],
      execution_profile_ref: 'windows-user-mode-as-invoker-v1',
      native_trust: {
        signing_subject: null,
        observed_subject: null,
        entitlements_ref: null,
        windows_code_signing: 'unsigned',
        macos_notarization: 'not-applicable',
        macos_developer_id_subject: null,
      },
    }],
  };
  assert.equal(validators.submission({ schema_version: 1, candidate: baseCandidate }), true);
  assert.equal(validators.submission({ schema_version: 1, candidate: { ...baseCandidate, required_standardized_feature_refs: [] } }), false);
  assert.equal(validators.submission({
    schema_version: 1,
    candidate: {
      ...baseCandidate,
      storefront_media: {
        asset_id: 900,
        asset_name: 'publisher.example-app-1.2.3-storefront-media.zip',
        asset_url: 'https://github.com/publisher/example-app/releases/download/v1.2.3/publisher.example-app-1.2.3-storefront-media.zip',
        size: 1024,
        sha256: 'f'.repeat(64),
      },
    },
  }), false);
});
