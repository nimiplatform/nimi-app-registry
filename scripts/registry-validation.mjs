import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import parseSpdxExpression from 'spdx-expression-parse';
import { diffSafetyProfiles } from './safety-profile-validation.mjs';
import { validateHostedTransition } from './hosted-review.mjs';
import { readProducts, projectSources } from './hosted-products.mjs';
import { compileCatalog, projectCatalog } from './storefront-catalog.mjs';
import { isCatalogProjection, storefrontReviewKind, validateStorefrontTransition } from './storefront-review.mjs';

const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const submissionPathPattern = /^submissions\/([^/]+)\/([^/]+)\/([^/]+)\.json$/u;
const descriptorPathPattern = /^descriptors\/([^/]+)\/([^/]+)\.json$/u;
const maintainerPermissions = new Set(['admin', 'maintain']);
const NEW_ROW_KILL_SWITCH = Object.freeze({ active: false, reason: null, revision: 0 });

export class RegistryValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegistryValidationError';
  }
}

function fail(message) {
  throw new RegistryValidationError(message);
}

function toPosix(relativePath) {
  return relativePath.replaceAll('\\', '/');
}

function schemaError(label, errors) {
  const detail = (errors || []).map((error) => `${error.instancePath || '/'} ${error.message}`).join('; ');
  fail(`${label} does not match its closed schema: ${detail || 'unknown schema error'}`);
}

async function readJsonFile(filePath, label = filePath) {
  let stat;
  try {
    stat = await lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`${label} is missing`);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`${label} must be a direct regular file`);
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    fail(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function listJsonFiles(root, relativeDir) {
  const absoluteDir = path.join(root, relativeDir);
  if (!existsSync(absoluteDir)) return [];
  const found = [];
  async function visit(current) {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, 'en'));
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) fail(`${toPosix(path.relative(root, absolute))} must not be a symbolic link`);
      if (entry.isDirectory()) {
        await visit(absolute);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        found.push(toPosix(path.relative(root, absolute)));
      } else {
        fail(`${toPosix(path.relative(root, absolute))} is not an admitted Registry JSON file`);
      }
    }
  }
  await visit(absoluteDir);
  return found;
}

export async function loadValidators(schemaRoot = path.join(moduleRoot, 'schema')) {
  const common = await readJsonFile(path.join(schemaRoot, 'common.schema.json'));
  const submission = await readJsonFile(path.join(schemaRoot, 'submission.schema.json'));
  const descriptor = await readJsonFile(path.join(schemaRoot, 'approved-descriptor.schema.json'));
  const index = await readJsonFile(path.join(schemaRoot, 'index.schema.json'));
  const remote = await readJsonFile(path.join(schemaRoot, 'remote-source.schema.json'));
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  ajv.addSchema(common);
  ajv.addSchema(descriptor);
  ajv.addSchema(await readJsonFile(path.join(schemaRoot, 'storefront-common.schema.json')));
  return Object.freeze({
    submission: ajv.compile(submission),
    descriptor: ajv.getSchema(descriptor.$id),
    index: ajv.compile(index),
    remote: ajv.compile(remote),
    product: ajv.compile(await readJsonFile(path.join(schemaRoot, 'product.schema.json'))),
    publisher: ajv.compile(await readJsonFile(path.join(schemaRoot, 'publisher.schema.json'))),
    storefrontManifest: ajv.compile(await readJsonFile(path.join(schemaRoot, 'storefront-manifest.schema.json'))),
    storefrontRelease: ajv.compile(await readJsonFile(path.join(schemaRoot, 'storefront-release.schema.json'))),
    storefrontActive: ajv.compile(await readJsonFile(path.join(schemaRoot, 'storefront-active.schema.json'))),
    storefrontHome: ajv.compile(await readJsonFile(path.join(schemaRoot, 'storefront-home.schema.json'))),
    storefrontTaxonomy: ajv.compile(await readJsonFile(path.join(schemaRoot, 'storefront-taxonomy.schema.json'))),
    webRelease: ajv.compile(await readJsonFile(path.join(schemaRoot, 'web-release.schema.json'))),
  });
}

function validateWith(validator, value, label) {
  if (!validator(value)) schemaError(label, validator.errors);
}

async function loadAdmissionPolicyAt(schemaRoot) {
  const policy = await readJsonFile(path.join(schemaRoot, 'admission-policy.json'), 'admission policy');
  if (policy?.schema_version !== 1 || typeof policy.safety_profile?.required_for_new_admission !== 'boolean') {
    fail('admission policy has an unsupported shape');
  }
  return Object.freeze({ safetyProfileRequiredForNewAdmission: policy.safety_profile.required_for_new_admission });
}

// New public admission requires the complete declaration once Platform enables
// it; the shared schema keeps the field optional so historical records stay
// valid as undeclared and are never re-evaluated here.
// @nimi-authority: rule.nimi.platform.app-ecosystem.p-napp-043b
function requireDeclarationForNewAdmission(candidate, policy, label) {
  if (policy.safetyProfileRequiredForNewAdmission && candidate.safety_profile === undefined) {
    fail(`${label} is missing safety_profile: new public admission requires the complete publisher safety declaration`);
  }
}

