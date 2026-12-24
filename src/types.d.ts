import type {Options as EspreeOptions} from 'espree';

/** Options forwarded directly to Espree by {@link parseCode}. */
export type ParseCodeOptions = EspreeOptions;

/**
 * Controls parsing, decoration, and retained metadata for {@link generateFlatAST}.
 *
 * @example
 * const ast = generateFlatAST(source, {
 *   detailed: false,
 *   includeSrc: false,
 *   retainTokens: false,
 * });
 */
export interface GenerateFlatASTOptions {
  /** Include scopes, ancestry, lineage, and declaration/reference links. @default true */
  detailed?: boolean;
  /** Store each node's generated source slice in `node.src`. @default true */
  includeSrc?: boolean;
  /** Retain the parser token array after comments are attached. @default true */
  retainTokens?: boolean;
  /** Replace eslint-scope internals with flAST's smaller documented graph. @default false */
  compactScopes?: boolean;
  /** Retry failed module input as a script, enabling valid sloppy-mode syntax. @default true */
  alternateSourceTypeOnFailure?: boolean;
  /** Espree options; these override flAST's parser defaults. */
  parseOpts?: ParseCodeOptions;
  /** Preview compact scopes and token-free ASTs for this operation. */
  nextMajorDefaults?: boolean;
  /**
   * Apply eligible replacement batches by splicing regenerated statement-list
   * entries instead of reparsing the whole program. `'verify'` rebuilds after
   * every in-place commit, asserts equality, and restores the pre-commit tree
   * if the comparison fails. @default false
   */
  inPlaceCommits?: boolean | 'verify';
}

/** Rebuild strategy used by {@link applyIteratively}. */
export type ApplyIterativelyMode = 'batch' | 'sequential' | 'guarded';

/** Bounded cache of proven no-op modifier runs and an optional final AST handoff. */
export interface RunRecord {
  versions: Map<string, Map<Function, Set<string>>>;
  stats: {
    skipped: number;
    recorded: number;
    reusedAsts: number;
  };
  order: string[];
  handoff: {
    arborist: Arborist;
    optionsKey: string;
  } | null;
}

/**
 * Controls iterative mutation passes.
 *
 * @example
 * applyIteratively(source, modifiers, {
 *   mode: 'batch',
 *   maxIterations: 20,
 *   arboristOptions: {compactScopes: true, retainTokens: false},
 * });
 */
export interface ApplyIterativelyOptions {
  /** Maximum complete modifier passes. @default 500 */
  maxIterations?: number;
  /**
   * Zero-based completed-iteration offset for logs and the remaining
   * `maxIterations` budget. The next major version replaces this with a
   * module-level counter; see `applyIteratively` docs.
   */
  currentIteration?: number;
  /** Rebuild once per modifier, once per pass, or in guarded epoch rounds. @default 'sequential' */
  mode?: ApplyIterativelyMode;
  /** Options used to construct the initial Arborist. */
  arboristOptions?: GenerateFlatASTOptions;
  /** Default mark cap for modifiers that omit `fn.maxMarkedNodes`. */
  maxMarkedNodes?: number;
  /** Test planned breaking defaults without changing current global defaults. */
  nextMajorDefaults?: boolean;
  /**
   * Optional cache used to skip proven no-ops and reuse the previous final AST.
   * Reads and writes require a clean queue, a non-throwing modifier, and an
   * unchanged script. The key includes `mode` and the effective `maxMarkedNodes`.
   */
  runRecord?: RunRecord;
  /** Receives guarded-mode round statistics after each pass. */
  onGuardedStats?: (stats: {rounds: number; deferred: number; commits: number; replays: number}) => void;
  /** Receives the first conflict that deferred a guarded modifier. */
  onGuardedConflict?: (conflict: {modifier: string; nodeId: number; reason: string}) => void;
}

/** Cloneable Arborist session: script, options, and queued marks as node IDs. */
export interface ArboristSnapshot {
  script: string;
  options?: GenerateFlatASTOptions;
  replacements?: Array<[number, object]>;
  markedForDeletion?: number[];
}

/**
 * An Arborist modifier. Optional `maxMarkedNodes` / `maxRunTimeMs` are
 * enforced by applyIteratively; the function body does not check them.
 */
export type ArboristModifier = ((arb: Arborist) => Arborist) & {
  maxMarkedNodes?: number;
  maxRunTimeMs?: number;
};

