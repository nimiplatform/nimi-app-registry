import { seedCatalog, refreshCatalog } from './catalog-fixture.mjs';
import { SAFETY_PROFILE } from './safety-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { loadValidators, validatePullRequestTransition } from '../scripts/registry-validation.mjs';
import { readProducts, projectSources } from '../scripts/hosted-products.mjs';
import { verifyHostedBundle } from '../scripts/hosted-release-verification.mjs';

const schemaRoot = fileURLToPath(new URL('../schema/', import.meta.url));
const context = { finalizerPermission: 'maintain', actorLogin: 'reviewer', actorId: 12 };
const review = {
  decision: 'approved',
  adjudicator_login: 'reviewer',
  adjudicator_actor_id: 12,
  reason_code: 'verified-web',
  decided_at: '2026-11-19T10:00:00Z',
};
test('the same PR can admit a typed hosted source and its first version; later releases, rollback and suspension stay distinct', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'nimi-hosted-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const write = async (file, v) => {
    const out = path.join(root, file);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(v));
  };
  const commit = () => {
    refreshCatalog(root);
    git('add', '.');
    git('commit', '-qm', 'candidate');
    return git('rev-parse', 'HEAD');
  };
  const check = (baseSha, headSha, extra = {}) =>
    validatePullRequestTransition({
      root,
      gitRoot: root,
      schemaRoot,
      baseSha,
      headSha,
      context: { ...context, ...extra },
    });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  seedCatalog(root, 'publisher');
  await write('index.json', { schema_version: 1, apps: {} });
  const initial = commit();
  const product = {
    app_id: '3d.studio',
    slug: 'studio',
    display_name: 'Studio',
    publisher: 'publisher',
    owner_id: 1,
    repository_id: 5,
    repository: 'https://github.com/publisher/studio',
    schema_version: 2, publisher_id: 'publisher', distribution_modes: ['hosted-web'],
    visibility: 'public',
    origin: 'community',
    license: 'MIT',
    kill_switch: { active: false, reason: null, revision: 0 },
  };
  const id = 'publisher.studio.web',
    stem = 'products/3d.studio/';
  let source = {
    client_id: id,
    kind: 'hosted-web',
    source_revision: 1,
    status: 'active',
    app_access: ['runtime.consume'],
    capability_contract_refs: ['text.generate'],
    stable_version: '1.0.0',
    review,
  };
  const release = (v) => ({
    app_id: product.app_id,
    client_id: id,
    version: v,
    source_revision: 1,
    commit_sha: 'b'.repeat(40),
    release_id: 10,
    asset_id: 20,
    size: 5000,
    sha256: 'a'.repeat(64),
    app_access: source.app_access,
    capability_contract_refs: source.capability_contract_refs,
    safety_profile: SAFETY_PROFILE,
    review,
  });
  const validators = await loadValidators(schemaRoot);
  const draft = ({ review, ...facts }) => facts;
  const read = async (file) => JSON.parse(await readFile(path.join(root, file), 'utf8'));
  const finalize = async (base, record, decision) => {
    const candidate = { source: draft(source), release: draft(record) };
    const candidateFile = '.git/review-candidate.json', decisionFile = '.git/decision.json';
    await write(candidateFile, candidate);
    await write(decisionFile, decision);
    const args = [fileURLToPath(new URL('../scripts/finalize-hosted-web.mjs', import.meta.url)),
      '--product', stem + 'product.json', '--candidate', candidateFile, '--review', decisionFile, '--base', base];
    return () => execFileSync(process.execPath, args, { cwd: root, stdio: 'pipe' });
  };
  const project = async () => {
    const data = await readProducts(root, validators);
    await projectSources(root, data.snapshot, true);
    return data;
  };
  await write(stem + 'product.json', product);
  await write(stem + 'sources/' + id + '.json', source);
  await assert.rejects(project(), /Incompatible approved Web target/);
  const sourcePath = stem + 'sources/' + id + '.json';
  const firstPath = stem + 'web/releases/1.0.0.json';
  const admitFirst = await finalize(initial, release('1.0.0'), review);
  await write(sourcePath, draft(source));
  await write(firstPath, { ...draft(release('1.0.0')), size: 4999 });
  assert.throws(admitFirst, /differ from the reviewed candidate/);
  assert.equal((await read(sourcePath)).review, undefined);
  await write(firstPath, draft(release('1.0.0')));
  admitFirst();
  admitFirst();
  await project();
  const first = commit();
  assert.equal((await check(initial, first)).releases.length, 1);
  await assert.rejects(check(initial, first, { actorId: 17 }), /reviewer|maintainer/);
  await assert.rejects(check(initial, first, { finalizerPermission: 'write' }), /maintainer/);
  source = { ...source, stable_version: '1.0.1' };
  const secondRelease = release('1.0.1');
  const laterReview = { ...review, decided_at: '2026-11-20T10:00:00Z' };
  await write(sourcePath, draft(source));
  await write(stem + 'web/releases/1.0.1.json', draft(secondRelease));
  (await finalize(first, secondRelease, laterReview))();
  assert.deepEqual((await read(sourcePath)).review, review);
  assert.deepEqual((await read(stem + 'web/releases/1.0.1.json')).review, laterReview);
  await project();
  const second = commit();
  assert.equal((await check(first, second)).releases.length, 1);
  source = { ...source, stable_version: '1.0.0' };
  await write(stem + 'sources/' + id + '.json', source);
  const rollback = commit();
  assert.equal((await check(second, rollback)).releases.length, 0);
  product.kill_switch = {
    active: true,
    revision: 1,
    reason: 'Block version 1.0.1: declared and actual content differ.',
  };
  await write(stem + 'product.json', product);
  const data = await project();
  assert.equal(data.snapshot.clients[id].status, 'paused');
  assert.equal(data.clients.get(id).source.status, 'active');
  assert.deepEqual(await read('projections/realm/snapshot.json'), {
    schema_version: 1, clients: { [id]: { ...data.clients.get(id).source, status: 'paused' } },
  });
  const paused = commit();
  assert.equal((await check(rollback, paused)).mode, 'hosted-review');
  await write(stem + 'web/releases/1.0.0.json', { ...release('1.0.0'), size: 6000 });
  await assert.rejects(check(paused, commit()), /immutable/);
  await write(stem + 'product.json', { ...product, slug: 'different' });
  await project();
  await assert.rejects(check(paused, commit()), /reassigned/);
});

function buildHostedZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const bytes = Buffer.from(content);
    const filename = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    const directory = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(filename.length, 26);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(0x0314, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x0800, 8);
    directory.writeUInt32LE(crc32(bytes), 16);
    directory.writeUInt32LE(bytes.length, 20);
    directory.writeUInt32LE(bytes.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(((0o100000 | 0o644) << 16) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);
    locals.push(local, filename, bytes);
    central.push(directory, filename);
    offset += local.length + filename.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

test('verifyHostedBundle enforces v2 web bundle metadata, shell_bootstrap parity, and reserved path blocks', () => {
  const product = { app_id: '3d.studio', slug: 'studio', display_name: 'Studio' };
  const source = { origin: 'https://studio.nimi.app', redirect_uri: 'https://studio.nimi.app/__nimi/auth/callback' };
  const release = {
    version: '1.0.0',
    client_id: 'publisher.studio.web',
    app_access: ['runtime.consume', 'remote.tunnel'],
    capability_contract_refs: ['text.generate'],
  };
  const makeBundleInfo = (overrides = {}) => ({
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
    routing_mode: 'spa',
    carriers: ['managed-web', 'web'],
    surface_tone: 'dark',
    access_mode: 'auth-required',
    app_access: release.app_access,
    ai_slots: [{ slot_id: 'chat', capability_contract: 'text.generate', required: true }],
    capability_contract_refs: release.capability_contract_refs,
    remote_access: {
      mode: 'pc-app-tunnel',
      routes: [{ path: '/api/chat', methods: ['POST'], kind: 'http' }],
    },
    shell_bootstrap: {
      appId: product.app_id,
      slug: product.slug,
      displayName: 'Studio',
      clientId: release.client_id,
      officialWebBaseUrl: 'https://nimi.ai',
      realmEnvironmentId: 'production',
      accessMode: 'auth-required',
      surfaceTone: 'dark',
      aiSlots: [{ slotId: 'chat', capabilityContract: 'text.generate', required: true }],
      remoteAccess: {
        mode: 'pc-app-tunnel',
        routes: [{ path: '/api/chat', methods: ['POST'], kind: 'http' }],
      },
    },
    ...overrides,
  });
  const baseHtml = '<!doctype html><html><script type="module" src="/_releases/1.0.0/assets/index.js"></script></html>';
  const makeZip = (infoOverrides = {}, extraFiles = {}) =>
    buildHostedZip({
      'index.html': baseHtml,
      '_releases/1.0.0/assets/index.js': 'console.log("ok");',
      'nimi-web-bundle.json': JSON.stringify(makeBundleInfo(infoOverrides)),
      ...extraFiles,
    });

  // Valid v2 hosted Web bundle passes.
  verifyHostedBundle(makeZip(), product, source, release);
  for (const value of [true, false]) {
    verifyHostedBundle(makeZip({ cross_origin_isolation: value }), product, source, release);
  }
  for (const value of [null, 1, 'true', {}]) {
    assert.throws(() => verifyHostedBundle(makeZip({ cross_origin_isolation: value }), product, source, release), /cross_origin_isolation/u);
  }
  assert.throws(() => verifyHostedBundle(makeZip({ crossOriginIsolation: true }), product, source, release), /unsupported fields/u);

  // Missing shell_bootstrap fails closed.
  const withoutBootstrap = makeBundleInfo();
  delete withoutBootstrap.shell_bootstrap;
  assert.throws(
    () => verifyHostedBundle(buildHostedZip({
      'index.html': baseHtml,
      '_releases/1.0.0/assets/index.js': 'console.log("ok");',
      'nimi-web-bundle.json': JSON.stringify(withoutBootstrap),
    }), product, source, release),
    /shell_bootstrap/u,
  );

  // Missing shell_bootstrap.clientId fails closed (must equal release.client_id).
  {
    const bootstrapWithoutClientId = { ...makeBundleInfo().shell_bootstrap };
    delete bootstrapWithoutClientId.clientId;
    assert.throws(
      () => verifyHostedBundle(makeZip({ shell_bootstrap: bootstrapWithoutClientId }), product, source, release),
      /shell_bootstrap\.clientId/u,
    );
  }

  // Mismatched shell_bootstrap.remoteAccess fails closed.
  assert.throws(
    () => verifyHostedBundle(makeZip({
      shell_bootstrap: { ...makeBundleInfo().shell_bootstrap, remoteAccess: { mode: 'direct' } },
    }), product, source, release),
    /remoteAccess disagrees/u,
  );

  // Reserved __nimi/ and _releases/*.html entries fail closed.
  assert.throws(
    () => verifyHostedBundle(makeZip({}, { '__nimi/shell.js': 'evil()' }), product, source, release),
    /Invalid hosted static file/u,
  );
  assert.throws(
    () => verifyHostedBundle(makeZip({}, { '_releases/1.0.0/extra.html': '<html/>' }), product, source, release),
    /Invalid hosted static file/u,
  );

  // SPA routing_mode with exported HTML page fails closed.
  assert.throws(
    () => verifyHostedBundle(makeZip({}, { 'about.html': '<!doctype html>' }), product, source, release),
    /spa routing_mode/u,
  );
});

test('reserved hosted Web slug sandbox is rejected during product registration', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'nimi-hosted-reserved-slug-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const validators = await loadValidators(schemaRoot);
  const productDir = path.join(root, 'products', 'acme.sandbox');
  await mkdir(path.join(productDir, 'sources'), { recursive: true });
  await mkdir(path.join(productDir, 'web', 'releases'), { recursive: true });
  await writeFile(
    path.join(productDir, 'product.json'),
    JSON.stringify({
      app_id: 'acme.sandbox',
      slug: 'sandbox',
      display_name: 'Sandbox App',
      publisher: 'publisher',
      owner_id: 1,
      repository_id: 5,
      repository: 'https://github.com/publisher/sandbox',
      schema_version: 2, publisher_id: 'publisher', distribution_modes: ['hosted-web'],
      visibility: 'public',
      origin: 'community',
      license: 'MIT',
      kill_switch: { active: false, reason: null, revision: 0 },
    }),
  );
  await assert.rejects(
    () => readProducts(root, validators),
    /sandbox/u,
  );
});
