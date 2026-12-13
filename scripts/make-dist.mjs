// Assemble a ready-to-run package (compiled JS, no build step) for the `dist` branch.
// npx cannot install git dependencies that need building (npm "GitFetcher requires an
// Arborist constructor"), so `npx github:metalralf/sonarqube-mcp#dist` installs this instead.
// Usage: node scripts/make-dist.mjs <outDir>
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2];
if (!out) throw new Error('usage: node scripts/make-dist.mjs <outDir>');
if (!existsSync('dist/index.js')) throw new Error('dist/ is missing: run npm run build first');

for (const entry of existsSync(out) ? ['dist', 'package.json', 'README.md', 'LICENSE', 'NOTICE', 'CHANGELOG.md'] : []) {
  rmSync(join(out, entry), { recursive: true, force: true });
}
mkdirSync(out, { recursive: true });

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
delete pkg.devDependencies;
pkg.scripts = { start: pkg.scripts.start };
writeFileSync(join(out, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);

cpSync('dist', join(out, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
for (const f of ['README.md', 'LICENSE', 'NOTICE', 'CHANGELOG.md']) cpSync(f, join(out, f));
console.log(`dist package for ${pkg.name}@${pkg.version} written to ${out}`);
