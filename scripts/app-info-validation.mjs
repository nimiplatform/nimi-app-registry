import reservedPaths from '@nimiplatform/app-tools/tunnel-reserved-paths' with { type: 'json' };
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PNG } from 'pngjs';
import { normalizeSafetyProfile } from '@nimiplatform/app-tools/safety-profile';

export const STOREFRONT_LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u;
export const SUPPORTED_CARRIERS = Object.freeze(['managed-web', 'native', 'web', 'mobile']);
export const SUPPORTED_SURFACE_TONES = Object.freeze(['light', 'dark', 'auto']);
export const SUPPORTED_ACCESS_MODES = Object.freeze(['auth-required', 'guest-preview']);
const SUPPORTED_EMBODIMENT_FORMATS = new Set(['vrm', 'vrma', 'live2d', 'image', 'self', 'glb']);
export const SUPPORTED_SLOT_ROUTES = Object.freeze(['local', 'cloud', 'external']);
export const SUPPORTED_REMOTE_ACCESS_MODES = Object.freeze(['direct', 'pc-app-tunnel']);
export const SUPPORTED_TUNNEL_ROUTE_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
export const SUPPORTED_TUNNEL_ROUTE_KINDS = Object.freeze(['http', 'websocket']);

const AI_SLOT_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;
const CAPABILITY_CONTRACT_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u;
const TUNNEL_PARAM_SEGMENT_PATTERN = /^:[A-Za-z_][A-Za-z0-9_-]*$/u;
const MAX_AI_SLOTS = 32;
const MAX_TUNNEL_ROUTES = 128;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertSingleLineText(value, label, max) {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.includes('\0')
    || value !== value.trim()
    || /[\r\n]/u.test(value)
    || [...value].length > max
  ) {
    throw new Error(`${label} is invalid`);
  }
}

export function deriveCapabilityContractRefs(aiSlots) {
  return [...new Set((aiSlots || []).map((slot) => slot.capability_contract))];
}

export function validateV2Carriers(carriers, label = 'App info carriers') {
  if (!Array.isArray(carriers) || carriers.length === 0) {
    throw new Error(`${label} must be a non-empty carrier list`);
  }
  const seen = new Set();
  for (const item of carriers) {
    if (typeof item !== 'string' || !SUPPORTED_CARRIERS.includes(item) || seen.has(item)) {
      throw new Error(`${label} contains an invalid or duplicate carrier: ${String(item)}`);
    }
    seen.add(item);
  }
}

export function validateV2CrossOriginIsolation(value, carriers, label) {
  if (value === undefined) return;
  if (typeof value !== 'boolean') throw new Error(`${label} cross_origin_isolation must be a boolean`);
  if (value && !carriers.includes('managed-web') && !carriers.includes('web')) {
    throw new Error(`${label} cross_origin_isolation requires a managed-web or web carrier`);
  }
}

function validateEmbodimentFormats(formats, appAccess, carriers) {
  const allowed = appAccess.includes('agent.embodiment');
  if (formats === undefined && !allowed) return;
  if (!allowed || !carriers.some(carrier => carrier === 'native' || carrier === 'managed-web')) {
    throw new Error('App info embodiment_formats requires agent.embodiment and a Desktop carrier');
  }
  if (!Array.isArray(formats) || !formats.length || new Set(formats).size !== formats.length
    || formats.some(format => !SUPPORTED_EMBODIMENT_FORMATS.has(format))
    || (formats.includes('vrma') && !formats.includes('vrm'))) {
    throw new Error('App info embodiment_formats requires distinct supported formats. VRMA requires VRM.');
  }
}

export function validateV2SurfaceTone(surfaceTone, label = 'App info surface_tone') {
  if (typeof surfaceTone !== 'string' || !SUPPORTED_SURFACE_TONES.includes(surfaceTone)) {
    throw new Error(`${label} must be light, dark, or auto`);
  }
}

export function validateV2AccessMode(accessMode, label = 'App info access_mode') {
  if (typeof accessMode !== 'string' || !SUPPORTED_ACCESS_MODES.includes(accessMode)) {
    throw new Error(`${label} must be auth-required or guest-preview`);
  }
}

