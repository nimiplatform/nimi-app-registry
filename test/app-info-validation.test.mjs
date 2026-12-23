import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PNG } from 'pngjs';
import { validatePublishedAppInfo, validateSharedTargetAppInfo } from '../scripts/app-info-validation.mjs';

function fixture(overrides = {}) {
  const declaration = {
    app_id: 'publisher.example-app',
    version: '1.2.3',
    display_name: 'Example',
    app_access: [],
    capability_contract_refs: [],
    storage_policy: { kind: 'nimi-mediated-default', os_storage_disclosure: null },
    ...overrides.declaration,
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
    ...overrides.info,
  };
  const raw = Buffer.from(JSON.stringify(info));
  const candidate = { ...declaration, source: { license: { spdx_expression: 'MIT' } } };
  const target = { target_id: 'macos-aarch64', app_info: { size: raw.length, sha256: createHash('sha256').update(raw).digest('hex') } };
  return { info, raw, candidate, target };
}

test('information asset preserves the reviewed identity, declarations and resource bytes', () => {
  const { raw, candidate, target } = fixture();
  assert.equal(validatePublishedAppInfo(raw, candidate, target).display_name, 'Example');
  assert.throws(() => validatePublishedAppInfo(Buffer.concat([raw, Buffer.from(' ')]), candidate, target), /asset bytes/u);
  candidate.display_name = 'Another App';
  assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /display_name/u);
});

test('review rejects incomplete or invisible artwork and missing documentation even with matching asset digests', () => {
  for (const change of [
    (info) => { info.summary = ''; },
    (info) => { info.readme_markdown = ''; },
    (info) => { info.release_notes_markdown = ''; },
    (info) => { delete info.release_notes_markdown; },
    (info) => { info.icon.data_base64 = Buffer.from('invalid PNG').toString('base64'); },
    (info) => { info.icon.data_base64 = PNG.sync.write({ width: 128, height: 128, data: Buffer.alloc(128 * 128 * 4) }).toString('base64'); },
  ]) {
    const { info, candidate, target } = fixture();
    change(info);
    const raw = Buffer.from(JSON.stringify(info));
    target.app_info = { size: raw.length, sha256: createHash('sha256').update(raw).digest('hex') };
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /App info/u);
  }
});

test('a declared safety_profile must be canonical and identical to the reviewed candidate, while absence stays undeclared', () => {
  const profile = {
    ai: { direct_interaction: true, interaction_notice: 'absent', outputs: [], risk_features: [], subject_notice: 'not-applicable' },
    content_descriptors: [],
    data_practices: { commercial_features: [], publisher_direct_external_network: false, sensitive_data_categories: [], telemetry: [], third_party_account: 'none', user_content_sharing: 'none' },
    high_impact_decision_uses: [],
    intended_audience: 'general',
  };
  const build = (mutateInfo, mutateCandidate) => {
    const { info, candidate, target } = fixture();
    mutateInfo(info);
    mutateCandidate(candidate);
    const raw = Buffer.from(JSON.stringify(info));
    target.app_info = { size: raw.length, sha256: createHash('sha256').update(raw).digest('hex') };
    return { raw, candidate, target };
  };
  {
    const { raw, candidate, target } = build(() => {}, () => {});
    assert.equal('safety_profile' in validatePublishedAppInfo(raw, candidate, target), false);
  }
  {
    const { raw, candidate, target } = build((info) => { info.safety_profile = profile; }, (candidate) => { candidate.safety_profile = profile; });
    assert.deepEqual(validatePublishedAppInfo(raw, candidate, target).safety_profile, profile);
  }
  {
    const { raw, candidate, target } = build((info) => { info.safety_profile = profile; }, () => {});
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /safety_profile is invalid or differs/u);
  }
  {
    const { raw, candidate, target } = build(() => {}, (candidate) => { candidate.safety_profile = profile; });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /safety_profile is invalid or differs/u);
  }
  {
    const reordered = { intended_audience: 'general', ...profile };
    const { raw, candidate, target } = build((info) => { info.safety_profile = reordered; }, (candidate) => { candidate.safety_profile = reordered; });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /safety_profile serialization/u);
  }
  {
    const invalid = { ...profile, intended_audience: 'everyone' };
    const { raw, candidate, target } = build((info) => { info.safety_profile = invalid; }, (candidate) => { candidate.safety_profile = invalid; });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /safety_profile\.intended_audience must be one of/u);
  }
});

