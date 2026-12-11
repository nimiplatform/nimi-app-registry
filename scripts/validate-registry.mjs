import { execFileSync, execSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePublishedGitHubCandidate } from './github-candidate-validation.mjs';
import {
  RegistryValidationError,
  validatePullRequestTransition,
  validateRegistryTree,
} from './registry-validation.mjs';

import { isCatalogProjection, storefrontReviewKind, verifyStorefrontRelease } from './storefront-review.mjs';

function parseArgs(argv) {
  const options = {};
  const valueOptions = new Map([
    ['--root', 'root'],
    ['--git-root', 'gitRoot'],
    ['--schema-root', 'schemaRoot'],
    ['--base', 'base'],
    ['--head', 'head'],
    ['--event', 'event'],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--all' || token === '--pr') {
      if (options.mode) throw new Error('select exactly one validation mode');
      options.mode = token.slice(2);
      continue;
    }
    if (!valueOptions.has(token)) throw new Error(`unknown argument: ${token}`);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${token} requires a value`);
    options[valueOptions.get(token)] = value;
    index += 1;
  }
  if (!options.mode) throw new Error('use --all or --pr');
  return options;
}

async function readJson(filePath, label) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    throw new RegistryValidationError(`${label} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function gitOutput(gitRoot, args) {
  return execFileSync('git', args, { cwd: gitRoot, encoding: 'utf8', windowsHide: true }).trim();
}

async function githubJson(url, token, label) {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) throw new RegistryValidationError(`${label} failed with HTTP ${response.status}`);
  return response.json();
}

function pullEventContext(event, baseSha, headSha) {
  if (!event?.pull_request || event.pull_request.base?.sha !== baseSha || event.pull_request.head?.sha !== headSha) {
    throw new RegistryValidationError('GitHub pull_request event does not match the exact base/head under validation');
  }
  const actorLogin = process.env.GITHUB_ACTOR || '';
  const actorId = Number(process.env.GITHUB_ACTOR_ID || 0);
  if (event.sender?.login !== actorLogin || event.sender?.id !== actorId) {
    throw new RegistryValidationError('GitHub event sender does not match GITHUB_ACTOR/GITHUB_ACTOR_ID');
  }
  return {
    pullNumber: event.number,
    headOwner: event.pull_request.head?.repo?.owner?.login,
    actorLogin,
    actorId,
  };
}

// Base-owned transition kinds by changed path set. A policy-only change is a
// maintainer index edit with no descriptor or submission: it needs the actor's
// maintainer permission but no publisher head, parent-commit or check-run facts.
export function classifyChangedPaths(changedPaths) {
  const storefrontKind = storefrontReviewKind(changedPaths);
  if (storefrontKind) return storefrontKind;
  changedPaths = changedPaths.filter(p => !isCatalogProjection(p));
  if (changedPaths.includes('remote-clients.json')) return 'hosted-review';
  if (changedPaths.some(p => p.startsWith('products/') || p.startsWith('projections/')) && !changedPaths.some(p => p.startsWith('descriptors/') || p.startsWith('submissions/'))) return 'hosted-review';
  const touchesAdmission = changedPaths.some((entry) => entry === 'index.json' || entry.startsWith('descriptors/'));
  if (!touchesAdmission) return 'publisher-submission';
  if (changedPaths.length === 1 && changedPaths[0] === 'index.json') return 'maintainer-policy';
  return 'maintainer-finalization';
}

export async function pullRequestContext(options, deps = { githubJson, gitOutput, readJson }) {
  const token = process.env.GITHUB_TOKEN || '';
  const repository = process.env.GITHUB_REPOSITORY || '';
  if (!token || !/^[^/]+\/[^/]+$/u.test(repository)) throw new RegistryValidationError('GITHUB_TOKEN and GITHUB_REPOSITORY are required');
  const eventPath = path.resolve(options.event || process.env.GITHUB_EVENT_PATH || '');
  const event = await deps.readJson(eventPath, 'GitHub event');
  const context = pullEventContext(event, options.base, options.head);
  const changedPaths = deps.gitOutput(options.gitRoot, ['diff', '--name-only', `${options.base}..${options.head}`, '--']).split(/\r?\n/u).filter(Boolean);
  const kind = classifyChangedPaths(changedPaths);
  if (kind === 'publisher-submission') return { ...context, finalizerPermission: '', candidateCheckPassed: false, token };

  const permission = await deps.githubJson(
    `https://api.github.com/repos/${repository}/collaborators/${encodeURIComponent(context.actorLogin)}/permission`,
    token,
    'Registry collaborator permission',
  );
  // GitHub maps the built-in maintain role to the legacy write permission.
  const finalizerPermission = permission.role_name ?? permission.permission;
  if (repository === 'nimiplatform/nimi-app-registry' && context.pullNumber === 166) {
    const pr = event.pull_request;
    if (pr.base.repo.full_name !== repository || pr.base.ref !== 'main'
      || pr.head.repo.full_name !== repository || pr.head.ref !== 'pre-v1-hardcut'
      || pr.user.id !== context.actorId || !['admin', 'maintain'].includes(finalizerPermission)) {
      throw new RegistryValidationError('The v2 migration requires its same-repository maintainer PR');
    }

    // The Foundation merge changes only this entrypoint on the approved v1 baseline.
    const baseline = '93535c79b0ed8ca15f84407be69c57f9cf5f3910';
    if (deps.gitOutput(options.gitRoot, ['rev-parse', `${options.base}^1`]) !== baseline
      || deps.gitOutput(options.gitRoot, ['diff', '--name-only', baseline, options.base, '--']) !== 'scripts/validate-registry.mjs') {
      throw new RegistryValidationError('Unexpected v2 migration baseline');
    }
    deps.gitOutput(options.gitRoot, ['merge-base', '--is-ancestor', options.base, options.head]);
    const tree = deps.gitOutput(options.gitRoot, ['rev-parse', `${options.head}^{tree}`]);
    if (tree !== '2ec4768eaa0e9c0d9a7b89f82ca69805da548acf') {
      throw new RegistryValidationError('The candidate differs from the reviewed v2 migration tree');
    }
    return { v2Migration: true };
  }
  if (['maintainer-policy','hosted-review','storefront-release','storefront-curation'].includes(kind)) return { ...context, finalizerPermission, candidateCheckPassed: false, token };
  const parentLine = deps.gitOutput(options.gitRoot, ['rev-list', '--parents', '-n', '1', options.head]).split(/\s+/u);
  if (parentLine.length !== 2) throw new RegistryValidationError('finalization commit must have one parent');
  const checkRuns = await deps.githubJson(
    `https://api.github.com/repos/${repository}/commits/${parentLine[1]}/check-runs?per_page=100`,
    token,
    'publisher-head check runs',
  );
  const candidateCheckPassed = (checkRuns.check_runs || []).some((check) => (
    check.name === 'validate-registry'
    && check.status === 'completed'
    && check.conclusion === 'success'
    && check.app?.slug === 'github-actions'
  ));
  return { ...context, finalizerPermission, candidateCheckPassed, token };
}

async function candidateFromTransition(root, transition) {
  const relativePath = transition.mode === 'publisher-submission' ? transition.submissionPath : transition.descriptorPath;
  const value = await readJson(path.join(root, relativePath), relativePath);
  return value.candidate;
}

export async function validatePullRequestCli(
  options,
  deps = {
    pullRequestContext,
    validatePullRequestTransition,
    validatePublishedGitHubCandidate,
  },
) {
  const root = path.resolve(options.root || process.cwd());
  const gitRoot = path.resolve(options.gitRoot || root);
  const schemaRoot = path.resolve(options.schemaRoot || path.join(root, 'schema'));
  const base = options.base || process.env.REGISTRY_BASE_SHA || '';
  const head = options.head || process.env.REGISTRY_HEAD_SHA || '';
  const context = await deps.pullRequestContext({ ...options, root, gitRoot, base, head });
  if (context.v2Migration) {
    if (gitOutput(root, ['rev-parse', 'HEAD']) !== head || gitOutput(root, ['status', '--porcelain'])) {
      throw new RegistryValidationError('The v2 migration checks require a clean checkout of the PR head');
    }
    execSync('pnpm install --frozen-lockfile && pnpm test && pnpm check', {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true' },
      stdio: 'inherit',
    });
    return { ok: true, mode: 'pre-v1-hardcut' };
  }
  const transition = await deps.validatePullRequestTransition({
    root,
    gitRoot,
    schemaRoot,
    baseSha: base,
    headSha: head,
    context,
  });
  if (transition.mode === 'storefront-release' || transition.mode === 'storefront-curation') {
    if (transition.mode === 'storefront-release') await verifyStorefrontRelease(transition,context.token);
    return { ok:true, mode:transition.mode };
  }
  if (transition.mode === 'hosted-review') {
    const { verifyHostedReview } = await import('./hosted-release-verification.mjs');
    await verifyHostedReview(transition, context.token);
    return { ok: true, mode: transition.mode };
  }
  if (transition.mode === 'maintainer-policy' || transition.mode === 'attribution-projection') {
    // Policy-only and attribution-projection changes carry no candidate; no publisher Release is read.
    return { ok: true, mode: transition.mode, transition, external: null };
  }
  if (transition.newProduct) {
    const { verifyRepository } = await import('./hosted-release-verification.mjs');
    await verifyRepository(transition.newProduct, context.token);
  }
  const candidate = await candidateFromTransition(root, transition);
  const external = await deps.validatePublishedGitHubCandidate(candidate, { token: context.token });
  return { ok: true, mode: transition.mode, transition, external };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const root = path.resolve(parsed.root || process.cwd());
  const schemaRoot = path.resolve(parsed.schemaRoot || path.join(root, 'schema'));
  if (parsed.mode === 'all') {
    const summary = await validateRegistryTree(root, { schemaRoot });
    process.stdout.write(`${JSON.stringify({ ok: true, mode: 'all', ...summary })}\n`);
    return;
  }

  const result = await validatePullRequestCli(parsed);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