export function validateV2AiSlots(aiSlots, label = 'App info ai_slots') {
  if (!Array.isArray(aiSlots) || aiSlots.length > MAX_AI_SLOTS) {
    throw new Error(`${label} must be an array of at most ${MAX_AI_SLOTS} slots`);
  }
  const allowedKeys = new Set(['slot_id', 'capability_contract', 'label', 'description', 'required', 'local_only', 'allowed_routes']);
  const seen = new Set();
  for (let index = 0; index < aiSlots.length; index += 1) {
    const slot = aiSlots[index];
    const prefix = `${label}[${index}]`;
    if (!isPlainObject(slot)) throw new Error(`${prefix} must be an object`);
    for (const key of Object.keys(slot)) {
      if (!allowedKeys.has(key)) throw new Error(`${prefix} contains unsupported field: ${key}`);
    }
    if (typeof slot.slot_id !== 'string' || !AI_SLOT_ID_PATTERN.test(slot.slot_id) || seen.has(slot.slot_id)) {
      throw new Error(`${prefix}.slot_id is invalid or duplicated`);
    }
    seen.add(slot.slot_id);
    if (typeof slot.capability_contract !== 'string' || !CAPABILITY_CONTRACT_PATTERN.test(slot.capability_contract)) {
      throw new Error(`${prefix}.capability_contract is invalid`);
    }
    if (slot.label !== undefined) assertSingleLineText(slot.label, `${prefix}.label`, 80);
    if (slot.description !== undefined) assertSingleLineText(slot.description, `${prefix}.description`, 200);
    if (slot.required !== undefined && typeof slot.required !== 'boolean') {
      throw new Error(`${prefix}.required must be a boolean`);
    }
    if (slot.local_only !== undefined && typeof slot.local_only !== 'boolean') {
      throw new Error(`${prefix}.local_only must be a boolean`);
    }
    if (slot.allowed_routes !== undefined) {
      if (!Array.isArray(slot.allowed_routes) || slot.allowed_routes.length === 0) {
        throw new Error(`${prefix}.allowed_routes must be a non-empty array`);
      }
      const seenRoutes = new Set();
      for (const route of slot.allowed_routes) {
        if (typeof route !== 'string' || !SUPPORTED_SLOT_ROUTES.includes(route) || seenRoutes.has(route)) {
          throw new Error(`${prefix}.allowed_routes contains invalid or duplicate route`);
        }
        seenRoutes.add(route);
        if (slot.local_only === true && route !== 'local') {
          throw new Error(`${prefix} mixes local_only with non-local allowed_routes`);
        }
      }
    }
  }
}

