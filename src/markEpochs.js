import {VisitorKeys} from 'espree';

/** @import {ASTNode} from './types.d.ts' */

export const MARK_LOG = Symbol('flastMarkLog');

const replacementSkipKeys = new Set([
  'parentNode', 'childNodes', 'scope', 'declNode', 'references', 'typeMap', 'allScopes',
  'ancestry', 'lineage', 'tokens', 'comments', 'leadingComments', 'trailingComments',
  'innerComments', 'range', 'loc', 'start', 'end', 'src', 'nodeId', 'parentKey',
  'isMarked', 'isMarkedForDeletion', 'lastDescendantId',
]);

/**
 * Attach a non-enumerable append-only mark log to an AST root.
 *
 * @param {ASTNode|undefined} root Program root owned by an Arborist.
 * @return {ASTNode[]|undefined} The root mark log.
 */
export function attachMarkLog(root) {
  if (!root) return undefined;
  if (!root[MARK_LOG]) {
    Object.defineProperty(root, MARK_LOG, {
      configurable: true,
      enumerable: false,
      writable: true,
      value: [],
    });
  }
  return root[MARK_LOG];
}

/**
 * Return the mark log for a root, or undefined when no Arborist owns it.
 *
 * @param {ASTNode|undefined} root Candidate program root.
 * @return {ASTNode[]|undefined} Append-only mark log.
 */
export function getMarkLog(root) {
  return root?.[MARK_LOG];
}

/**
 * Append a successfully marked node to the root log.
 *
 * @param {ASTNode[]|undefined} ast Current flat AST.
 * @param {ASTNode} node Marked node.
 * @return {void}
 */
export function recordMarkedNode(ast, node) {
  const log = ast?.[0]?.[MARK_LOG];
  if (log) log.push(node);
}

/**
 * Increment or decrement `_markedDescendants` on every ancestor.
 *
 * @param {ASTNode} node Marked node.
 * @param {number} delta `1` when marking, `-1` when rolling back.
 * @return {void}
 */
export function adjustMarkedDescendants(node, delta) {
  let current = node.parentNode;
  while (current) {
    current._markedDescendants = (current._markedDescendants || 0) + delta;
    if (current._markedDescendants <= 0) delete current._markedDescendants;
    current = current.parentNode;
  }
}

/**
 * Report whether a live node is a variable identifier reference.
 *
 * @param {ASTNode} node Candidate identifier.
 * @return {boolean} Whether the identifier refers to a binding.
 */
export function isVariableIdentifierReference(node) {
  if (!node || node.type !== 'Identifier' || !node.parentNode) return false;
  if (!node.parentNode.computed && (node.parentKey === 'property' || node.parentKey === 'key')) {
    return false;
  }
  return true;
}

/**
 * Resolve a live identifier to a stable binding key.
 *
 * @param {ASTNode} node Live identifier from the current AST.
 * @return {string|null} Binding key, or null when the node is not a reference.
 */
export function liveBindingKey(node) {
  if (!isVariableIdentifierReference(node)) return null;
  if (node.references) return null;
  if (node.declNode) {
    const scopeId = node.declNode.scope?.scopeId ?? node.declNode.scopeId ?? 0;
    return `${scopeId}:${node.name}`;
  }
  return `global:${node.name}`;
}

/**
 * Resolve a fresh identifier against a starting scope chain.
 *
 * @param {string} name Identifier name.
 * @param {object|undefined} scope Starting lexical scope.
 * @return {string} Binding key.
 */
export function freshBindingKey(name, scope) {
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
 * Walk a replacement or live subtree without following circular metadata.
 *
 * @param {object} node Candidate AST node.
 * @param {ASTNode[]} ast Current flat AST.
 * @param {(node: ASTNode, live: boolean) => void} visit Visitor.
 * @param {Set<object>} [seen] Cycle guard.
 * @return {void}
 */
export function walkAstValue(node, ast, visit, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  if (typeof node.type !== 'string') {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walkAstValue(node[i], ast, visit, seen);
    }
    return;
  }
  seen.add(node);
  const live = Number.isInteger(node.nodeId) && ast[node.nodeId] === node;
  visit(node, live);
  if (live) {
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) walkAstValue(children[i], ast, visit, seen);
    return;
  }
  const keys = VisitorKeys[node.type] || Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!VisitorKeys[node.type] && replacementSkipKeys.has(key)) continue;
    walkAstValue(node[key], ast, visit, seen);
  }
}

/**
 * Collect binding keys referenced by a live subtree.
 *
 * @param {ASTNode} root Live subtree root.
 * @param {ASTNode[]} ast Current flat AST.
 * @return {Set<string>} Binding keys.
 */