/** Escodegen options accepted by {@link generateCode}. */
export interface GenerateCodeOptions {
  format?: {
    indent?: {
      style?: string;
      adjustMultilineComment?: boolean;
    };
    quotes?: 'single' | 'double' | 'auto';
    escapeless?: boolean;
    compact?: boolean;
    [key: string]: unknown;
  };
  comment?: boolean;
  sourceMap?: string;
  sourceMapWithCode?: boolean;
  [key: string]: unknown;
}

/**
 * A scope normalized by flAST.
 *
 * With `compactScopes: true`, only the declared fields are guaranteed; raw
 * eslint-scope objects may expose additional implementation details.
 */
export interface ASTScope {
  /** AST node that introduces this scope. */
  block: ASTNode;
  /** Immediately nested scopes. */
  childScopes: ASTScope[];
  /** Numeric key used by `root.allScopes` and node lineage arrays. */
  scopeId: number;
  /** eslint-scope category such as `global`, `function`, or `block`. */
  type: string;
  /** Nearest enclosing scope, or null for the outermost scope. */
  upper?: ASTScope | null;
  /** Variables declared in this scope and their declaration identifiers. */
  variables?: Array<{
    name: string;
    identifiers: ASTNode[];
  }>;
  /** Identifier references and the variables they resolve to. */
  references?: Array<{
    identifier: ASTNode;
    resolved?: {
      identifiers?: ASTNode[];
    } | null;
  }>;
  /** Scope that owns `var` declarations for this scope. */
  variableScope?: ASTScope;
  [key: string]: unknown;
}

/**
 * Nodes grouped by ESTree type.
 *
 * Unknown type keys return an empty array at runtime.
 *
 * @example
 * root.typeMap.Identifier.forEach(identifier => console.log(identifier.name));
 * root.typeMap.NotARealType; // []
 */
export interface ASTTypeMap {
  /** Encountered node types in first-seen traversal order. */
  typeList: string[];
  [key: string]: ASTNode[] | string[];
}

/** Normalized scopes keyed by numeric scope ID. */
export type ASTAllScopes = Record<number, ASTScope>;
/** Variables keyed by identifier name within one scope. */
export type ScopeVariableMap = Record<string, unknown>;
/** Variable-name maps keyed by numeric scope ID. */
export type ScopeVariableMapByScopeId = Record<number, ScopeVariableMap>;

/** Zero-based ESTree source position. */
export interface ASTPosition {
  column: number;
  line: number;
}

/** ESTree source range expressed as start and end line/column positions. */
export interface ASTSourceLocation {
  end: ASTPosition;
  source?: string | null;
  start: ASTPosition;
}

/**
 * ESTree node decorated with flAST traversal and relationship metadata.
 *
 * The defining invariant is `flatAst[node.nodeId] === node`.
 */
