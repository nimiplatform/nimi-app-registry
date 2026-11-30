import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { loadValidators } from './registry-validation.mjs';
import { readProducts } from './hosted-products.mjs';
import { compileCatalog, projectCatalog } from './storefront-catalog.mjs';

const args = process.argv.slice(2);
if (args.some((s) => s !== '--write')) throw new Error('Use --write to regenerate catalog projections');
const root = path.resolve(process.cwd()),
  validators = await loadValidators();
const state = await readProducts(root, validators),
  index = JSON.parse(await readFile(path.join(root, 'index.json'), 'utf8'));
const outputs = await compileCatalog(root, state, index, validators);
await projectCatalog(root, outputs, args.includes('--write'));
console.log(
  'Verified public storefront projections for ' + outputs.get('catalog.json').products.length + ' products.',
);