export function collectLiveBindings(root, ast) {
  const keys = new Set();
  walkAstValue(root, ast, (node, live) => {
    if (!live) return;
    const key = liveBindingKey(node);
    if (key) keys.add(key);
  });
  return keys;
}

/**
 * Collect replacement bindings with parent-aware identifier filtering.
 *
 * Fresh replacement trees often omit parent links, so this walk records parent
 * information while descending through VisitorKeys.
 *
 * @param {object} replacement Replacement root.
 * @param {ASTNode[]} ast Current flat AST.
 * @param {object|undefined} fallbackScope Scope used for fresh identifiers.
 * @return {Set<string>} Binding keys.
 */
export function collectReplacementBindingsDetailed(replacement, ast, fallbackScope) {
  const keys = new Set();
  const seen = new Set();

  /**
   * @param {object} node Current value.
   * @param {ASTNode|null} parent Parent node when known.
   * @param {string} parentKey Key on the parent.
   * @return {void}
   */
  function visit(node, parent, parentKey) {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    if (typeof node.type !== 'string') {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) visit(node[i], parent, parentKey);
      }
      return;
    }
    seen.add(node);
    const live = Number.isInteger(node.nodeId) && ast[node.nodeId] === node;
    if (node.type === 'Identifier') {
      const computed = parent?.computed;
      const skipName = parent && !computed && (parentKey === 'property' || parentKey === 'key');
      if (!skipName) {
        if (live) {
          const key = liveBindingKey(node);
          if (key) keys.add(key);
        } else {
          keys.add(freshBindingKey(node.name, fallbackScope));
        }
      }
    }
    if (live) {
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i++) {
        visit(children[i], node, children[i].parentKey);
      }
      return;
    }
    const visitorKeys = VisitorKeys[node.type];
    const childKeys = visitorKeys || Object.keys(node);
    for (let i = 0; i < childKeys.length; i++) {
      const key = childKeys[i];
      if (!visitorKeys && replacementSkipKeys.has(key)) continue;
      visit(node[key], node, key);
    }
  }

  visit(replacement, replacement.parentNode || null, replacement.parentKey || '');
  return keys;
}

/**
 * Walk a live subtree looking for an earlier-epoch mark.
 *
 * @param {ASTNode} node Subtree root.
 * @param {number} currentEpoch Active epoch.
 * @return {boolean} Whether a proper descendant was marked earlier.
 */
export function subtreeHasEarlierMark(node, currentEpoch) {
  const stack = [...(node.childNodes || [])];
  while (stack.length) {
    const current = stack.pop();
    if (current.isMarked && (current._markEpoch ?? 0) < currentEpoch) return true;
    if ((current._markedDescendants || 0) === 0 && !current.isMarked) continue;
    const children = current.childNodes || [];
    for (let i = 0; i < children.length; i++) stack.push(children[i]);
  }
  return false;
}

/**
 * Compute removed and introduced binding sets for one mark.
 *
 * @param {ASTNode} targetNode Mark target.
 * @param {object|undefined} replacementNode Replacement, if any.
 * @param {ASTNode[]} ast Current flat AST.
 * @return {{removed: Set<string>, introduced: Set<string>}} Net binding delta.
 */
export function computeBindingDelta(targetNode, replacementNode, ast) {
  const before = collectLiveBindings(targetNode, ast);
  const after = replacementNode ?
    collectReplacementBindingsDetailed(replacementNode, ast, targetNode.scope) :
    new Set();
  const removed = new Set();
  const introduced = new Set();
  for (const key of before) if (!after.has(key)) removed.add(key);
  for (const key of after) if (!before.has(key)) introduced.add(key);
  return {removed, introduced};
}

/**
 * Find the first binding conflict against earlier epoch deltas.
 *
 * @param {Set<string>} removed Bindings removed by the current mark.
 * @param {Set<string>} introduced Bindings introduced by the current mark.
 * @param {Array<Set<string>>} earlierRemoved Removed sets indexed by epoch.
 * @param {Array<Set<string>>} earlierIntroduced Introduced sets indexed by epoch.
 * @param {number} currentEpoch Active epoch.
 * @return {string|null} Conflicting binding key, if any.
 */
export function findBindingConflict(removed, introduced, earlierRemoved, earlierIntroduced, currentEpoch) {
  for (let epoch = 0; epoch < currentEpoch; epoch++) {
    const priorIntroduced = earlierIntroduced[epoch];
    const priorRemoved = earlierRemoved[epoch];
    if (priorIntroduced) {
      for (const key of removed) {
        if (priorIntroduced.has(key)) return key;
      }
    }
    if (priorRemoved) {
      for (const key of introduced) {
        if (priorRemoved.has(key)) return key;
      }
    }
  }
  return null;
}