export interface ASTNode {
  type: string;
  alternate?: ASTNode | null;
  /** Root-only map of normalized scopes keyed by scope ID. */
  allScopes?: ASTAllScopes;
  /**
   * Ancestor node IDs, ordered from the root to the direct parent.
   * Detailed nodes expose this as a non-enumerable getter that returns a fresh array.
   */
  ancestry?: number[];
  argument?: ASTNode | null;
  arguments?: ASTNode[];
  async?: boolean;
  attributes?: ASTNode[];
  await?: boolean;
  bigint?: string;
  block?: ASTNode;
  body?: ASTNode | ASTNode[] | null | boolean;
  callee?: ASTNode | null;
  cases?: ASTNode[];
  /** Direct AST children in source/traversal order. */
  childNodes?: ASTNode[];
  comments?: object[];
  computed?: boolean;
  consequent?: ASTNode | null;
  cooked?: string;
  declaration?: ASTNode | null;
  declarations?: ASTNode[];
  /** Declaration identifier resolved for this reference identifier. */
  declNode?: ASTNode;
  delegate?: boolean;
  discriminant?: ASTNode | null;
  directive?: string;
  elements?: Array<ASTNode | null>;
  end?: number;
  exported?: ASTNode | null;
  expression?: ASTNode | boolean | null;
  expressions?: ASTNode[];
  finalizer?: ASTNode | null;
  flags?: string;
  generator?: boolean;
  handler?: ASTNode | null;
  id?: ASTNode | null;
  imported?: ASTNode | null;
  init?: ASTNode | null;
  innerComments?: object[];
  isEmpty?: boolean;
  isMarked?: boolean;
  isMarkedForDeletion?: boolean;
  key?: ASTNode | null;
  kind?: string;
  label?: ASTNode | null;
  leadingComments?: object[];
  /** Enclosing scope IDs, ordered from outermost to innermost. */
  lineage?: number[];
  left?: ASTNode | null;
  local?: ASTNode | null;
  loc?: ASTSourceLocation | null;
  meta?: ASTNode | null;
  method?: boolean;
  name?: string;
  /** Index of this node in the flat AST array. */
  nodeId?: number;
  /** Largest `nodeId` in this node's subtree, equal to `nodeId` for leaves. */
  lastDescendantId?: number;
  object?: ASTNode | null;
  operator?: string;
  optional?: boolean;
  options?: ASTNode | null;
  parentKey?: string;
  /** Direct AST parent; absent only on the program root. */
  parentNode?: ASTNode | null;
  param?: ASTNode | null;
  params?: ASTNode[];
  pattern?: string;
  prefix?: boolean;
  property?: ASTNode | null;
  properties?: ASTNode[];
  quasi?: ASTNode | null;
  quasis?: ASTNode[];
  range?: number[];
  raw?: string;
  /** Reference identifiers resolved to this declaration identifier. */
  references?: ASTNode[];
  regex?: ASTNode;
  right?: ASTNode | null;
  /** Innermost normalized scope containing this node. */
  scope?: ASTScope;
  scopeId?: number;
  shorthand?: boolean;
  source?: ASTNode | null;
  sourceType?: string;
  specifiers?: ASTNode[];
  /** Source slice corresponding to this node when `includeSrc` is enabled. */
  src?: string;
  start?: number;
  static?: boolean;
  superClass?: ASTNode | null;
  tag?: ASTNode | null;
  tail?: boolean;
  test?: ASTNode | null;
  tokens?: object[];
  trailingComments?: object[];
  /** Root-only index of nodes grouped by ESTree type. */
  typeMap?: ASTTypeMap;
  update?: ASTNode | null;
  value?: ASTNode | string | number | boolean | bigint | RegExp | null;
  [key: string]: unknown;
}

/** Program root returned by parsing helpers. */
export interface ASTRootNode extends ASTNode {
  body: ASTNode[];
  end: number;
  sourceType: 'script' | 'module';
  start: number;
}

/**
 * Queues AST replacements and deletions, then regenerates and validates source
 * once per batch.
 *
 * @example
 * const arborist = new Arborist('const answer = 41;');
 * const literal = arborist.ast[0].typeMap!.Literal[0];
 * arborist.replaceNode(literal, {type: 'Literal', value: 42});
 * arborist.applyChanges();
 * arborist.script; // 'const answer = 42;'
 */
export class Arborist {
  /** Latest generated source. */
  script: string;
  /** Current flat AST, indexed by each node's `nodeId`. */
  ast: ASTNode[];
  /** Node IDs queued for deletion. */
  markedForDeletion: number[];
  /** Number of successful apply operations. */
  appliedCounter: number;
  /** Existing/replacement node pairs queued for the next apply. */
  replacements: Array<[ASTNode, ASTNode | object]>;
  /** Flat-AST options reused whenever the source is rebuilt. */
  options: GenerateFlatASTOptions;
  /** Shared logger instance. */
  logger: typeof logger;
  /** First mark-epoch conflict recorded on this session, if any. */
  markConflict: {nodeId: number; reason: string} | null;
  /** Number of successful in-place commits on this session. */
  inPlaceCommitCount: number;

