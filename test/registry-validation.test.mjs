import { seedCatalog, seedRealmSnapshot, refreshCatalog } from './catalog-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  RegistryValidationError,
  validatePullRequestTransition,
  validateRegistryTree,
} from '../scripts/registry-validation.mjs';
import { validatePayloadLinks } from '@nimiplatform/app-tools/payload-links';
import { validateAggregate } from '../scripts/github-candidate-validation.mjs';
import { cpSync } from 'node:fs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaRoot = path.join(projectRoot, 'schema');

function writeJson(root, relativePath, value, project = true) {
  const absolute = path.join(root, ...relativePath.split('/'));
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(value, null, 2)}\n`);
  if (relativePath.startsWith('descriptors/') && value.candidate?.app_id) {
    const c = value.candidate, file = 'products/' + c.app_id + '/product.json';
    if (!existsSync(path.join(root, file))) writeJson(root, file, {
      app_id: c.app_id, slug: c.app_id.split('.').at(-1), display_name: c.display_name,
      repository: c.source.repository, publisher: c.publisher.github_namespace, repository_id: 101, owner_id: 11,
      schema_version: 2, publisher_id: c.publisher.github_namespace, distribution_modes: ['desktop'], visibility:'public', origin:'community', license:'MIT', kill_switch:{active:false,reason:null,revision:0}
    });
  }
  if (project && relativePath === 'index.json') refreshCatalog(root);
}

function writePolicy(root, index) {
  const file = 'products/publisher.example-app/product.json';
  const product = JSON.parse(readFileSync(path.join(root, file), 'utf8'));
  writeJson(root, file, { ...product, kill_switch: index.apps[product.app_id].kill_switch });
  writeJson(root, 'index.json', index);
}

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
}

function commit(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

function candidate() {
  return {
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
      license: {
        spdx_expression: 'MIT',
        files: [{ path: 'LICENSE', sha256: 'a'.repeat(64) }],
      },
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
    targets: [{
      app_info: { asset_id: 790, asset_name: 'publisher.example-app-1.2.3-windows-x86_64.app-info.json', asset_url: 'https://github.com/publisher/example-app/releases/download/v1.2.3/publisher.example-app-1.2.3-windows-x86_64.app-info.json', size: 1024, sha256: 'e'.repeat(64) },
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
}

function descriptor(candidateValue, publisherHeadSha, overrides = {}) {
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
        decided_at: '2026-09-04T00:00:00Z',
      },
    },
    candidate: candidateValue,
    ...overrides,
  };
}

function indexFor(descriptorValue) {
  const { candidate: candidateValue } = descriptorValue;
  const descriptorPath = `descriptors/${candidateValue.app_id}/${candidateValue.version}.json`;
  return {
    schema_version: 1,
    apps: {
      [candidateValue.app_id]: {
        display_name: candidateValue.display_name,
        visibility: 'public',
        admission_status: 'approved',
        origin: 'community',
        kill_switch: { active: false, reason: null, revision: 0 },
        latest_admitted_release_by_target: {
          'windows-x86_64': {
            descriptor_id: descriptorValue.descriptor_id,
            path: descriptorPath,
          },
        },
      },
    },
  };
}

function repository(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nimi-registry-test-'));
  seedCatalog(root, 'publisher');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Registry Test');
  git(root, 'config', 'user.email', 'registry-test@example.invalid');
  git(root, 'config', 'core.autocrlf', 'false');
  writeJson(root, 'index.json', { schema_version: 2, apps: {} });
  const baseSha = commit(root, 'registry base');
  return { root, baseSha };
}

function addPublisherSubmission(root, candidateValue = { ...candidate(), safety_profile: safetyProfile() }) {
  const submissionPath = `submissions/${candidateValue.publisher.github_namespace}/${candidateValue.app_id}/${candidateValue.version}.json`;
  writeJson(root, submissionPath, { schema_version: 1, candidate: candidateValue });
  const publisherHeadSha = commit(root, 'publisher submission');
  return { candidateValue, submissionPath, publisherHeadSha };
}

function addFinalization(root, submission, descriptorOverrides = {}) {
  const descriptorValue = descriptor(submission.candidateValue, submission.publisherHeadSha, descriptorOverrides);
  const descriptorPath = `descriptors/${submission.candidateValue.app_id}/${submission.candidateValue.version}.json`;
  rmSync(path.join(root, ...submission.submissionPath.split('/')));
  writeJson(root, descriptorPath, descriptorValue);
  writeJson(root, 'index.json', indexFor(descriptorValue));
  const headSha = commit(root, 'maintainer finalization');
  return { descriptorPath, descriptorValue, headSha };
}

test('empty Registry tree is valid and contains no admission truth', async (t) => {
  const { root } = repository(t);
  writeJson(root, 'index.json', { schema_version: 1, apps: {} });
  const result = await validateRegistryTree(root, { schemaRoot });
  assert.deepEqual(result, { descriptors: 0, submissions: 0, apps: 0 });
});

test('App-owned storage accepts the published app-tools disclosure contract', async (t) => {
  const { root } = repository(t);
  const candidateValue = candidate();
  candidateValue.storage_policy = {
    kind: 'app-owned-os-storage',
    os_storage_disclosure: [{
      path_pattern: '<Electron userData>/inscape.db',
      purpose: 'Local SQLite profiles and observations',
      expected_size_band: 'A few KiB and above, growing with saved records',
    }],
  };
  const approved = descriptor(candidateValue, 'e'.repeat(40));
  const descriptorPath = `descriptors/${candidateValue.app_id}/${candidateValue.version}.json`;
  writeJson(root, descriptorPath, approved);
  writeJson(root, 'index.json', indexFor(approved));
  assert.deepEqual(await validateRegistryTree(root, { schemaRoot }), { descriptors: 1, submissions: 0, apps: 1 });
  delete candidateValue.storage_policy.os_storage_disclosure[0].expected_size_band;
  writeJson(root, descriptorPath, approved);
  await assert.rejects(validateRegistryTree(root, { schemaRoot }), /closed schema/u);
});

test('approved target cannot carry Runtime-owned provenance revision', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nimi-registry-provenance-owner-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  seedRealmSnapshot(root);
  const candidateValue = candidate();
  candidateValue.targets[0].provenance_revision = candidateValue.release.commit_sha;
  const descriptorValue = descriptor(candidateValue, 'e'.repeat(40));
  writeJson(root, `descriptors/${candidateValue.app_id}/${candidateValue.version}.json`, descriptorValue);
  writeJson(root, 'index.json', indexFor(descriptorValue));
  await assert.rejects(
    validateRegistryTree(root, { schemaRoot }),
    /does not match its closed schema/u,
  );
});

test('Release asset locator cannot escape its exact tag or add path segments', async (t) => {
  for (const relativeAsset of [
    '../v9.9.9/evil.nimiapp',
    'nested/evil.nimiapp',
    '%2e%2e/v9.9.9/evil.nimiapp',
  ]) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'nimi-registry-asset-locator-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    seedRealmSnapshot(root);
    const candidateValue = candidate();
    candidateValue.targets[0].asset_name = 'evil.nimiapp';
    candidateValue.targets[0].asset_url = `${candidateValue.source.repository}/releases/download/${candidateValue.release.tag}/${relativeAsset}`;
    const descriptorValue = descriptor(candidateValue, 'e'.repeat(40));
    writeJson(root, `descriptors/${candidateValue.app_id}/${candidateValue.version}.json`, descriptorValue);
    writeJson(root, 'index.json', indexFor(descriptorValue));
    await assert.rejects(
      validateRegistryTree(root, { schemaRoot }),
      /exact tagged GitHub Release|exact Release asset|non-canonical path/u,
    );
  }
});

test('publisher PR adds one submission from its own fork namespace', async (t) => {
  const { root, baseSha } = repository(t);
  const submission = addPublisherSubmission(root);
  const result = await validatePullRequestTransition({
    root,
    gitRoot: root,
    schemaRoot,
    baseSha,
    headSha: submission.publisherHeadSha,
    context: { headOwner: 'publisher' },
  });
  assert.equal(result.mode, 'publisher-submission');
  assert.equal(result.submissionPath, submission.submissionPath);
  assert.equal(result.declaration.declared, true);
  assert.equal(result.declaration.baselines[0].previousDescriptorId, null);
  assert.deepEqual(result.declaration.baselines[0].targetIds, ['windows-x86_64']);
});

test('publisher PR cannot add approval or index truth', async (t) => {
  const { root, baseSha } = repository(t);
  const submission = addPublisherSubmission(root);
  writeJson(root, 'index.json', { schema_version: 1, apps: {} });
  const headSha = commit(root, 'publisher tries index mutation');
  await assert.rejects(
    validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha, headSha, context: { headOwner: 'publisher' } }),
    RegistryValidationError,
  );
  assert.notEqual(headSha, submission.publisherHeadSha);
});

test('publisher submission schema has no review or approval field', async (t) => {
  const { root, baseSha } = repository(t);
  const candidateValue = candidate();
  const submissionPath = `submissions/publisher/${candidateValue.app_id}/${candidateValue.version}.json`;
  writeJson(root, submissionPath, {
    schema_version: 1,
    candidate: candidateValue,
    review: { decision: 'approved' },
  });
  const headSha = commit(root, 'publisher-authored approval');
  await assert.rejects(
    validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha, headSha, context: { headOwner: 'publisher' } }),
    /does not match its closed schema/u,
  );
});

test('claimed signer cannot be normalized to unsigned native posture', async (t) => {
  const { root, baseSha } = repository(t);
  const candidateValue = candidate();
  candidateValue.targets[0].native_trust.signing_subject = 'publisher';
  candidateValue.targets[0].native_trust.observed_subject = 'CN=Unexpected Signer';
  const submission = addPublisherSubmission(root, candidateValue);
  await assert.rejects(
    validatePullRequestTransition({
      root,
      gitRoot: root,
      schemaRoot,
      baseSha,
      headSha: submission.publisherHeadSha,
      context: { headOwner: 'publisher' },
    }),
    /does not match its closed schema/u,
  );
});

test('macOS unsigned submission retains absent publisher identity and its own execution profile', async (t) => {
  const { root } = repository(t);
  const value = candidate();
  const target = value.targets[0];
  target.target_id = 'macos-aarch64';
  target.app_info.asset_name = target.app_info.asset_name.replace('windows-x86_64', 'macos-aarch64');
  target.app_info.asset_url = target.app_info.asset_url.replace('windows-x86_64', 'macos-aarch64');
  target.os = 'macos';
  target.arch = 'arm64';
  target.asset_name = 'publisher.example-app-1.2.3-macos-aarch64.nimiapp';
  target.asset_url = `${value.source.repository}/releases/download/v1.2.3/${target.asset_name}`;
  target.runtime_entry = 'payload/Example.app/Contents/MacOS/example';
  target.execution_profile_ref = 'macos-user-mode-same-session-v1';
  target.native_trust.windows_code_signing = 'not-applicable';
  target.native_trust.macos_notarization = 'absent';
  const submission = addPublisherSubmission(root, value);
  writeJson(root, 'index.json', { schema_version: 1, apps: {} });
  assert.deepEqual(await validateRegistryTree(root, { schemaRoot, allowSubmissions: true }), { descriptors: 0, submissions: 1, apps: 0 });
  const aggregate = {
    format: 'nimi.app-release-candidate/v1',
    app_id: value.app_id,
    version: value.version,
    targets: [{
      format: 'nimi.app-target-candidate/v1',
      app_id: value.app_id,
      version: value.version,
      target_id: target.target_id,
      os: target.os,
      arch: target.arch,
      asset_name: target.asset_name,
      size: target.size,
      sha256: target.sha256,
      app_info: { asset_name: target.app_info.asset_name, size: target.app_info.size, sha256: target.app_info.sha256 },
      runtime_entry: target.runtime_entry,
      native_trust: {
        posture: 'production-unsigned',
        macos_developer_id: 'absent',
        macos_notarization: 'absent',
        certificate_subject: null,
      },
      execution_profile: { launch_mode: 'current-user' },
    }],
  };
  assert.doesNotThrow(() => validateAggregate(Buffer.from(JSON.stringify(aggregate)), value));
  aggregate.targets[0].execution_profile = { requested_execution_level: 'asInvoker', ui_access: false };
  assert.throws(() => validateAggregate(Buffer.from(JSON.stringify(aggregate)), value), /does not match/u);
  target.execution_profile_ref = 'windows-user-mode-as-invoker-v1';
  writeJson(root, submission.submissionPath, { schema_version: 1, candidate: value });
  await assert.rejects(validateRegistryTree(root, { schemaRoot, allowSubmissions: true }), /closed schema/u);
});

test('Registry accepts bounded framework links and rejects escaping or cross-platform links', () => {
  const entries = new Map([
    ['payload/F.framework/Versions/A/F', { mode: 0o755, bytes: Buffer.from('framework') }],
    ['payload/F.framework/Versions/Current', { mode: 0o120777, bytes: Buffer.from('A') }],
  ]);
  validatePayloadLinks(entries, 'macos');
  assert.throws(() => validatePayloadLinks(entries, 'windows'), /not admitted/u);
  entries.set('payload/F.framework/Versions/Current', { mode: 0o120777, bytes: Buffer.from('../../../../outside') });
  assert.throws(() => validatePayloadLinks(entries, 'macos'), /escapes/u);
});

test('maintainer finalization is one exact parent-bound descriptor and index transition', async (t) => {
  const { root, baseSha } = repository(t);
  const submission = addPublisherSubmission(root);
  const finalization = addFinalization(root, submission);
  const result = await validatePullRequestTransition({
    root,
    gitRoot: root,
    schemaRoot,
    baseSha,
    headSha: finalization.headSha,
    context: {
      pullNumber: 42,
      actorLogin: 'registry-maintainer',
      actorId: 9876,
      finalizerPermission: 'maintain',
      candidateCheckPassed: true,
    },
  });
  assert.equal(result.mode, 'maintainer-finalization');
  assert.equal(result.publisherHeadSha, submission.publisherHeadSha);
  assert.equal(result.descriptorPath, finalization.descriptorPath);
});

test('publisher finalizer without maintainer permission fails closed', async (t) => {
  const { root, baseSha } = repository(t);
  const submission = addPublisherSubmission(root);
  const finalization = addFinalization(root, submission);
  await assert.rejects(
    validatePullRequestTransition({
      root,
      gitRoot: root,
      schemaRoot,
      baseSha,
      headSha: finalization.headSha,
      context: {
        pullNumber: 42,
        actorLogin: 'publisher',
        actorId: 111,
        finalizerPermission: 'write',
        candidateCheckPassed: true,
      },
    }),
    /not a current Registry maintainer/u,
  );
});

test('a current Registry maintainer may finalize its own publisher PR', async (t) => {
  const { root, baseSha } = repository(t);
  const submission = addPublisherSubmission(root);
  const descriptorValue = descriptor(submission.candidateValue, submission.publisherHeadSha);
  descriptorValue.admission.review.adjudicator_login = 'publisher';
  descriptorValue.admission.review.adjudicator_actor_id = 111;
  const descriptorPath = `descriptors/${submission.candidateValue.app_id}/${submission.candidateValue.version}.json`;
  rmSync(path.join(root, ...submission.submissionPath.split('/')));
  writeJson(root, descriptorPath, descriptorValue);
  writeJson(root, 'index.json', indexFor(descriptorValue));
  const headSha = commit(root, 'publisher self-approval');
  const result = await validatePullRequestTransition({
    root,
    gitRoot: root,
    schemaRoot,
    baseSha,
    headSha,
    context: {
      pullNumber: 42,
      actorLogin: 'publisher',
      actorId: 111,
      finalizerPermission: 'admin',
      candidateCheckPassed: true,
    },
  });
  assert.equal(result.mode, 'maintainer-finalization');
  assert.equal(result.publisherHeadSha, submission.publisherHeadSha);
});

test('maintainer finalization remains bound to the exact GitHub event actor', async (t) => {
  const { root, baseSha } = repository(t);
  const submission = addPublisherSubmission(root);
  const finalization = addFinalization(root, submission);
  await assert.rejects(
    validatePullRequestTransition({
      root,
      gitRoot: root,
      schemaRoot,
      baseSha,
      headSha: finalization.headSha,
      context: {
        pullNumber: 42,
        actorLogin: 'different-maintainer',
        actorId: 1234,
        finalizerPermission: 'maintain',
        candidateCheckPassed: true,
      },
    }),
    /adjudicator_login does not match the GitHub event actor/u,
  );
});

test('an existing approved descriptor cannot be modified in a later PR', async (t) => {
  const { root, baseSha } = repository(t);
  const submission = addPublisherSubmission(root);
  const finalization = addFinalization(root, submission);
  const mutated = structuredClone(finalization.descriptorValue);
  mutated.candidate.display_name = 'Changed App';
  writeJson(root, finalization.descriptorPath, mutated);
  const mutatedHead = commit(root, 'mutate approved descriptor');
  await assert.rejects(
    validatePullRequestTransition({
      root,
      gitRoot: root,
      schemaRoot,
      baseSha: finalization.headSha,
      headSha: mutatedHead,
      context: { headOwner: 'publisher' },
    }),
    /must add exactly one approved descriptor/u,
  );
  assert.notEqual(baseSha, finalization.headSha);
});

function safetyProfile(overrides = {}) {
  return {
    ai: {
      direct_interaction: true,
      interaction_notice: 'absent',
      outputs: [{ export_visible_marking: 'absent', exposure: 'exportable', in_product_notice: 'absent', machine_readable_marking: 'absent', modality: 'text', publication_control: 'not-applicable' }],
      risk_features: [],
      subject_notice: 'not-applicable',
    },
    content_descriptors: [],
    data_practices: { commercial_features: [], publisher_direct_external_network: false, sensitive_data_categories: [], telemetry: [], third_party_account: 'none', user_content_sharing: 'none' },
    high_impact_decision_uses: [],
    intended_audience: 'general',
    ...overrides,
  };
}

function schemaRootRequiringDeclaration(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nimi-registry-schema-required-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(schemaRoot, root, { recursive: true });
  writeJson(root, 'admission-policy.json', { schema_version: 1, safety_profile: { required_for_new_admission: true } });
  return root;
}

const maintainerContext = { pullNumber: 42, actorLogin: 'registry-maintainer', actorId: 9876, finalizerPermission: 'maintain', candidateCheckPassed: true };

test('first desktop finalization for a hosted Web product adds only desktop to the reviewed identity', async (t) => {
  const { root } = repository(t);
  const app = { ...candidate(), safety_profile: safetyProfile() };
  const directory = `products/${app.app_id}`;
  const productPath = `${directory}/product.json`;
  const product = {
    schema_version: 2, app_id: app.app_id, slug: 'example-app', display_name: app.display_name,
    repository: app.source.repository, publisher: 'publisher', publisher_id: 'publisher', repository_id: 101, owner_id: 11,
    distribution_modes: ['hosted-web'], visibility: 'public', origin: 'community', license: 'MIT',
    kill_switch: { active: false, reason: null, revision: 0 },
  };
  const web = {
    client_id: app.app_id + '.web', source_revision: 1,
    app_access: app.app_access, capability_contract_refs: app.capability_contract_refs,
    review: descriptor(app, 'a'.repeat(40)).admission.review,
  };
  writeJson(root, productPath, product);
  writeJson(root, `${directory}/sources/${web.client_id}.json`, {
    ...web, kind: 'hosted-web', status: 'active', stable_version: '1.0.0',
  });
  writeJson(root, `${directory}/web/releases/1.0.0.json`, {
    ...web, app_id: app.app_id, version: '1.0.0', commit_sha: 'a'.repeat(40),
    release_id: 10, asset_id: 20, size: 5000, sha256: 'a'.repeat(64), safety_profile: app.safety_profile,
  });
  writeJson(root, 'index.json', { schema_version: 1, apps: {} });
  execFileSync(process.execPath, [path.join(projectRoot, 'scripts/project-sources.mjs'), '--write'], { cwd: root });
  const baseSha = commit(root, 'approved hosted Web product');
  const submission = addPublisherSubmission(root, app);
  const dual = { ...product, distribution_modes: ['desktop', 'hosted-web'] };
  const finalize = (nextProduct, extraPath) => {
    git(root, 'checkout', '-q', submission.publisherHeadSha);
    writeJson(root, productPath, nextProduct);
    if (extraPath) writeJson(root, extraPath, product);
    const { headSha } = addFinalization(root, submission);
    return { root, schemaRoot, baseSha, headSha, context: maintainerContext };
  };
  const valid = finalize(dual);
  const result = await validatePullRequestTransition(valid);
  assert.equal(result.mode, 'maintainer-finalization');
  assert.deepEqual(result.newProduct, dual);
  await assert.rejects(validatePullRequestTransition({
    ...valid, context: { ...maintainerContext, candidateCheckPassed: false },
  }), /successful base-owned validate-registry/u);

  for (const change of [
    { owner_id: 12 }, { repository_id: 102 }, { slug: 'renamed' }, { visibility: 'hidden' },
    { repository: 'https://github.com/publisher/different-app' },
    { kill_switch: { active: false, reason: null, revision: 1 } },
    { distribution_modes: ['desktop', 'hosted-web', 'bundled'],
      bundled_target: { bundled_in: 'nimi-home-desktop', min_host_version: '0.4.0' } },
  ]) {
    await assert.rejects(validatePullRequestTransition(finalize({ ...dual, ...change })), /only add desktop/u);
  }
  await assert.rejects(validatePullRequestTransition(finalize(dual, 'other.json')), /unexpected paths/u);

  git(root, 'checkout', '-q', baseSha);
  writeJson(root, productPath, dual);
  const premature = addPublisherSubmission(root, app);
  await assert.rejects(validatePullRequestTransition({
    ...valid, headSha: addFinalization(root, premature).headSha,
  }), /checked publisher candidate changed unexpected paths/u);

  git(root, 'checkout', '-q', baseSha);
  const otherRepo = JSON.parse(JSON.stringify(app).replaceAll(app.source.repository, 'https://github.com/publisher/other'));
  const mismatch = addPublisherSubmission(root, otherRepo);
  writeJson(root, productPath, dual);
  await assert.rejects(validatePullRequestTransition({
    ...valid, headSha: addFinalization(root, mismatch).headSha,
  }), /descriptor publisher differs from its product/u);

  git(root, 'checkout', '-q', valid.headSha);
  const later = addPublisherSubmission(root, nextVersion(app, '1.2.4'));
  writeJson(root, productPath, { ...dual, distribution_modes: ['hosted-web', 'desktop'] });
  await assert.rejects(validatePullRequestTransition({
    ...valid, baseSha: valid.headSha, headSha: addFinalization(root, later).headSha,
  }), /only add desktop/u);
});

test('one v1 schema admits historical undeclared descriptors next to declared ones and rejects invalid declarations', async (t) => {
  const { root } = repository(t);
  const historical = candidate();
  const declared = candidate();
  declared.version = '1.3.0';
  declared.release.tag = 'v1.3.0';
  declared.release.release_url = declared.release.release_notes_url = 'https://github.com/publisher/example-app/releases/tag/v1.3.0';
  declared.aggregate.asset_name = 'publisher.example-app-1.3.0.candidate.json';
  declared.aggregate.asset_url = `${declared.source.repository}/releases/download/v1.3.0/${declared.aggregate.asset_name}`;
  for (const target of declared.targets) {
    target.asset_name = target.asset_name.replace('1.2.3', '1.3.0');
    target.asset_url = `${declared.source.repository}/releases/download/v1.3.0/${target.asset_name}`;
    target.app_info.asset_name = target.app_info.asset_name.replace('1.2.3', '1.3.0');
    target.app_info.asset_url = `${declared.source.repository}/releases/download/v1.3.0/${target.app_info.asset_name}`;
  }
  declared.safety_profile = safetyProfile();
  const historicalDescriptor = descriptor(historical, 'e'.repeat(40));
  const declaredDescriptor = descriptor(declared, 'f'.repeat(40));
  writeJson(root, `descriptors/${historical.app_id}/1.2.3.json`, historicalDescriptor);
  writeJson(root, `descriptors/${declared.app_id}/1.3.0.json`, declaredDescriptor);
  const index = indexFor(declaredDescriptor);
  writeJson(root, 'index.json', index);
  assert.deepEqual(await validateRegistryTree(root, { schemaRoot }), { descriptors: 2, submissions: 0, apps: 1 });
  assert.equal('safety_profile' in historicalDescriptor.candidate, false, 'historical record stays undeclared without backfill');

  for (const mutate of [
    (profile) => { profile.intended_audience = 'everyone'; },
    (profile) => { profile.certified_safe = true; },
    (profile) => { profile.content_descriptors = ['violence', 'violence']; },
    (profile) => { profile.ai.outputs[0].exposure = 'publishable'; },
    (profile) => { profile.ai.direct_interaction = false; },
    (profile) => { delete profile.high_impact_decision_uses; },
  ]) {
    const broken = structuredClone(declaredDescriptor);
    mutate(broken.candidate.safety_profile);
    writeJson(root, `descriptors/${declared.app_id}/1.3.0.json`, broken);
    await assert.rejects(validateRegistryTree(root, { schemaRoot }), /does not match its closed schema/u);
  }
});

test('new public admission requires the declaration only once admission policy enables it', async (t) => {
  const required = schemaRootRequiringDeclaration(t);
  {
    const { root, baseSha } = repository(t);
    const submission = addPublisherSubmission(root, candidate());
    await assert.rejects(
      validatePullRequestTransition({ root, gitRoot: root, schemaRoot: required, baseSha, headSha: submission.publisherHeadSha, context: { headOwner: 'publisher' } }),
      /is missing safety_profile: new public admission requires the complete publisher safety declaration/u,
    );
    const finalization = addFinalization(root, submission);
    await assert.rejects(
      validatePullRequestTransition({ root, gitRoot: root, schemaRoot: required, baseSha, headSha: finalization.headSha, context: maintainerContext }),
      /is missing safety_profile/u,
    );
  }
  {
    const { root, baseSha } = repository(t);
    const value = candidate();
    value.safety_profile = safetyProfile();
    const submission = addPublisherSubmission(root, value);
    const result = await validatePullRequestTransition({ root, gitRoot: root, schemaRoot: required, baseSha, headSha: submission.publisherHeadSha, context: { headOwner: 'publisher' } });
    assert.equal(result.mode, 'publisher-submission');
    assert.equal(result.declaration.declared, true);
    assert.deepEqual(result.declaration.baselines.map((baseline) => [baseline.previousDescriptorId, baseline.targetIds]), [[null, ['windows-x86_64']]]);
    assert.ok(result.declaration.baselines[0].changes.every((change) => change.before === 'undeclared'));
    const finalization = addFinalization(root, submission);
    const finalized = await validatePullRequestTransition({ root, gitRoot: root, schemaRoot: required, baseSha, headSha: finalization.headSha, context: maintainerContext });
    assert.equal(finalized.mode, 'maintainer-finalization');
    assert.equal(finalized.declaration.declared, true);
  }
});

function nextVersion(value, version) {
  const next = structuredClone(value);
  const previous = next.version;
  next.version = version;
  next.release.tag = `v${version}`;
  next.release.release_url = next.release.release_notes_url = `${next.source.repository}/releases/tag/v${version}`;
  next.aggregate.asset_name = next.aggregate.asset_name.replace(previous, version);
  next.aggregate.asset_url = `${next.source.repository}/releases/download/v${version}/${next.aggregate.asset_name}`;
  for (const target of next.targets) {
    target.asset_name = target.asset_name.replace(previous, version);
    target.asset_url = `${next.source.repository}/releases/download/v${version}/${target.asset_name}`;
    target.app_info.asset_name = target.app_info.asset_name.replace(previous, version);
    target.app_info.asset_url = `${next.source.repository}/releases/download/v${version}/${target.app_info.asset_name}`;
  }
  return next;
}

test('a later submission carries the old-to-new declaration diff against the previously admitted descriptor', async (t) => {
  const { root, baseSha } = repository(t);
  const first = candidate();
  first.safety_profile = safetyProfile();
  const finalization = addFinalization(root, addPublisherSubmission(root, first));
  const second = nextVersion(first, '1.2.4');
  second.safety_profile = safetyProfile({ content_descriptors: ['violence'] });
  second.safety_profile.ai.outputs[0].export_visible_marking = 'present';
  const submission = addPublisherSubmission(root, second);
  const result = await validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha: finalization.headSha, headSha: submission.publisherHeadSha, context: { headOwner: 'publisher' } });
  assert.deepEqual(result.declaration, {
    declared: true,
    baselines: [{
      previousDescriptorId: 'publisher.example-app@1.2.3',
      targetIds: ['windows-x86_64'],
      changes: [
        { field: 'ai.outputs[text].export_visible_marking', before: 'absent', after: 'present' },
        { field: 'content_descriptors', before: '[]', after: 'violence' },
      ],
    }],
  });
  assert.notEqual(baseSha, finalization.headSha);
});

test('the declaration diff selects the previous descriptor per target and deduplicates shared baselines', async (t) => {
  const { root } = repository(t);
  // First release: Windows only, undeclared.
  const first = candidate();
  const firstFinalization = addFinalization(root, addPublisherSubmission(root, first));
  // Second release: macOS only, declared, so the index points each target at a different descriptor.
  const second = nextVersion(first, '1.2.4');
  second.safety_profile = safetyProfile({ intended_audience: 'adult' });
  const macTarget = structuredClone(second.targets[0]);
  macTarget.target_id = 'macos-aarch64';
  macTarget.os = 'macos';
  macTarget.arch = 'arm64';
  macTarget.asset_name = 'publisher.example-app-1.2.4-macos-aarch64.nimiapp';
  macTarget.asset_url = `${second.source.repository}/releases/download/v1.2.4/${macTarget.asset_name}`;
  macTarget.app_info.asset_name = 'publisher.example-app-1.2.4-macos-aarch64.app-info.json';
  macTarget.app_info.asset_url = `${second.source.repository}/releases/download/v1.2.4/${macTarget.app_info.asset_name}`;
  macTarget.runtime_entry = 'payload/Example.app/Contents/MacOS/example';
  macTarget.execution_profile_ref = 'macos-user-mode-same-session-v1';
  macTarget.native_trust = { ...macTarget.native_trust, windows_code_signing: 'not-applicable', macos_notarization: 'absent' };
  second.targets = [macTarget];
  const secondSubmission = addPublisherSubmission(root, second);
  const secondDescriptor = descriptor(second, secondSubmission.publisherHeadSha);
  const secondPath = `descriptors/${second.app_id}/1.2.4.json`;
  rmSync(path.join(root, ...secondSubmission.submissionPath.split('/')));
  writeJson(root, secondPath, secondDescriptor);
  const index = structuredClone(indexFor(firstFinalization.descriptorValue));
  index.apps[second.app_id].latest_admitted_release_by_target['macos-aarch64'] = { descriptor_id: secondDescriptor.descriptor_id, path: secondPath };
  writeJson(root, 'index.json', index);
  const secondHead = commit(root, 'finalize macOS release');
  // Third release: both targets, changed declaration. Each target diffs against its own baseline.
  const third = nextVersion(first, '1.2.5');
  third.safety_profile = safetyProfile({ intended_audience: 'teen' });
  const thirdMac = structuredClone(macTarget);
  for (const target of [thirdMac]) {
    target.asset_name = target.asset_name.replace('1.2.4', '1.2.5');
    target.asset_url = target.asset_url.replace('v1.2.4', 'v1.2.5').replace('1.2.4', '1.2.5');
    target.app_info.asset_name = target.app_info.asset_name.replace('1.2.4', '1.2.5');
    target.app_info.asset_url = target.app_info.asset_url.replace('v1.2.4', 'v1.2.5').replace('1.2.4', '1.2.5');
    target.asset_id = 900;
    target.app_info.asset_id = 901;
  }
  third.targets = [...third.targets, thirdMac];
  const thirdSubmission = addPublisherSubmission(root, third);
  const result = await validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha: secondHead, headSha: thirdSubmission.publisherHeadSha, context: { headOwner: 'publisher' } });
  assert.equal(result.declaration.declared, true);
  assert.deepEqual(result.declaration.baselines.map((baseline) => [baseline.previousDescriptorId, baseline.targetIds]), [
    ['publisher.example-app@1.2.3', ['windows-x86_64']],
    ['publisher.example-app@1.2.4', ['macos-aarch64']],
  ]);
  assert.ok(result.declaration.baselines[0].changes.every((change) => change.before === 'undeclared'), 'the Windows baseline was undeclared');
  assert.deepEqual(result.declaration.baselines[1].changes, [{ field: 'intended_audience', before: 'adult', after: 'teen' }], 'the macOS baseline reports only its own change');
});

test('maintainer policy change modifies only kill_switch with an incremented revision and needs no candidate', async (t) => {
  const { root } = repository(t);
  const finalization = addFinalization(root, addPublisherSubmission(root));
  const base = finalization.headSha;
  const activate = structuredClone(indexFor(finalization.descriptorValue));
  activate.apps['publisher.example-app'].kill_switch = { active: true, reason: 'v1.2.3 declares content_descriptors as empty; the App provides gambling content', revision: 1 };
  writePolicy(root, activate);
  const activated = commit(root, 'activate kill switch');
  const result = await validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha: base, headSha: activated, context: { ...maintainerContext, finalizerPermission: 'admin' } });
  assert.deepEqual(result, { mode: 'maintainer-policy', killSwitchChanges: [{ appId: 'publisher.example-app', active: true, revision: 1, reason: 'v1.2.3 declares content_descriptors as empty; the App provides gambling content' }] });
  await assert.rejects(
    validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha: base, headSha: activated, context: { ...maintainerContext, finalizerPermission: 'write' } }),
    /maintainer/u,
  );

  const lift = structuredClone(activate);
  lift.apps['publisher.example-app'].kill_switch = { active: false, reason: null, revision: 2 };
  writePolicy(root, lift);
  const lifted = commit(root, 'lift kill switch after corrected release review');
  const liftResult = await validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha: activated, headSha: lifted, context: maintainerContext });
  assert.deepEqual(liftResult.killSwitchChanges, [{ appId: 'publisher.example-app', active: false, revision: 2, reason: null }]);

  for (const [mutate, expected] of [
    [(index) => { index.apps['publisher.example-app'].kill_switch = { active: true, reason: 'again', revision: 2 }; }, /revision for publisher\.example-app must increment from 2 to 3/u],
    [(index) => { index.apps['publisher.example-app'].kill_switch = { active: true, reason: null, revision: 3 }; }, /does not match its closed schema/u],
    [(index) => { index.apps['publisher.example-app'].kill_switch = { active: false, reason: 'stale', revision: 3 }; }, /does not match its closed schema/u],
    [(index) => { index.apps['publisher.example-app'].display_name = 'Renamed'; }, /must not change display_name/u],
    [(index) => { index.apps['publisher.other-app'] = structuredClone(index.apps['publisher.example-app']); }, /must not add or remove index rows/u],
    [(index) => { index.apps['publisher.example-app'] = Object.fromEntries(Object.entries(index.apps['publisher.example-app']).reverse()); }, /must change at least one kill_switch/u],
  ]) {
    const mutated = structuredClone(lift);
    mutate(mutated);
    writeJson(root, 'index.json', mutated);
    const head = commit(root, 'invalid policy change');
    await assert.rejects(validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha: lifted, headSha: head, context: maintainerContext }), expected);
  }
});

test('ordinary finalization cannot carry other rows or existing policy while formatting is not change', async (t) => {
  const { root } = repository(t);
  const firstFinalization = addFinalization(root, addPublisherSubmission(root));
  const policy = structuredClone(indexFor(firstFinalization.descriptorValue));
  policy.apps['publisher.example-app'].kill_switch = { active: true, reason: 'v1.2.3 declares no gambling; the App provides gambling content', revision: 1 };
  writePolicy(root, policy);
  const policyBase = commit(root, 'existing policy');

  const other = { ...candidate(), safety_profile: safetyProfile() };
  other.app_id = 'publisher.other-app';
  other.display_name = 'Other App';
  other.aggregate.asset_name = 'publisher.other-app-1.2.3.candidate.json';
  other.aggregate.asset_url = `${other.source.repository}/releases/download/v1.2.3/${other.aggregate.asset_name}`;
  for (const target of other.targets) {
    target.asset_name = `publisher.other-app-1.2.3-${target.target_id}.nimiapp`;
    target.asset_url = `${other.source.repository}/releases/download/v1.2.3/${target.asset_name}`;
    target.app_info.asset_name = `publisher.other-app-1.2.3-${target.target_id}.app-info.json`;
    target.app_info.asset_url = `${other.source.repository}/releases/download/v1.2.3/${target.app_info.asset_name}`;
  }
  const submission = addPublisherSubmission(root, other);
  const otherDescriptor = descriptor(other, submission.publisherHeadSha);
  const otherPath = `descriptors/${other.app_id}/${other.version}.json`;
  const otherRow = indexFor(otherDescriptor).apps[other.app_id];

  const attempt = async (mutateIndex, expected) => {
    git(root, 'checkout', '-q', submission.publisherHeadSha);
    rmSync(path.join(root, ...submission.submissionPath.split('/')));
    writeJson(root, otherPath, otherDescriptor);
    const index = structuredClone(policy);
    index.apps[other.app_id] = structuredClone(otherRow);
    mutateIndex(index);
    writeJson(root, 'index.json', index, !expected);
    const head = commit(root, 'finalization attempt');
    const run = validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha: policyBase, headSha: head, context: maintainerContext });
    if (expected) await assert.rejects(run, expected);
    else assert.equal((await run).mode, 'maintainer-finalization');
    git(root, 'checkout', '-q', 'main');
  };
  await attempt((index) => { index.apps['publisher.example-app'].kill_switch = { active: false, reason: null, revision: 2 }; }, /must not change index row publisher\.example-app/u);
  await attempt((index) => { index.apps['publisher.example-app'].display_name = 'Renamed'; }, /must not change index row publisher\.example-app/u);
  await attempt((index) => { index.apps[other.app_id].kill_switch = { active: true, reason: 'pre-blocked', revision: 1 }; }, /new index row publisher\.other-app must start with an inactive kill switch/u);
  await attempt((index) => { index.apps[other.app_id].latest_admitted_release_by_target['macos-aarch64'] = { descriptor_id: otherDescriptor.descriptor_id, path: otherPath }; }, /is outside the admitted candidate targets/u);
  await attempt((index) => { index.apps = Object.fromEntries(Object.entries(index.apps).reverse()); index.apps['publisher.example-app'] = Object.fromEntries(Object.entries(index.apps['publisher.example-app']).reverse()); }, null);
});

test('a re-admission of an existing App updates only its own target pointers and keeps its policy', async (t) => {
  const { root } = repository(t);
  const first = { ...candidate(), safety_profile: safetyProfile() };
  const firstFinalization = addFinalization(root, addPublisherSubmission(root, first));
  const second = nextVersion(first, '1.2.4');
  const submission = addPublisherSubmission(root, second);
  const secondDescriptor = descriptor(second, submission.publisherHeadSha);
  const secondPath = `descriptors/${second.app_id}/1.2.4.json`;
  const finalizeFrom = (visibility) => {
    git(root, 'checkout', '-q', submission.publisherHeadSha);
    rmSync(path.join(root, ...submission.submissionPath.split('/')));
    writeJson(root, secondPath, secondDescriptor);
    const index = structuredClone(indexFor(firstFinalization.descriptorValue));
    index.apps[second.app_id].latest_admitted_release_by_target['windows-x86_64'] = { descriptor_id: secondDescriptor.descriptor_id, path: secondPath };
    index.apps[second.app_id].visibility = visibility;
    writeJson(root, 'index.json', index);
    // Stay checked out at the finalization head: the validator reads the tree at the head.
    return commit(root, `finalize with visibility ${visibility}`);
  };
  await assert.rejects(
    validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha: firstFinalization.headSha, headSha: finalizeFrom('hidden'), context: maintainerContext }),
    /must not change visibility for publisher\.example-app; use a maintainer policy change/u,
  );
  git(root, 'checkout', '-q', 'main');
  const result = await validatePullRequestTransition({ root, gitRoot: root, schemaRoot, baseSha: firstFinalization.headSha, headSha: finalizeFrom('public'), context: maintainerContext });
  assert.equal(result.mode, 'maintainer-finalization');
  assert.deepEqual(result.declaration.baselines.map((baseline) => [baseline.previousDescriptorId, baseline.targetIds]), [['publisher.example-app@1.2.3', ['windows-x86_64']]]);
});
