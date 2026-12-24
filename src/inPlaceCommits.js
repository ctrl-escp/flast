import {VisitorKeys} from 'espree';
import {
  assignNodeLineage,
  defineNodeAncestry,
  extractNodesFromRoot,
  generateCode,
  generateFlatAST,
  generateRootNode,
  linkIdentifierRelations,
} from './flast.js';
import {attachMarkLog} from './markEpochs.js';

/** @import {ASTNode, GenerateFlatASTOptions} from './types.d.ts' */

const scopeCreatingTypes = new Set([
  'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression',
  'ClassDeclaration', 'ClassExpression', 'BlockStatement', 'StaticBlock',
  'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement',
  'DoWhileStatement', 'SwitchStatement', 'SwitchCase', 'CatchClause',
  'VariableDeclaration', 'VariableDeclarator', 'ArrayPattern', 'ObjectPattern',
  'AssignmentPattern', 'RestElement', 'LabeledStatement', 'WithStatement',
  'Program', 'ImportSpecifier', 'ImportDefaultSpecifier', 'ImportNamespaceSpecifier',
  'ExportSpecifier', 'ExportNamedDeclaration', 'ExportDefaultDeclaration',
  'ExportAllDeclaration', 'ImportDeclaration', 'MetaProperty',
]);

const statementListParents = new Set(['Program', 'BlockStatement', 'StaticBlock']);

const replacementSkipKeys = new Set([
  'parentNode', 'childNodes', 'scope', 'declNode', 'references', 'typeMap', 'allScopes',
  'ancestry', 'lineage', 'tokens', 'comments', 'leadingComments', 'trailingComments',
  'innerComments',
]);

/**
 * Report whether a node or replacement contains attached comments.
 *
 * @param {ASTNode|object} node Candidate node.
 * @return {boolean} Whether comments are attached.
 */
function hasAttachedComments(node) {
  return Boolean(node?.leadingComments?.length || node?.trailingComments?.length || node?.innerComments?.length);
}

/**
 * Walk a node or replacement without following circular metadata.
 *
 * @param {object} node Candidate value.
 * @param {ASTNode[]} ast Current flat AST.
 * @param {(node: ASTNode, live: boolean) => boolean|void} visit Visitor; return false to stop.
 * @param {Set<object>} [seen] Cycle guard.
 * @return {boolean} False when a visitor requested a stop.
 */
function walkValue(node, ast, visit, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return true;
  if (typeof node.type !== 'string') {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (!walkValue(node[i], ast, visit, seen)) return false;
      }
    }
    return true;
  }
  seen.add(node);
  const live = Number.isInteger(node.nodeId) && ast[node.nodeId] === node;
  if (visit(node, live) === false) return false;
  if (live) {
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      if (!walkValue(children[i], ast, visit, seen)) return false;
    }
    return true;
  }
  const keys = VisitorKeys[node.type] || Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!VisitorKeys[node.type] && replacementSkipKeys.has(key)) continue;
    if (!walkValue(node[key], ast, visit, seen)) return false;
  }
  return true;
}

/**
 * Report whether a subtree contains a scope or binding creating type.
 *
 * @param {ASTNode|object} node Subtree root.
 * @param {ASTNode[]} ast Current flat AST.
 * @return {boolean} Whether a forbidden type or comment is present.
 */
function containsForbiddenShape(node, ast) {
  let forbidden = false;
  walkValue(node, ast, current => {
    if (scopeCreatingTypes.has(current.type) || hasAttachedComments(current)) {
      forbidden = true;
      return false;
    }
    return true;
  });
  return forbidden;
}

/**
 * Report whether a literal or chain shape prints non-idempotently.
 *
 * @param {ASTNode|object} node Candidate node.
 * @return {boolean} Whether the node is unsafe for in-place printing.
 */
function isNonIdempotentNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Literal') {
    if (node.value === undefined && node.regex === undefined && node.bigint === undefined) return true;
    if (typeof node.value === 'number' && (node.value < 0 || Number.isNaN(node.value) || !Number.isFinite(node.value))) {
      return true;
    }
    if (typeof node.value === 'bigint' && node.value < 0n) return true;
    if (node.raw === 'NaN' || node.raw === 'Infinity' || node.raw === 'undefined') return true;
  }
  if (node.type === 'ChainExpression') {
    let optional = false;
    walkValue(node, [], current => {
      if (current.optional) optional = true;
    });
    if (!optional) return true;
  }
  return false;
}

/**
 * Report whether a subtree contains a non-idempotent print shape.
 *
 * @param {ASTNode|object} node Subtree root.
 * @param {ASTNode[]} ast Current flat AST.
 * @return {boolean} Whether any descendant is unsafe.
 */
function containsNonIdempotentShape(node, ast) {
  let found = false;
  walkValue(node, ast, current => {
    if (isNonIdempotentNode(current)) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

/**
 * Report whether a statement ends with an unbraced if that has no else.
 *
 * @param {ASTNode|object|null|undefined} node Statement to inspect.
 * @return {boolean} Whether a dangling-else hazard is present.
 */
export function endsWithOpenIf(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'IfStatement') {
    if (!node.alternate) return true;
    return endsWithOpenIf(node.alternate);
  }
  if (node.type === 'LabeledStatement' || node.type === 'WithStatement' ||
    node.type === 'WhileStatement' || node.type === 'DoWhileStatement' ||
    node.type === 'ForStatement' || node.type === 'ForInStatement' ||
    node.type === 'ForOfStatement') {
    return endsWithOpenIf(node.body);
  }
  if (node.type === 'BlockStatement' || node.type === 'StaticBlock') {
    const body = node.body || [];
    return body.length ? endsWithOpenIf(body[body.length - 1]) : false;
  }
  return false;
}

/**
 * Report whether an if/else chain can rebind an else after printing.
 *
 * @param {ASTNode} root Program root.
 * @return {boolean} Whether a dangling-else hazard exists.
 */
export function hasDanglingElseHazard(root) {
  let hazard = false;
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'IfStatement' && node.alternate && endsWithOpenIf(node.consequent)) {
      hazard = true;
      break;
    }
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) stack.push(children[i]);
  }
  return hazard;
}

