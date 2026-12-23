import { normalizeReleaseShellBootstrap } from '@nimiplatform/app-tools/web/bootstrap';
import { normalizeSafetyProfile } from '@nimiplatform/app-tools/safety-profile';
import { isDeepStrictEqual } from 'node:util';
import {
  SUPPORTED_ACCESS_MODES,
  SUPPORTED_REMOTE_ACCESS_MODES,
  SUPPORTED_SURFACE_TONES,
  deriveCapabilityContractRefs,
  validateV2AccessMode,
  validateV2AiSlots,
  validateV2Carriers,
  validateV2CrossOriginIsolation,
  validateV2RemoteAccess,
  validateV2SurfaceTone,
} from './app-info-validation.mjs';
import {
  requestJson,
  downloadExact,
  readNimiAppArchive,
  releaseAsset,
  verifyBuildProvenance,
  verifyTagRules,
} from './github-candidate-validation.mjs';

const HOSTED_WEB_MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const HOSTED_WEB_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const ALLOWED_WEB_BUNDLE_KEYS = new Set([
  'format',
  'app_id',
  'slug',
  'version',
  'client_id',
  'origin',
  'redirect_uri',
  'official_web_url',
  'realm_environment_id',
  'entry',
  'routing_mode',
  'cross_origin_isolation',
  'carriers',
  'surface_tone',
  'access_mode',
  'app_access',
  'ai_slots',
  'capability_contract_refs',
  'remote_access',
  'shell_bootstrap',
  'safety_profile',
]);

function validateBundleShellBootstrap(info, product, release) {
  normalizeReleaseShellBootstrap(info, {
    product, web: release, officialRealm: { webOrigin: 'https://nimi.ai', environmentId: 'production' },
  });
  const bootstrap = info.shell_bootstrap;
  if (typeof bootstrap.accessMode !== 'string' || !SUPPORTED_ACCESS_MODES.includes(bootstrap.accessMode) || bootstrap.accessMode !== info.access_mode) {
    throw new Error('Invalid or mismatched hosted Web shell_bootstrap.accessMode');
  }
  if (typeof bootstrap.surfaceTone !== 'string' || !SUPPORTED_SURFACE_TONES.includes(bootstrap.surfaceTone) || bootstrap.surfaceTone !== info.surface_tone) {
    throw new Error('Invalid or mismatched hosted Web shell_bootstrap.surfaceTone');
  }
  if (!Array.isArray(bootstrap.aiSlots) || bootstrap.aiSlots.length !== info.ai_slots.length) {
    throw new Error('Invalid or mismatched hosted Web shell_bootstrap.aiSlots');
  }
  const expectedBootstrapSlots = info.ai_slots.map((slot) => ({
    slotId: slot.slot_id,
    capabilityContract: slot.capability_contract,
    ...(slot.label !== undefined ? { label: slot.label } : {}),
    ...(slot.description !== undefined ? { description: slot.description } : {}),
    ...(slot.required !== undefined ? { required: slot.required } : {}),
    ...(slot.local_only !== undefined ? { localOnly: slot.local_only } : {}),
    ...(slot.allowed_routes !== undefined ? { allowedRoutes: [...slot.allowed_routes] } : {}),
  }));
  if (!isDeepStrictEqual(bootstrap.aiSlots, expectedBootstrapSlots)) {
    throw new Error('Hosted Web shell_bootstrap.aiSlots disagrees with bundle ai_slots');
  }
  const expectedRemote = info.remote_access?.mode === 'pc-app-tunnel'
    ? {
        mode: 'pc-app-tunnel',
        routes: info.remote_access.routes.map((route) => ({
          path: route.path,
          ...(route.methods ? { methods: [...route.methods] } : {}),
          kind: route.kind ?? 'http',
        })),
      }
    : { mode: 'direct' };
  if (
    !bootstrap.remoteAccess
    || typeof bootstrap.remoteAccess !== 'object'
    || !SUPPORTED_REMOTE_ACCESS_MODES.includes(bootstrap.remoteAccess.mode)
    || !isDeepStrictEqual(bootstrap.remoteAccess, expectedRemote)
  ) {
    throw new Error('Hosted Web shell_bootstrap.remoteAccess disagrees with bundle remote_access');
  }
}

