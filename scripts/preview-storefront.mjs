import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { verifyStorefrontRelease } from './storefront-review.mjs';
import { verifyStorefrontAssetNames } from './storefront-catalog.mjs';

const { values } = parseArgs({
  options: {
    candidate: { type: 'string' },
    base: { type: 'string' },
    head: { type: 'string' },
    out: { type: 'string' },
  },
});
if (
  ![values.base, values.head].every((v) => /^[0-9a-f]{40}$/u.test(v ?? '')) ||
  !values.candidate ||
  !values.out
)
  throw Error('Provide --candidate --base --head --out');
const git = (...args) =>
  execFileSync('git', ['-C', values.candidate, ...args], {
    encoding: 'utf8',
    maxBuffer: 3 * 1024 * 1024,
  }).trim();
const at = (sha, file) => JSON.parse(git('show', sha + ':' + file));
const files = git('diff', '--name-only', '--diff-filter=A', values.base + '..' + values.head, '--').split(
  '\n',
);
const releasePaths = files.filter((p) =>
  /^products\/[a-z0-9.-]+\/storefront\/releases\/[1-9][0-9]*\.json$/u.test(p),
);
if (!releasePaths.length) process.exit(0);
if (releasePaths.length !== 1) throw Error('Preview one storefront release at a time');
const id = releasePaths[0].split('/')[1];
const product = at(values.base, 'products/' + id + '/product.json');
const owners = git('ls-tree', '-d', '--name-only', values.base + ':products')
  .split('\n')
  .map((k) => at(values.base, 'products/' + k + '/product.json'));
const monorepo = owners.filter((p) => p.repository_id === product.repository_id).length > 1;
const record = at(values.head, releasePaths[0]);
verifyStorefrontAssetNames(product, record, monorepo);
const { manifest, entries, warnings } = await verifyStorefrontRelease(
  { product, record },
  process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
);
const activePath = 'products/' + id + '/storefront/active.json';
const previous = git('ls-tree', '--name-only', values.base, '--', activePath)
  ? at(
      values.base,
      'products/' + id + '/storefront/releases/' + at(values.base, activePath).active_revision + '.json',
    )
  : null;
const dir = path.resolve(values.out);
await mkdir(dir, { recursive: true });
const escape = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const repo = new URL(product.repository).pathname.slice(1);
const MONOREPO_SUBDIR_BY_APP_ID = Object.freeze({
  'nimi.zhiyu': 'apps/zhiyu/',
  'nimi.utopia': 'apps/utopia/',
});
const prefix =
  'https://raw.githubusercontent.com/' +
  repo +
  '/' +
  record.release.commit_sha +
  '/' +
  (monorepo ? (MONOREPO_SUBDIR_BY_APP_ID[id] ?? '') : '');
const response = await fetch(prefix + 'nimi.app.yaml', {
  redirect: 'error',
  signal: AbortSignal.timeout(10000),
});
const author = response.ok ? parse(await response.text())?.metadata : null;
const authored = author?.storefront?.media;
const fileName = (ref) => ref.sha256 + (ref.media_type === 'image/png' ? '.png' : '.webp');
async function rawPreview(relative, ref) {
  if (
    typeof relative !== 'string' ||
    relative.includes('\\') ||
    relative.split('/').some((p) => !p || p === '..' || p === '.')
  )
    return null;
  const url = prefix + relative.split('/').map(encodeURIComponent).join('/');
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!r.ok || Number(r.headers.get('content-length') ?? 0) > ref.size) return null;
  const content = Buffer.from(await r.arrayBuffer());
  return content.length === ref.size && createHash('sha256').update(content).digest('hex') === ref.sha256
    ? url
    : null;
}
for (const [filename, entry] of entries) await writeFile(path.join(dir, filename), entry.bytes);
const placements = ['icon', 'capsule_wide', 'capsule_portrait', 'hero_banner', 'logo_mark']
  .filter((role) => manifest.media[role])
  .map((role) => ({
    role,
    slot: manifest.media[role],
    relative: authored?.[role]?.default ?? (role === 'icon' ? author?.icon : null),
    old: previous?.summary_snapshot.media_slots[role],
  }));
for (const [i, slot] of manifest.media.showcase.entries())
  placements.push({
    role: 'poster ' + (i + 1),
    slot,
    relative: authored?.showcase?.find((p) => p.id === slot.id)?.default,
    old: previous?.summary_snapshot.media_slots.showcase.find((p) => p.id === slot.id),
  });
const previews = [];
for (const { role, slot, relative, old } of placements) {
  const ref = slot.default;
  previews.push({
    role,
    width: ref.width,
    height: ref.height,
    image: await rawPreview(relative, ref),
    previous: old ? 'https://media.nimi.ai/' + id + '/' + fileName(old.default) : null,
  });
}
const summary = {
  head: values.head,
  repo,
  commit: record.release.commit_sha,
  app_id: id,
  revision: record.revision,
  previous_revision: previous?.revision ?? null,
  en: manifest.locales.en.display_name,
  zh: manifest.locales.zh.display_name,
  tag_ids: manifest.tag_ids,
  previews,
  warnings,
};
await writeFile(path.join(dir, 'summary.json'), JSON.stringify(summary));
function panel({ role, slot, old }, language) {
  const ref = slot.locales?.[language] ?? slot.default;
  const prior = old?.locales?.[language] ?? old?.default;
  const alt = slot.alt[language] ?? slot.alt[manifest.default_locale];
  const label = slot.title?.[language] ?? role;
  const caption = slot.caption?.[language] ?? '';
  return (
    '<figure><img loading="lazy" width="300" src="' +
    fileName(ref) +
    '" alt="' +
    escape(alt) +
    '"><figcaption><strong>' +
    escape(label) +
    '</strong> · ' +
    escape(role) +
    ' · ' +
    ref.width +
    ' × ' +
    ref.height +
    (slot.target_carrier
      ? ' · ' +
        escape(slot.target_carrier) +
        (slot.is_fictional_sample ? ' · ' + (language === 'zh' ? '虚构示例' : 'Fictional example') : '')
      : '') +
    (caption ? '<p>' + escape(caption) + '</p>' : '') +
    (prior
      ? ' <a href="https://media.nimi.ai/' +
        id +
        '/' +
        fileName(prior) +
        '">' +
        (language === 'zh' ? '上版图片' : 'Previous image') +
        '</a>'
      : '') +
    '</figcaption></figure>'
  );
}
const pages = ['en', 'zh']
  .map(
    (language) =>
      '<section lang="' +
      language +
      '"><h2>' +
      escape(manifest.locales[language].display_name) +
      ' · ' +
      language +
      '</h2><div>' +
      placements.map((p) => panel(p, language)).join('') +
      '</div></section>',
  )
  .join('');
const style =
  'body{font:16px system-ui;padding:16px}section>div{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:16px}figure{margin:0}img{display:block;max-width:100%;height:auto;background:repeating-conic-gradient(#ccd2d0 0% 25%,#fff 0% 50%) 50%/12px 12px}figcaption{padding:6px 0}p{margin:.3em 0}.dark{background:#18211c;color:#fafdfa;padding:16px}.dark a{color:#abd8bf}';
await writeFile(
  path.join(dir, 'index.html'),
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Storefront artwork</title><style>' +
    style +
    '</style><h1>' +
    escape(summary.en) +
    ' / ' +
    escape(summary.zh) +
    '</h1>' +
    pages +
    '<div class="dark">' +
    pages +
    '</div>',
);