/**
 * Return the zero-based line index of a source offset.
 *
 * @param {string} script Source text.
 * @param {number} offset Character offset.
 * @return {number} Line index.
 */
function lineAt(script, offset) {
  let line = 0;
  const limit = Math.min(offset, script.length);
  for (let i = 0; i < limit; i++) {
    if (script.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Report whether the program has a same-line trailing comment.
 *
 * @param {ASTNode[]} ast Flat AST.
 * @param {string} script Current script.
 * @return {boolean} Whether any trailing comment shares a line with its node.
 */
function hasSameLineTrailingComments(ast, script) {
  for (let i = 0; i < ast.length; i++) {
    const node = ast[i];
    const comments = node.trailingComments;
    if (!comments?.length) continue;
    const nodeLine = node.loc?.end.line ?? (lineAt(script, node.end ?? 0) + 1);
    for (let j = 0; j < comments.length; j++) {
      const commentLine = comments[j].loc?.start.line ?? (lineAt(script, comments[j].start ?? 0) + 1);
      if (commentLine === nodeLine) return true;
    }
  }
  return false;
}

/**
 * Resolve a fresh identifier against a starting scope chain.
 *
 * @param {string} name Identifier name.
 * @param {object|undefined} scope Starting lexical scope.
 * @return {string} Binding key.
 */
function freshBindingKey(name, scope) {
  let current = scope;
  while (current) {
    const variables = current.variables || [];
    for (let i = 0; i < variables.length; i++) {
      if (variables[i].name === name) return `${current.scopeId}:${name}`;
    }
    current = current.upper;
  }
  return `global:${name}`;
}

/**
 * Resolve a live identifier to a stable binding key.
 *
 * @param {ASTNode} node Live identifier.
 * @return {string|null} Binding key, or null when the node is not a reference.
 */
function liveBindingKey(node) {
  if (!node.parentNode) return null;
  if (!node.parentNode.computed && (node.parentKey === 'property' || node.parentKey === 'key')) return null;
  if (node.references) return null;
  if (node.declNode) {
    const scopeId = node.declNode.scope?.scopeId ?? node.declNode.scopeId ?? 0;
    return `${scopeId}:${node.name}`;
  }
  return `global:${node.name}`;
}

/**
 * Count identifier references by resolved binding.
 *
 * @param {ASTNode|object} node Subtree root.
 * @param {ASTNode[]} ast Current flat AST.
 * @param {object|undefined} fallbackScope Scope used for fresh identifiers.
 * @return {Map<string, number>} Reference counts keyed by binding.
 */
function collectReferenceCounts(node, ast, fallbackScope) {
  const counts = new Map();
  const seen = new Set();

  /**
   * @param {object} current Current value.
   * @param {object|null} parent Parent node when known.
   * @param {string} parentKey Key on the parent.
   * @return {void}
   */
  function visit(current, parent, parentKey) {
    if (!current || typeof current !== 'object' || seen.has(current)) return;
    if (typeof current.type !== 'string') {
      if (Array.isArray(current)) {
        for (let i = 0; i < current.length; i++) visit(current[i], parent, parentKey);
      }
      return;
    }
    seen.add(current);
    const live = Number.isInteger(current.nodeId) && ast[current.nodeId] === current;
    if (current.type === 'Identifier') {
      const computed = parent?.computed;
      const skipName = parent && !computed && (parentKey === 'property' || parentKey === 'key');
      if (!skipName) {
        const key = live ? liveBindingKey(current) : freshBindingKey(current.name, fallbackScope);
        if (key) counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    if (live) {
      const children = current.childNodes || [];
      for (let i = 0; i < children.length; i++) {
        visit(children[i], current, children[i].parentKey);
      }
      return;
    }
    const keys = VisitorKeys[current.type] || Object.keys(current);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!VisitorKeys[current.type] && replacementSkipKeys.has(key)) continue;
      visit(current[key], current, key);
    }
  }

  visit(node, node.parentNode || null, node.parentKey || '');
  return counts;
}

/**
 * Report whether a replacement introduces identifier references.
 *
 * @param {ASTNode} target Target node.
 * @param {object} replacement Replacement tree.
 * @param {ASTNode[]} ast Current flat AST.
 * @return {boolean} Whether any binding count increases.
 */
function introducesReferences(target, replacement, ast) {
  const before = collectReferenceCounts(target, ast, target.scope);
  const after = collectReferenceCounts(replacement, ast, target.scope);
  for (const [key, count] of after) {
    if ((before.get(key) || 0) < count) return true;
  }
  return false;
}

/**
 * Report whether reused live nodes stay inside the target subtree and are unmarked.
 *
 * @param {ASTNode} target Target node.
 * @param {object} replacement Replacement tree.
 * @param {ASTNode[]} ast Current flat AST.
 * @return {boolean} Whether reuse is legal.
 */
function reusedNodesAreLocal(target, replacement, ast) {
  let legal = true;
  walkValue(replacement, ast, (node, live) => {
    if (!live) return true;
    if (node.isMarked) {
      legal = false;
      return false;
    }
    if (node !== target && !(node.nodeId > target.nodeId && node.nodeId <= target.lastDescendantId)) {
      legal = false;
      return false;
    }
    return true;
  });
  return legal;
}

/**
 * Find the outermost statement-list entry that owns a target.
 *
 * @param {ASTNode} target Marked node.
 * @return {{entry: ASTNode, listParent: ASTNode, kind: 'statement'|'case'}|null} Enclosing entry.
 */
function findStatementEntry(target) {
  let current = target;
  let entry = null;
  let listParent = null;
  let kind = 'statement';
  while (current) {
    const parent = current.parentNode;
    if (!parent) break;
    if (parent.type === 'SwitchStatement' && current.parentKey === 'cases') {
      entry = current;
      listParent = parent;
      kind = 'case';
    } else if (statementListParents.has(parent.type) && current.parentKey === 'body') {
      entry = current;
      listParent = parent;
      kind = 'statement';
    }
    current = parent;
  }
  if (!entry || !listParent) return null;
  return {entry, listParent, kind};
}

/**
 * Report whether a statement region is 2-space aligned and comment-free.
 *
 * @param {ASTNode} entry Statement-list entry.
 * @param {string} script Current script.
 * @return {boolean} Whether the region is eligible.
 */
function isCleanStatementRegion(entry, script, ast) {
  const start = entry.start ?? 0;
  const end = entry.end ?? start;
  const column = entry.loc?.start.column ?? columnAt(script, start);
  if (column % 2 !== 0 && column !== 0) return false;
  const comments = ast?.[0]?.comments || [];
  for (let i = 0; i < comments.length; i++) {
    const comment = comments[i];
    const commentStart = comment.start ?? comment.range?.[0] ?? 0;
    const commentEnd = comment.end ?? comment.range?.[1] ?? commentStart;
    if (commentStart < end && commentEnd > start) return false;
  }
  let nestedComment = false;
  walkValue(entry, ast, current => {
    if (hasAttachedComments(current)) {
      nestedComment = true;
      return false;
    }
    return true;
  });
  if (nestedComment) return false;
  const lineStart = script.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const lineEndIndex = script.indexOf('\n', end);
  const lineEnd = lineEndIndex === -1 ? script.length : lineEndIndex;
  const around = script.slice(lineStart, lineEnd);
  if (around.includes('//') || around.includes('/*') || around.includes('<!--') || around.includes('-->')) {
    return false;
  }
  return true;
}

/**
 * Return the zero-based column of a source offset.
 *
 * @param {string} script Source text.
 * @param {number} offset Character offset.
 * @return {number} Column index.
 */
function columnAt(script, offset) {
  let column = 0;
  for (let i = offset - 1; i >= 0; i--) {
    if (script.charCodeAt(i) === 10) break;
    column++;
  }
  return column;
}

/**
 * Report whether a subtree uses syntax the isolated wrapper cannot parse.
 *
 * @param {ASTNode|object} node Subtree root.
 * @param {ASTNode[]} ast Current flat AST.
 * @return {boolean} Whether wrapping must be declined.
 */
function wrapperMustDecline(node, ast) {
  let decline = false;
  walkValue(node, ast, current => {
    if (current.type === 'AwaitExpression' || current.type === 'YieldExpression' ||
      current.type === 'Super' ||
      (current.type === 'MetaProperty' && current.meta?.name === 'new' && current.property?.name === 'target')) {
      decline = true;
      return false;
    }
    return true;
  });
  return decline;
}

/**
 * Clone a statement while applying queued replacements.
 *
 * @param {ASTNode} node Live node.
 * @param {Map<ASTNode, object>} subst Replacement map.
 * @param {ASTNode[]} ast Current flat AST.
 * @return {object} Substituted clone.
 */
function substituteNode(node, subst, ast) {
  if (subst.has(node)) {
    const replacement = subst.get(node);
    if (replacement && typeof replacement === 'object' && !replacement.scope) {
      replacement.scope = node.scope;
      replacement.scopeId = node.scopeId;
    }
    return replacement;
  }
  const clone = {};
  const childKeys = new Set(VisitorKeys[node.type] || []);
  for (const key of Object.keys(node)) {
    if (replacementSkipKeys.has(key) || key === 'childNodes') continue;
    const value = node[key];
    if (childKeys.has(key)) {
      if (Array.isArray(value)) {
        clone[key] = value.map(child => child && typeof child.type === 'string' ? substituteNode(child, subst, ast) : child);
      } else if (value && typeof value.type === 'string') {
        clone[key] = substituteNode(value, subst, ast);
      } else {
        clone[key] = value;
      }
    } else if (!value || typeof value !== 'object' || key === 'regex' || key === 'loc' || key === 'range') {
      clone[key] = value;
    }
  }
  clone.type = node.type;
  clone.scope = node.scope;
  clone.scopeId = node.scopeId;
  clone.nodeId = node.nodeId;
  return clone;
}

/**
 * Pair two structurally equivalent trees.
 *
 * @param {object} expected Expected substituted node.
 * @param {ASTNode} actual Parsed node.
 * @param {Array<[object, ASTNode]>} pairs Collected pairs.
 * @return {boolean} Whether pairing succeeded.
 */
function pairTrees(expected, actual, pairs) {
  if (!expected || !actual || expected.type !== actual.type) return false;
  pairs.push([expected, actual]);
  const keys = VisitorKeys[expected.type] || [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const left = expected[key];
    const right = actual[key];
    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
      for (let j = 0; j < left.length; j++) {
        if (!left[j] && !right[j]) continue;
        if (!pairTrees(left[j], right[j], pairs)) return false;
      }
    } else if (left && typeof left.type === 'string') {
      if (!pairTrees(left, right, pairs)) return false;
    }
  }
  return true;
}

/**
 * Print a statement or case at its original indent.
 *
 * @param {ASTNode|object} entry Entry node.
 * @param {number} column Starting column.
 * @return {string} Generated source.
 */
function printEntry(entry, column) {
  const generated = generateCode(entry);
  if (!column) return generated;
  const pad = ' '.repeat(column);
  return generated.split('\n').map((line, index) => index === 0 ? line : (line ? pad + line : line)).join('\n');
}

/**
 * Parse a regenerated entry inside a wrapper function.
 *
 * @param {string} printed Printed entry source.
 * @param {'statement'|'case'} kind Entry kind.
 * @param {GenerateFlatASTOptions} options Arborist options.
 * @return {ASTNode|null} Parsed entry, or null on failure.
 */
function parseWrappedEntry(printed, kind, options) {
  const wrapped = kind === 'case' ?
    `function _(){switch(0){${printed}}}` :
    `function _(){${printed}}`;
  const retainTokens = options.retainTokens !== false;
  const root = generateRootNode(wrapped, {
    ...options,
    detailed: false,
    includeSrc: false,
    retainTokens,
  });
  if (!root) return null;
  const ast = extractNodesFromRoot(root, {...options, detailed: false, includeSrc: false, retainTokens});
  const fn = ast[0].body[0];
  const entry = kind === 'case' ? fn.body.body[0].cases[0] || null : fn.body.body[0] || null;
  if (!entry) return null;
  entry._wrappedTokens = retainTokens ? (root.tokens || []) : null;
  return entry;
}

/**
 * Rebuild the flat array, ids, typeMap, ancestry, and lineage from a root.
 *
 * @param {ASTNode} root Program root.
 * @param {GenerateFlatASTOptions} options Arborist options.
 * @return {ASTNode[]} Reindexed flat AST.
 */
function reindexTree(root, options) {
  const detailed = options.detailed !== false;
  const ast = [];
  const typeMap = {typeList: []};
  const stack = [root];
  const seen = new Set();
  root.parentNode = null;
  root.parentKey = '';
  while (stack.length) {
    const node = stack.pop();
    if (seen.has(node)) continue;
    seen.add(node);
    refreshChildNodes(node);
    node.nodeId = ast.length;
    ast.push(node);
    if (!typeMap[node.type]) {
      typeMap[node.type] = [];
      typeMap.typeList.push(node.type);
    }
    typeMap[node.type].push(node);
    if (detailed) {
      defineNodeAncestry(node);
      if (node.scope) assignNodeLineage(node);
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) {
      const child = node.childNodes[i];
      child.parentNode = node;
      if (!child.parentKey) child.parentKey = child.parentKey || '';
      stack.push(child);
    }
  }
  for (let i = ast.length - 1; i >= 0; i--) {
    const node = ast[i];
    let last = node.nodeId;
    for (let j = 0; j < node.childNodes.length; j++) {
      if (node.childNodes[j].lastDescendantId > last) last = node.childNodes[j].lastDescendantId;
    }
    node.lastDescendantId = last;
  }
  ast[0].typeMap = new Proxy(typeMap, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      return [];
    },
  });
  ast[0].allScopes = root.allScopes;
  attachMarkLog(ast[0]);
  return ast;
}