export function verifyHostedBundle(bytes, product, source, release) {
  const entries = readNimiAppArchive(bytes, 'hosted Web release', {
    maxArchiveBytes: HOSTED_WEB_MAX_ARCHIVE_BYTES,
    maxTotalUncompressedBytes: HOSTED_WEB_MAX_UNCOMPRESSED_BYTES,
  });
  let hasExportedPages = false;
  for (const [name, entry] of entries) {
    if (
      entry.mode !== 0o644 ||
      /[\u0000-\u001f\u007f?#]/u.test(name) ||
      /^(?:__nimi|_headers|_redirects|_routes\.json|_worker\.js|wrangler\.[^/]+|functions|api|\.well-known)(?:\/|$)/iu.test(
        name,
      ) ||
      /^_releases\/.*\.html$/iu.test(name)
    )
      throw new Error('Invalid hosted static file: ' + name);
    const prefix = '_releases/' + release.version + '/';
    if ((name.startsWith('_releases/') || /\.(?:[cm]?js|css|wasm)$/iu.test(name)) && !name.startsWith(prefix))
      throw new Error('Executable assets must belong to the reviewed release: ' + name);
    if (name !== 'index.html' && name.endsWith('.html') && !name.startsWith('_releases/')) {
      hasExportedPages = true;
    }
  }
  const rawInfo = entries.get('nimi-web-bundle.json')?.bytes;
  const html = entries.get('index.html')?.bytes.toString('utf8');
  if (!rawInfo || rawInfo.length > 128 * 1024 || !html) throw new Error('Missing Web manifest or HTML entry');
  const info = JSON.parse(rawInfo.toString('utf8'));
  if (!info || typeof info !== 'object' || Array.isArray(info) || Object.keys(info).some((key) => !ALLOWED_WEB_BUNDLE_KEYS.has(key))) {
    throw new Error('Static bundle declaration contains unsupported fields');
  }
  const expectedCore = {
    format: 'nimi.web-bundle/v1',
    app_id: product.app_id,
    slug: product.slug,
    version: release.version,
    client_id: release.client_id,
    origin: source.origin,
    redirect_uri: source.redirect_uri,
    official_web_url: 'https://nimi.ai',
    realm_environment_id: 'production',
    entry: 'index.html',
    app_access: release.app_access,
    safety_profile: release.safety_profile,
    capability_contract_refs: release.capability_contract_refs,
  };
  for (const [key, value] of Object.entries(expectedCore)) {
    if (!isDeepStrictEqual(info[key], value)) {
      throw new Error('Static bundle declaration differs from reviewed candidate: ' + key);
    }
  }
  if (info.routing_mode !== undefined && info.routing_mode !== 'spa' && info.routing_mode !== 'static-pages') {
    throw new Error('Invalid hosted Web routing_mode');
  }
  if (info.routing_mode === 'spa' && hasExportedPages) {
    throw new Error('Hosted Web bundle declares spa routing_mode but contains exported HTML pages');
  }
  if (info.safety_profile !== undefined && !isDeepStrictEqual(info.safety_profile, normalizeSafetyProfile(info.safety_profile))) {
    throw new Error('Hosted Web safety_profile differs from the canonical publisher declaration');
  }
  validateV2Carriers(info.carriers, 'Hosted Web bundle carriers');
  if (!info.carriers.includes('web')) {
    throw new Error('Hosted Web bundle carriers must include web');
  }
  validateV2CrossOriginIsolation(info.cross_origin_isolation, info.carriers, 'Hosted Web bundle');
  validateV2SurfaceTone(info.surface_tone, 'Hosted Web bundle surface_tone');
  validateV2AccessMode(info.access_mode, 'Hosted Web bundle access_mode');
  validateV2AiSlots(info.ai_slots, 'Hosted Web bundle ai_slots');
  if (!isDeepStrictEqual(info.capability_contract_refs, deriveCapabilityContractRefs(info.ai_slots))) {
    throw new Error('Hosted Web bundle capability_contract_refs disagrees with ai_slots');
  }
  validateV2RemoteAccess(info.remote_access, info.app_access, 'Hosted Web bundle remote_access');
  validateBundleShellBootstrap(info, product, release);
  if (info.shell_bootstrap.iconUrl && !entries.has(info.shell_bootstrap.iconUrl.slice(1)))
    throw new Error('Hosted Web release lacks its declared icon asset');
  for (const match of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/giu)) {
    if (!match[1].startsWith('/_releases/' + release.version + '/') || !entries.has(match[1].slice(1)))
      throw new Error('Invalid HTML script entry: ' + match[1]);
  }
  return entries;
}

export async function verifyRepository(product, token) {
  const parts = new URL(product.repository).pathname.slice(1);
  const repo = await requestJson('https://api.github.com/repos/' + parts, token, 'hosted Web repository');
  if (
    repo.private !== false ||
    repo.id !== product.repository_id ||
    repo.owner?.id !== product.owner_id ||
    repo.owner.login.toLowerCase() !== product.publisher.toLowerCase() ||
    repo.full_name.toLowerCase() !== parts.toLowerCase()
  )
    throw new Error('Web publisher repository identity mismatch');
  return repo.full_name;
}

export async function verifyHostedReview(review, token) {
  for (const product of review.owners) await verifyRepository(product, token);
  for (const { product, source, release } of review.releases) {
    const repo = await verifyRepository(product, token);
    const [owner, name] = repo.split('/');
    const api = 'https://api.github.com/repos/' + repo;
    const tag = 'web-v' + release.version;
    await verifyTagRules(owner, name, tag, token);
    const tagged = await requestJson(api + '/commits/' + encodeURIComponent(tag), token, 'Web tag commit');
    const record = await requestJson(api + '/releases/tags/' + encodeURIComponent(tag), token, 'Web release');
    if (
      tagged.sha !== release.commit_sha ||
      record.tag_name !== tag ||
      record.id !== release.release_id ||
      record.draft !== false ||
      record.immutable !== true ||
      record.prerelease !== false
    )
      throw new Error('Incorrect or mutable hosted Web release');
    const assetName = 'nimi-web-' + release.version + '.zip';
    const url = product.repository + '/releases/download/' + tag + '/' + assetName;
    releaseAsset(record, { ...release, asset_name: assetName, asset_url: url }, 'Web bundle');
    if (!Number.isSafeInteger(release.size) || release.size <= 0 || release.size > HOSTED_WEB_MAX_ARCHIVE_BYTES) {
      throw new Error('Hosted Web release exceeds 256 MiB archive budget');
    }
    const bytes = await downloadExact(url, release.size, release.sha256, 'Web bundle');
    verifyHostedBundle(bytes, product, source, release);
    const proofs = await requestJson(
      api + '/attestations/sha256:' + release.sha256,
      token,
      'Web build provenance',
    );
    await verifyBuildProvenance(
      bytes,
      { source: { repository: product.repository }, release: { tag, commit_sha: release.commit_sha } },
      { target_id: 'web' },
      proofs,
      token,
      'nimi-web-release.yml',
    );
  }
}
