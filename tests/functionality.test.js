import path from 'node:path';
import assert from 'node:assert';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';
import {extractNodesFromRoot, generateFlatAST, generateCode, generateRootNode, parseCode} from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Functionality tests', () => {
  it('Verify the code breakdown generates the expected nodes by checking the properties of the generated ASTNodes', () => {
    const code = 'a=3';
    const ast = generateFlatAST(code);
    const expectedBreakdown = [
      {nodeId: 0, type: 'Program', start: 0, end: 3, src: 'a=3', parentNode: null, parentKey: ''},
      {nodeId: 1, type: 'ExpressionStatement', start: 0, end: 3, src: 'a=3', parentKey: 'body'},
      {nodeId: 2, type: 'AssignmentExpression', start: 0, end: 3, src: 'a=3', operator: '=', parentKey: 'expression'},
      {nodeId: 3, type: 'Identifier', start: 0, end: 1, src: 'a', parentKey: 'left'},
      {nodeId: 4, type: 'Literal', start: 2, end: 3, src: '3', value: 3, raw: '3', parentKey: 'right'},
    ];
    expectedBreakdown.forEach(node => {
      const parsedNode = ast[node.nodeId];
      for (const [k, v] of Object.entries(node)) {
        assert.equal(v, parsedNode[k], `Node #${node.nodeId} parsed wrong on key '${k}'`);
      }
    });
  });
  it('Verify the expected functions and classes can be imported', async () => {
    const availableImports = [
      'Arborist',
      'generateCode',
      'generateFlatAST',
      'generateRootNode',
      'parseCode',
      'applyIteratively',
      'applyIterativelyAsync',
      'applyIterativelySafely',
      'applyIterativelyAsyncSafely',
      'applyChangesSafely',
      'logger',
      'isDescendant',
      'getDescendantsOfType',
      'MarkConflictError',
      'hashScript',
      'createRunRecord',
      'releaseRunRecordAst',
    ];
    const flast = await import(path.resolve(`${__dirname  }/../src/index.js`));
    for (const importName of availableImports) {
      assert.ok(importName in flast, `Failed to import "${importName}"`);
    }
    assert.ok(!('ASTNode' in flast), 'ASTNode should not be a runtime export');
    assert.ok(!('ASTScope' in flast), 'ASTScope should not be a runtime export');
  });
  it('Verify the code breakdown generates the expected nodes by checking the number of nodes for each expected type', () => {
    const code = 'console.log(\'hello\' + \' \' + \'there\');';
    const ast = generateFlatAST(code);
    const expectedBreakdown = {
      Program: 1,
      ExpressionStatement: 1,
      CallExpression: 1,
      MemberExpression: 1,
      Identifier: 2,
      BinaryExpression: 2,
      Literal: 3,
    };
    const expectedNumberOfNodes = 11;
    assert.equal(ast.length, expectedNumberOfNodes, 'Unexpected number of nodes');
    for (const nodeType of Object.keys(expectedBreakdown)) {
      const numberOfNodes = ast.filter(n => n.type === nodeType).length;
      assert.equal(numberOfNodes, expectedBreakdown[nodeType], `Wrong number of nodes for '${nodeType}' node type`);
    }
  });
  it('Verify the AST can be parsed and regenerated into the same code', () => {
    const code = 'console.log(\'hello\' + \' \' + \'there\');';
    const ast = generateFlatAST(code);
    const regeneratedCode = generateCode(ast[0]);
    assert.equal(regeneratedCode, code, 'Original code did not regenerate back to the same source.');
  });
  it('Verify generateFlatAST\'s detailed option works as expected', () => {
    const code = 'var a = [1]; a[0];';
    const noDetailsAst = generateFlatAST(code, {detailed: false});
    const [noDetailsVarDec, noDetailsVarRef] = noDetailsAst.filter(n => n.type === 'Identifier');
    assert.equal(noDetailsVarDec.references || noDetailsVarRef.declNode || noDetailsVarRef.scope || noDetailsVarRef.ancestry, undefined,
      'Flat AST generated with details despite \'detailed\' option set to false.');

    const noSrcAst = generateFlatAST(code, {includeSrc: false});
    assert.equal(noSrcAst.find(n => n.src !== undefined), null, 'Flat AST generated with src despite \'includeSrc\' option set to false.');

    const detailedAst = generateFlatAST(code, {detailed: true});
    const [detailedVarDec, detailedVarRef] = detailedAst.filter(n => n.type === 'Identifier');
    assert.ok(detailedVarDec.parentNode && detailedVarDec.childNodes && detailedVarDec.references &&
				detailedVarRef.declNode && detailedVarRef.nodeId && detailedVarRef.scope && detailedVarRef.src && detailedVarRef.ancestry,
    'Flat AST missing details despite \'detailed\' option set to true.');
    assert.deepEqual(detailedAst[0].ancestry, [], 'Root node ancestry should be empty in detailed mode.');

    const detailedNoSrcAst = generateFlatAST(code, {detailed: true, includeSrc: false});
    assert.equal(detailedNoSrcAst[0].src, undefined, 'Flat AST includes details despite \'detailed\' option set to true and \'includeSrc\' option set to false.');
  });
  it('Can release parser tokens after attaching comments', () => {
    const code = '// keep this comment\nconst value = 1;';
    const defaultAst = generateFlatAST(code);
    const compactAst = generateFlatAST(code, {retainTokens: false});

    assert.ok(defaultAst[0].tokens.length > 0, 'Tokens should remain available by default.');
    assert.equal(compactAst[0].tokens, undefined, 'Tokens should be released when retainTokens is false.');
    assert.match(generateCode(compactAst[0]), /keep this comment/);
  });
  it('Can preview token-retention defaults per call', () => {
    const futureAst = generateFlatAST('const value = 1;', {nextMajorDefaults: true});
    const overriddenAst = generateFlatAST('const value = 1;', {
      nextMajorDefaults: true,
      compactScopes: false,
      retainTokens: true,
    });
    const futureRoot = generateRootNode('const value = 1;', {nextMajorDefaults: true});
    const extractedAst = extractNodesFromRoot(parseCode('const value = 1;', {
      sourceType: 'module',
      comment: true,
      tokens: true,
    }), {nextMajorDefaults: true, includeSrc: false});

    assert.equal(futureAst[0].tokens, undefined);
    assert.ok(Object.values(futureAst[0].allScopes).every(scope => !('set' in scope) && !('through' in scope)));
    assert.ok(overriddenAst[0].tokens.length);
    assert.ok('set' in overriddenAst[0].allScopes[0] || 'through' in overriddenAst[0].allScopes[0]);
    assert.equal(futureRoot.tokens, undefined);
    assert.equal(extractedAst[0].tokens, undefined);
    assert.ok(Object.values(extractedAst[0].allScopes).every(scope => !('set' in scope) && !('through' in scope)));
  });
  it('Applies and can explicitly disable environment-preview defaults', () => {
    const originalValue = process.env.FLAST_NEXT_MAJOR_DEFAULTS;
    try {
      process.env.FLAST_NEXT_MAJOR_DEFAULTS = 'true';
      const futureAst = generateFlatAST('const value = 1;');
      const currentAst = generateFlatAST('const value = 1;', {nextMajorDefaults: false});

      assert.equal(futureAst[0].tokens, undefined);
      assert.ok(Object.values(futureAst[0].allScopes).every(scope => !('set' in scope) && !('through' in scope)));
      assert.ok(currentAst[0].tokens.length);
      assert.ok('set' in currentAst[0].allScopes[0] || 'through' in currentAst[0].allScopes[0]);
    } finally {
      if (originalValue === undefined) delete process.env.FLAST_NEXT_MAJOR_DEFAULTS;
      else process.env.FLAST_NEXT_MAJOR_DEFAULTS = originalValue;
    }
  });
  it('Avoids lexer arrays for comment-free token-free parsing', () => {
    const ast = generateFlatAST('const value = 1;', {retainTokens: false});

    assert.equal(ast[0].tokens, undefined);
    assert.equal(ast[0].comments, undefined);
  });
  it('Preserves nonstandard comment forms when tokens are not retained', () => {
    const fixtures = [
      '#!/usr/bin/env node\nconst value = 1;',
      '<!-- legacy comment\nconst value = 1;',
    ];

    for (const code of fixtures) {
      const ast = generateFlatAST(code, {retainTokens: false});
      assert.ok(ast[0].comments?.length, `Comment syntax was not detected in: ${code}`);
      assert.ok(ast[0].body[0].leadingComments?.length, `Comment was not attached in: ${code}`);
      assert.equal(ast[0].tokens, undefined);
    }
  });
  it('Verify a script is parsed in "sloppy mode" if strict mode is restricting parsing', () => {
    const code = 'let a; delete a;';
    let ast = [];
    let error = '';
    try {
      ast = generateFlatAST(code);
    } catch (e) {
      error = e.message;
    }
    assert.ok(ast.length, `Script was not parsed. Got the error "${error}"`);
    assert.equal(ast[0].sourceType, 'script', 'Script was not reparsed in script mode');
  });
  it('Verify a script is only parsed in its selected sourceType', () => {
    const code = 'let a; delete a;';
    let unparsedAst = [];
    let parsedAst = [];
    let unparsedError = '';
    let parsedError = '';
    try {
      unparsedAst = generateFlatAST(code, {alternateSourceTypeOnFailure: false});
    } catch (e) {
      unparsedError = e.message;
    }
    try {
      parsedAst = generateFlatAST(code, {alternateSourceTypeOnFailure: true});
    } catch (e) {
      parsedError = e.message;
    }
    assert.equal(unparsedAst.length, 0, `Script was not parsed.${unparsedError ? `Error: ${  unparsedError}` : ''}`);
    assert.ok(parsedAst.length, `Script was not parsed.${parsedError ? `Error: ${  parsedError}` : ''}`);
    assert.equal(parsedAst[0].sourceType, 'script', 'Fallback parse did not use script sourceType');
  });
  it('Verify generateFlatAST doesn\'t throw an exception for invalid code', () => {
    const code = 'return a;';
    let result;
    const expectedResult = [];
    try {
      result = generateFlatAST(code, {alternateSourceTypeOnFailure: false});
    } catch (e) {
      result = e.message;
    }
    assert.deepStrictEqual(result, expectedResult);
  });
  it('Verify generateRootNode returns null for invalid code', () => {
    const result = generateRootNode('return a;', {alternateSourceTypeOnFailure: false});
    assert.equal(result, null);
  });
  it('Verify package.json publishes a declaration entrypoint', async () => {
    const pkg = await import(path.resolve(`${__dirname}/../package.json`), {with: {type: 'json'}});
    assert.equal(pkg.default.types, 'src/types.d.ts');
  });
});