  /** Construct from source or an existing flat AST. */
  constructor(scriptOrFlatAstArr: string | ASTNode[], options?: GenerateFlatASTOptions);
  /** Promote a deletion to the nearest parent that can be removed safely. @internal */
  _getCorrectTargetForDeletion(startNode: ASTNode): ASTNode;
  /** Return the number of queued replacements and deletions. */
  getNumberOfChanges(): number;
  /** Snapshot script, options, and queued marks as node IDs (no AST). */
  serialize(): ArboristSnapshot;
  /** Rebuild a session from {@link serialize} and re-mark stored node IDs. */
  static deserialize(snapshot: ArboristSnapshot): Arborist;
  /** Queue a replacement when provided, otherwise queue a deletion. */
  markNode(targetNode: ASTNode, replacementNode?: ASTNode | object): void;
  /** Queue a node replacement for the next {@link applyChanges} call. */
  replaceNode(targetNode: ASTNode, replacementNode: ASTNode | object): void;
  /** Queue a node deletion for the next {@link applyChanges} call. */
  deleteNode(targetNode: ASTNode): void;
  /** Merge one leading or trailing comment collection without duplicating its array. */
  static mergeComments(target: ASTNode | object, source: ASTNode, which: 'leadingComments' | 'trailingComments'): void;
  /** Apply queued changes, rebuild the AST, and return the successful change count. */
  applyChanges(): number;
  /** Replace compact scope metadata with one authoritative full-scope rebuild. */
  finalizeScopes(): this;
  /**
   * Return the append-only mark log for a root owned by an Arborist.
   * Bare `generateFlatAST` trees return `undefined`. Rolled-back entries stay
   * in the array with `isMarked === false`.
   */
  static getMarkLog(root: ASTNode): ASTNode[] | undefined;
  /** Start or advance a mark epoch and return a rollback checkpoint. */
  beginMarkEpoch(): {epoch: number; replacements: number; deletions: number};
  /** Discard marks queued since a checkpoint. */
  rollbackMarkEpoch(checkpoint: {epoch: number; replacements: number; deletions: number}): number;
  /** Drop epoch tracking while leaving queued marks intact. */
  endMarkEpochs(): void;
}

/** Thrown when a mark conflicts with an earlier mark epoch. */
export class MarkConflictError extends Error {
  nodeId: number;
  reason: string;
  constructor(nodeId: number, reason: string);
}

/**
 * Parse source directly with Espree-compatible options.
 *
 * Parse errors are thrown; use {@link generateRootNode} for null-on-failure
 * parsing and module-to-script fallback.
 */
export function parseCode(inputCode: string, opts?: ParseCodeOptions): ASTRootNode;

/**
 * Parse source into a preorder array where each node ID equals its array index.
 *
 * @example
 * const ast = generateFlatAST('const value = 1;');
 * ast[ast[2].nodeId!] === ast[2]; // true
 */
export function generateFlatAST(inputCode: string, opts?: GenerateFlatASTOptions): ASTNode[];

/**
 * Generate JavaScript from an ESTree node using Escodegen.
 *
 * @example
 * generateCode(generateRootNode('let value=1;')!); // 'let value = 1;'
 */
export function generateCode(rootNode: ASTNode, opts?: GenerateCodeOptions): string;

/** Parse source with flAST defaults, returning null when all configured attempts fail. */
export function generateRootNode(inputCode: string, opts?: GenerateFlatASTOptions): ASTRootNode | null;

/** Flatten an already parsed ESTree program and attach flAST metadata. */
export function extractNodesFromRoot(rootNode: ASTRootNode, opts?: GenerateFlatASTOptions): ASTNode[];

/** Attach bidirectional declaration/reference links to one identifier node. */
export function mapIdentifierRelations(node: ASTNode, scopeVarMaps: ScopeVariableMapByScopeId): void;

/** Report whether `node` is a proper descendant of `ancestor`. */
export function isDescendant(node: ASTNode | null | undefined, ancestor: ASTNode | null | undefined): boolean;

/** Collect typed descendants of `ancestor` using preorder subtree ranges. */
export function getDescendantsOfType(ancestor: ASTNode, type: string): ASTNode[];

/** Build a compact browser-safe version key for a script string. */
export function hashScript(script: string): string;

/**
 * Create a bounded run record for skipping proven no-op modifiers.
 * The record also holds an optional final-tree handoff for the next call.
 */
export function createRunRecord(): RunRecord;

/**
 * Drop a retained Arborist from a run record so a one-shot pipeline can
 * release the flat AST.
 */
export function releaseRunRecordAst(record: RunRecord | null | undefined): void;

/**
 * Run Arborist modifiers until a complete pass stops changing the source.
 *
 * `currentIteration` seeds the shared log/budget counter. The next major
 * version drops the numeric third argument and `currentIteration` in favor of
 * a module-level total, `{resetIterationsCounter: true}`, and
 * `applyIteratively.resetIterationsCounter()`.
 *
 * Optional `fn.maxMarkedNodes` (or `{maxMarkedNodes}`) stops a modifier at the
 * cap and keeps the same Arborist so queued marks still apply. Use
 * {@link applyIterativelyAsync} for `fn.maxRunTimeMs`.
 *
 * @example
 * applyIteratively(source, [removeDeadCode, simplifyExpressions], 20);
 */
