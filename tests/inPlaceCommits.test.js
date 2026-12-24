import assert from 'node:assert';
import {describe, it} from 'node:test';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Arborist, applyIteratively, generateFlatAST} from '../src/index.js';
import {verifyAgainstRebuild} from '../src/inPlaceCommits.js';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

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
    else if (entry.endsWith('.js')) out.push(path);
  }
  return out;
}

/**
 * Force one full rebuild so later commits may run in place.
 * @param {Arborist} arb Session to stabilize.
 * @return {void}
 */
function stabilize(arb) {
  const lit = arb.ast[0].typeMap.Literal[0];
  if (!lit) return;
  arb.replaceNode(lit, {type: 'Literal', value: lit.value, raw: lit.raw});
  arb.applyChanges();
}

describe('In-place commit tests', () => {
  it('Folds value-only literals in place under verify mode', () => {
    const arb = new Arborist('const a = 1;\nconst b = 2;\n', {inPlaceCommits: 'verify'});
    stabilize(arb);
    const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 2);
    arb.replaceNode(lit, {type: 'Literal', value: 20, raw: '20'});
    assert.equal(arb.applyChanges(), 1);
    assert.equal(arb.inPlaceCommitCount, 1);
    assert.match(arb.script, /b = 20/);
  });

  it('Removes references and shrinks declaration links', () => {
    const arb = new Arborist('let x = 1;\nfoo(x);\n', {inPlaceCommits: 'verify'});
    stabilize(arb);
    const xref = arb.ast[0].typeMap.Identifier.find(node => node.name === 'x' && node.declNode);
    arb.replaceNode(xref, {type: 'Literal', value: 1, raw: '1'});
    assert.equal(arb.applyChanges(), 1);
    assert.equal(arb.inPlaceCommitCount, 1);
    const decl = arb.ast[0].typeMap.Identifier.find(node => node.name === 'x' && node.references);
    assert.equal(decl.references.length, 0);
    const through = arb.ast[0].allScopes[0].through || [];
    assert.equal(through.some(reference => reference.identifier.name === 'x'), false);
  });

  it('Keeps surviving references, through links, and live scope blocks', () => {
    const arb = new Arborist('let x = 1;\nfoo(x, 1);\n', {inPlaceCommits: 'verify'});
    stabilize(arb);
    const call = arb.ast[0].typeMap.CallExpression[0];
    arb.replaceNode(call.arguments[1], {type: 'Literal', value: 2, raw: '2'});
    assert.equal(arb.applyChanges(), 1);
    assert.equal(arb.inPlaceCommitCount, 1);
    const decl = arb.ast[0].typeMap.Identifier.find(node => node.name === 'x' && node.references);
    assert.equal(decl.references.length, 1);
    assert.equal(arb.ast[decl.references[0].nodeId], decl.references[0]);
    const through = arb.ast[0].allScopes[0].through || [];
    assert.equal(through.some(reference => reference.identifier.name === 'foo'), true);
    assert.equal(arb.ast[0].allScopes[0].block, arb.ast[0]);
  });

  it('Repoints class-field initializer scope blocks', () => {
    const arb = new Arborist('class C {\n  x = 1;\n}\n', {inPlaceCommits: 'verify'});
    stabilize(arb);
    const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 1);
    arb.replaceNode(lit, {type: 'Literal', value: 2, raw: '2'});
    assert.equal(arb.applyChanges(), 1);
    assert.equal(arb.inPlaceCommitCount, 1);
    const fieldScope = Object.values(arb.ast[0].allScopes).find(scope => scope.type === 'class-field-initializer');
    assert.equal(arb.ast[fieldScope.block.nodeId], fieldScope.block);
    assert.equal(fieldScope.block.value, 2);
  });

  it('Shifts later comment offsets after an in-place splice', () => {
    const arb = new Arborist('const a = 1;\n// mid\nconst b = 2;\n', {inPlaceCommits: 'verify'});
    stabilize(arb);
    const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 1);
    arb.replaceNode(lit, {type: 'Literal', value: 100, raw: '100'});
    assert.equal(arb.applyChanges(), 1);
    assert.equal(arb.inPlaceCommitCount, 1);
    const rebuilt = generateFlatAST(arb.script);
    assert.equal(arb.ast[0].comments[0].start, rebuilt[0].comments[0].start);
    assert.equal(arb.ast[0].comments[0].end, rebuilt[0].comments[0].end);
  });

  it('Regenerates switch cases and shifts later offsets', () => {
    const arb = new Arborist('switch (a) {\n  case 1:\n    foo(1);\n    break;\n}\n', {inPlaceCommits: 'verify'});
    stabilize(arb);
    const lit = arb.ast[0].typeMap.CallExpression[0].arguments[0];
    arb.replaceNode(lit, {type: 'Literal', value: 3, raw: '3'});
    assert.equal(arb.applyChanges(), 1);
    assert.equal(arb.inPlaceCommitCount, 1);
    assert.match(arb.script, /foo\(3\)/);
  });

  it('Falls back for added references, negative literals, comments, and deletions', () => {
    const added = new Arborist('const a = 1;\n', {inPlaceCommits: true});
    stabilize(added);
    added.replaceNode(added.ast[0].typeMap.Literal[0], {type: 'Identifier', name: 'z'});
    added.applyChanges();
    assert.equal(added.inPlaceCommitCount, 0);

    const negative = new Arborist('const a = 1;\n', {inPlaceCommits: true});
    stabilize(negative);
    negative.replaceNode(negative.ast[0].typeMap.Literal[0], {type: 'Literal', value: -1, raw: '-1'});
    negative.applyChanges();
    assert.equal(negative.inPlaceCommitCount, 0);

    const comments = new Arborist('const a = 1; // trail\n', {inPlaceCommits: true});
    stabilize(comments);
    comments.replaceNode(comments.ast[0].typeMap.Literal[0], {type: 'Literal', value: 2, raw: '2'});
    comments.applyChanges();
    assert.equal(comments.inPlaceCommitCount, 0);

    const deletions = new Arborist('const a = 1;\nconst b = 2;\n', {inPlaceCommits: true});
    stabilize(deletions);
    deletions.deleteNode(deletions.ast[0].typeMap.VariableDeclaration[1]);
    deletions.applyChanges();
    assert.equal(deletions.inPlaceCommitCount, 0);
    assert.match(deletions.script, /const a = 1;/);
  });

  it('Falls back when a nested comment sits inside the statement region', () => {
    const arb = new Arborist('foo(/* keep */ 1, 2);', {inPlaceCommits: true});
    stabilize(arb);
    arb.replaceNode(arb.ast[0].typeMap.Literal.find(node => node.value === 2), {type: 'Literal', value: 3, raw: '3'});
    arb.applyChanges();
    assert.equal(arb.inPlaceCommitCount, 0);
    assert.match(arb.script, /\/\* keep \*\//);
    assert.match(arb.script, /3/);
  });

  it('Rewrites retained tokens after an in-place splice', () => {
    const arb = new Arborist('foo(1);', {inPlaceCommits: 'verify', retainTokens: true});
    stabilize(arb);
    arb.replaceNode(arb.ast[0].typeMap.Literal[0], {type: 'Literal', value: 100, raw: '100'});
    assert.equal(arb.applyChanges(), 1);
    assert.equal(arb.inPlaceCommitCount, 1);
    const rebuilt = generateFlatAST(arb.script, {retainTokens: true});
    assert.deepEqual(
      arb.ast[0].tokens.map(token => [token.value, token.range]),
      rebuilt[0].tokens.map(token => [token.value, token.range]),
    );
  });

  it('Recomputes loc metadata after a multiline splice', () => {
    const arb = new Arborist('const a = 1;\nfoo(a);\n', {
      inPlaceCommits: 'verify',
      parseOpts: {loc: true, range: true, comment: true, tokens: true},
    });
    stabilize(arb);
    arb.replaceNode(arb.ast[0].typeMap.Literal.find(node => node.value === 1), {
      type: 'Literal', value: 100, raw: '100',
    });
    assert.equal(arb.applyChanges(), 1);
    const rebuilt = generateFlatAST(arb.script, {parseOpts: {loc: true, range: true, comment: true, tokens: true}});
    assert.equal(arb.ast[0].body[0].loc.end.column, rebuilt[0].body[0].loc.end.column);
    assert.equal(arb.ast[0].typeMap.Literal.find(node => node.value === 100).loc.start.column, 10);
  });

  it('Falls back when a replacement repeats an existing binding', () => {
    const arb = new Arborist('let x = 1;\nfoo(x + 1);\n', {inPlaceCommits: true});
    stabilize(arb);
    const bin = arb.ast[0].typeMap.BinaryExpression[0];
    arb.replaceNode(bin, {
      type: 'BinaryExpression',
      operator: '+',
      left: {type: 'Identifier', name: 'x'},
      right: {type: 'Identifier', name: 'x'},
    });
    arb.applyChanges();
    assert.equal(arb.inPlaceCommitCount, 0);
    const decl = arb.ast[0].typeMap.Identifier.find(node => node.name === 'x' && node.references);
    assert.equal(decl.references.length, 2);
  });

  it('Shrinks unresolved through links when a reference is removed', () => {
    const arb = new Arborist('foo(bar);\nconst n = 0;\n', {inPlaceCommits: 'verify'});
    stabilize(arb);
    const throughBefore = (arb.ast[0].allScopes[0].through || []).some(reference => reference.identifier.name === 'bar');
    assert.equal(throughBefore, true);
    const bar = arb.ast[0].typeMap.Identifier.find(node => node.name === 'bar');
    arb.replaceNode(bar, {type: 'Literal', value: 1, raw: '1'});
    assert.equal(arb.applyChanges(), 1);
    assert.equal(arb.inPlaceCommitCount, 1);
    const throughAfter = (arb.ast[0].allScopes[0].through || []).some(reference => reference.identifier.name === 'bar');
    assert.equal(throughAfter, false);
  });

  it('Shifts later offsets after regenerating a switch case', () => {
    const arb = new Arborist('switch (a) {\n  case 1:\n    foo(1);\n    break;\n}\nfoo(2);\n', {inPlaceCommits: 'verify'});
    stabilize(arb);
    const lit = arb.ast[0].typeMap.CallExpression[0].arguments[0];
    arb.replaceNode(lit, {type: 'Literal', value: 30, raw: '30'});
    assert.equal(arb.applyChanges(), 1);
    const rebuilt = generateFlatAST(arb.script);
    const later = arb.ast[0].typeMap.Literal.find(node => node.value === 2);
    const expected = rebuilt[0].typeMap.Literal.find(node => node.value === 2);
    assert.equal(later.start, expected.start);
    assert.equal(later.end, expected.end);
  });

  it('Restores the tree when verify detects a mismatch', () => {
    const arb = new Arborist('foo(1);\n', {inPlaceCommits: 'verify'});
    stabilize(arb);
    const scriptBefore = arb.script;
    const countBefore = arb.inPlaceCommitCount;
    const lit = arb.ast[0].typeMap.Literal[0];
    arb.replaceNode(lit, {type: 'Literal', value: 2, raw: '2'});
    arb._forceInPlaceVerifyFailure = true;
    assert.throws(() => arb.applyChanges(), /forced failure/);
    assert.equal(arb.script, scriptBefore);
    assert.equal(arb.inPlaceCommitCount, countBefore);
    assert.equal(arb.getNumberOfChanges(), 1);
    assert.equal(arb.ast[0].typeMap.Literal[0].isMarked, true);
  });

  it('Runs a multi-pass pipeline with verify across local corpora', () => {
    const files = ['obfuscated.js', 'bundle.js'];
    function fold(arb) {
      for (const node of arb.ast[0].typeMap.BinaryExpression || []) {
        if (node.operator === '+' && node.left.type === 'Literal' && node.right.type === 'Literal' &&
          typeof node.left.value === 'number' && typeof node.right.value === 'number') {
          const value = node.left.value + node.right.value;
          arb.replaceNode(node, {type: 'Literal', value, raw: String(value)});
        }
      }
      return arb;
    }
    for (const file of files) {
      const source = readFileSync(join(fixturesDir, file), 'utf8');
      const result = applyIteratively(source, [fold], {
        maxIterations: 5,
        arboristOptions: {inPlaceCommits: 'verify'},
      });
      assert.equal(typeof result, 'string');
      assert.ok(result.length > 0);

      const arb = new Arborist(source, {inPlaceCommits: 'verify'});
      for (let pass = 0; pass < 5; pass++) {
        fold(arb);
        if (!arb.getNumberOfChanges()) break;
        arb.applyChanges();
      }
      assert.ok(arb.inPlaceCommitCount > 0, `${file} never committed in place`);
      assert.equal(arb.script, result);
      verifyAgainstRebuild(arb);
    }

    const projectFiles = collectJsFiles(join(repoRoot, 'src'));
    for (const path of projectFiles) {
      const source = readFileSync(path, 'utf8');
      const arb = new Arborist(source, {inPlaceCommits: 'verify'});
      if (!arb.ast.length) continue;
      stabilize(arb);
      const literal = (arb.ast[0].typeMap.Literal || []).find(node => typeof node.value === 'number' && node.value >= 0);
      if (!literal) continue;
      arb.replaceNode(literal, {type: 'Literal', value: literal.value, raw: literal.raw || String(literal.value)});
      if (!arb.getNumberOfChanges()) continue;
      arb.applyChanges();
      verifyAgainstRebuild(arb);
    }
  });
});