const STRICT_SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function parseSemVer(version) {
  const match = STRICT_SEMVER_PATTERN.exec(String(version || ''));
  if (!match) fail(`invalid semantic version: ${String(version)}`);
  return {
    major: BigInt(match[1]),
    minor: BigInt(match[2]),
    patch: BigInt(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function compareSemVer(left, right) {
  const a = parseSemVer(left);
  const b = parseSemVer(right);
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const max = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < max; index += 1) {
    const idA = a.prerelease[index];
    const idB = b.prerelease[index];
    if (idA === idB) continue;
    const numA = /^[0-9]+$/u.test(idA);
    const numB = /^[0-9]+$/u.test(idB);
    if (numA && numB) {
      const nA = BigInt(idA);
      const nB = BigInt(idB);
      if (nA !== nB) return nA < nB ? -1 : 1;
      continue;
    }
    if (numA !== numB) return numA ? -1 : 1;
    return idA < idB ? -1 : 1;
  }
  if (a.prerelease.length !== b.prerelease.length) return a.prerelease.length < b.prerelease.length ? -1 : 1;
  return 0;
}

// Previously admitted baselines for the targets this candidate carries: each
// target's current index pointer at the base revision selects the descriptor
// whose declaration it replaces. During a cross-carrier transition (native <->
// managed-web) where no same-target prior pointer exists, fall back to the
// deduplicated replaced pointers so safety_profile diff never drops to undeclared.
function declarationReview(gitRoot, baseSha, candidate) {
  const index = readJsonAt(gitRoot, baseSha, 'index.json', 'index.json');
  const row = index?.apps?.[candidate.app_id];
  const groups = new Map();
  const baseDescriptorCache = new Map();
  const readBaseDescriptor = (descriptorPath) => {
    if (!baseDescriptorCache.has(descriptorPath)) {
      baseDescriptorCache.set(descriptorPath, readJsonAt(gitRoot, baseSha, descriptorPath, descriptorPath));
    }
    return baseDescriptorCache.get(descriptorPath);
  };
  for (const target of candidate.targets) {
    const pointer = row?.latest_admitted_release_by_target?.[target.target_id];
    if (pointer) {
      const key = pointer.descriptor_id;
      const group = groups.get(key) ?? { previousDescriptorId: key, targetIds: [], pointerPath: pointer.path };
      group.targetIds.push(target.target_id);
      groups.set(key, group);
      continue;
    }
    const replacedPointers = Object.values(row?.latest_admitted_release_by_target || {}).filter((priorPointer) => {
      const priorDoc = readBaseDescriptor(priorPointer.path);
      return priorDoc?.candidate?.package?.runtime_kind !== candidate.package?.runtime_kind;
    });
    if (replacedPointers.length > 0) {
      for (const priorPointer of replacedPointers) {
        const key = priorPointer.descriptor_id;
        const group = groups.get(key) ?? { previousDescriptorId: key, targetIds: [], pointerPath: priorPointer.path };
        if (!group.targetIds.includes(target.target_id)) group.targetIds.push(target.target_id);
        groups.set(key, group);
      }
      continue;
    }
    const group = groups.get(null) ?? { previousDescriptorId: null, targetIds: [], pointerPath: null };
    group.targetIds.push(target.target_id);
    groups.set(null, group);
  }
  const baselines = [...groups.values()].map((group) => {
    const previous = group.pointerPath ? readBaseDescriptor(group.pointerPath).candidate?.safety_profile : undefined;
    return Object.freeze({ previousDescriptorId: group.previousDescriptorId, targetIds: group.targetIds, changes: diffSafetyProfiles(previous, candidate.safety_profile) });
  });
  return Object.freeze({ declared: candidate.safety_profile !== undefined, baselines });
}

function sameSemanticValue(left, right) {
  return isDeepStrictEqual(left, right);
}

// Ordinary finalization may change only the admitted App's display identity and
// the target pointers its candidate carries; every other row and all existing
// policy stay semantically identical. Removing active pointers is admitted ONLY
// during a genuine cross-carrier transition (native <-> managed-web) whose new
// SemVer is strictly greater than every replaced pointer's version and leaves
// no stale pointers from the retired carrier.
// @nimi-authority: rule.nimi.platform.app-ecosystem.p-napp-043d
function validateFinalizationIndexScope(baseIndex, headIndex, descriptor, descriptorPath, readBaseDescriptor = null) {
  const candidate = descriptor.candidate;
  const appId = candidate.app_id;
  const baseApps = baseIndex?.apps || {};
  const headApps = headIndex?.apps || {};
  for (const otherId of new Set([...Object.keys(baseApps), ...Object.keys(headApps)])) {
    if (otherId === appId) continue;
    if (!sameSemanticValue(baseApps[otherId], headApps[otherId])) fail(`maintainer finalization must not change index row ${otherId}`);
  }
  const headRow = headApps[appId];
  if (!headRow) fail(`maintainer finalization must add or update the index row for ${appId}`);
  const baseRow = baseApps[appId];
  if (headRow.display_name !== candidate.display_name) fail(`index display_name for ${appId} must equal the admitted candidate display_name`);
  const candidateTargets = new Set(candidate.targets.map((target) => target.target_id));
  const candidateTargetsById = new Map(candidate.targets.map((target) => [target.target_id, target]));
  const newRuntimeKind = candidate.package?.runtime_kind || 'native';
  for (const targetId of candidateTargets) {
    const pointer = headRow.latest_admitted_release_by_target?.[targetId];
    if (!pointer) {
      fail(`index pointer ${appId}/${targetId} is missing for admitted candidate target`);
    }
    if (pointer.descriptor_id !== descriptor.descriptor_id || pointer.path !== descriptorPath) {
      fail(`index pointer ${appId}/${targetId} must select the newly admitted descriptor`);
    }
  }
  for (const [targetId, pointer] of Object.entries(headRow.latest_admitted_release_by_target)) {
    if (candidateTargets.has(targetId)) {
      if (pointer.descriptor_id !== descriptor.descriptor_id || pointer.path !== descriptorPath) {
        fail(`index pointer ${appId}/${targetId} must select the newly admitted descriptor`);
      }
    } else if (!sameSemanticValue(pointer, baseRow?.latest_admitted_release_by_target?.[targetId])) {
      fail(`index pointer ${appId}/${targetId} is outside the admitted candidate targets and must stay unchanged`);
    }
  }
  let carrierTransition = null;
  if (baseRow) {
    const basePointers = baseRow.latest_admitted_release_by_target;
    const headPointers = headRow.latest_admitted_release_by_target;
    const removedTargets = Object.keys(basePointers).filter((targetId) => !Object.hasOwn(headPointers, targetId));
    const priorDescriptors = new Map();
    const loadPrior = (pointer) => {
      if (!readBaseDescriptor) fail(`index pointer ${appId} transition requires base descriptor inspection`);
      if (!priorDescriptors.has(pointer.path)) {
        priorDescriptors.set(pointer.path, readBaseDescriptor(pointer.path));
      }
      return priorDescriptors.get(pointer.path);
    };
    if (removedTargets.length > 0) {
      const priorRuntimeKinds = new Set();
      for (const targetId of removedTargets) {
        const prior = loadPrior(basePointers[targetId]);
        const priorKind = prior?.candidate?.package?.runtime_kind || 'native';
        if (priorKind === newRuntimeKind) {
          fail(`index pointer ${appId}/${targetId} must not be removed by finalization without a carrier transition`);
        }
        if (compareSemVer(candidate.version, prior.candidate.version) <= 0) {
          fail(`cross-carrier transition for ${appId} must raise version above replaced ${prior.descriptor_id}`);
        }
        priorRuntimeKinds.add(priorKind);
      }
      for (const targetId of Object.keys(headPointers)) {
        if (!candidateTargets.has(targetId)) {
          const retained = loadPrior(headPointers[targetId]);
          const retainedKind = retained?.candidate?.package?.runtime_kind || 'native';
          if (retainedKind !== newRuntimeKind) {
            fail(`cross-carrier transition for ${appId} must not retain mixed carrier pointer ${targetId}`);
          }
        }
      }
      const droppedPlatforms = [];
      if (priorRuntimeKinds.has('managed-web') && newRuntimeKind === 'native') {
        const coveredOS = new Set();
        for (const targetId of Object.keys(headPointers)) {
          const target = candidateTargetsById.get(targetId);
          if (target) {
            coveredOS.add(target.os);
          } else {
            const retained = loadPrior(headPointers[targetId]);
            const retainedTarget = retained?.candidate?.targets?.find((item) => item.target_id === targetId);
            if (retainedTarget) coveredOS.add(retainedTarget.os);
          }
        }
        for (const platformOS of ['windows', 'macos']) {
          if (!coveredOS.has(platformOS)) droppedPlatforms.push(platformOS);
        }
      }
      carrierTransition = Object.freeze({
        fromRuntimeKinds: Object.freeze([...priorRuntimeKinds].sort()),
        toRuntimeKind: newRuntimeKind,
        replacedTargets: Object.freeze([...removedTargets].sort()),
        droppedPlatforms: Object.freeze(droppedPlatforms),
      });
    } else if (readBaseDescriptor) {
      // Also prevent mixing desktop-universal and native pointers without replacing the old carrier.
      for (const [targetId, pointer] of Object.entries(headPointers)) {
        if (candidateTargets.has(targetId)) continue;
        const retained = loadPrior(pointer);
        const retainedKind = retained?.candidate?.package?.runtime_kind || 'native';
        if (retainedKind !== newRuntimeKind) {
          fail(`index pointer ${appId}/${targetId} mixes ${retainedKind} with ${newRuntimeKind}; replace the previous carrier pointers during a carrier transition`);
        }
      }
    }
    for (const field of ['visibility', 'admission_status', 'kill_switch']) {
      if (!sameSemanticValue(baseRow[field], headRow[field])) fail(`maintainer finalization must not change ${field} for ${appId}; use a maintainer policy change`);
    }
    for (const field of ['origin', 'upstream']) {
      if (!sameSemanticValue(baseRow[field], headRow[field])) fail(`maintainer finalization must not change ${field} for ${appId}; use a maintainer attribution change`);
    }
  } else {
    if (!sameSemanticValue(headRow.kill_switch, NEW_ROW_KILL_SWITCH)) fail(`new index row ${appId} must start with an inactive kill switch at revision 0`);
    if (headRow.admission_status !== 'approved') fail(`new index row ${appId} must record approved admission`);
  }
  return carrierTransition;
}

// Base-owned maintainer policy: only kill_switch fields of existing rows change,
// each with an incremented revision, a reason while active and null when
// inactive. No candidate, descriptor or publisher Release is involved.
// @nimi-authority: rule.nimi.platform.app-ecosystem.p-napp-043d
function validateMaintainerPolicyChange(baseIndex, headIndex) {
  const baseApps = baseIndex?.apps || {};
  const headApps = headIndex?.apps || {};
  if (!sameSemanticValue(Object.keys(baseApps).sort(), Object.keys(headApps).sort())) fail('maintainer policy change must not add or remove index rows');
  const changed = [];
  for (const [appId, baseRow] of Object.entries(baseApps)) {
    const headRow = headApps[appId];
    for (const field of ['display_name', 'visibility', 'admission_status', 'origin', 'upstream', 'latest_admitted_release_by_target']) {
      if (!sameSemanticValue(baseRow[field], headRow[field])) fail(`maintainer policy change must not change ${field} for ${appId}`);
    }
    if (sameSemanticValue(baseRow.kill_switch, headRow.kill_switch)) continue;
    const before = baseRow.kill_switch;
    const after = headRow.kill_switch;
    if (after.revision !== before.revision + 1) fail(`kill_switch revision for ${appId} must increment from ${before.revision} to ${before.revision + 1}`);
    if (after.active && (typeof after.reason !== 'string' || !after.reason.trim())) fail(`active kill_switch for ${appId} must state its reason naming the version, misstated field and actual difference`);
    if (!after.active && after.reason !== null) fail(`inactive kill_switch for ${appId} must have a null reason`);
    changed.push(Object.freeze({ appId, active: after.active, revision: after.revision, reason: after.reason }));
  }
  if (changed.length === 0) fail('maintainer policy change must change at least one kill_switch');
  return changed;
}

export async function validatePublisherSubmission(submission, options = {}) {
  const validators = await loadValidators(options.schemaRoot);
  validateWith(validators.submission, submission, 'publisher submission');
  validateCandidateFacts(submission.candidate, 'publisher submission');
  return submission;
}

function githubRepositoryParts(repository) {
  const parsed = new URL(repository);
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (parsed.hostname !== 'github.com' || segments.length !== 2) fail(`source.repository is not an exact GitHub repository: ${repository}`);
  return { owner: segments[0], repo: segments[1] };
}

export function validateTaggedReleaseAsset(candidate, asset, label) {
  let parsed;
  try {
    parsed = new URL(asset.asset_url);
  } catch {
    fail(`${label} asset_url is invalid`);
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.username || parsed.password || parsed.search || parsed.hash || asset.asset_url.includes('\\')) {
    fail(`${label} does not use an exact tagged GitHub Release locator`);
  }
  const rawSegments = parsed.pathname.split('/');
  if (rawSegments.length !== 7 || rawSegments[0] !== '') fail(`${label} does not identify one exact Release asset`);
  let segments;
  try {
    segments = rawSegments.slice(1).map((segment) => decodeURIComponent(segment));
  } catch {
    fail(`${label} contains invalid path encoding`);
  }
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\'))) {
    fail(`${label} contains a non-canonical path segment`);
  }
  const source = new URL(candidate.source.repository);
  const sourceSegments = source.pathname.split('/').filter(Boolean);
  const expected = [sourceSegments[0], sourceSegments[1], 'releases', 'download', candidate.release.tag, asset.asset_name];
  if (!segments.every((segment, index) => segment === expected[index])) {
    fail(`${label} does not identify the exact tagged GitHub Release asset`);
  }
}

function validateCandidateFacts(candidate, label) {
  try {
    parseSpdxExpression(candidate.source.license.spdx_expression);
  } catch (error) {
    fail(`${label} license SPDX expression is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { owner } = githubRepositoryParts(candidate.source.repository);
  if (owner.toLowerCase() !== candidate.publisher.github_namespace.toLowerCase()) {
    fail(`${label} source repository is not owned by publisher.github_namespace`);
  }
  if (candidate.release.tag !== `v${candidate.version}`) fail(`${label} release.tag must equal v<version>`);
  validateTaggedReleaseAsset(candidate, candidate.aggregate, `${label} aggregate`);
  const targetIds = new Set();
  const assetIds = new Set([candidate.aggregate.asset_id]);
  const assetNames = new Set([candidate.aggregate.asset_name]);
  if (candidate.storefront_media !== undefined) {
    const sm = candidate.storefront_media;
    const expectedName = `${candidate.app_id}-${candidate.version}-storefront-media.zip`;
    if (sm.asset_name !== expectedName || sm.size > 8388608 || assetIds.has(sm.asset_id) || assetNames.has(sm.asset_name)) {
      fail(`${label} has an invalid or colliding storefront_media asset`);
    }
    assetIds.add(sm.asset_id);
    assetNames.add(sm.asset_name);
    validateTaggedReleaseAsset(candidate, sm, `${label} storefront_media`);
  }
  for (const target of candidate.targets) {
    if (targetIds.has(target.target_id)) fail(`${label} contains duplicate target_id ${target.target_id}`);
    if (assetIds.has(target.asset_id)) fail(`${label} contains duplicate asset_id ${target.asset_id}`);
    if (assetNames.has(target.asset_name)) fail(`${label} contains duplicate asset_name ${target.asset_name}`);
    targetIds.add(target.target_id);
    assetIds.add(target.asset_id);
    assetNames.add(target.asset_name);
    const info = target.app_info;
    if (info.asset_name !== `${candidate.app_id}-${candidate.version}-${target.target_id}.app-info.json` || assetIds.has(info.asset_id) || assetNames.has(info.asset_name)) fail(`${label} has an invalid or colliding App info asset`);
    assetIds.add(info.asset_id);
    assetNames.add(info.asset_name);
    validateTaggedReleaseAsset(candidate, info, `${label} App info ${target.target_id}`);
    validateTaggedReleaseAsset(candidate, target, `${label} target ${target.target_id}`);
    if (!target.runtime_entry.startsWith('payload/')) fail(`${label} target ${target.target_id} runtime_entry must stay inside payload/`);
  }
  const licensePaths = candidate.source.license.files.map((entry) => entry.path);
  if (new Set(licensePaths).size !== licensePaths.length) fail(`${label} contains duplicate license file paths`);
}

function expectedSubmissionPath(candidate) {
  return `submissions/${candidate.publisher.github_namespace}/${candidate.app_id}/${candidate.version}.json`;
}

function expectedDescriptorPath(candidate) {
  return `descriptors/${candidate.app_id}/${candidate.version}.json`;
}

function expectedDescriptorId(candidate) {
  return `${candidate.app_id}@${candidate.version}`;
}

function validateSubmissionLocation(submission, submissionPath, label) {
  const match = submissionPathPattern.exec(submissionPath);
  if (!match) fail(`${label} path is not canonical: ${submissionPath}`);
  const expected = expectedSubmissionPath(submission.candidate);
  if (submissionPath !== expected) fail(`${label} path must be ${expected}`);
}

function validateDescriptorLocation(descriptor, descriptorPath, label) {
  const match = descriptorPathPattern.exec(descriptorPath);
  if (!match) fail(`${label} path is not canonical: ${descriptorPath}`);
  const expectedPath = expectedDescriptorPath(descriptor.candidate);
  const expectedId = expectedDescriptorId(descriptor.candidate);
  if (descriptorPath !== expectedPath) fail(`${label} path must be ${expectedPath}`);
  if (descriptor.descriptor_id !== expectedId) fail(`${label} descriptor_id must be ${expectedId}`);
}

export async function validateRegistryTree(root, options = {}) {
  const resolvedRoot = path.resolve(root);
  const validators = await loadValidators(path.resolve(options.schemaRoot || path.join(resolvedRoot, 'schema')));
  const indexPath = path.join(resolvedRoot, 'index.json');
  const index = await readJsonFile(indexPath, 'index.json');
  validateWith(validators.index, index, 'index.json');
  const state = await readProducts(resolvedRoot, validators);
  if (existsSync(path.join(resolvedRoot, 'storefront/taxonomy.json'))) {
    await projectCatalog(resolvedRoot, await compileCatalog(resolvedRoot, state, index, validators));
  } else if ([...state.products.values()].some(({ product }) => product.schema_version === 2)) {
    fail('Storefront v2 products require a reviewed taxonomy');
  }
  const frozenFile = path.join(resolvedRoot, 'remote-clients.json');
  if (existsSync(frozenFile)) {
    const frozen = await readJsonFile(frozenFile);
    if (!state.products.size || !sameSemanticValue(frozen.clients, Object.fromEntries([...state.clients].map(([id,x])=>[id,x.source])))) fail('Legacy source table must be migrated without changing reviewed identities');
  }
  await projectSources(resolvedRoot, state.projections);

  const submissionPaths = await listJsonFiles(resolvedRoot, 'submissions');
  if (!options.allowSubmissions && submissionPaths.length !== 0) fail('Registry main must not retain publisher submission files');
  for (const submissionPath of submissionPaths) {
    const submission = await readJsonFile(path.join(resolvedRoot, submissionPath), submissionPath);
    validateWith(validators.submission, submission, submissionPath);
    validateCandidateFacts(submission.candidate, submissionPath);
    validateSubmissionLocation(submission, submissionPath, submissionPath);
  }

  const descriptors = new Map();
  for (const descriptorPath of await listJsonFiles(resolvedRoot, 'descriptors')) {
    const descriptor = await readJsonFile(path.join(resolvedRoot, descriptorPath), descriptorPath);
    validateWith(validators.descriptor, descriptor, descriptorPath);
    validateCandidateFacts(descriptor.candidate, descriptorPath);
    validateDescriptorLocation(descriptor, descriptorPath, descriptorPath);
    if (descriptors.has(descriptor.descriptor_id)) fail(`duplicate descriptor_id ${descriptor.descriptor_id}`);
    descriptors.set(descriptor.descriptor_id, { descriptor, descriptorPath });
  }

  for (const [appId, row] of Object.entries(index.apps)) {
    const owner = state.products.get(appId)?.product;
    if (!owner || !sameSemanticValue(owner.kill_switch, row.kill_switch)) fail('Native index requires matching product policy: ' + appId);
    if (!sameSemanticValue(owner.origin, row.origin) || !sameSemanticValue(owner.upstream, row.upstream)) {
      fail('Native index requires matching product origin/upstream projection: ' + appId);
    }
    const rowRuntimeKinds = new Set();
    for (const [targetId, pointer] of Object.entries(row.latest_admitted_release_by_target)) {
      const resolved = descriptors.get(pointer.descriptor_id);
      if (!resolved) fail(`index pointer ${appId}/${targetId} references a missing descriptor_id`);
      if (resolved.descriptorPath !== pointer.path) fail(`index pointer ${appId}/${targetId} path disagrees with descriptor_id`);
      if (resolved.descriptor.candidate.publisher.github_namespace.toLowerCase() !== owner.publisher.toLowerCase() || resolved.descriptor.candidate.source.repository !== owner.repository) fail('Native descriptor publisher differs from its product');
      if (resolved.descriptor.candidate.app_id !== appId) fail(`index pointer ${appId}/${targetId} crosses App identity`);
      if (resolved.descriptor.candidate.display_name !== row.display_name) fail(`index display_name for ${appId} disagrees with its descriptor`);
      if (!resolved.descriptor.candidate.targets.some((target) => target.target_id === targetId)) {
        fail(`index pointer ${appId}/${targetId} references a descriptor without that target`);
      }
      rowRuntimeKinds.add(resolved.descriptor.candidate.package?.runtime_kind || 'native');
    }
    if (rowRuntimeKinds.size > 1) {
      fail(`index row ${appId} mixes active target pointers across runtime_kind values: ${[...rowRuntimeKinds].sort().join(', ')}`);
    }
  }

  return Object.freeze({ descriptors: descriptors.size, submissions: submissionPaths.length, apps: Object.keys(index.apps).length });
}

function gitOutput(gitRoot, args) {
  try {
    return execFileSync('git', args, { cwd: gitRoot, encoding: 'utf8', windowsHide: true }).trim();
  } catch (error) {
    fail(`git ${args.join(' ')} failed: ${error?.stderr?.toString().trim() || error?.message || String(error)}`);
  }
}

function gitChanges(gitRoot, from, to) {
  const output = gitOutput(gitRoot, ['diff', '--name-status', '--find-renames=100%', `${from}..${to}`, '--']);
  if (!output) return [];
  return output.split(/\r?\n/u).map((line) => {
    const fields = line.split('\t');
    const status = fields[0];
    if (!/^[AMD]$/u.test(status) || fields.length !== 2) fail(`unsupported Registry path transition: ${line}`);
    return Object.freeze({ status, path: toPosix(fields[1]) });
  });
}

function exactChanges(actual, expected, label) {
  const left = [...actual].sort((a, b) => `${a.status}:${a.path}`.localeCompare(`${b.status}:${b.path}`, 'en'));
  const right = [...expected].sort((a, b) => `${a.status}:${a.path}`.localeCompare(`${b.status}:${b.path}`, 'en'));
  if (!isDeepStrictEqual(left, right)) {
    fail(`${label} changed unexpected paths: ${JSON.stringify(left)}`);
  }
}

function readJsonAt(gitRoot, revision, relativePath, label) {
  const source = gitOutput(gitRoot, ['show', `${revision}:${relativePath}`]);
  try {
    return JSON.parse(source);
  } catch (error) {
    fail(`${label} is not valid JSON at ${revision}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function readOptionalJsonAt(gitRoot, revision, relativePath) {
  const entry = gitOutput(gitRoot, ['ls-tree', '--name-only', revision, '--', relativePath]);
  return entry ? readJsonAt(gitRoot, revision, relativePath, relativePath) : null;
}

function requireContextValue(value, label) {
  if (value === undefined || value === null || value === '') fail(`${label} is required for pull-request validation`);
  return value;
}

export async function validatePullRequestTransition(options) {
  const root = path.resolve(options.root);
  const gitRoot = path.resolve(options.gitRoot || root);
  const baseSha = requireContextValue(options.baseSha, 'baseSha');
  const headSha = requireContextValue(options.headSha, 'headSha');
  const context = options.context || {};
  const schemaRoot = path.resolve(options.schemaRoot || path.join(moduleRoot, 'schema'));
  const validators = await loadValidators(schemaRoot);
  const policy = await loadAdmissionPolicyAt(schemaRoot);
  const allChanges = gitChanges(gitRoot, baseSha, headSha);
  if (storefrontReviewKind(allChanges.map(c=>c.path))) {
    const state = await readProducts(root, validators);
    const index = await readJsonFile(path.join(root,'index.json'));
    return validateStorefrontTransition(root,allChanges,state,index,validators,context);
  }
  const changes = allChanges.filter(c => !isCatalogProjection(c.path));
  if (changes.length !== allChanges.length) {
    if (!changes.length) fail('Catalog projections require changes to their reviewed inputs');
    if (!existsSync(path.join(root, 'storefront/taxonomy.json'))) {
      fail('Catalog projections require a reviewed taxonomy');
    }
  }
  const frozenBase = gitOutput(gitRoot, ['ls-tree', '--name-only', baseSha, '--', 'remote-clients.json']) === 'remote-clients.json';
  const migratedBase = gitOutput(gitRoot, ['ls-tree', '-d', '--name-only', baseSha, '--', 'products']) === 'products';
  if (frozenBase && !migratedBase && changes.some(c=>c.path.startsWith('products/'))) {
    if (!maintainerPermissions.has(context.finalizerPermission) || !changes.every(c=>c.status === 'A' &&
      (/^products\/[^/]+\/(product\.json|sources\/[^/]+\.json)$/.test(c.path) || c.path.startsWith('projections/realm/')))) fail('A migration can add only existing reviewed facts');
    const state = await readProducts(root, validators);
    await validateRegistryTree(root, { schemaRoot });
    return { mode: 'hosted-review', owners: [...state.products.values()].map(x=>x.product), releases: [] };
  }
  if (changes.some(c => c.path === 'remote-clients.json')) {
    if (!frozenBase || !migratedBase || !maintainerPermissions.has(context.finalizerPermission)) fail('Only a maintainer can retire the frozen legacy table');
    exactChanges(changes, [{status:'D',path:'remote-clients.json'}], 'retire frozen source table');
    await validateRegistryTree(root, { schemaRoot });
    return { mode:'hosted-review',owners:[],releases:[] };
  }
  if (frozenBase && migratedBase) fail('Finish the one-time source cutover before changing Registry data');
  const nativeData = changes.some(c => c.path.startsWith('descriptors/') || c.path.startsWith('submissions/'));
  if (!nativeData && changes.some(c => c.path.startsWith('products/') || c.path.startsWith('projections/'))) {
    const state = await readProducts(root, validators);
    await projectSources(root, state.projections);
    if (existsSync(path.join(root, 'storefront/taxonomy.json'))) {
      const index = readJsonAt(gitRoot, headSha, 'index.json', 'index.json');
      await projectCatalog(root, await compileCatalog(root, state, index, validators));
    }
    const result = validateHostedTransition(changes, state, context,
      name => readJsonAt(gitRoot, baseSha, name, name), name => readJsonAt(gitRoot, headSha, name, name));
    if (changes.some(c => c.path === 'index.json')) {
      await validateRegistryTree(root, { schemaRoot });
      if (result.mode === 'attribution-projection') {
        return result;
      }
      const prior = readJsonAt(gitRoot, baseSha, 'index.json', 'index.json');
      const next = readJsonAt(gitRoot, headSha, 'index.json', 'index.json');
      return { mode: 'maintainer-policy', killSwitchChanges: validateMaintainerPolicyChange(prior, next) };
    }
    if (changes.some(c => /^products\/[^/]+\/product\.json$/.test(c.path))) {
      const index = readJsonAt(gitRoot, headSha, 'index.json', 'index.json');
      for (const [id, row] of Object.entries(index.apps)) {
        const owner = state.products.get(id)?.product;
        if (!sameSemanticValue(row.kill_switch, owner?.kill_switch)) fail('Native product policy projection missing: ' + id);
        if (!sameSemanticValue(row.origin, owner?.origin) || !sameSemanticValue(row.upstream, owner?.upstream)) {
          fail('Native product attribution projection missing: ' + id);
        }
      }
    }
    return result;
  }
  const descriptorAdds = changes.filter((change) => change.status === 'A' && descriptorPathPattern.test(change.path));
  const touchesAdmission = changes.some((change) => change.path === 'index.json' || change.path.startsWith('descriptors/'));

  if (touchesAdmission && changes.length === 1 && changes[0].status === 'M' && changes[0].path === 'index.json') {
    if (!maintainerPermissions.has(context.finalizerPermission)) fail('maintainer policy change actor is not a current Registry maintainer');
    const baseIndex = readJsonAt(gitRoot, baseSha, 'index.json', 'index.json');
    const headIndex = readJsonAt(gitRoot, headSha, 'index.json', 'index.json');
    validateWith(validators.index, headIndex, 'index.json');
    const killSwitchChanges = validateMaintainerPolicyChange(baseIndex, headIndex);
    await validateRegistryTree(root, { schemaRoot: options.schemaRoot, allowSubmissions: false });
    return Object.freeze({ mode: 'maintainer-policy', killSwitchChanges });
  }

  if (!touchesAdmission) {
    if (allChanges.length !== 1 || allChanges[0].status !== 'A' || !submissionPathPattern.test(allChanges[0].path)) {
      fail('publisher candidate PR must add exactly one submission file and no other path');
    }
    const submissionPath = allChanges[0].path;
    const submission = readJsonAt(gitRoot, headSha, submissionPath, submissionPath);
    validateWith(validators.submission, submission, submissionPath);
    validateCandidateFacts(submission.candidate, submissionPath);
    validateSubmissionLocation(submission, submissionPath, submissionPath);
    const headOwner = requireContextValue(context.headOwner, 'publisher PR head owner');
    if (headOwner.toLowerCase() !== submission.candidate.publisher.github_namespace.toLowerCase()) {
      fail('publisher submission must originate from a fork owned by publisher.github_namespace');
    }
    requireDeclarationForNewAdmission(submission.candidate, policy, submissionPath);
    return Object.freeze({ mode: 'publisher-submission', submissionPath, declaration: declarationReview(gitRoot, baseSha, submission.candidate) });
  }

  if (descriptorAdds.length !== 1) fail('maintainer finalization must add exactly one approved descriptor');
  const descriptorPath = descriptorAdds[0].path;
  const appId = descriptorPathPattern.exec(descriptorPath)[1];
  const productPath = 'products/' + appId + '/product.json';
  const productAddition = changes.filter(c => c.path === productPath && c.status === 'A');
  exactChanges(changes, [
    { status: 'A', path: descriptorPath },
    { status: 'M', path: 'index.json' },
    ...productAddition,
  ], 'final pull-request projection');

  const parentLine = gitOutput(gitRoot, ['rev-list', '--parents', '-n', '1', headSha]).split(/\s+/u);
  if (parentLine.length !== 2) fail('maintainer finalization commit must have exactly one parent');
  const publisherHeadSha = parentLine[1];
  const descriptor = readJsonAt(gitRoot, headSha, descriptorPath, descriptorPath);
  validateWith(validators.descriptor, descriptor, descriptorPath);
  validateCandidateFacts(descriptor.candidate, descriptorPath);
  validateDescriptorLocation(descriptor, descriptorPath, descriptorPath);
  if (descriptor.publisher_submission.head_sha !== publisherHeadSha) {
    fail('descriptor publisher_submission.head_sha must equal the finalization commit parent');
  }

  const submissionPath = descriptor.publisher_submission.path;
  exactChanges(gitChanges(gitRoot, baseSha, publisherHeadSha), [
    { status: 'A', path: submissionPath },
  ], 'checked publisher candidate');
  const finalizationAllChanges = gitChanges(gitRoot, publisherHeadSha, headSha);
  const finalizationChanges = finalizationAllChanges.filter((change) => !isCatalogProjection(change.path));
  if (
    finalizationChanges.length !== finalizationAllChanges.length &&
    !existsSync(path.join(root, 'storefront/taxonomy.json'))
  ) {
    fail('Catalog projections require a reviewed taxonomy');
  }
  exactChanges(finalizationChanges, [
    { status: 'D', path: submissionPath },
    { status: 'A', path: descriptorPath },
    { status: 'M', path: 'index.json' },
    ...productAddition,
  ], 'maintainer finalization commit');

  const submission = readJsonAt(gitRoot, publisherHeadSha, submissionPath, submissionPath);
  validateWith(validators.submission, submission, submissionPath);
  validateCandidateFacts(submission.candidate, submissionPath);
  validateSubmissionLocation(submission, submissionPath, submissionPath);
  if (!isDeepStrictEqual(submission.candidate, descriptor.candidate)) {
    fail('approved descriptor candidate must exactly equal the checked publisher submission candidate');
  }
  requireDeclarationForNewAdmission(descriptor.candidate, policy, descriptorPath);
  const carrierTransition = validateFinalizationIndexScope(
    readJsonAt(gitRoot, baseSha, 'index.json', 'index.json'),
    readJsonAt(gitRoot, headSha, 'index.json', 'index.json'),
    descriptor,
    descriptorPath,
    (priorPath) => readJsonAt(gitRoot, baseSha, priorPath, priorPath),
  );

  const pullNumber = Number(requireContextValue(context.pullNumber, 'pull request number'));
  const actorId = Number(requireContextValue(context.actorId, 'finalizer actor id'));
  const actorLogin = requireContextValue(context.actorLogin, 'finalizer actor login');
  if (descriptor.publisher_submission.pull_number !== pullNumber) fail('descriptor pull_number does not match the current pull request');
  if (!maintainerPermissions.has(context.finalizerPermission)) fail('finalization actor is not a current Registry maintainer');
  if (descriptor.admission.review.adjudicator_login !== actorLogin) fail('descriptor adjudicator_login does not match the GitHub event actor');
  if (descriptor.admission.review.adjudicator_actor_id !== actorId) fail('descriptor adjudicator_actor_id does not match the GitHub event actor id');
  if (context.candidateCheckPassed !== true) fail('checked publisher head does not have a successful base-owned validate-registry result');

  await validateRegistryTree(root, { schemaRoot: options.schemaRoot, allowSubmissions: false });
  return Object.freeze({ mode: 'maintainer-finalization', descriptorPath, submissionPath, publisherHeadSha,
    ...(productAddition.length ? { newProduct: readJsonAt(gitRoot, headSha, productPath, productPath) } : {}),
    ...(carrierTransition ? { carrierTransition } : {}),
    declaration: declarationReview(gitRoot, baseSha, descriptor.candidate) });
}