export function applyIteratively(script: string, funcs: ArboristModifier[], maxIterations?: number): string;
export function applyIteratively(script: string, funcs: ArboristModifier[],
  options?: ApplyIterativelyOptions): string;

/**
 * Same as {@link applyIteratively}, but `fn.maxRunTimeMs` runs that invocation
 * in a Node worker. Marks are mirrored onto the original Arborist.
 *
 * @example
 * replaceLiterals.maxRunTimeMs = 1000;
 * const result = await applyIterativelyAsync(source, [replaceLiterals]);
 */
export function applyIterativelyAsync(script: string, funcs: ArboristModifier[],
  maxIterations?: number): Promise<string>;
export function applyIterativelyAsync(script: string, funcs: ArboristModifier[],
  options?: ApplyIterativelyOptions): Promise<string>;

/**
 * A queued edit that {@link applyChangesSafely} could not keep.
 *
 * `target` is the pre-apply node. After a rebuild those objects are no longer
 * in `arborist.ast`. `modifier` and `iteration` are set only by the iterative
 * safely wrappers (`iteration` is the one-based pass number).
 */
export interface RejectedChange {
  type: 'replace' | 'delete';
  nodeId: number;
  target: ASTNode;
  replacement?: ASTNode | object;
  error?: string;
  modifier?: string;
  iteration?: number;
}

/** Result of {@link applyChangesSafely}. */
export interface ApplyChangesSafelyResult {
  /** The same Arborist instance passed in, with valid edits applied. */
  arborist: Arborist;
  /** Count returned by the successful `applyChanges()` commit. */
  applied: number;
  /** Edits that failed isolation or were skipped by a root replacement. */
  rejected: RejectedChange[];
}

/** Result of {@link applyIterativelySafely} and {@link applyIterativelyAsyncSafely}. */
export interface ApplyIterativelySafelyResult {
  /** Source after every valid commit in the run. */
  script: string;
  /** Concatenated rejected edits from every safe commit. */
  rejected: RejectedChange[];
}

/**
 * Apply every queued edit that still produces valid source.
 *
 * Use this instead of {@link Arborist.applyChanges} when a modifier may queue
 * some invalid replacements or deletions and the valid ones should still be
 * kept. Isolation trials use `serialize` / `deserialize` against the original
 * script; the input instance is updated only for the final accepted commit.
 *
 * @example
 * const {arborist, applied, rejected} = applyChangesSafely(arb);
 */
export function applyChangesSafely(arborist: Arborist): ApplyChangesSafelyResult;

/**
 * Same loop as {@link applyIteratively}, but each sequential (or batch)
 * commit uses {@link applyChangesSafely}.
 *
 * @example
 * const {script, rejected} = applyIterativelySafely(source, [foldMath, rename]);
 */
export function applyIterativelySafely(script: string, funcs: ArboristModifier[],
  maxIterations?: number): ApplyIterativelySafelyResult;
export function applyIterativelySafely(script: string, funcs: ArboristModifier[],
  options?: ApplyIterativelyOptions): ApplyIterativelySafelyResult;

/**
 * Same loop as {@link applyIterativelyAsync}, committing with
 * {@link applyChangesSafely}. Worker timeouts still apply mirrored marks;
 * isolation runs on the main thread.
 *
 * @example
 * const {script, rejected} = await applyIterativelyAsyncSafely(source, [timed]);
 */
export function applyIterativelyAsyncSafely(script: string, funcs: ArboristModifier[],
  maxIterations?: number): Promise<ApplyIterativelySafelyResult>;
export function applyIterativelyAsyncSafely(script: string, funcs: ArboristModifier[],
  options?: ApplyIterativelyOptions): Promise<ApplyIterativelySafelyResult>;

/**
 * Shared opt-in logger. Output is disabled until a level is selected.
 *
 * @example
 * logger.setLogLevelError();
 * logger.setLogFunc((...args) => collected.push(args));
 */
export const logger: {
  currentLogLevel: number;
  debug: (...args: unknown[]) => void;
  log: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  logFunc: (...args: unknown[]) => void;
  logLevels: Record<string, number>;
  setLogLevel: (newLogLevel: number) => void;
  setLogLevelDebug: () => void;
  setLogLevelError: () => void;
  setLogLevelLog: () => void;
  setLogLevelNone: () => void;
  setLogFunc: (newLogFunc: (...args: unknown[]) => void) => void;
};
