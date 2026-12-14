import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projector = fileURLToPath(new URL('../scripts/project-catalog.mjs', import.meta.url));

export function seedRealmSnapshot(root) {
  mkdirSync(path.join(root, 'projections/realm'), { recursive: true });
  writeFileSync(path.join(root, 'projections/realm/snapshot.json'), JSON.stringify({ schema_version: 1, clients: {} }, null, 2) + '\n');
}

export function seedCatalog(root, namespace) {
  seedRealmSnapshot(root);
  mkdirSync(path.join(root, 'storefront'), { recursive: true });
  mkdirSync(path.join(root, 'publishers'), { recursive: true });
  copyFileSync(new URL('../storefront/taxonomy.json', import.meta.url), path.join(root, 'storefront/taxonomy.json'));
  writeFileSync(path.join(root, 'publishers', namespace + '.json'), JSON.stringify({
    schema_version: 2, publisher_id: namespace, github_namespaces: [namespace],
    display_name: { en: namespace, zh: namespace }, bio: { en: 'Test', zh: '测试' },
    website_url: 'https://publisher.example', support_url: 'https://publisher.example/support', verification_tier: 'community', avatar: null,
  }));
}

export function refreshCatalog(root) {
  if (existsSync(path.join(root, 'storefront/taxonomy.json'))) {
    execFileSync(process.execPath, [projector, '--write'], { cwd: root, stdio: 'pipe' });
  }
}
