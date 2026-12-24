import assert from 'node:assert';
import {describe, it} from 'node:test';
import {Arborist, generateFlatAST} from '../src/index.js';

describe('Ancestry and lineage metadata tests', () => {
  it('Exposes ancestry as a non-enumerable getter matching the parent chain', () => {
    const ast = generateFlatAST('function wrap(a) { if (a) { return a; } }');
    for (const node of ast) {
      const expected = [];
      let current = node.parentNode;
      while (current) {
        expected.unshift(current.nodeId);
        current = current.parentNode;
      }
      assert.deepEqual(node.ancestry, expected);
      assert.equal(Object.keys(node).includes('ancestry'), false);
      const first = node.ancestry;
      first.push(-1);
      assert.deepEqual(node.ancestry, expected);
    }
  });

  it('Shares lineage arrays inside a scope and allocates on scope entry', () => {
    const ast = generateFlatAST('function wrap(a) { const b = a; return b; }');
    for (const node of ast) {
      if (!node.parentNode) continue;
      if (node.scope === node.parentNode.scope) {
        assert.equal(node.lineage, node.parentNode.lineage);
      } else {
        assert.notEqual(node.lineage, node.parentNode.lineage);
        assert.deepEqual(node.lineage, [...node.parentNode.lineage, node.scope.scopeId]);
      }
    }
  });

  it('Restores shared lineage and non-enumerable ancestry after compact reuse', () => {
    const options = {compactScopes: true, retainTokens: false};
    const arb = new Arborist('function wrap(a) { return a + 1; }', options);
    const literal = arb.ast[0].typeMap.Literal[0];
    arb.replaceNode(literal, {type: 'Literal', value: 2, raw: '2'});
    assert.equal(arb.applyChanges(), 1);
    for (const node of arb.ast) {
      assert.equal(Object.keys(node).includes('ancestry'), false);
      if (node.parentNode && node.scope === node.parentNode.scope) {
        assert.equal(node.lineage, node.parentNode.lineage);
      }
    }
  });
});
