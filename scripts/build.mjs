#!/usr/bin/env node
/**
 * Minifies the JS and CSS assets served to browsers.
 *
 * Sources stay in src/{js,css}/ for editing, testing and debugging.
 * Build output lives in dist/{js,css}/ and is what the HTML files actually
 * reference. dist/ is committed to git so Cloudflare Pages can serve it
 * without any build step on their side.
 *
 * Run:  npm run build
 */
import { minify as terserMinify } from 'terser';
import { minify as cssoMinify } from 'csso';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHash } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const JS_FILES = [
  'src/js/budget-engine.js',
  'src/js/app.js',
  'src/js/kpsc.js',
  'src/js/kpsc-public-minutes.js',
];

const CSS_FILES = [
  'src/css/styles.css',
  'src/css/kpsc.css',
];

const TERSER_OPTS = {
  compress: { passes: 2 },
  mangle: true,
  format: { comments: false },
};

export async function minifyJS(src) {
  const result = await terserMinify(src, TERSER_OPTS);
  if (result.error) throw result.error;
  return result.code;
}

export function minifyCSS(src) {
  return cssoMinify(src, { restructure: true }).css;
}

function classicBudgetEngine(src) {
  return src
    .replace(/^export function /gm, 'function ')
    .replace(/^export const /gm, 'const ')
    .replace(/^export default api;\n?/m, '');
}

export async function prepareJS(rel) {
  let src = await readFile(join(ROOT, rel), 'utf8');
  if (rel.endsWith('budget-engine.js')) src = classicBudgetEngine(src);
  if (rel.endsWith('app.js')) {
    const pool = (await readFile(join(ROOT, 'src/js/cash-pool.js'), 'utf8')).replace(/^export function /gm, 'function ');
    src = src.replace(/^import \{[^}]+\} from '\.\/cash-pool\.js';\n/m, '');
    // The helper has private names that also exist in the app. Scope it separately.
    src = "const {computeAccountantCashPool, accountantLoanCashMovements, matchingBankDepositLines} = (() => {\n" + pool + "\nreturn {computeAccountantCashPool, accountantLoanCashMovements, matchingBankDepositLines};})();\n" + src;
  }

  return src;
}

async function buildJS(rel) {
  const src = await prepareJS(rel);
  const out = await minifyJS(src);
  const dest = rel.replace(/^src\//, 'dist/');
  await mkdir(join(ROOT, dirname(dest)), { recursive: true });
  await writeFile(join(ROOT, dest), out);
  return { src: src.length, out: out.length, dest };
}

async function buildCSS(rel) {
  const src = await readFile(join(ROOT, rel), 'utf8');
  const out = minifyCSS(src);
  const dest = rel.replace(/^src\//, 'dist/');
  await mkdir(join(ROOT, dirname(dest)), { recursive: true });
  await writeFile(join(ROOT, dest), out);
  return { src: src.length, out: out.length, dest };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const results = [
    ...(await Promise.all(JS_FILES.map(buildJS))),
    ...(await Promise.all(CSS_FILES.map(buildCSS))),
  ];
  for (const { src, out, dest } of results) {
    const pct = ((1 - out / src) * 100).toFixed(1);
    console.log(`  ${dest.padEnd(34)}  ${(src / 1024).toFixed(1).padStart(6)} KB  →  ${(out / 1024).toFixed(1).padStart(6)} KB  (${pct}% smaller)`);
  }
  const budgetJsBuilt = await readFile(join(ROOT, 'dist/js/budget-engine.js'), 'utf8');
  const appJsBuilt = await readFile(join(ROOT, 'dist/js/app.js'), 'utf8');
  const versionHash = createHash('md5').update(budgetJsBuilt + appJsBuilt).digest('hex').slice(0, 10);

  const indexHtml = await readFile(join(ROOT, 'index.html'), 'utf8');
  const updatedHtml = indexHtml
    .replace(/budget-engine\.js\?v=[a-z0-9]+/i, `budget-engine.js?v=${versionHash}`)
    .replace(/app\.js\?v=[a-z0-9]+/i, `app.js?v=${versionHash}`);
  if (updatedHtml !== indexHtml) {
    await writeFile(join(ROOT, 'index.html'), updatedHtml);
    console.log(`  index.html                          cache-bust: ?v=${versionHash}`);
  }

  const swPath = join(ROOT, 'sw.js');
  const swSrc = await readFile(swPath, 'utf8');
  const stampedSw = `// build:${versionHash}\n` + swSrc.replace(/^\/\/ build:[a-f0-9]+\n/, '');
  if (stampedSw !== swSrc) {
    await writeFile(swPath, stampedSw);
    console.log(`  sw.js                                stamped: build:${versionHash}`);
  }

  console.log('Build complete.');
}