test('v2 app-info enforces ai_slots, remote_access, required release_notes_markdown, and rejects retired v1 fields', () => {
  // Valid v2 app-info with ai_slots, derived capability_contract_refs, remote_access tunnel, and release_notes_markdown.
  {
    const { raw, candidate, target } = fixture({
      declaration: {
        app_access: ['runtime.consume', 'remote.tunnel'],
        capability_contract_refs: ['text.generate'],
      },
      info: {
        carriers: ['managed-web', 'web'],
        ai_slots: [{ slot_id: 'chat', capability_contract: 'text.generate', required: true, local_only: false, allowed_routes: ['local', 'cloud'] }],
        remote_access: {
          mode: 'pc-app-tunnel',
          routes: [{ path: '/api/session/:id', methods: ['GET', 'POST'], kind: 'http' }],
        },
      },
    });
    const validated = validatePublishedAppInfo(raw, candidate, target);
    assert.equal(validated.remote_access.mode, 'pc-app-tunnel');
    assert.equal(validated.release_notes_markdown, 'Initial release.');
  }

  // Omitted or empty release_notes_markdown fails closed per P-NAPP-042a.
  for (const mutate of [
    (info) => { delete info.release_notes_markdown; },
    (info) => { info.release_notes_markdown = ''; },
    (info) => { info.release_notes_markdown = '   \n  '; },
  ]) {
    const { info, candidate, target } = fixture();
    mutate(info);
    const raw = Buffer.from(JSON.stringify(info));
    target.app_info = { size: raw.length, sha256: createHash('sha256').update(raw).digest('hex') };
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /release_notes/u);
  }

  // Retired v1 fields (required_standardized_feature_refs / storefront) fail closed.
  for (const retired of [{ required_standardized_feature_refs: [] }, { storefront: { category: 'lifestyle' } }]) {
    const { info, candidate, target } = fixture({ info: retired });
    const raw = Buffer.from(JSON.stringify(info));
    target.app_info = { size: raw.length, sha256: createHash('sha256').update(raw).digest('hex') };
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /format or target/u);
  }

  // Mismatched capability_contract_refs vs ai_slots fails closed.
  {
    const { raw, candidate, target } = fixture({
      declaration: { capability_contract_refs: ['text.generate'] },
      info: { ai_slots: [] },
    });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /capability_contract_refs/u);
  }

  // pc-app-tunnel without remote.tunnel or with wildcard path fails closed.
  {
    const { raw, candidate, target } = fixture({
      declaration: { app_access: ['runtime.consume'] },
      info: { remote_access: { mode: 'pc-app-tunnel', routes: [{ path: '/api/chat', methods: ['POST'], kind: 'http' }] } },
    });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /requires remote\.tunnel/u);
  }
  {
    const { raw, candidate, target } = fixture({
      declaration: { app_access: ['runtime.consume', 'remote.tunnel'] },
      info: { remote_access: { mode: 'pc-app-tunnel', routes: [{ path: '/api/*', methods: ['GET'], kind: 'http' }] } },
    });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /forbidden or empty segment/u);
  }

  // Mid-segment colons (e.g. Google AIP custom methods like /api/items:batchGet) are accepted,
  // while malformed :param segments remain rejected.
  {
    const { raw, candidate, target } = fixture({
      declaration: { app_access: ['runtime.consume', 'remote.tunnel'] },
      info: {
        remote_access: {
          mode: 'pc-app-tunnel',
          routes: [
            { path: '/api/items:batchGet', methods: ['POST'], kind: 'http' },
            { path: '/api/items/:id/state:sync', methods: ['POST'], kind: 'http' },
          ],
        },
      },
    });
    const validated = validatePublishedAppInfo(raw, candidate, target);
    assert.equal(validated.remote_access.routes[0].path, '/api/items:batchGet');
    assert.equal(validated.remote_access.routes[1].path, '/api/items/:id/state:sync');
  }
  for (const invalidPath of ['/api/:bad*param', '/api/:', '/api/:bad:param']) {
    const { raw, candidate, target } = fixture({
      declaration: { app_access: ['runtime.consume', 'remote.tunnel'] },
      info: { remote_access: { mode: 'pc-app-tunnel', routes: [{ path: invalidPath, methods: ['GET'], kind: 'http' }] } },
    });
    assert.throws(
      () => validatePublishedAppInfo(raw, candidate, target),
      /forbidden or empty segment|invalid :param segment/u,
      `expected rejection for ${invalidPath}`,
    );
  }
});

