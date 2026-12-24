import assert from 'node:assert';
import {describe, it} from 'node:test';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {generateCode, generateFlatAST} from '../src/index.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const fixtures = [
  '#!/usr/bin/env node\nconst value = 1;',
  '<!-- legacy comment\nconst value = 1;',
  '--> trailing html\nconst value = 1;',
  '/* a */ /* b */ const x = 1;',
  'function f(/* p */ a) { /* empty */ }',
  'const r = /foo\\/*bar/;',
  'const t = `${a /* c */}`;',
  '// keep\nconst value = 1; // trail',
  'const x = 1; /* mid */ const y = 2;',
  'const s = "/* not a comment */"; // real',
  'const nbsp = 1;\u00a0/* c */\u00a0const d = 2;',
  'const ls = 1;\u2028/* c */\u2028const ps = 2;',
  'const ps = 1;\u2029/* c */\u2029const pe = 2;',
  'const bom = 1;\ufeff/* c */\ufeffconst z = 2;',
  'const tab = 1;\t/* c */\tconst u = 2;',
  'const cr = 1;\r/* c */\rconst v = 2;',
  'const ff = 1;\f/* c */\fconst w = 2;',
  'const vt = 1;\v/* c */\vconst y = 2;',
  'const mixed = 1; \t\r\n\f\v\u00a0\ufeff\u2028\u2029/* c */ \tconst zed = 2;',
];

/**
 * Collect JavaScript files under a directory.
 *
 * @param {string} dir Directory to walk.
 * @param {string[]} [out] Accumulator.
 * @return {string[]} Absolute file paths.
 */
function collectJsFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stats = statSync(path);
    if (stats.isDirectory()) collectJsFiles(path, out);
    else if (/\.(js|mjs)$/.test(entry)) out.push(path);
  }
  return out;
}

describe('Token-free comment attachment tests', () => {
  it('Attaches tricky comment placements when tokens are not retained', () => {
    for (const src of fixtures) {
      const lean = generateFlatAST(src, {retainTokens: false});
      const rich = generateFlatAST(src, {retainTokens: true});
      assert.equal(lean[0].tokens, undefined, src);
      assert.equal(generateCode(lean[0]), generateCode(rich[0]), src);
    }
  });

  it('Keeps generateCode parity across a comment-bearing corpus', () => {
    const corpus = [
      '/* header */\nfunction demo(a, b) {\n  // body\n  return a + b; /* end */\n}\n',
      'const obj = {\n  /* before */ key: 1, // after\n};\n',
      '#!/usr/bin/env node\n/* a */ /* b */\nfunction f(/* p */ a) { /* empty */ }\nconst t = `${a /* c */}`;\n',
      readFileSync(join(repoRoot, 'tests/fixtures/bundle.js'), 'utf8'),
      readFileSync(join(repoRoot, 'tests/fixtures/obfuscated.js'), 'utf8'),
      ...collectJsFiles(join(repoRoot, 'src')).map(path => readFileSync(path, 'utf8')),
      ...collectJsFiles(join(repoRoot, 'examples')).map(path => readFileSync(path, 'utf8')),
    ];
    for (const src of corpus) {
      if (!src.includes('//') && !src.includes('/*') && !src.includes('#!') &&
        !src.includes('<!--') && !src.includes('-->')) {
        continue;
      }
      const lean = generateCode(generateFlatAST(src, {retainTokens: false})[0]);
      const rich = generateCode(generateFlatAST(src, {retainTokens: true})[0]);
      assert.equal(lean, rich);
    }
  });

  it('Attaches long consecutive comment runs in linear time', () => {
    const comments = Array.from({length: 2000}, (_, i) => `/* c${i} */`).join(' ');
    const src = `${comments}\nconst value = 1;\n`;
    const started = Date.now();
    const lean = generateFlatAST(src, {retainTokens: false});
    const elapsed = Date.now() - started;
    const rich = generateFlatAST(src, {retainTokens: true});
    assert.equal(generateCode(lean[0]), generateCode(rich[0]));
    assert.ok(elapsed < 2000, `token-free parse of 2000 comments took ${elapsed}ms`);
  });
});
