import assert from 'node:assert';
import {describe, it} from 'node:test';
import {applyIteratively, applyIterativelyAsync, Arborist} from '../src/index.js';

describe('Guarded applyIteratively tests', () => {
  it('Commits independent modifiers once per pass', () => {
    let commits = 0;
    function bumpA(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 1);
      if (lit) arb.replaceNode(lit, {type: 'Literal', value: 2, raw: '2'});
      return arb;
    }
    function bumpB(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 3);
      if (lit) arb.replaceNode(lit, {type: 'Literal', value: 4, raw: '4'});
      return arb;
    }
    const result = applyIteratively('const a = 1; const b = 3;', [bumpA, bumpB], {
      mode: 'guarded',
      onGuardedStats(stats) {
        commits += stats.commits;
      },
    });
    assert.equal(result, 'const a = 2;\nconst b = 4;');
    assert.ok(commits >= 1);
  });

  it('Defers overlapping modifiers and matches sequential output', () => {
    function replaceCall(arb) {
      const call = arb.ast[0].typeMap.CallExpression[0];
      if (call) arb.replaceNode(call, {type: 'Literal', value: 1, raw: '1'});
      return arb;
    }
    function replaceArg(arb) {
      const id = arb.ast[0].typeMap.Identifier.find(node => node.name === 'bar');
      if (id) arb.replaceNode(id, {type: 'Identifier', name: 'baz'});
      return arb;
    }
    const source = 'foo(bar);';
    const sequential = applyIteratively(source, [replaceCall, replaceArg], {mode: 'sequential', maxIterations: 3});
    const guarded = applyIteratively(source, [replaceCall, replaceArg], {mode: 'guarded', maxIterations: 3});
    const batch = applyIteratively(source, [replaceCall, replaceArg], {mode: 'batch', maxIterations: 3});
    assert.equal(guarded, sequential);
    assert.equal(batch, '1;');
  });

  it('Detects reused marked nodes across modifiers', () => {
    function markBar(arb) {
      const bar = arb.ast[0].typeMap.Identifier.find(node => node.name === 'bar');
      if (bar) arb.replaceNode(bar, {type: 'Identifier', name: 'zzz'});
      return arb;
    }
    function reuseBar(arb) {
      const bar = arb.ast[0].typeMap.Identifier.find(node => node.name === 'bar');
      const qux = arb.ast[0].typeMap.Identifier.find(node => node.name === 'qux');
      if (bar && qux) arb.replaceNode(qux, bar);
      return arb;
    }
    const source = 'foo(bar); baz(qux);';
    const sequential = applyIteratively(source, [markBar, reuseBar], {mode: 'sequential', maxIterations: 3});
    const guarded = applyIteratively(source, [markBar, reuseBar], {mode: 'guarded', maxIterations: 3});
    assert.equal(guarded, sequential);
  });

  it('Prevents binding removal from racing a later introduction', () => {
    function dropY(arb) {
      const yRef = arb.ast[0].typeMap.Identifier.find(node => node.name === 'y' && node.declNode);
      if (yRef) arb.replaceNode(yRef, {type: 'Literal', value: 9, raw: '9'});
      return arb;
    }
    function introY(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 2);
      if (lit) arb.replaceNode(lit, {type: 'Identifier', name: 'y'});
      return arb;
    }
    const source = 'let y = 2; foo(y);';
    const sequential = applyIteratively(source, [dropY, introY], {mode: 'sequential', maxIterations: 3});
    const guarded = applyIteratively(source, [dropY, introY], {mode: 'guarded', maxIterations: 3});
    assert.equal(guarded, sequential);
  });

  it('Replays sequentially when a combined commit is invalid', () => {
    function good(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 1);
      if (lit) arb.replaceNode(lit, {type: 'Literal', value: 2, raw: '2'});
      return arb;
    }
    function bad(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 3);
      if (lit) arb.replaceNode(lit, {type: 'EmptyStatement'});
      return arb;
    }
    const result = applyIteratively('const a = 1; const b = 3;', [good, bad], {
      mode: 'guarded',
      maxIterations: 3,
    });
    assert.equal(result, 'const a = 2;\nconst b = 3;');
  });

  it('Commits pending marks before adopting a replacement Arborist', () => {
    function bump(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 1);
      if (lit) arb.replaceNode(lit, {type: 'Literal', value: 2, raw: '2'});
      return arb;
    }
    function replaceTree(arb) {
      return new Arborist(arb.script.replace('b = 3', 'b = 4'));
    }
    const result = applyIteratively('const a = 1; const b = 3;', [bump, replaceTree], {
      mode: 'guarded',
      maxIterations: 3,
    });
    assert.match(result, /a = 2/);
    assert.match(result, /b = 4/);
  });

  it('Replays a failed combined commit before a tree-replacing modifier', () => {
    function good(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 1);
      if (lit) arb.replaceNode(lit, {type: 'Literal', value: 2, raw: '2'});
      return arb;
    }
    function bad(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 3);
      if (lit) arb.replaceNode(lit, {type: 'EmptyStatement'});
      return arb;
    }
    function replaceTree(arb) {
      return new Arborist(arb.script.replace('b = 3', 'b = 4'));
    }
    const source = 'const a = 1; const b = 3;';
    const sequential = applyIteratively(source, [good, bad, replaceTree], {mode: 'sequential', maxIterations: 1});
    const guarded = applyIteratively(source, [good, bad, replaceTree], {mode: 'guarded', maxIterations: 1});
    assert.equal(sequential, 'const a = 2;\nconst b = 4;');
    assert.equal(guarded, sequential);
  });

  it('Does not replay modifiers already committed before a tree replacement', () => {
    function bump(arb) {
      const lit = arb.ast[0].typeMap.Literal[0];
      if (lit) arb.replaceNode(lit, {type: 'Literal', value: lit.value + 1, raw: String(lit.value + 1)});
      return arb;
    }
    function replaceTree(arb) {
      return new Arborist(arb.script);
    }
    function bad(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 3);
      if (lit) arb.replaceNode(lit, {type: 'EmptyStatement'});
      return arb;
    }
    const source = 'const a = 1; const b = 3;';
    const sequential = applyIteratively(source, [bump, replaceTree, bad], {mode: 'sequential', maxIterations: 1});
    const guarded = applyIteratively(source, [bump, replaceTree, bad], {mode: 'guarded', maxIterations: 1});
    assert.equal(sequential, 'const a = 2;\nconst b = 3;');
    assert.equal(guarded, sequential);
  });

  it('Matches sequential output on the async guarded path', async () => {
    function good(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 1);
      if (lit) arb.replaceNode(lit, {type: 'Literal', value: 2, raw: '2'});
      return arb;
    }
    function bad(arb) {
      const lit = arb.ast[0].typeMap.Literal.find(node => node.value === 3);
      if (lit) arb.replaceNode(lit, {type: 'EmptyStatement'});
      return arb;
    }
    function replaceTree(arb) {
      return new Arborist(arb.script.replace('b = 3', 'b = 4'));
    }
    const source = 'const a = 1; const b = 3;';
    const sequential = applyIteratively(source, [good, bad, replaceTree], {mode: 'sequential', maxIterations: 1});
    const guarded = await applyIterativelyAsync(source, [good, bad, replaceTree], {mode: 'guarded', maxIterations: 1});
    assert.equal(guarded, sequential);
  });
});