/**
 * Refresh childNodes after a structural splice.
 *
 * @param {ASTNode} node Node to refresh.
 * @return {void}
 */
function refreshChildNodes(node) {
  const children = [];
  const keys = VisitorKeys[node.type] || [];
  for (let i = 0; i < keys.length; i++) {
    const value = node[keys[i]];
    if (Array.isArray(value)) {
      for (let j = 0; j < value.length; j++) {
        if (value[j] && typeof value[j].type === 'string') children.push(value[j]);
      }
    } else if (value && typeof value.type === 'string') {
      children.push(value);
    }
  }
  children.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  node.childNodes = children;
}

/**
 * Shift source offsets after a statement splice.
 *
 * Nodes that start after the replaced region move by `delta`. Ancestors that
 * cover the replaced region keep their start and grow or shrink at the end.
 *
 * @param {ASTNode[]} nodes Nodes to consider.
 * @param {number} spliceStart Replaced region start.
 * @param {number} spliceEnd Replaced region end.
 * @param {number} delta Length delta.
 * @return {void}
 */
function shiftOffsets(nodes, spliceStart, spliceEnd, delta) {
  if (!delta) return;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const start = node.start ?? 0;
    const end = node.end ?? start;
    if (start >= spliceEnd) {
      node.start += delta;
      node.end += delta;
      if (node.range) node.range = [node.range[0] + delta, node.range[1] + delta];
    } else if (start <= spliceStart && end >= spliceEnd) {
      node.end += delta;
      if (node.range) node.range = [node.range[0], node.range[1] + delta];
    }
  }
}

