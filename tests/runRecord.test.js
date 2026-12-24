import assert from 'node:assert';
import {describe, it} from 'node:test';
import {
  applyIteratively,
  createRunRecord,
  hashScript,
  releaseRunRecordAst,
} from '../src/index.js';

describe('Run record tests', () => {
  it('Hashes equal scripts equally and different scripts differently', () => {
    assert.equal(hashScript('const a = 1;'), hashScript('const a = 1;'));
    assert.notEqual(hashScript('const a = 1;'), hashScript('const a = 2;'));
  });

  it('Skips recorded no-ops and ignores throws, edits, caps, and pending marks', () => {
    const record = createRunRecord();
    let noopRuns = 0;
    function noop(arb) {
      noopRuns++;
      return arb;
    }
    applyIteratively('const a = 1;', [noop], {runRecord: record, maxIterations: 2});
    applyIteratively('const a = 1;', [noop], {runRecord: record, maxIterations: 2});
    assert.equal(noopRuns, 1);
    assert.equal(record.stats.skipped, 1);

    let throwRuns = 0;
    function boom(_arb) {
      throwRuns++;
      throw new Error('nope');
    }
    applyIteratively('const a = 1;', [boom], {runRecord: record, maxIterations: 2});
    applyIteratively('const a = 1;', [boom], {runRecord: record, maxIterations: 2});
    assert.equal(throwRuns, 2);

    let editRuns = 0;
    function edit(arb) {
      editRuns++;
      const lit = arb.ast[0].typeMap.Literal[0];
      if (lit.value === 1) arb.replaceNode(lit, {type: 'Literal', value: 2, raw: '2'});
      return arb;
    }
    applyIteratively('const a = 1;', [edit], {runRecord: record, maxIterations: 3});
    const afterEdit = editRuns;
    applyIteratively('const b = 1;', [edit], {runRecord: record, maxIterations: 3});
    assert.ok(editRuns > afterEdit);

    let capRuns = 0;
    function capped(arb) {
      capRuns++;
      return arb;
    }
    applyIteratively('const z = 1;', [capped], {runRecord: record, maxMarkedNodes: 1, maxIterations: 2});
    applyIteratively('const z = 1;', [capped], {runRecord: record, maxMarkedNodes: 2, maxIterations: 2});
    assert.equal(capRuns, 2);

    const pendingRecord = createRunRecord();
    let pendingRuns = 0;
    function first(arb) {
      const lit = arb.ast[0].typeMap.Literal[0];
      if (lit.value === 1) arb.replaceNode(lit, {type: 'Literal', value: 2, raw: '2'});
      return arb;
    }
    function second(arb) {
      pendingRuns++;
      return arb;
    }
    applyIteratively('const a = 1;', [first, second], {mode: 'batch', runRecord: pendingRecord, maxIterations: 1});
    assert.equal(pendingRuns, 1);
    applyIteratively('const a = 1;', [second], {mode: 'batch', runRecord: pendingRecord, maxIterations: 1});
    assert.equal(pendingRuns, 2);
  });

  it('Records a sole-contributor rejected commit as a no-op', () => {
    const record = createRunRecord();
    let runs = 0;
    function broken(arb) {
      runs++;
      const lit = arb.ast[0].typeMap.Literal[0];
      arb.replaceNode(lit, {type: 'EmptyStatement'});
      return arb;
    }
    applyIteratively('const a = 1;', [broken], {runRecord: record, maxIterations: 3});
    const first = runs;
    applyIteratively('const a = 1;', [broken], {runRecord: record, maxIterations: 3});
    assert.equal(runs, first);
    assert.ok(record.stats.skipped >= 1);
  });

  it('Records a sole-contributor rejected commit in batch and guarded modes', () => {
    function broken(arb) {
      const lit = arb.ast[0].typeMap.Literal[0];
      arb.replaceNode(lit, {type: 'EmptyStatement'});
      return arb;
    }
    for (const mode of ['batch', 'guarded']) {
      const record = createRunRecord();
      let runs = 0;
      function counted(arb) {
        runs++;
        return broken(arb);
      }
      applyIteratively('const a = 1;', [counted], {mode, runRecord: record, maxIterations: 3});
      const first = runs;
      applyIteratively('const a = 1;', [counted], {mode, runRecord: record, maxIterations: 3});
      assert.equal(runs, first, mode);
      assert.ok(record.stats.skipped >= 1, mode);
    }
  });

  it('Does not record a modifier that queued an invalid edit and then threw', () => {
    const record = createRunRecord();
    let runs = 0;
    function brokenThenThrows(arb) {
      runs++;
      const lit = arb.ast[0].typeMap.Literal[0];
      arb.replaceNode(lit, {type: 'EmptyStatement'});
      throw new Error('boom');
    }
    applyIteratively('const a = 1;', [brokenThenThrows], {mode: 'guarded', runRecord: record, maxIterations: 1});
    applyIteratively('const a = 1;', [brokenThenThrows], {mode: 'guarded', runRecord: record, maxIterations: 1});
    assert.equal(runs, 2);
    assert.equal(record.stats.skipped, 0);
  });

  it('Reuses the final AST when script and options match', () => {
    const record = createRunRecord();
    function noop(arb) {
      return arb;
    }
    applyIteratively('const a = 1;', [noop], {runRecord: record, arboristOptions: {retainTokens: false}});
    assert.equal(record.stats.reusedAsts, 0);
    applyIteratively('const a = 1;', [noop], {runRecord: record, arboristOptions: {retainTokens: false}});
    assert.equal(record.stats.reusedAsts, 1);

    applyIteratively('const a = 1;', [noop], {runRecord: record, arboristOptions: {retainTokens: true}});
    assert.equal(record.stats.reusedAsts, 1);

    applyIteratively('const a = 1;', [noop], {runRecord: record, arboristOptions: {retainTokens: true}});
    releaseRunRecordAst(record);
    applyIteratively('const a = 1;', [noop], {runRecord: record, arboristOptions: {retainTokens: true}});
    assert.equal(record.stats.reusedAsts, 2);
  });
});
