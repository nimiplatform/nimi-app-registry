import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
const repo = process.env.GITHUB_REPOSITORY;
if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u.test(repo ?? '')) throw Error('Invalid Registry repository');
const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8')),
  run = event.workflow_run;
const token = process.env.GITHUB_TOKEN;
async function api(route, options = {}) {
  const r = await fetch('https://api.github.com/repos/' + repo + '/' + route, {
    ...options,
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
  });
  if (!r.ok) throw Error('GitHub preview operation returned ' + r.status);
  return r.json();
}
const pulls = run.pull_requests?.length
  ? run.pull_requests
  : await api('commits/' + encodeURIComponent(run.head_sha) + '/pulls');
const matched = pulls.filter((p) => Number.isSafeInteger(p.number));
if (matched.length !== 1 || run.event !== 'pull_request') process.exit(0);
const pr = await api('pulls/' + matched[0].number);
const eventHead = run.pull_requests?.find((p) => p.number === pr.number)?.head?.sha;
if (
  pr.state !== 'open' ||
  pr.base.repo.full_name !== repo ||
  pr.head.sha !== (eventHead ?? run.head_sha) ||
  pr.changed_files > 100
)
  process.exit(0);
const files = await api('pulls/' + pr.number + '/files?per_page=100');
if (
  files.length !== pr.changed_files ||
  !files.every(
    (f) =>
      /^products\/[a-z0-9.-]+\/storefront\/(?:releases\/[1-9][0-9]*\.json|active\.json)$/u.test(f.filename) ||
      /^projections\/catalog\/v2\/(?:apps\/[a-z0-9-]+|home|catalog)\.json$/u.test(f.filename),
  )
)
  process.exit(0);
const releases = files.filter(
  (f) =>
    f.status === 'added' &&
    /^products\/[a-z0-9.-]+\/storefront\/releases\/[1-9][0-9]*\.json$/u.test(f.filename),
);
if (releases.length !== 1) process.exit(0);
const artifacts = await api('actions/runs/' + run.id + '/artifacts?name=storefront-preview');
const artifact = artifacts.artifacts.filter(
  (x) => !x.expired && x.name === 'storefront-preview' && x.size_in_bytes <= 40 * 1024 * 1024,
);
if (artifact.length !== 1) process.exit(0);
if (process.argv[2] === '--gate') {
  await appendFile(process.env.GITHUB_OUTPUT, 'artifact=' + artifact[0].id + '\npr=' + pr.number + '\n');
  process.exit(0);
}
if (
  process.argv[2] !== '--post' ||
  String(pr.number) !== process.env.PREVIEW_PR ||
  String(artifact[0].id) !== process.env.PREVIEW_ARTIFACT
)
  throw Error('Preview identity changed');
const s = JSON.parse(
  await readFile(path.join(process.env.RUNNER_TEMP, 'artwork-preview/summary.json'), 'utf8'),
);
const id = releases[0].filename.split('/')[1];
if (
  s.head !== pr.head.sha ||
  s.app_id !== id ||
  !Number.isSafeInteger(s.revision) ||
  !Array.isArray(s.previews) ||
  s.previews.length > 12
)
  throw Error('Incorrect preview payload');
const owner = JSON.parse(await readFile(path.join('products', id, 'product.json'), 'utf8'));
if ('https://github.com/' + s.repo !== owner.repository || !/^[a-f0-9]{40}$/u.test(s.commit))
  throw Error('Invalid preview publisher');
const clean = (x) =>
  String(x)
    .replace(/[^\p{L}\p{N} .:()_-]/gu, ' ')
    .trim()
    .slice(0, 160);
const raw = 'https://raw.githubusercontent.com/' + s.repo + '/' + s.commit + '/';
const previousPattern = new RegExp(
  '^https://media\\.nimi\\.ai/' + id.replaceAll('.', '\\.') + '/[a-f0-9]{64}\\.(?:webp|png)$',
  'u',
);
const lines = [
  '<!-- nimi-storefront-preview -->',
  '### Storefront artwork',
  '',
  clean(s.en) + ' / ' + clean(s.zh) + ' · revision ' + s.revision,
  '',
  s.tag_ids.map(clean).join(' · '),
  '',
  '| Placement | Size | Submitted | Previously approved |',
  '|---|---:|---|---|',
];
for (const p of s.previews) {
  let url = null;
  if (typeof p.image === 'string') {
    try {
      url = new URL(p.image);
    } catch {
      url = null;
    }
  }
  const approved =
    url &&
    url.href.startsWith(raw) &&
    url.origin === 'https://raw.githubusercontent.com' &&
    !url.search &&
    !url.hash &&
    /^[A-Za-z0-9%._~/-]+$/u.test(url.pathname);
  const previous =
    typeof p.previous === 'string' && previousPattern.test(p.previous) ? '[View](' + p.previous + ')' : '—';
  lines.push(
    '| ' +
      clean(p.role) +
      ' | ' +
      Number(p.width) +
      ' × ' +
      Number(p.height) +
      ' | ' +
      (approved ? '![' + clean(p.role) + '](' + url.href + ')' : 'See contact sheet') +
      ' | ' +
      previous +
      ' |',
  );
}
if (Array.isArray(s.warnings) && s.warnings.length) {
  const notes = [...new Set(s.warnings.map((w) => clean(w.reason)))].slice(0, 12);
  lines.push('', 'Artwork checks to review: ' + notes.join(', ') + '.');
}
lines.push(
  '',
  '[Download the bilingual contact sheet](https://github.com/' +
    repo +
    '/actions/runs/' +
    run.id +
    '/artifacts/' +
    artifact[0].id +
    ').',
  '',
  'Review the capsule at card size, the hero crop on mobile, both language variants and at least one experience available on its stated carrier. The maintainer makes the admission decision.',
);
const existing = (await api('issues/' + pr.number + '/comments?per_page=100')).find(
  (c) => c.user?.login === 'github-actions[bot]' && c.body.startsWith('<!-- nimi-storefront-preview -->'),
);
await api(existing ? 'issues/comments/' + existing.id : 'issues/' + pr.number + '/comments', {
  method: existing ? 'PATCH' : 'POST',
  body: JSON.stringify({ body: lines.join('\n') }),
});