export function validateV2TunnelRoutePath(routePath, label = 'remote_access route path') {
  if (
    typeof routePath !== 'string'
    || routePath.length === 0
    || routePath.length > 256
    || !routePath.startsWith('/')
    || routePath === '/'
    || routePath !== routePath.trim()
    || /[?#\\]/u.test(routePath)
    || routePath.toLowerCase().includes('%5c')
    || /[\s\u0000-\u001f\u007f]/u.test(routePath)
  ) {
    throw new Error(`${label} is invalid: ${String(routePath)}`);
  }
  const segments = routePath.slice(1).split('/').map((raw) => {
    let decoded;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      throw new Error(`${label} contains invalid percent-encoding: ${routePath}`);
    }
    if (!decoded || decoded === '.' || decoded === '..' || /[%*\/\\\u0000-\u001f\u007f?#]/u.test(decoded)) {
      throw new Error(`${label} contains forbidden or empty segment: ${routePath}`);
    }
    if (decoded.startsWith(':') && !TUNNEL_PARAM_SEGMENT_PATTERN.test(decoded)) {
      throw new Error(`${label} contains invalid :param segment: ${routePath}`);
    }
    return decoded;
  });
  const first = segments[0].toLowerCase();
  const second = segments[1]?.toLowerCase() ?? '';
  if (reservedPaths.firstSegments.includes(first)) {
    throw new Error(`${label} targets forbidden prefix: ${routePath}`);
  }
  if (first === 'api') {
    if (segments.length === 1 || second.startsWith(':')) {
      throw new Error(`${label} must not expose blanket /api wildcard: ${routePath}`);
    }
    if (reservedPaths.apiSecondSegments.includes(second)) {
      throw new Error(`${label} targets forbidden API prefix: ${routePath}`);
    }
  }
  if (first === 'v1' && (segments.length === 1 || second.startsWith(':'))) {
    throw new Error(`${label} must not expose blanket /v1 wildcard: ${routePath}`);
  }
  for (const seg of segments) {
    if (reservedPaths.anySegments.includes(seg.toLowerCase())) {
      throw new Error(`${label} targets forbidden segment: ${routePath}`);
    }
  }
}

const SHARED_APP_INFO_FIELDS = ['display_name', 'summary', 'icon', 'readme_markdown', 'release_notes_markdown', 'carriers', 'surface_tone', 'access_mode', 'accepts_pc_work_handoff', 'embodiment_formats', 'ai_slots', 'remote_access', 'safety_profile', 'localization'];

export function validateV2RemoteAccess(remoteAccess, appAccess = [], label = 'App info remote_access') {
  if (remoteAccess === undefined) return;
  if (!isPlainObject(remoteAccess)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(remoteAccess)) {
    if (key === 'wake_on_demand') throw new Error(`${label}.wake_on_demand is retired`);
    if (key !== 'mode' && key !== 'routes') throw new Error(`${label} contains unsupported field: ${key}`);
  }
  if (typeof remoteAccess.mode !== 'string' || !SUPPORTED_REMOTE_ACCESS_MODES.includes(remoteAccess.mode)) {
    throw new Error(`${label}.mode must be direct or pc-app-tunnel`);
  }
  if (remoteAccess.mode === 'direct') {
    if (remoteAccess.routes !== undefined && (!Array.isArray(remoteAccess.routes) || remoteAccess.routes.length > 0)) {
      throw new Error(`${label} direct mode must not declare tunnel routes`);
    }
    return;
  }
  if (!Array.isArray(appAccess) || !appAccess.includes('remote.tunnel')) {
    throw new Error(`${label} pc-app-tunnel mode requires remote.tunnel in app_access`);
  }
  if (!Array.isArray(remoteAccess.routes) || remoteAccess.routes.length === 0 || remoteAccess.routes.length > MAX_TUNNEL_ROUTES) {
    throw new Error(`${label}.routes must contain 1..${MAX_TUNNEL_ROUTES} routes`);
  }
  const seenKeys = new Set();
  for (let index = 0; index < remoteAccess.routes.length; index += 1) {
    const route = remoteAccess.routes[index];
    const prefix = `${label}.routes[${index}]`;
    if (!isPlainObject(route)) throw new Error(`${prefix} must be an object`);
    for (const key of Object.keys(route)) {
      if (!['path', 'methods', 'kind'].includes(key)) throw new Error(`${prefix} contains unsupported field: ${key}`);
    }
    validateV2TunnelRoutePath(route.path, `${prefix}.path`);
    const kind = route.kind ?? 'http';
    if (!SUPPORTED_TUNNEL_ROUTE_KINDS.includes(kind)) throw new Error(`${prefix}.kind is invalid`);
    if (kind === 'websocket') {
      if (route.methods !== undefined && (!Array.isArray(route.methods) || route.methods.length > 0)) {
        throw new Error(`${prefix}.methods must not be declared on websocket routes`);
      }
    } else {
      if (!Array.isArray(route.methods) || route.methods.length === 0) {
        throw new Error(`${prefix}.methods must be non-empty on HTTP routes`);
      }
      const seenMethods = new Set();
      for (const method of route.methods) {
        if (typeof method !== 'string' || !SUPPORTED_TUNNEL_ROUTE_METHODS.includes(method) || seenMethods.has(method)) {
          throw new Error(`${prefix}.methods contains invalid or duplicate method`);
        }
        seenMethods.add(method);
      }
    }
    const dedupeKey = `${kind}:${route.path}`;
    if (seenKeys.has(dedupeKey)) throw new Error(`${prefix} duplicates route ${dedupeKey}`);
    seenKeys.add(dedupeKey);
  }
}

// Implements the Platform P-NAPP-042 publisher information contract (v2 single-track).
// @nimi-authority: rule.nimi.platform.app-ecosystem.p-napp-043b
export function validatePublishedAppInfo(raw, candidate, target) {
  const fail = (field) => { throw new Error(`App info ${field} is invalid or differs from the reviewed candidate`); };
  if (!Buffer.isBuffer(raw) || raw.length === 0 || raw.length > 1048576 || raw.length !== target.app_info.size || createHash('sha256').update(raw).digest('hex') !== target.app_info.sha256) fail('asset bytes');
  const info = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  const allowed = [
    'format',
    'app_id',
    'version',
    'target_id',
    'display_name',
    'summary',
    'icon',
    'readme_markdown',
    'release_notes_markdown',
    'license',
    'carriers',
    'surface_tone',
    'access_mode',
    'app_access',
    'accepts_pc_work_handoff',
    'embodiment_formats',
    'ai_slots',
    'capability_contract_refs',
    'remote_access',
    'storage_policy',
    'author',
    'homepage_url',
    'support_url',
    'safety_profile',
    'localization',
  ];
  if (Object.keys(info).some((key) => !allowed.includes(key)) || info.format !== 'nimi.app-info/v1' || info.target_id !== target.target_id) fail('format or target');
  // safety_profile is compared as declared: absent on both sides is undeclared,
  // a declared copy must be canonical and identical to the reviewed candidate.
  for (const field of ['app_id', 'version', 'display_name', 'app_access', 'capability_contract_refs', 'storage_policy', 'safety_profile']) {
    if (!isDeepStrictEqual(info[field], candidate[field])) fail(field);
  }
  validateV2Carriers(info.carriers);
  validateEmbodimentFormats(info.embodiment_formats, info.app_access, info.carriers);
  if (info.accepts_pc_work_handoff !== undefined && typeof info.accepts_pc_work_handoff !== 'boolean') fail('accepts_pc_work_handoff');
  if (info.accepts_pc_work_handoff && (!info.carriers.some((carrier) => carrier === 'native' || carrier === 'managed-web')
    || !Array.isArray(info.app_access) || !info.app_access.includes('agent.body.pc'))) fail('accepts_pc_work_handoff');
  validateV2SurfaceTone(info.surface_tone);
  validateV2AccessMode(info.access_mode);
  validateV2AiSlots(info.ai_slots);
  if (!isDeepStrictEqual(info.capability_contract_refs, deriveCapabilityContractRefs(info.ai_slots))) {
    fail('capability_contract_refs');
  }
  validateV2RemoteAccess(info.remote_access, info.app_access);
  if (info.safety_profile !== undefined) {
    let canonical;
    try { canonical = normalizeSafetyProfile(info.safety_profile); }
    catch (error) { throw new Error(`App info ${error.message}`); }
    // Canonical form is tool-serialized: sorted keys and vocabulary-ordered lists.
    if (JSON.stringify(canonical) !== JSON.stringify(info.safety_profile)) fail('safety_profile serialization');
  }
  const text = (value, field, max, document = false) => {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0') || (document ? Buffer.byteLength(value) : [...value].length) > max || (!document && (value !== value.trim() || /[\r\n]/u.test(value)))) fail(field);
  };
  text(info.display_name, 'display_name', 120);
  text(info.summary, 'summary', 280);
  text(info.readme_markdown, 'readme', 96 * 1024, true);
  text(info.release_notes_markdown, 'release_notes', 32 * 1024, true);
  text(info.license?.text, 'license text', 128 * 1024, true);
  if (info.license.identifier !== candidate.source.license.spdx_expression) fail('license identifier');
  if (info.author) text(info.author, 'author', 200);
  for (const field of ['homepage_url', 'support_url']) {
    if (!info[field]) continue;
    text(info[field], field, 2048);
    const url = new URL(info[field]);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) fail(field);
  }
  if (info.icon?.media_type !== 'image/png' || typeof info.icon.data_base64 !== 'string') fail('icon');
  const icon = Buffer.from(info.icon.data_base64, 'base64');
  if (icon.length < 33 || icon.length > 512 * 1024 || icon.toString('base64') !== info.icon.data_base64 || icon.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') fail('icon encoding');
  if (icon.readUInt32BE(8) !== 13 || icon.toString('ascii', 12, 16) !== 'IHDR') fail('icon header');
  const width = icon.readUInt32BE(16);
  if (width < 128 || width > 1024 || icon.readUInt32BE(20) !== width) fail('icon size');
  let ended = false;
  for (let offset = 8; offset + 12 <= icon.length;) {
    const size = icon.readUInt32BE(offset);
    const type = icon.toString('ascii', offset + 4, offset + 8);
    if (size + 12 > icon.length - offset || type === 'acTL') fail('static icon');
    offset += size + 12;
    if (type === 'IEND') { ended = size === 0 && offset === icon.length; break; }
  }
  if (!ended) fail('complete icon');
  const decoded = PNG.sync.read(icon, { checkCRC: true });
  if (!decoded.data.some((value, index) => index % 4 === 3 && value !== 0)) fail('visible icon');
  if (info.localization !== undefined) {
    const loc = info.localization;
    const isLocale = (key) => typeof key === 'string' && key.length <= 16 && STOREFRONT_LOCALE_PATTERN.test(key);
    if (!loc || typeof loc !== 'object' || Array.isArray(loc) || loc.default_locale !== 'en'
      || Object.keys(loc).some((key) => !['default_locale', 'locales'].includes(key))
      || !loc.locales || typeof loc.locales !== 'object' || Array.isArray(loc.locales)) fail('localization');
    const entries = Object.entries(loc.locales);
    if (entries.length < 1 || entries.length > 16) fail('localization languages');
    if (!Object.hasOwn(loc.locales, 'en')) fail('localization default_locale');
    for (const [lang, entry] of entries) {
      if (!isLocale(lang) || !entry || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).some((key) => !['display_name', 'summary', 'introduction_markdown'].includes(key))) fail('localization entry');
      text(entry.display_name, 'localized display name', 120);
      text(entry.summary, 'localized summary', 280);
      if (lang === 'en' || entry.introduction_markdown !== undefined) {
        text(entry.introduction_markdown, 'localized introduction', 96 * 1024, true);
      }
    }
  }
  return info;
}

export function validateSharedTargetAppInfo(parsedInfos) {
  const firstInfo = parsedInfos[0].info;
  for (const entry of parsedInfos.slice(1)) {
    for (const sharedField of SHARED_APP_INFO_FIELDS) {
      if (!isDeepStrictEqual(entry.info[sharedField], firstInfo[sharedField])) {
        throw new Error(`App info ${sharedField} differs between ${parsedInfos[0].targetId} and ${entry.targetId}`);
      }
    }
  }
  return firstInfo;
}