/**
 * Collect every scope reachable from the public scope map.
 *
 * Module and function-name scopes can sit outside `allScopes` while still
 * owning `scope.block` pointers into the tree.
 *
 * @param {object} allScopes Scope map.
 * @return {object[]} Reachable scopes.
 */
function collectReachableScopes(allScopes) {
  const scopes = [];
  const seen = new Set();
  const pending = Object.values(allScopes || {});
  while (pending.length) {
    const scope = pending.pop();
    if (!scope || seen.has(scope)) continue;
    seen.add(scope);
    scopes.push(scope);
    if (scope.upper) pending.push(scope.upper);
    if (scope.variableScope) pending.push(scope.variableScope);
    const children = scope.childScopes || [];
    for (let i = 0; i < children.length; i++) pending.push(children[i]);
  }
  return scopes;
}

/**
 * Remap one identifier through the old-to-new node map.
 *
 * @param {ASTNode|undefined} node Candidate identifier.
 * @param {Map<ASTNode, ASTNode>} remap Node replacements.
 * @return {ASTNode|undefined} Remapped node.
 */
function remapNode(node, remap) {
  return node && remap.has(node) ? remap.get(node) : node;
}

/**
 * Remap an identifier only when the replacement is still an identifier.
 *
 * @param {ASTNode|undefined} node Candidate identifier.
 * @param {Map<ASTNode, ASTNode>} remap Node replacements.
 * @return {ASTNode|undefined} Remapped identifier.
 */
function remapIdentifier(node, remap) {
  const next = remapNode(node, remap);
  return next?.type === 'Identifier' ? next : node;
}