test('remote route admission checks decoded reserved segments at every position', () => {
  for (const path of ['/%5f%5fnimi/shell', '/%2ewell-known/openid', '/api/%72untime-access/token', '/api/%2572untime-access/token']) {
    const { raw, candidate, target } = fixture({
      declaration: { app_access: ['runtime.consume', 'remote.tunnel'] },
      info: { remote_access: { mode: 'pc-app-tunnel', routes: [{ path, methods: ['GET'], kind: 'http' }] } },
    });
    assert.throws(() => validatePublishedAppInfo(raw, candidate, target), /forbidden/);
  }
});

test('PC work handoff is an optional boolean declaration from an installable PC body', () => {
  const check = (declaration, info = {}) => {
    const f = fixture({ declaration, info });
    return validatePublishedAppInfo(f.raw, f.candidate, f.target);
  };
  for (const carrier of ['native', 'managed-web']) {
    assert.equal(check({ app_access: ['agent.body.pc'] }, { carriers: [carrier], accepts_pc_work_handoff: true }).accepts_pc_work_handoff, true);
  }
  assert.equal(check({}, { accepts_pc_work_handoff: false }).accepts_pc_work_handoff, false);
  for (const value of [null, 1, 'true']) {
    assert.throws(() => check({ app_access: ['agent.body.pc'] }, { accepts_pc_work_handoff: value }), /accepts_pc_work_handoff/);
  }
  assert.throws(() => check({}, { accepts_pc_work_handoff: true }), /accepts_pc_work_handoff/);
  assert.throws(() => check({ app_access: ['agent.body.pc'] }, { carriers: ['web'], accepts_pc_work_handoff: true }), /accepts_pc_work_handoff/);
});

test('one release cannot advertise PC work handoff on only one desktop target', () => {
  const info = fixture({ declaration: { app_access: ['agent.body.pc'] }, info: { accepts_pc_work_handoff: true } }).info;
  const linux = { targetId: 'linux-x86_64', info: { ...info, target_id: 'linux-x86_64' } };
  const mac = { targetId: info.target_id, info };
  validateSharedTargetAppInfo([mac, linux]);
  delete linux.info.accepts_pc_work_handoff;
  assert.throws(() => validateSharedTargetAppInfo([mac, linux]), /accepts_pc_work_handoff/);
});

test('embodiment access requires a desktop carrier and distinct supported formats', () => {
  const check = (embodiment_formats, carriers = ['native'], app_access = ['agent.embodiment']) => {
    const { raw, candidate, target } = fixture({ declaration: { app_access }, info: { carriers, embodiment_formats } });
    return validatePublishedAppInfo(raw, candidate, target);
  };
  const formats = ['vrm', 'vrma', 'glb', 'live2d', 'image', 'self'];
  for (const carrier of ['native', 'managed-web']) {
    assert.deepEqual(check(formats, [carrier]).embodiment_formats, formats);
  }
  for (const invalid of [undefined, null, 'vrm', [], ['vrma'], ['vrm', 'vrm'], ['VRM'], ['vrm', 1]]) {
    assert.throws(() => check(invalid), /embodiment_formats/u);
  }
  assert.throws(() => check(formats, ['web', 'mobile']), /embodiment_formats/u);
  assert.throws(() => check(formats, ['native'], []), /embodiment_formats/u);
});

test('desktop targets must agree on the same ordered embodiment formats', () => {
  const { info } = fixture({ declaration: { app_access: ['agent.embodiment'] }, info: { embodiment_formats: ['vrm', 'vrma', 'glb'] } });
  const mac = { targetId: info.target_id, info };
  const windows = { targetId: 'windows-x86_64', info: { ...info, target_id: 'windows-x86_64' } };
  validateSharedTargetAppInfo([mac, windows]);
  for (const formats of [undefined, ['vrm'], ['glb', 'vrm', 'vrma']]) {
    windows.info.embodiment_formats = formats;
    assert.throws(() => validateSharedTargetAppInfo([mac, windows]), /embodiment_formats/u);
  }
});

test('tunnel paths admit an encoded space but reject raw whitespace and nested encoding', async () => {
  const { validateV2TunnelRoutePath } = await import('../scripts/app-info-validation.mjs');
  assert.doesNotThrow(() => validateV2TunnelRoutePath('/User%20Avatars/:file'));
  for (const route of ['/User Avatars/:file', '/User%2520Avatars/:file', '/User%0aAvatars/:file']) {
    assert.throws(() => validateV2TunnelRoutePath(route));
  }
});
