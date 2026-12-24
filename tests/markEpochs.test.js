import assert from 'node:assert';
import {describe, it} from 'node:test';
import {Arborist, generateFlatAST, MarkConflictError} from '../src/index.js';

describe('Mark log and epoch tests', () => {
  it('Returns undefined for a bare tree and records only successful marks', () => {
    const bare = generateFlatAST('foo(bar);');
    assert.equal(Arborist.getMarkLog(bare[0]), undefined);

    const arb = new Arborist('foo(bar);');
    const log = Arborist.getMarkLog(arb.ast[0]);
    assert.deepEqual(log, []);
    const call = arb.ast[0].typeMap.CallExpression[0];
    const bar = arb.ast[0].typeMap.Identifier.find(node => node.name === 'bar');
    arb.replaceNode(call, {type: 'Literal', value: 1, raw: '1'});
    arb.replaceNode(bar, {type: 'Identifier', name: 'baz'});
    assert.equal(log.length, 1);
    assert.equal(log[0], call);
  });

  it('Raises each MarkConflictError reason and rolls the epoch back cleanly', () => {
    const arb = new Arborist('foo(bar); baz(qux); let y = 2;');
    const bar = arb.ast[0].typeMap.Identifier.find(node => node.name === 'bar');
    const call = arb.ast[0].typeMap.CallExpression[0];
    const qux = arb.ast[0].typeMap.Identifier.find(node => node.name === 'qux');
    const lit = arb.ast[0].typeMap.Literal[0];

    arb.beginMarkEpoch();
    arb.replaceNode(bar, {type: 'Identifier', name: 'zzz'});

    let checkpoint = arb.beginMarkEpoch();
    assert.throws(() => arb.replaceNode(bar, {type: 'Identifier', name: 'yyy'}), error => {
      assert.ok(error instanceof MarkConflictError);
      assert.equal(error.reason, 'marked-target');
      return true;
    });
    assert.equal(arb.markConflict.reason, 'marked-target');
    arb.rollbackMarkEpoch(checkpoint);

    checkpoint = arb.beginMarkEpoch();
    assert.throws(() => arb.replaceNode(call, {type: 'Literal', value: 1, raw: '1'}), error => {
      assert.equal(error.reason, 'marked-descendant');
      return true;
    });
    arb.rollbackMarkEpoch(checkpoint);

    const arbAncestor = new Arborist('foo(bar);');
    const ancestorCall = arbAncestor.ast[0].typeMap.CallExpression[0];
    const ancestorBar = arbAncestor.ast[0].typeMap.Identifier.find(node => node.name === 'bar');
    arbAncestor.beginMarkEpoch();
    arbAncestor.replaceNode(ancestorCall, {type: 'Identifier', name: 'z'});
    checkpoint = arbAncestor.beginMarkEpoch();
    assert.throws(() => arbAncestor.replaceNode(ancestorBar, {type: 'Identifier', name: 'q'}), error => {
      assert.equal(error.reason, 'marked-ancestor');
      return true;
    });
    arbAncestor.rollbackMarkEpoch(checkpoint);

    checkpoint = arb.beginMarkEpoch();
    assert.throws(() => arb.replaceNode(qux, bar), error => {
      assert.equal(error.reason, 'reuses-marked-node');
      return true;
    });
    arb.rollbackMarkEpoch(checkpoint);

    const bindingArb = new Arborist('let y = 2; foo(y);');
    const yRef = bindingArb.ast[0].typeMap.Identifier.find(node => node.name === 'y' && node.declNode);
    const two = bindingArb.ast[0].typeMap.Literal[0];
    bindingArb.beginMarkEpoch();
    bindingArb.replaceNode(yRef, {type: 'Literal', value: 9, raw: '9'});
    checkpoint = bindingArb.beginMarkEpoch();
    assert.throws(() => bindingArb.replaceNode(two, {type: 'Identifier', name: 'y'}), error => {
      assert.equal(error.reason, 'binding:0:y');
      return true;
    });
    const discarded = bindingArb.rollbackMarkEpoch(checkpoint);
    assert.equal(discarded, 0);
    assert.equal(bindingArb.getNumberOfChanges(), 1);
    assert.equal(yRef.isMarked, true);
    assert.equal(two.isMarked, undefined);
    assert.equal(bindingArb.markConflict, null);

    const rollbackArb = new Arborist('foo(bar);');
    const rollbackCall = rollbackArb.ast[0].typeMap.CallExpression[0];
    const rollbackBar = rollbackArb.ast[0].typeMap.Identifier.find(node => node.name === 'bar');
    rollbackArb.beginMarkEpoch();
    const rollbackCheckpoint = rollbackArb.beginMarkEpoch();
    rollbackArb.replaceNode(rollbackBar, {type: 'Identifier', name: 'zzz'});
    assert.ok((rollbackCall._markedDescendants || 0) > 0);
    assert.equal(rollbackArb.rollbackMarkEpoch(rollbackCheckpoint), 1);
    assert.equal(rollbackArb.getNumberOfChanges(), 0);
    assert.equal(rollbackBar.isMarked, false);
    assert.equal(rollbackCall._markedDescendants, undefined);
    bindingArb.endMarkEpochs();
    assert.equal(lit.value, 2);
  });

  it('Conflicts with binding deltas from marks queued before epochs start', () => {
    const arb = new Arborist('const x = 1; foo(x);');
    const xRef = arb.ast[0].typeMap.Identifier.find(node => node.name === 'x' && node.declNode);
    const lit = arb.ast[0].typeMap.Literal[0];
    arb.replaceNode(xRef, {type: 'Literal', value: 9, raw: '9'});
    arb.beginMarkEpoch();
    assert.throws(() => arb.replaceNode(lit, {type: 'Identifier', name: 'x'}), error => {
      assert.equal(error.reason, 'binding:0:x');
      return true;
    });
    arb.endMarkEpochs();
  });

  it('Clears epoch metadata without unmarking queued edits', () => {
    const arb = new Arborist('foo(bar);');
    const call = arb.ast[0].typeMap.CallExpression[0];
    const bar = arb.ast[0].typeMap.Identifier.find(node => node.name === 'bar');
    arb.beginMarkEpoch();
    arb.replaceNode(bar, {type: 'Identifier', name: 'zzz'});
    assert.equal(bar._markEpoch, 1);
    assert.ok((call._markedDescendants || 0) > 0);
    arb.endMarkEpochs();
    assert.equal(bar.isMarked, true);
    assert.equal(bar._markEpoch, undefined);
    assert.equal(call._markedDescendants, undefined);
    arb.beginMarkEpoch();
    assert.equal(bar._markEpoch, 0);
    assert.equal(call._markedDescendants, 1);
    arb.endMarkEpochs();
  });
});