/**
 * Report whether a node is still present in the flat AST.
 *
 * @param {ASTNode[]} ast Flat AST.
 * @param {ASTNode|undefined} node Candidate node.
 * @return {boolean} Whether the node is live.
 */
function isLiveNode(ast, node) {
  return Boolean(node && Number.isInteger(node.nodeId) && ast[node.nodeId] === node);
}

/**
 * Shift a comment record by a splice delta.
 *
 * @param {object} comment Comment to shift.
 * @param {number} delta Length delta.
 * @return {void}
 */
function shiftComment(comment, delta) {
  if (comment.start !== undefined) comment.start += delta;
  if (comment.end !== undefined) comment.end += delta;
  if (comment.range) comment.range = [comment.range[0] + delta, comment.range[1] + delta];
  if (comment.extendedRange) {
    comment.extendedRange = [comment.extendedRange[0] + delta, comment.extendedRange[1] + delta];
  }
}

/**
 * Transfer scopes onto newly parsed nodes and rebuild the old-to-new map.
 *
 * @param {Array<[ASTNode, ASTNode]>} pairs Old/new node pairs.
 * @return {Map<ASTNode, ASTNode>} Node remap.
 */
function transferScopes(pairs) {
  const remap = new Map();
  for (let i = 0; i < pairs.length; i++) {
    const [oldNode, newNode] = pairs[i];
    remap.set(oldNode, newNode);
    newNode.scope = oldNode.scope;
    newNode.scopeId = oldNode.scopeId;
  }
  return remap;
}

/**
 * Repoint scope blocks, declaration identifiers, and eslint-scope references.
 *
 * @param {object} allScopes Scope map.
 * @param {Map<ASTNode, ASTNode>} remap Node replacements.
 * @return {void}
 */
function repairScopeGraph(allScopes, remap) {
  const scopes = collectReachableScopes(allScopes);
  for (let i = 0; i < scopes.length; i++) {
    const scope = scopes[i];
    if (scope.block) scope.block = remapNode(scope.block, remap);
    const variables = scope.variables || [];
    for (let j = 0; j < variables.length; j++) {
      const variable = variables[j];
      if (variable.identifiers) {
        variable.identifiers = variable.identifiers.map(identifier => remapIdentifier(identifier, remap));
      }
      if (variable.references) {
        for (let k = 0; k < variable.references.length; k++) {
          const reference = variable.references[k];
          if (reference?.identifier) reference.identifier = remapIdentifier(reference.identifier, remap);
        }
      }
    }
    for (const listName of ['references', 'through']) {
      const list = scope[listName];
      if (!list) continue;
      for (let j = 0; j < list.length; j++) {
        if (list[j]?.identifier) list[j].identifier = remapIdentifier(list[j].identifier, remap);
      }
    }
  }
}

/**
 * Drop scope references whose identifiers left the tree.
 *
 * @param {object} allScopes Scope map.
 * @param {ASTNode[]} ast Reindexed flat AST.
 * @return {void}
 */
function dropStaleScopeReferences(allScopes, ast) {
  const scopes = collectReachableScopes(allScopes);
  for (let i = 0; i < scopes.length; i++) {
    const scope = scopes[i];
    if (scope.references) {
      scope.references = scope.references.filter(reference => isLiveNode(ast, reference.identifier));
    }
    if (scope.through) {
      scope.through = scope.through.filter(reference => isLiveNode(ast, reference.identifier));
    }
    const variables = scope.variables || [];
    for (let j = 0; j < variables.length; j++) {
      if (variables[j].identifiers) {
        variables[j].identifiers = variables[j].identifiers.filter(identifier => isLiveNode(ast, identifier));
      }
      if (variables[j].references) {
        variables[j].references = variables[j].references.filter(reference => isLiveNode(ast, reference.identifier));
      }
    }
  }
}

/**
 * Rebuild declaration and reference links on the spliced tree.
 *
 * @param {ASTNode[]} ast Reindexed flat AST.
 * @return {void}
 */
function relinkIdentifiers(ast) {
  const identifiers = ast[0].typeMap?.Identifier || [];
  for (let i = 0; i < identifiers.length; i++) {
    delete identifiers[i].declNode;
    identifiers[i].references = [];
  }
  linkIdentifierRelations(ast[0].typeMap, ast[0].allScopes);
}

/**
 * Create a new program root object so identity-keyed caches invalidate.
 *
 * @param {ASTNode} root Current root.
 * @return {ASTNode} New root object sharing child nodes.
 */
/**
 * Build a line-start index for converting offsets into locations.
 *
 * @param {string} script Source text.
 * @return {number[]} Offsets of each line start.
 */
