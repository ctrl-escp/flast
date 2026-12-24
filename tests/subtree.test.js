import assert from 'node:assert';
import {describe, it} from 'node:test';
import {generateFlatAST, getDescendantsOfType, isDescendant} from '../src/index.js';

const fixtures = [
  'function wrap(a = 1) { return a; }',
  'const {x = 2, y} = source;',
  'const text = `head ${value} tail`;',
  'class Box { #hidden = 1; static { this.ready = true; } }',
  'outer: for (const item of items) { if (item) break outer; }',
];

/**
 * Collect descendant ids by walking childNodes.
 * @param {import('../src/types.d.ts').ASTNode} node Subtree root.
 * @return {number[]} Proper descendant ids.
 */
function collectDescendantIds(node) {
  const ids = [];
  const stack = [...(node.childNodes || [])];
  while (stack.length) {
    const current = stack.pop();
    ids.push(current.nodeId);
    for (const child of current.childNodes || []) stack.push(child);
  }
  return ids.sort((a, b) => a - b);
}

describe('Subtree range tests', () => {
  it('Assigns lastDescendantId so descendants occupy (nodeId, lastDescendantId]', () => {
    for (const code of fixtures) {
      for (const detailed of [true, false]) {
        const ast = generateFlatAST(code, {detailed});
        for (const node of ast) {
          const walked = collectDescendantIds(node);
          const ranged = [];
          for (let id = node.nodeId + 1; id <= node.lastDescendantId; id++) ranged.push(id);
          assert.deepEqual(walked, ranged, `${code} detailed=${detailed} node ${node.nodeId}`);
          if (!node.childNodes.length) assert.equal(node.lastDescendantId, node.nodeId);
        }
      }
    }
  });

  it('Answers isDescendant for indexed, self, null, and unindexed nodes', () => {
    const ast = generateFlatAST('function wrap(a) { return a; }');
    const fn = ast[0].typeMap.FunctionDeclaration[0];
    const ident = ast[0].typeMap.Identifier.find(node => node.name === 'a' && node.declNode);
    assert.equal(isDescendant(ident, fn), true);
    assert.equal(isDescendant(fn, fn), false);
    assert.equal(isDescendant(null, fn), false);
    assert.equal(isDescendant(ident, null), false);
    assert.equal(isDescendant(fn, ident), false);

    const parent = {type: 'BlockStatement'};
    const child = {type: 'Identifier', parentNode: parent};
    parent.parentNode = null;
    assert.equal(isDescendant(child, parent), true);
    assert.equal(isDescendant(parent, child), false);
  });

  it('Collects typed descendants against manual subtree filtering', () => {
    const ast = generateFlatAST('function wrap(a) { return a + 1; }');
    const fn = ast[0].typeMap.FunctionDeclaration[0];
    const manual = [];
    const stack = [...fn.childNodes];
    while (stack.length) {
      const node = stack.pop();
      if (node.type === 'Identifier') manual.push(node);
      for (const child of node.childNodes) stack.push(child);
    }
    manual.sort((a, b) => a.nodeId - b.nodeId);
    assert.deepEqual(getDescendantsOfType(fn, 'Identifier'), manual);
    assert.deepEqual(getDescendantsOfType(fn, 'ClassDeclaration'), []);
    assert.deepEqual(getDescendantsOfType(ast[0], 'FunctionDeclaration'), [fn]);
    const leaf = ast[0].typeMap.Literal[0];
    assert.deepEqual(getDescendantsOfType(leaf, 'Identifier'), []);
  });
});