function lineStarts(script) {
  const starts = [0];
  for (let i = 0; i < script.length; i++) {
    if (script.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/**
 * Convert a source offset into a 1-based line and 0-based column.
 *
 * @param {number[]} starts Line-start offsets.
 * @param {number} offset Character offset.
 * @return {{line: number, column: number}} Source position.
 */
function positionAt(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return {line: low + 1, column: offset - starts[low]};
}

/**
 * Recompute loc metadata from final source offsets.
 *
 * @param {string} script Final script.
 * @param {ASTNode[]} ast Reindexed flat AST.
 * @param {ASTNode} root Program root.
 * @return {void}
 */
function refreshLocations(script, ast, root) {
  const hasLoc = Boolean(root.loc) || ast.some(node => node.loc);
  if (!hasLoc) return;
  const starts = lineStarts(script);
  const assign = record => {
    if (!record || record.start === undefined || record.end === undefined) return;
    record.loc = {
      start: positionAt(starts, record.start),
      end: positionAt(starts, record.end),
    };
  };
  for (let i = 0; i < ast.length; i++) assign(ast[i]);
  const comments = root.comments || [];
  for (let i = 0; i < comments.length; i++) assign(comments[i]);
  const tokens = root.tokens || [];
  for (let i = 0; i < tokens.length; i++) assign(tokens[i]);
}

/**
 * Create a new program root object so identity-keyed caches invalidate.
 *
 * @param {ASTNode} root Current root.
 * @return {ASTNode} New root object sharing child nodes.
 */
function cloneRoot(root) {
  const next = {
    type: root.type,
    body: root.body,
    sourceType: root.sourceType,
    start: root.start,
    end: root.end,
    range: root.range ? [...root.range] : undefined,
    loc: root.loc,
    comments: root.comments,
    tokens: root.tokens ? root.tokens.slice() : root.tokens,
    src: root.src,
    allScopes: root.allScopes,
    scope: root.scope,
    scopeId: root.scopeId,
    parentNode: null,
    parentKey: '',
  };
  for (let i = 0; i < next.body.length; i++) next.body[i].parentNode = next;
  return next;
}

/**
 * Attempt an in-place commit. Returns null when the batch must fall back.
 *
 * @param {import('./arborist.js').Arborist} arborist Session with queued replacements.
 * @return {number|null} Applied count, or null to request a full rebuild.
 */
export function tryInPlaceCommit(arborist) {
  const ast = arborist.ast;
  const root = ast[0];
  const options = arborist.options || {};
  if (!options.inPlaceCommits) return null;
  if (!arborist._inPlaceStable) return null;
  if (!root || arborist.markedForDeletion.length || !arborist.replacements.length || root.isMarked) return null;
  if (options.detailed === false || !root.allScopes || !root.typeMap) return null;
  if (hasSameLineTrailingComments(ast, arborist.script)) return null;
  if (hasDanglingElseHazard(root)) return null;

  const subst = new Map();
  for (let i = 0; i < arborist.replacements.length; i++) {
    const [target, replacement] = arborist.replacements[i];
    if (!target || !replacement) return null;
    if (containsForbiddenShape(target, ast) || containsForbiddenShape(replacement, ast)) return null;
    if (containsNonIdempotentShape(target, ast) || containsNonIdempotentShape(replacement, ast)) return null;
    if (introducesReferences(target, replacement, ast)) return null;
    if (!reusedNodesAreLocal(target, replacement, ast)) return null;
    if (wrapperMustDecline(target, ast) || wrapperMustDecline(replacement, ast)) return null;
    subst.set(target, replacement);
  }

  const groups = new Map();
  for (const target of subst.keys()) {
    const found = findStatementEntry(target);
    if (!found) return null;
    if (!isCleanStatementRegion(found.entry, arborist.script, ast)) return null;
    groups.set(found.entry, found);
  }

  const prepared = [];
  for (const [entry, info] of groups) {
    const substituted = substituteNode(entry, subst, ast);
    if (wrapperMustDecline(substituted, ast)) return null;
    const column = entry.loc?.start.column || 0;
    const printed = printEntry(substituted, column);
    const parsed = parseWrappedEntry(printed, info.kind, options);
    if (!parsed) return null;
    const pairs = [];
    if (!pairTrees(substituted, parsed, pairs)) return null;
    prepared.push({entry, info, substituted, parsed, printed, pairs});
  }

  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const parent = item.info.listParent;
    const container = item.info.kind === 'case' ? parent.cases : parent.body;
    if (container.indexOf(item.entry) === -1) return null;
  }

  prepared.sort((a, b) => (b.entry.start ?? 0) - (a.entry.start ?? 0));

  let script = arborist.script;
  let tokens = root.tokens ? root.tokens.slice() : null;
  const scopePairs = [];
  const parsedNodes = [];
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const start = item.entry.start;
    const end = item.entry.end;
    const printed = item.printed;
    script = script.slice(0, start) + printed + script.slice(end);
    const delta = printed.length - (end - start);

    const parent = item.info.listParent;
    const container = item.info.kind === 'case' ? parent.cases : parent.body;
    const index = container.indexOf(item.entry);
    container[index] = item.parsed;
    refreshChildNodes(parent);
    item.parsed.parentNode = parent;
    item.parsed.parentKey = item.info.kind === 'case' ? 'cases' : 'body';

    const parsedAst = [];
    const stack = [item.parsed];
    while (stack.length) {
      const node = stack.pop();
      parsedAst.push(node);
      refreshChildNodes(node);
      for (let j = node.childNodes.length - 1; j >= 0; j--) stack.push(node.childNodes[j]);
    }
    // Parsed nodes are relative to the wrapper; shift them onto the program offsets.
    const parsedStart = item.parsed.start ?? 0;
    const parsedEnd = item.parsed.end ?? parsedStart;
    const offset = start - parsedStart;
    for (let j = 0; j < parsedAst.length; j++) {
      const node = parsedAst[j];
      node.start += offset;
      node.end += offset;
      if (node.range) node.range = [node.start, node.end];
      if (options.includeSrc !== false) node.src = script.slice(node.start, node.end);
    }

    for (let j = 0; j < item.pairs.length; j++) {
      const expected = item.pairs[j][0];
      const actual = item.pairs[j][1];
      if (expected.scope) {
        actual.scope = expected.scope;
        actual.scopeId = expected.scopeId;
      }
      const liveExpected = Number.isInteger(expected.nodeId) ? ast[expected.nodeId] : null;
      if (liveExpected && liveExpected.type === expected.type) scopePairs.push([liveExpected, actual]);
    }
    for (const [target, replacement] of subst) {
      if (!(target.nodeId >= item.entry.nodeId && target.nodeId <= item.entry.lastDescendantId)) continue;
      const paired = item.pairs.find(([expected]) => expected === replacement);
      if (paired) scopePairs.push([target, paired[1]]);
    }

    shiftOffsets(ast, start, end, delta);
    shiftOffsets(parsedNodes, start, end, delta);
    parsedNodes.push(...parsedAst);
    const comments = root.comments || [];
    for (let j = 0; j < comments.length; j++) {
      const comment = comments[j];
      if ((comment.start ?? comment.range?.[0] ?? 0) >= end) shiftComment(comment, delta);
    }
    if (tokens) {
      const nextTokens = [];
      for (let j = 0; j < tokens.length; j++) {
        const token = tokens[j];
        const tokenStart = token.start ?? token.range?.[0] ?? 0;
        const tokenEnd = token.end ?? token.range?.[1] ?? tokenStart;
        if (tokenEnd <= start) nextTokens.push(token);
        else if (tokenStart >= end) {
          token.start = tokenStart + delta;
          token.end = tokenEnd + delta;
          if (token.range) token.range = [token.start, token.end];
          nextTokens.push(token);
        }
      }
      const wrappedTokens = item.parsed._wrappedTokens || [];
      for (let j = 0; j < wrappedTokens.length; j++) {
        const token = wrappedTokens[j];
        const tokenStart = token.start ?? token.range?.[0] ?? 0;
        const tokenEnd = token.end ?? token.range?.[1] ?? tokenStart;
        if (tokenStart >= parsedStart && tokenEnd <= parsedEnd) {
          nextTokens.push({
            ...token,
            start: tokenStart + offset,
            end: tokenEnd + offset,
            range: [tokenStart + offset, tokenEnd + offset],
          });
        }
      }
      nextTokens.sort((a, b) => (a.start ?? a.range[0]) - (b.start ?? b.range[0]));
      tokens = nextTokens;
    }
    delete item.parsed._wrappedTokens;
  }

  const remap = transferScopes(scopePairs);
  const newRoot = cloneRoot(root);
  remap.set(root, newRoot);
  repairScopeGraph(root.allScopes, remap);
  newRoot.src = script;
  newRoot.end = script.length;
  if (newRoot.range) newRoot.range = [0, script.length];
  if (tokens) newRoot.tokens = tokens;
  const newAst = reindexTree(newRoot, options);
  refreshLocations(script, newAst, newRoot);
  dropStaleScopeReferences(newRoot.allScopes, newAst);
  relinkIdentifiers(newAst);

  // Refresh ancestor src slices after offsets and script text have settled.
  if (options.includeSrc !== false) {
    for (let i = 0; i < newAst.length; i++) {
      const node = newAst[i];
      node.src = script.slice(node.start, node.end);
    }
  }

  arborist.ast = newAst;
  arborist.script = script;
  arborist._inPlaceStable = isStableRebuild(newRoot, newAst);
  const applied = subst.size;
  arborist.replacements.length = 0;
  arborist.markedForDeletion.length = 0;
  arborist.inPlaceCommitCount = (arborist.inPlaceCommitCount || 0) + 1;
  return applied;
}

/**
 * Compare an in-place tree against a full rebuild of the same script.
 *
 * @param {import('./arborist.js').Arborist} arborist Session after an in-place commit.
 * @return {void}
 */
export function verifyAgainstRebuild(arborist) {
  if (arborist._forceInPlaceVerifyFailure) {
    throw new Error('inPlaceCommits verify: forced failure');
  }
  const rebuilt = generateFlatAST(arborist.script, arborist.options);
  if (rebuilt.length !== arborist.ast.length) {
    throw new Error(`inPlaceCommits verify: node count ${arborist.ast.length} !== ${rebuilt.length}`);
  }
  for (let i = 0; i < rebuilt.length; i++) {
    const actual = arborist.ast[i];
    const expected = rebuilt[i];
    if (actual.type !== expected.type || actual.parentKey !== expected.parentKey ||
      actual.start !== expected.start || actual.end !== expected.end ||
      actual.lastDescendantId !== expected.lastDescendantId) {
      throw new Error(`inPlaceCommits verify: node ${i} ${actual.type} !== ${expected.type}`);
    }
    if ((actual.range?.[0] ?? actual.start) !== (expected.range?.[0] ?? expected.start) ||
      (actual.range?.[1] ?? actual.end) !== (expected.range?.[1] ?? expected.end)) {
      throw new Error(`inPlaceCommits verify: range mismatch at node ${i}`);
    }
    if (expected.loc) {
      if (actual.loc?.start.line !== expected.loc.start.line ||
        actual.loc?.start.column !== expected.loc.start.column ||
        actual.loc?.end.line !== expected.loc.end.line ||
        actual.loc?.end.column !== expected.loc.end.column) {
        throw new Error(`inPlaceCommits verify: loc mismatch at node ${i}`);
      }
    }
    if ((actual.scope?.scopeId ?? null) !== (expected.scope?.scopeId ?? null)) {
      throw new Error(`inPlaceCommits verify: scope mismatch at node ${i}`);
    }
    if ((actual.declNode?.nodeId ?? null) !== (expected.declNode?.nodeId ?? null)) {
      throw new Error(`inPlaceCommits verify: declNode mismatch at node ${i}`);
    }
    const actualRefs = (actual.references || []).map(reference => reference.nodeId).join(',');
    const expectedRefs = (expected.references || []).map(reference => reference.nodeId).join(',');
    if (actualRefs !== expectedRefs) {
      throw new Error(`inPlaceCommits verify: references mismatch at node ${i}`);
    }
    if (arborist.ast[actual.nodeId] !== actual) {
      throw new Error(`inPlaceCommits verify: identity mismatch at node ${i}`);
    }
  }
  const actualTypes = arborist.ast[0].typeMap.typeList.join(',');
  const expectedTypes = rebuilt[0].typeMap.typeList.join(',');
  if (actualTypes !== expectedTypes) {
    throw new Error('inPlaceCommits verify: typeMap typeList mismatch');
  }
  for (let i = 0; i < rebuilt[0].typeMap.typeList.length; i++) {
    const type = rebuilt[0].typeMap.typeList[i];
    const actualIds = (arborist.ast[0].typeMap[type] || []).map(node => node.nodeId).join(',');
    const expectedIds = (rebuilt[0].typeMap[type] || []).map(node => node.nodeId).join(',');
    if (actualIds !== expectedIds) {
      throw new Error(`inPlaceCommits verify: typeMap mismatch for ${type}`);
    }
  }
  const actualComments = arborist.ast[0].comments || [];
  const expectedComments = rebuilt[0].comments || [];
  if (actualComments.length !== expectedComments.length) {
    throw new Error('inPlaceCommits verify: comment count mismatch');
  }
  for (let i = 0; i < expectedComments.length; i++) {
    if (actualComments[i].start !== expectedComments[i].start ||
      actualComments[i].end !== expectedComments[i].end) {
      throw new Error(`inPlaceCommits verify: comment offset mismatch at ${i}`);
    }
    if (expectedComments[i].loc && (
      actualComments[i].loc?.start.line !== expectedComments[i].loc.start.line ||
      actualComments[i].loc?.start.column !== expectedComments[i].loc.start.column)) {
      throw new Error(`inPlaceCommits verify: comment loc mismatch at ${i}`);
    }
  }
  const actualTokens = arborist.ast[0].tokens || [];
  const expectedTokens = rebuilt[0].tokens || [];
  if (Boolean(arborist.options?.retainTokens !== false) !== Boolean(rebuilt[0].tokens) &&
    actualTokens.length !== expectedTokens.length) {
    throw new Error('inPlaceCommits verify: token retention mismatch');
  }
  if (actualTokens.length !== expectedTokens.length) {
    throw new Error('inPlaceCommits verify: token count mismatch');
  }
  for (let i = 0; i < expectedTokens.length; i++) {
    if (actualTokens[i].type !== expectedTokens[i].type ||
      actualTokens[i].value !== expectedTokens[i].value ||
      (actualTokens[i].start ?? actualTokens[i].range?.[0]) !== (expectedTokens[i].start ?? expectedTokens[i].range?.[0]) ||
      (actualTokens[i].end ?? actualTokens[i].range?.[1]) !== (expectedTokens[i].end ?? expectedTokens[i].range?.[1])) {
      throw new Error(`inPlaceCommits verify: token mismatch at ${i}`);
    }
  }
  const actualScopes = collectReachableScopes(arborist.ast[0].allScopes);
  const expectedScopes = collectReachableScopes(rebuilt[0].allScopes);
  if (actualScopes.length !== expectedScopes.length) {
    throw new Error('inPlaceCommits verify: scope count mismatch');
  }
  /**
   * @param {object} scope Scope to key.
   * @return {string} Stable comparison key.
   */
  function scopeKey(scope) {
    return [
      scope.scopeId ?? '',
      scope.type,
      scope.block?.nodeId ?? '',
      scope.upper?.scopeId ?? '',
      scope.upper?.type ?? '',
    ].join(':');
  }
  const expectedById = new Map();
  for (let i = 0; i < expectedScopes.length; i++) {
    const key = scopeKey(expectedScopes[i]);
    if (expectedById.has(key)) {
      throw new Error(`inPlaceCommits verify: ambiguous expected scope key ${key}`);
    }
    expectedById.set(key, expectedScopes[i]);
  }
  for (let i = 0; i < actualScopes.length; i++) {
    const scope = actualScopes[i];
    if (!scope.block || arborist.ast[scope.block.nodeId] !== scope.block) {
      throw new Error(`inPlaceCommits verify: stale scope.block for ${scope.type}`);
    }
    const match = expectedById.get(scopeKey(scope));
    if (!match) {
      throw new Error(`inPlaceCommits verify: unmatched scope ${scope.type}`);
    }
    const throughIds = (scope.through || []).map(reference => reference.identifier?.nodeId).sort((a, b) => a - b).join(',');
    const referenceIds = (scope.references || []).map(reference => reference.identifier?.nodeId).sort((a, b) => a - b).join(',');
    const expectedThrough = (match.through || []).map(reference => reference.identifier?.nodeId).sort((a, b) => a - b).join(',');
    const expectedRefs = (match.references || []).map(reference => reference.identifier?.nodeId).sort((a, b) => a - b).join(',');
    if (throughIds !== expectedThrough || referenceIds !== expectedRefs) {
      throw new Error(`inPlaceCommits verify: scope reference mismatch for ${scope.type}`);
    }
    const actualVars = (scope.variables || []).map(variable =>
      `${variable.name}:${(variable.identifiers || []).map(identifier => identifier.nodeId).join('.')}`).sort().join(',');
    const expectedVars = (match.variables || []).map(variable =>
      `${variable.name}:${(variable.identifiers || []).map(identifier => identifier.nodeId).join('.')}`).sort().join(',');
    if (actualVars !== expectedVars) {
      throw new Error(`inPlaceCommits verify: scope variable mismatch for ${scope.type}`);
    }
    if ((scope.childScopes || []).length !== (match.childScopes || []).length) {
      throw new Error(`inPlaceCommits verify: child scope count mismatch for ${scope.type}`);
    }
    for (const reference of [...(scope.through || []), ...(scope.references || [])]) {
      if (!isLiveNode(arborist.ast, reference.identifier)) {
        throw new Error(`inPlaceCommits verify: stale scope identifier in ${scope.type}`);
      }
    }
  }
}

/**
 * Report whether a successful rebuild produced stable in-place input.
 *
 * @param {ASTNode} root Rebuilt program root.
 * @param {ASTNode[]} ast Rebuilt flat AST.
 * @return {boolean} Whether later in-place commits may run.
 */
export function isStableRebuild(root, ast) {
  if (!root || !ast?.length) return false;
  if (hasDanglingElseHazard(root)) return false;
  if (hasSameLineTrailingComments(ast, root.src || '')) return false;
  return true;
}
