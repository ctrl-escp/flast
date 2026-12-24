import {Arborist, ModifierRunLimitError} from '../arborist.js';
import {applyChangesSafely} from './applyChangesSafely.js';
import {logger} from './logger.js';
import {shouldUseNextMajorDefaults} from './nextMajorDefaults.js';
import {
  hashScript,
  hasRecordedNoop,
  recordNoop,
  runRecordSettingsKey,
  serializeArboristOptions,
} from './runRecord.js';

/**
 * @typedef {object} ApplyIterativelyOptions
 * @property {number} [maxIterations=500] Maximum complete passes.
 * @property {number} [currentIteration] Zero-based completed-iteration offset for logs and the remaining maxIterations budget.
 * @property {number} [maxMarkedNodes] Default mark cap for modifiers that omit `fn.maxMarkedNodes`.
 * @property {'batch'|'sequential'|'guarded'} [mode='sequential'] Rebuild strategy.
 * @property {import('../types.d.ts').GenerateFlatASTOptions} [arboristOptions] Initial Arborist options.
 * @property {boolean} [nextMajorDefaults] Test the planned breaking defaults.
 *
 * In the next major version the third argument becomes options-only, a module-level
 * iteration counter replaces `currentIteration`, `{resetIterationsCounter: true}`
 * reprints a call from 0 without zeroing that counter, and
 * `applyIteratively.resetIterationsCounter()` resets the module counter.
 */

const defaultMaxIterations = 500;
const iterativeModes = new Set(['batch', 'sequential', 'guarded']);
const applyIterativelyWorkerUrl = new URL('./applyIterativelyWorker.js', import.meta.url);

/**
 * Error raised when batch semantics cannot preserve queued mutations.
 *
 * A dedicated error class lets the outer compatibility wrapper continue to
 * handle ordinary modifier failures while ensuring this unsafe case is fatal.
 */
class BatchCompatibilityError extends Error {
  /**
   * Create an actionable batch-mode compatibility error.
   *
   * @example
   * throw new BatchCompatibilityError('replaceArborist');
   *
   * @param {string} modifierName Modifier that returned a replacement Arborist.
   */
  constructor(modifierName) {
    super(`Modifier "${modifierName}" returned a different Arborist while changes were pending. ` +
      'Use mode: \'sequential\' when modifiers replace the Arborist or depend on earlier rebuilt output.');
    this.name = 'BatchCompatibilityError';
  }
}

/**
 * Require a positive safe integer for modifier run limits.
 *
 * @param {number} value Candidate limit.
 * @param {string} name Option or attribute name.
 * @return {number} The same value.
 */
function requirePositiveSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer.`);
  }
  return value;
}

/**
 * Normalize the backward-compatible numeric limit and the options overload.
 *
 * @example
 * normalizeApplyOptions(3); // {maxIterations: 3, mode: 'sequential', arboristOptions: {}}
 *
 * @example
 * normalizeApplyOptions({mode: 'batch', maxIterations: 10});
 *
 * @param {number|ApplyIterativelyOptions|undefined} value Third applyIteratively argument.
 * @return {Required<Pick<ApplyIterativelyOptions, 'maxIterations'|'mode'>> & {currentIteration: number, maxMarkedNodes: number|undefined, arboristOptions: object}} Normalized options.
 */
function normalizeApplyOptions(value) {
  const options = typeof value === 'number' || value === undefined ?
    {maxIterations: value ?? defaultMaxIterations} : value;
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('applyIteratively options must be a number or an options object.');
  }
  const maxIterations = options.maxIterations ?? defaultMaxIterations;
  const currentIteration = options.currentIteration || 0;
  const maxMarkedNodes = options.maxMarkedNodes === undefined ?
    undefined : requirePositiveSafeInteger(options.maxMarkedNodes, 'maxMarkedNodes');
  const useNextMajorDefaults = shouldUseNextMajorDefaults(options.nextMajorDefaults);
  const mode = options.mode ?? (useNextMajorDefaults ? 'batch' : 'sequential');
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 0) {
    throw new RangeError('maxIterations must be a non-negative safe integer.');
  }
  if (options.currentIteration !== undefined &&
    (!Number.isSafeInteger(options.currentIteration) || options.currentIteration < 0)) {
    throw new RangeError('currentIteration must be a non-negative safe integer.');
  }
  if (!iterativeModes.has(mode)) {
    throw new RangeError(`Unknown applyIteratively mode "${mode}". Expected "batch", "sequential", or "guarded".`);
  }
  if (options.runRecord !== undefined &&
    (!options.runRecord || typeof options.runRecord !== 'object' || !options.runRecord.versions)) {
    throw new TypeError('runRecord must be an object created by createRunRecord().');
  }
  if (options.arboristOptions !== undefined &&
    (!options.arboristOptions || typeof options.arboristOptions !== 'object' ||
      Array.isArray(options.arboristOptions))) {
    throw new TypeError('arboristOptions must be an object.');
  }
  const arboristDefaults = useNextMajorDefaults ? {compactScopes: true, retainTokens: false} :
    options.nextMajorDefaults === false ? {nextMajorDefaults: false} : null;
  return {
    maxIterations,
    currentIteration,
    maxMarkedNodes,
    mode,
    arboristOptions: {...arboristDefaults, ...options.arboristOptions},
    runRecord: options.runRecord,
    onGuardedStats: options.onGuardedStats,
    onGuardedConflict: options.onGuardedConflict,
  };
}

/**
 * Resolve the mark cap for one modifier, preferring the function attribute.
 *
 * @param {{maxMarkedNodes?: number}} modifier Modifier that may set a cap.
 * @param {number|undefined} defaultMaxMarkedNodes Options-level default.
 * @return {number|undefined} Cap to arm, if any.
 */
function resolveMaxMarkedNodes(modifier, defaultMaxMarkedNodes) {
  const value = modifier.maxMarkedNodes ?? defaultMaxMarkedNodes;
  return value === undefined ? undefined : requirePositiveSafeInteger(value, 'maxMarkedNodes');
}

/**
 * Resolve a per-modifier wall-clock budget.
 *
 * @param {{maxRunTimeMs?: number}} modifier Modifier that may set a timeout.
 * @return {number|undefined} Timeout in milliseconds, if any.
 */
function resolveMaxRunTimeMs(modifier) {
  return modifier.maxRunTimeMs === undefined ?
    undefined : requirePositiveSafeInteger(modifier.maxRunTimeMs, 'maxRunTimeMs');
}

/**
 * Report whether constructing a message for one logger level is worthwhile.
 *
 * @example
 * logger.setLogLevelNone();
 * isLogEnabled(logger.logLevels.DEBUG); // false
 *
 * @param {number} level Logger severity.
 * @return {boolean} Whether the shared logger would emit that severity.
 */
function isLogEnabled(level) {
  return level >= logger.currentLogLevel;
}

/**
 * Arm or clear the per-invocation mark cap on an Arborist.
 *
 * @param {Arborist} arborist Current mutation session.
 * @param {number|undefined} maxMarkedNodes Cap to arm, or undefined to clear.
 * @return {void}
 */
function setMarkLimit(arborist, maxMarkedNodes) {
  if (maxMarkedNodes === undefined) {
    delete arborist._maxMarkedNodes;
    delete arborist._markedNodesCount;
    return;
  }
  arborist._maxMarkedNodes = maxMarkedNodes;
  arborist._markedNodesCount = 0;
}

/**
 * Run one modifier while preserving ordinary-error compatibility.
 *
 * A modifier that throws may already have queued valid changes. The same
 * Arborist is therefore returned so later modifiers or the batch commit can
 * still apply that queue, matching the existing behavior. A mark-cap stop is
 * not logged as a failure.
 *
 * @example
 * runModifier(arborist, () => {
 *   arborist.replaceNode(target, replacement);
 *   throw new Error('optional cleanup failed');
 * }, 0); // Returns arborist with its replacement still queued.
 *
 * @param {Arborist} arborist Current mutation session.
 * @param {(arborist: Arborist) => Arborist} modifier Modifier to execute.
 * @param {number} iteration Zero-based iteration index.
 * @param {number|undefined} defaultMaxMarkedNodes Options-level mark cap.
 * @return {Arborist} Returned Arborist, or the current one after an ordinary error or mark-cap stop.
 */
function runModifier(arborist, modifier, iteration, defaultMaxMarkedNodes) {
  const debugEnabled = isLogEnabled(logger.logLevels.DEBUG);
  const errorEnabled = isLogEnabled(logger.logLevels.ERROR);
  const modifierName = modifier.name || '<anonymous>';
  const startTime = debugEnabled ? Date.now() : 0;
  const maxMarkedNodes = resolveMaxMarkedNodes(modifier, defaultMaxMarkedNodes);
  setMarkLimit(arborist, maxMarkedNodes);
  runModifier.threw = false;
  try {
    if (debugEnabled) logger.debug(`\t[!] Running ${modifierName}...`);
    const result = modifier(arborist);
    if (!result || typeof result.getNumberOfChanges !== 'function' || !Array.isArray(result.ast)) {
      throw new TypeError(`Modifier "${modifierName}" must return an Arborist.`);
    }
    runModifier.threw = false;
    return result;
  } catch (error) {
    if (error instanceof BatchCompatibilityError) throw error;
    if (error instanceof ModifierRunLimitError) {
      runModifier.threw = false;
      return arborist;
    }
    runModifier.threw = true;
    if (errorEnabled) {
      logger.error(`[-] Error in ${modifierName} (iteration #${iteration + 1}): ${error}\n${error.stack}`);
    }
    return arborist;
  } finally {
    setMarkLimit(arborist, undefined);
    if (debugEnabled) {
      logger.debug(`\t\t[!] Running ${modifierName} completed in ` +
        `${((Date.now() - startTime) / 1000).toFixed(3)} seconds`);
    }
  }
}

/**
 * Commit a pending queue with atomic applyChanges or applyChangesSafely.
 *
 * @example
 * commitQueuedChanges(arborist, false); // {applied: 1, rejected: []}
 *
 * @param {Arborist} arborist Session with queued edits.
 * @param {boolean} safely Whether to keep valid edits when the batch is invalid.
 * @return {{applied: number, rejected: import('./applyChangesSafely.js').RejectedChange[]}} Commit result.
 */
function commitQueuedChanges(arborist, safely) {
  if (!safely) return {applied: arborist.applyChanges(), rejected: []};
  const result = applyChangesSafely(arborist);
  return {applied: result.applied, rejected: result.rejected};
}

/**
 * Stamp sequential-commit metadata onto rejected records.
 *
 * @example
 * stampRejected([{type: 'delete', nodeId: 1, target: {}}], 'foldMath', 1)[0].modifier; // 'foldMath'
 *
 * @param {import('./applyChangesSafely.js').RejectedChange[]} rejected Isolated failures.
 * @param {string} modifierName Modifier that queued the edits.
 * @param {number} iteration One-based pass number matching iteration logs.
 * @return {import('./applyChangesSafely.js').RejectedChange[]} The same array.
 */
function stampRejected(rejected, modifierName, iteration) {
  for (let i = 0; i < rejected.length; i++) {
    rejected[i].modifier = modifierName;
    rejected[i].iteration = iteration;
  }
  return rejected;
}

/**
 * Apply one modifier's result to the sequential or batch pass.
 *
 * @param {'batch'|'sequential'} mode Rebuild strategy.
 * @param {Arborist} previousArborist Session before this modifier.
 * @param {Arborist} nextArborist Session returned by the modifier.
 * @param {number} pendingBefore Queued-change count before the modifier ran.
 * @param {string} modifierName Name used in batch-compatibility errors.
 * @param {boolean} [safely=false] Use applyChangesSafely for sequential commits.
 * @param {number} [iteration] One-based pass number for rejected stamps.
 * @return {{arborist: Arborist, changes: number, empty: boolean, rejected: import('./applyChangesSafely.js').RejectedChange[]}}
 *   Updated session and change delta.
 */
function applyModifierOutcome(mode, previousArborist, nextArborist, pendingBefore, modifierName,
  safely = false, iteration = 1) {
  const wasReplaced = nextArborist !== previousArborist;
  if (mode === 'batch' && wasReplaced && previousArborist.getNumberOfChanges() > 0) {
    throw new BatchCompatibilityError(modifierName);
  }
  if (!nextArborist.ast?.length) {
    return {arborist: nextArborist, changes: 0, empty: true, rejected: []};
  }
  let changes = 0;
  let rejected = [];
  if (mode === 'sequential') {
    const queuedChanges = nextArborist.getNumberOfChanges();
    if (queuedChanges) {
      const commit = commitQueuedChanges(nextArborist, safely);
      changes += commit.applied;
      rejected = safely ? stampRejected(commit.rejected, modifierName, iteration) : commit.rejected;
    } else if (wasReplaced && nextArborist.script !== previousArborist.script) changes++;
  } else if (wasReplaced && pendingBefore === 0 && nextArborist.script !== previousArborist.script) {
    changes++;
  }
  return {arborist: nextArborist, changes, empty: false, rejected};
}

/**
 * Commit a batch pass if the tree is still present and has queued edits.
 *
 * @param {'batch'|'sequential'} mode Rebuild strategy.
 * @param {Arborist} arborist Current session.
 * @param {boolean} [safely=false] Use applyChangesSafely for the batch commit.
 * @param {number} [iteration] One-based pass number for rejected stamps.
 * @return {{applied: number, rejected: import('./applyChangesSafely.js').RejectedChange[]}} Batch commit result.
 */
function commitBatchIfNeeded(mode, arborist, safely = false, iteration = 1) {
  if (mode === 'batch' && arborist.ast?.length) {
    const queuedChanges = arborist.getNumberOfChanges();
    if (queuedChanges) {
      const commit = commitQueuedChanges(arborist, safely);
      if (safely) {
        for (let i = 0; i < commit.rejected.length; i++) commit.rejected[i].iteration = iteration;
      }
      return commit;
    }
  }
  return {applied: 0, rejected: []};
}

/**
 * Log a completed iteration when the shared logger is at LOG or lower.
 *
 * @param {number} iteration One-based completed iteration number.
 * @param {number} iterationStartTime Epoch ms when the pass started.
 * @param {number} changesCounter Applied changes in this pass.
 * @param {Arborist} arborist Session after the pass.
 * @return {void}
 */
function logIterationComplete(iteration, iterationStartTime, changesCounter, arborist) {
  if (!isLogEnabled(logger.logLevels.LOG)) return;
  logger.log(`[+] ==> Iteration #${iteration} completed in ${(Date.now() - iterationStartTime) / 1000} seconds` +
    ` with ${changesCounter || 'no'} changes (${arborist.ast?.length || '???'} nodes)`);
}

/**
 * Run one modifier in a worker until it finishes, hits the mark cap, or times out.
 *
 * @param {Arborist} arborist Main-thread session that receives mirrored marks.
 * @param {(arborist: Arborist) => Arborist} modifier Modifier to reconstruct in the worker.
 * @param {number} iteration Zero-based iteration index.
 * @param {number|undefined} defaultMaxMarkedNodes Options-level mark cap.
 * @param {number} maxRunTimeMs Wall-clock budget for this invocation.
 * @return {Promise<Arborist>} The original session, or a deserialized replacement.
 */
async function runModifierInWorker(arborist, modifier, iteration, defaultMaxMarkedNodes, maxRunTimeMs) {
  const {Worker} = await import('node:worker_threads');
  const modifierName = modifier.name || '<anonymous>';
  const maxMarkedNodes = resolveMaxMarkedNodes(modifier, defaultMaxMarkedNodes);
  runModifier.threw = false;
  return new Promise(resolve => {
    const worker = new Worker(applyIterativelyWorkerUrl, {type: 'module'});
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      resolve(result);
    };
    const timer = setTimeout(() => {
      runModifier.threw = true;
      finish(arborist);
    }, maxRunTimeMs);
    worker.on('message', message => {
      if (message.type === 'mark') {
        const node = arborist.ast[message.nodeId];
        if (node) arborist.markNode(node, message.replacement);
        return;
      }
      if (message.type === 'done') {
        finish(message.replaced ? Arborist.deserialize(message.snapshot) : arborist);
        return;
      }
      if (message.type === 'limit') {
        finish(arborist);
        return;
      }
      if (message.type === 'error') {
        if (isLogEnabled(logger.logLevels.ERROR)) {
          logger.error(`[-] Error in ${modifierName} (iteration #${iteration + 1}): ${message.message}\n${message.stack}`);
        }
        runModifier.threw = true;
        finish(arborist);
      }
    });
    worker.on('error', error => {
      if (isLogEnabled(logger.logLevels.ERROR)) {
        logger.error(`[-] Error in ${modifierName} (iteration #${iteration + 1}): ${error}\n${error.stack}`);
      }
      runModifier.threw = true;
      finish(arborist);
    });
    worker.postMessage({
      snapshot: arborist.serialize(),
      modifierSource: Function.prototype.toString.call(modifier),
      maxMarkedNodes,
    });
  });
}

/**
 * Create or reuse an Arborist for one iterative call.
 *
 * @param {string} script Input source.
 * @param {object} arboristOptions Arborist construction options.
 * @param {object|undefined} runRecord Optional run record.
 * @return {Arborist} Session for this call.
 */
function createArboristForRun(script, arboristOptions, runRecord) {
  if (runRecord?.handoff) {
    const handoff = runRecord.handoff;
    runRecord.handoff = null;
    if (handoff.arborist?.script === script &&
      handoff.optionsKey === serializeArboristOptions(arboristOptions) &&
      handoff.arborist.getNumberOfChanges() === 0 &&
      handoff.arborist.ast?.length) {
      runRecord.stats.reusedAsts++;
      return handoff.arborist;
    }
  }
  return new Arborist(script, arboristOptions);
}

/**
 * Store the final Arborist for the next call when the tree is clean.
 *
 * @param {object|undefined} runRecord Optional run record.
 * @param {Arborist} arborist Final session.
 * @param {string} returnedScript Script returned to the caller.
 * @param {object} arboristOptions Options used for this call.
 * @return {void}
 */
function storeRunRecordHandoff(runRecord, arborist, returnedScript, arboristOptions) {
  if (!runRecord) return;
  if (arborist?.script === returnedScript && arborist.getNumberOfChanges() === 0 && arborist.ast?.length) {
    runRecord.handoff = {
      arborist,
      optionsKey: serializeArboristOptions(arboristOptions),
    };
    return;
  }
  runRecord.handoff = null;
}

/**
 * Skip a modifier when a run record already proved it is a no-op.
 *
 * @param {object|undefined} runRecord Optional run record.
 * @param {Arborist} arborist Current session.
 * @param {Function} modifier Modifier function.
 * @param {string} mode Iterative mode.
 * @param {number|undefined} defaultMaxMarkedNodes Options-level mark cap.
 * @return {boolean} Whether the modifier should be skipped.
 */
function shouldSkipRecordedModifier(runRecord, arborist, modifier, mode, defaultMaxMarkedNodes) {
  if (!runRecord || arborist.getNumberOfChanges() !== 0) return false;
  const settingsKey = runRecordSettingsKey(mode, resolveMaxMarkedNodes(modifier, defaultMaxMarkedNodes));
  if (!hasRecordedNoop(runRecord, hashScript(arborist.script), modifier, settingsKey)) return false;
  runRecord.stats.skipped++;
  return true;
}

/**
 * Record a clean-tree no-op when the modifier left the script unchanged.
 *
 * @param {object|undefined} runRecord Optional run record.
 * @param {Arborist} arborist Session after the modifier and any immediate commit.
 * @param {Function} modifier Modifier function.
 * @param {string} mode Iterative mode.
 * @param {number|undefined} defaultMaxMarkedNodes Options-level mark cap.
 * @param {number} pendingBefore Queue length before the modifier ran.
 * @param {string} scriptBefore Script before the modifier ran.
 * @param {boolean} threw Whether the modifier threw.
 * @return {void}
 */
function maybeRecordModifierNoop(runRecord, arborist, modifier, mode, defaultMaxMarkedNodes,
  pendingBefore, scriptBefore, threw) {
  if (!runRecord || pendingBefore !== 0 || threw) return;
  if (arborist.getNumberOfChanges() !== 0) return;
  if (arborist.script !== scriptBefore) return;
  const settingsKey = runRecordSettingsKey(mode, resolveMaxMarkedNodes(modifier, defaultMaxMarkedNodes));
  recordNoop(runRecord, hashScript(scriptBefore), modifier, settingsKey);
}

/**
 * Record a sole batch contributor after a rejected combined commit.
 *
 * @param {object} options Normalized iterative options.
 * @param {Arborist} arborist Session after the batch commit.
 * @param {string} mode Iterative mode.
 * @param {number|undefined} maxMarkedNodes Options-level mark cap.
 * @param {{applied: number}} batch Batch commit result.
 * @param {Array<{modifier: Function, threw: boolean, pendingBefore: number, scriptBefore: string}>} contributors Batch contributors.
 * @return {void}
 */
function maybeRecordBatchRejection(options, arborist, mode, maxMarkedNodes, batch, contributors) {
  if (mode !== 'batch' || batch.applied !== 0 || contributors.length !== 1) return;
  const entry = contributors[0];
  maybeRecordModifierNoop(
    options.runRecord, arborist, entry.modifier, mode, maxMarkedNodes,
    entry.pendingBefore, entry.scriptBefore, entry.threw);
}

/**
 * Stamp and collect rejected records from a guarded commit.
 *
 * @param {object[]} target Accumulator.
 * @param {object[]} source Rejected records.
 * @param {number} passNumber One-based pass number.
 * @param {string} [modifierName] Optional modifier attribution.
 * @return {void}
 */
function collectGuardedRejected(target, source, passNumber, modifierName) {
  for (let i = 0; i < source.length; i++) {
    if (modifierName) source[i].modifier = modifierName;
    source[i].iteration = passNumber;
    target.push(source[i]);
  }
}

/**
 * Commit a guarded queue, replaying contributors when a combined commit fails.
 *
 * @param {Arborist} arborist Session with queued edits.
 * @param {Array<{modifier: Function, threw: boolean, pendingBefore: number, scriptBefore: string}>} contributors Round contributors.
 * @param {boolean} safely Whether to isolate invalid commits.
 * @param {number} passNumber One-based pass number.
 * @param {object} stats Guarded stats accumulator.
 * @param {object[]} rejected Rejected-record accumulator.
 * @param {object} options Normalized iterative options.
 * @param {number|undefined} maxMarkedNodes Options-level mark cap.
 * @param {(session: Arborist, modifier: Function) => Arborist} invoke Modifier runner.
 * @return {{arborist: Arborist, changes: number, empty: boolean}} Flush result.
 */
function flushGuardedQueue(arborist, contributors, safely, passNumber, stats, rejected, options,
  maxMarkedNodes, invoke) {
  const pending = arborist.getNumberOfChanges();
  if (!pending) {
    contributors.length = 0;
    return {arborist, changes: 0, empty: false};
  }
  const commit = commitQueuedChanges(arborist, safely);
  stats.commits++;
  if (safely) collectGuardedRejected(rejected, commit.rejected, passNumber);
  let changes = 0;
  if (commit.applied === 0 && pending > 0 && contributors.length > 1) {
    stats.replays++;
    for (let i = 0; i < contributors.length; i++) {
      const entry = contributors[i];
      arborist = invoke(arborist, entry.modifier);
      if (!arborist.ast?.length) {
        contributors.length = 0;
        return {arborist, changes, empty: true};
      }
      if (arborist.getNumberOfChanges()) {
        const replayCommit = commitQueuedChanges(arborist, safely);
        changes += replayCommit.applied;
        if (safely) {
          collectGuardedRejected(
            rejected, replayCommit.rejected, passNumber, entry.modifier.name || '<anonymous>');
        }
      }
    }
  } else {
    changes += commit.applied;
    if (commit.applied === 0 && contributors.length === 1) {
      const entry = contributors[0];
      maybeRecordModifierNoop(
        options.runRecord, arborist, entry.modifier, 'guarded', maxMarkedNodes,
        entry.pendingBefore, entry.scriptBefore, entry.threw);
    }
  }
  contributors.length = 0;
  return {arborist, changes, empty: !arborist.ast?.length};
}

/**
 * Async counterpart of {@link flushGuardedQueue}.
 *
 * @param {Arborist} arborist Session with queued edits.
 * @param {Array<{modifier: Function, threw: boolean, pendingBefore: number, scriptBefore: string}>} contributors Round contributors.
 * @param {boolean} safely Whether to isolate invalid commits.
 * @param {number} passNumber One-based pass number.
 * @param {object} stats Guarded stats accumulator.
 * @param {object[]} rejected Rejected-record accumulator.
 * @param {object} options Normalized iterative options.
 * @param {number|undefined} maxMarkedNodes Options-level mark cap.
 * @param {(session: Arborist, modifier: Function) => Promise<Arborist>} invoke Modifier runner.
 * @return {Promise<{arborist: Arborist, changes: number, empty: boolean}>} Flush result.
 */
async function flushGuardedQueueAsync(arborist, contributors, safely, passNumber, stats, rejected,
  options, maxMarkedNodes, invoke) {
  const pending = arborist.getNumberOfChanges();
  if (!pending) {
    contributors.length = 0;
    return {arborist, changes: 0, empty: false};
  }
  const commit = commitQueuedChanges(arborist, safely);
  stats.commits++;
  if (safely) collectGuardedRejected(rejected, commit.rejected, passNumber);
  let changes = 0;
  if (commit.applied === 0 && pending > 0 && contributors.length > 1) {
    stats.replays++;
    for (let i = 0; i < contributors.length; i++) {
      const entry = contributors[i];
      arborist = await invoke(arborist, entry.modifier);
      if (!arborist.ast?.length) {
        contributors.length = 0;
        return {arborist, changes, empty: true};
      }
      if (arborist.getNumberOfChanges()) {
        const replayCommit = commitQueuedChanges(arborist, safely);
        changes += replayCommit.applied;
        if (safely) {
          collectGuardedRejected(
            rejected, replayCommit.rejected, passNumber, entry.modifier.name || '<anonymous>');
        }
      }
    }
  } else {
    changes += commit.applied;
    if (commit.applied === 0 && contributors.length === 1) {
      const entry = contributors[0];
      maybeRecordModifierNoop(
        options.runRecord, arborist, entry.modifier, 'guarded', maxMarkedNodes,
        entry.pendingBefore, entry.scriptBefore, entry.threw);
    }
  }
  contributors.length = 0;
  return {arborist, changes, empty: !arborist.ast?.length};
}

/**
 * Run one guarded pass: epoch rounds, combined commit, and sequential replay.
 *
 * @param {Arborist} arborist Current session.
 * @param {Function[]} funcs Pass modifiers, possibly a deferred subset.
 * @param {number} iteration Zero-based iteration index.
 * @param {number|undefined} maxMarkedNodes Options-level mark cap.
 * @param {boolean} safely Whether to isolate invalid commits.
 * @param {number} passNumber One-based pass number.
 * @param {object} options Normalized iterative options.
 * @param {boolean} [_asyncMode] Unused in the sync pass; async callers use {@link runGuardedPassAsync}.
 * @return {{arborist: Arborist, changes: number, rejected: object[], empty: boolean}} Pass result.
 */
function runGuardedPass(arborist, funcs, iteration, maxMarkedNodes, safely, passNumber, options, _asyncMode) {
  let round = funcs.slice();
  let changes = 0;
  const rejected = [];
  const stats = {rounds: 0, deferred: 0, commits: 0, replays: 0};

  /**
   * @param {Arborist} session Current session.
   * @param {Function} modifier Modifier to run.
   * @return {Arborist} Returned session.
   */
  function invoke(session, modifier) {
    return runModifier(session, modifier, iteration, maxMarkedNodes);
  }

  while (round.length) {
    stats.rounds++;
    const deferred = [];
    const contributors = [];
    for (let i = 0; i < round.length; i++) {
      const modifier = round[i];
      if (shouldSkipRecordedModifier(options.runRecord, arborist, modifier, 'guarded', maxMarkedNodes)) {
        continue;
      }
      const pendingBefore = arborist.getNumberOfChanges();
      const scriptBefore = arborist.script;
      const checkpoint = arborist.beginMarkEpoch();
      const nextArborist = invoke(arborist, modifier);
      const threw = Boolean(runModifier.threw);

      if (nextArborist !== arborist) {
        arborist.rollbackMarkEpoch(checkpoint);
        if (arborist.getNumberOfChanges() > 0) {
          arborist.endMarkEpochs();
          const flush = flushGuardedQueue(
            arborist, contributors, safely, passNumber, stats, rejected, options, maxMarkedNodes, invoke);
          arborist = flush.arborist;
          changes += flush.changes;
          if (flush.empty) return {arborist, changes, rejected, empty: true};
          arborist = invoke(arborist, modifier);
          if (arborist.getNumberOfChanges() > 0) {
            contributors.push({
              modifier,
              threw: Boolean(runModifier.threw),
              pendingBefore: 0,
              scriptBefore: arborist.script,
            });
          }
        } else {
          arborist.endMarkEpochs();
          arborist = nextArborist;
        }
        if (!arborist.ast?.length) {
          return {arborist, changes, rejected, empty: true};
        }
        continue;
      }

      if (arborist.markConflict) {
        if (typeof options.onGuardedConflict === 'function') {
          options.onGuardedConflict({
            modifier: modifier.name || '<anonymous>',
            nodeId: arborist.markConflict.nodeId,
            reason: arborist.markConflict.reason,
          });
        }
        arborist.rollbackMarkEpoch(checkpoint);
        deferred.push(modifier);
        stats.deferred++;
        continue;
      }

      if (arborist.getNumberOfChanges() > pendingBefore) {
        contributors.push({modifier, threw, pendingBefore, scriptBefore});
      }
      maybeRecordModifierNoop(
        options.runRecord, arborist, modifier, 'guarded', maxMarkedNodes,
        pendingBefore, scriptBefore, threw);
    }

    arborist.endMarkEpochs();
    const flush = flushGuardedQueue(
      arborist, contributors, safely, passNumber, stats, rejected, options, maxMarkedNodes, invoke);
    arborist = flush.arborist;
    changes += flush.changes;
    if (flush.empty) return {arborist, changes, rejected, empty: true};
    round = deferred;
  }

  if (typeof options.onGuardedStats === 'function') options.onGuardedStats(stats);
  return {arborist, changes, rejected, empty: false};
}

/**
 * Async guarded pass that honors per-modifier worker timeouts.
 *
 * @param {Arborist} arborist Current session.
 * @param {Function[]} funcs Pass modifiers.
 * @param {number} iteration Zero-based iteration index.
 * @param {number|undefined} maxMarkedNodes Options-level mark cap.
 * @param {boolean} safely Whether to isolate invalid commits.
 * @param {number} passNumber One-based pass number.
 * @param {object} options Normalized iterative options.
 * @return {Promise<{arborist: Arborist, changes: number, rejected: object[], empty: boolean}>} Pass result.
 */
async function runGuardedPassAsync(arborist, funcs, iteration, maxMarkedNodes, safely, passNumber, options) {
  let round = funcs.slice();
  let changes = 0;
  const rejected = [];
  const stats = {rounds: 0, deferred: 0, commits: 0, replays: 0};

  /**
   * @param {Arborist} session Current session.
   * @param {Function} modifier Modifier to run.
   * @return {Promise<Arborist>} Returned session.
   */
  async function invoke(session, modifier) {
    const maxRunTimeMs = resolveMaxRunTimeMs(modifier);
    if (maxRunTimeMs) {
      return runModifierInWorker(session, modifier, iteration, maxMarkedNodes, maxRunTimeMs);
    }
    return runModifier(session, modifier, iteration, maxMarkedNodes);
  }

  while (round.length) {
    stats.rounds++;
    const deferred = [];
    const contributors = [];
    for (let i = 0; i < round.length; i++) {
      const modifier = round[i];
      if (shouldSkipRecordedModifier(options.runRecord, arborist, modifier, 'guarded', maxMarkedNodes)) {
        continue;
      }
      const pendingBefore = arborist.getNumberOfChanges();
      const scriptBefore = arborist.script;
      const checkpoint = arborist.beginMarkEpoch();
      const nextArborist = await invoke(arborist, modifier);
      const threw = Boolean(runModifier.threw);

      if (nextArborist !== arborist) {
        arborist.rollbackMarkEpoch(checkpoint);
        if (arborist.getNumberOfChanges() > 0) {
          arborist.endMarkEpochs();
          const flush = await flushGuardedQueueAsync(
            arborist, contributors, safely, passNumber, stats, rejected, options, maxMarkedNodes, invoke);
          arborist = flush.arborist;
          changes += flush.changes;
          if (flush.empty) return {arborist, changes, rejected, empty: true};
          arborist = await invoke(arborist, modifier);
          if (arborist.getNumberOfChanges() > 0) {
            contributors.push({
              modifier,
              threw: Boolean(runModifier.threw),
              pendingBefore: 0,
              scriptBefore: arborist.script,
            });
          }
        } else {
          arborist.endMarkEpochs();
          arborist = nextArborist;
        }
        if (!arborist.ast?.length) {
          return {arborist, changes, rejected, empty: true};
        }
        continue;
      }

      if (arborist.markConflict) {
        if (typeof options.onGuardedConflict === 'function') {
          options.onGuardedConflict({
            modifier: modifier.name || '<anonymous>',
            nodeId: arborist.markConflict.nodeId,
            reason: arborist.markConflict.reason,
          });
        }
        arborist.rollbackMarkEpoch(checkpoint);
        deferred.push(modifier);
        stats.deferred++;
        continue;
      }

      if (arborist.getNumberOfChanges() > pendingBefore) {
        contributors.push({modifier, threw, pendingBefore, scriptBefore});
      }
      maybeRecordModifierNoop(
        options.runRecord, arborist, modifier, 'guarded', maxMarkedNodes,
        pendingBefore, scriptBefore, threw);
    }

    arborist.endMarkEpochs();
    const flush = await flushGuardedQueueAsync(
      arborist, contributors, safely, passNumber, stats, rejected, options, maxMarkedNodes, invoke);
    arborist = flush.arborist;
    changes += flush.changes;
    if (flush.empty) return {arborist, changes, rejected, empty: true};
    round = deferred;
  }

  if (typeof options.onGuardedStats === 'function') options.onGuardedStats(stats);
  return {arborist, changes, rejected, empty: false};
}

/**
 * Apply modifiers repeatedly until one complete pass leaves source unchanged.
 *
 * Sequential mode preserves same-pass visibility by rebuilding after each
 * modifier. Batch mode lets independent modifiers share one AST and performs
 * at most one rebuild per iteration.
 *
 * Optional `fn.maxMarkedNodes` (or `{maxMarkedNodes}`) stops a modifier on the
 * mark that would exceed the cap and keeps the same Arborist so queued marks
 * still apply. `maxRunTimeMs` is ignored here; use {@link applyIterativelyAsync}.
 *
 * @example
 * const replaceOne = arborist => {
 *   const literal = arborist.ast[0].typeMap.Literal.find(node => node.value === 1);
 *   if (literal) arborist.replaceNode(literal, {type: 'Literal', value: 2});
 *   return arborist;
 * };
 * applyIteratively('const value = 1;', [replaceOne]); // 'const value = 2;'
 *
 * @example
 * applyIteratively(source, [renameA, replaceLiteral], {
 *   mode: 'batch',
 *   maxIterations: 10,
 *   arboristOptions: {compactScopes: true, retainTokens: false},
 * });
 *
 * @example
 * applyIteratively(source, [stageB], {currentIteration: 7, maxIterations: 20});
 *
 * The next major version will drop the numeric third argument, drop
 * `currentIteration`, keep a module-level iteration total, accept
 * `{resetIterationsCounter: true}` to reprint a call from 0, and expose
 * `applyIteratively.resetIterationsCounter()` to zero that total.
 *
 * @param {string} script Target source.
 * @param {Array<(arborist: Arborist) => Arborist>} funcs Ordered modifier functions.
 * @param {number|ApplyIterativelyOptions} [maxIterationsOrOptions=500] Numeric legacy limit or options.
 * @return {string} Possibly modified source.
 */
function applyIteratively(script, funcs, maxIterationsOrOptions = defaultMaxIterations) {
  const options = normalizeApplyOptions(maxIterationsOrOptions);
  const {maxIterations, currentIteration, maxMarkedNodes, mode, arboristOptions, runRecord} = options;
  if (maxIterations === 0) return script;

  let iteration = currentIteration || 0;
  let arborist;
  try {
    arborist = createArboristForRun(script, arboristOptions, runRecord);
    while (arborist.ast?.length && iteration < maxIterations) {
      const iterationSource = arborist.script;
      const logEnabled = isLogEnabled(logger.logLevels.LOG);
      const iterationStartTime = logEnabled ? Date.now() : 0;
      let changesCounter = 0;

      if (mode === 'guarded') {
        const pass = runGuardedPass(
          arborist, funcs, iteration, maxMarkedNodes, false, iteration + 1, options);
        arborist = pass.arborist;
        changesCounter += pass.changes;
        if (pass.empty) break;
      } else {
        const batchContributors = [];
        for (let i = 0; i < funcs.length; i++) {
          const modifier = funcs[i];
          if (shouldSkipRecordedModifier(runRecord, arborist, modifier, mode, maxMarkedNodes)) continue;
          const previousArborist = arborist;
          const pendingBefore = previousArborist.getNumberOfChanges();
          const scriptBefore = previousArborist.script;
          const nextArborist = runModifier(previousArborist, modifier, iteration, maxMarkedNodes);
          const threw = Boolean(runModifier.threw);
          const outcome = applyModifierOutcome(
            mode, previousArborist, nextArborist, pendingBefore, modifier.name || '<anonymous>');
          arborist = outcome.arborist;
          changesCounter += outcome.changes;
          if (mode === 'batch' && arborist.getNumberOfChanges() > pendingBefore) {
            batchContributors.push({modifier, threw, pendingBefore, scriptBefore});
          }
          maybeRecordModifierNoop(
            runRecord, arborist, modifier, mode, maxMarkedNodes, pendingBefore, scriptBefore, threw);
          if (outcome.empty) break;
        }

        const batch = commitBatchIfNeeded(mode, arborist);
        changesCounter += batch.applied;
        maybeRecordBatchRejection(options, arborist, mode, maxMarkedNodes, batch, batchContributors);
      }
      script = arborist.script;
      iteration++;
      logIterationComplete(iteration, iterationStartTime, changesCounter, arborist);
      if (script === iterationSource) break;
    }
    storeRunRecordHandoff(runRecord, arborist, script, arboristOptions);
  } catch (error) {
    if (runRecord) runRecord.handoff = null;
    if (error instanceof BatchCompatibilityError || error instanceof RangeError) throw error;
    if (isLogEnabled(logger.logLevels.ERROR)) {
      logger.error(`[-] Error on iteration #${iteration + 1}: ${error}\n${error.stack}`);
    }
  }
  return script;
}

/**
 * Apply modifiers like {@link applyIteratively}, keeping valid edits when a
 * commit would otherwise revert the whole queue.
 *
 * Same arguments, modes, and `maxMarkedNodes` behavior. Sequential mode
 * isolates after each modifier that queued edits and stamps `modifier` plus
 * one-based `iteration` on each rejected record. Batch mode isolates the
 * combined queue once per pass and stamps only `iteration`.
 *
 * @example
 * function mixed(arb) {
 *   const literals = arb.ast[0].typeMap.Literal;
 *   arb.replaceNode(literals[0], {type: 'Literal', value: 10});
 *   arb.replaceNode(literals[1], {type: 'EmptyStatement'});
 *   return arb;
 * }
 * const {script, rejected} = applyIterativelySafely('const a = 1, b = 2;', [mixed]);
 * script; // 'const a = 10, b = 2;'
 * rejected[0].modifier; // 'mixed'
 *
 * @param {string} script Target source.
 * @param {Array<(arborist: Arborist) => Arborist>} funcs Ordered modifier functions.
 * @param {number|ApplyIterativelyOptions} [maxIterationsOrOptions=500] Numeric legacy limit or options.
 * @return {{script: string, rejected: import('./applyChangesSafely.js').RejectedChange[]}} Kept source and dropped edits.
 */
function applyIterativelySafely(script, funcs, maxIterationsOrOptions = defaultMaxIterations) {
  const options = normalizeApplyOptions(maxIterationsOrOptions);
  const {maxIterations, currentIteration, maxMarkedNodes, mode, arboristOptions, runRecord} = options;
  if (maxIterations === 0) return {script, rejected: []};

  let iteration = currentIteration || 0;
  const rejected = [];
  let arborist;
  try {
    arborist = createArboristForRun(script, arboristOptions, runRecord);
    while (arborist.ast?.length && iteration < maxIterations) {
      const iterationSource = arborist.script;
      const logEnabled = isLogEnabled(logger.logLevels.LOG);
      const iterationStartTime = logEnabled ? Date.now() : 0;
      let changesCounter = 0;
      const passNumber = iteration + 1;

      if (mode === 'guarded') {
        const pass = runGuardedPass(
          arborist, funcs, iteration, maxMarkedNodes, true, passNumber, options);
        arborist = pass.arborist;
        changesCounter += pass.changes;
        for (let i = 0; i < pass.rejected.length; i++) rejected.push(pass.rejected[i]);
        if (pass.empty) break;
      } else {
        const batchContributors = [];
        for (let i = 0; i < funcs.length; i++) {
          const modifier = funcs[i];
          if (shouldSkipRecordedModifier(runRecord, arborist, modifier, mode, maxMarkedNodes)) continue;
          const previousArborist = arborist;
          const pendingBefore = previousArborist.getNumberOfChanges();
          const scriptBefore = previousArborist.script;
          const nextArborist = runModifier(previousArborist, modifier, iteration, maxMarkedNodes);
          const threw = Boolean(runModifier.threw);
          const outcome = applyModifierOutcome(
            mode, previousArborist, nextArborist, pendingBefore, modifier.name || '<anonymous>',
            true, passNumber);
          arborist = outcome.arborist;
          changesCounter += outcome.changes;
          for (let j = 0; j < outcome.rejected.length; j++) rejected.push(outcome.rejected[j]);
          if (mode === 'batch' && arborist.getNumberOfChanges() > pendingBefore) {
            batchContributors.push({modifier, threw, pendingBefore, scriptBefore});
          }
          maybeRecordModifierNoop(
            runRecord, arborist, modifier, mode, maxMarkedNodes, pendingBefore, scriptBefore, threw);
          if (outcome.empty) break;
        }

        const batch = commitBatchIfNeeded(mode, arborist, true, passNumber);
        changesCounter += batch.applied;
        for (let i = 0; i < batch.rejected.length; i++) rejected.push(batch.rejected[i]);
        maybeRecordBatchRejection(options, arborist, mode, maxMarkedNodes, batch, batchContributors);
      }
      script = arborist.script;
      iteration++;
      logIterationComplete(iteration, iterationStartTime, changesCounter, arborist);
      if (script === iterationSource) break;
    }
    storeRunRecordHandoff(runRecord, arborist, script, arboristOptions);
  } catch (error) {
    if (runRecord) runRecord.handoff = null;
    if (error instanceof BatchCompatibilityError || error instanceof RangeError) throw error;
    if (isLogEnabled(logger.logLevels.ERROR)) {
      logger.error(`[-] Error on iteration #${iteration + 1}: ${error}\n${error.stack}`);
    }
  }
  return {script, rejected};
}

/**
 * Async counterpart of {@link applyIteratively} with an optional worker timeout.
 *
 * Same arguments and mark-cap behavior. When `fn.maxRunTimeMs` is set, that
 * invocation runs in a `worker_threads` isolate. The main thread sends
 * `Function.prototype.toString.call(modifier)`; the worker rebuilds it with
 * `(0, eval)(\`(${modifierSource})\`)` (indirect eval in the worker global
 * scope). Closures and captured tables do not come along. flAST mirrors
 * `nodeId` marks onto the original Arborist; `terminate()` stops the isolate
 * after the budget. This is not a sandbox.
 *
 * @example
 * replaceLiterals.maxRunTimeMs = 1000;
 * const result = await applyIterativelyAsync(source, [replaceLiterals]);
 *
 * @param {string} script Target source.
 * @param {Array<(arborist: Arborist) => Arborist>} funcs Ordered modifier functions.
 * @param {number|ApplyIterativelyOptions} [maxIterationsOrOptions=500] Numeric legacy limit or options.
 * @return {Promise<string>} Possibly modified source.
 */
async function applyIterativelyAsync(script, funcs, maxIterationsOrOptions = defaultMaxIterations) {
  const options = normalizeApplyOptions(maxIterationsOrOptions);
  const {maxIterations, currentIteration, maxMarkedNodes, mode, arboristOptions, runRecord} = options;
  if (maxIterations === 0) return script;

  let iteration = currentIteration || 0;
  let arborist;
  try {
    arborist = createArboristForRun(script, arboristOptions, runRecord);
    while (arborist.ast?.length && iteration < maxIterations) {
      const iterationSource = arborist.script;
      const logEnabled = isLogEnabled(logger.logLevels.LOG);
      const iterationStartTime = logEnabled ? Date.now() : 0;
      let changesCounter = 0;

      if (mode === 'guarded') {
        const pass = await runGuardedPassAsync(
          arborist, funcs, iteration, maxMarkedNodes, false, iteration + 1, options);
        arborist = pass.arborist;
        changesCounter += pass.changes;
        if (pass.empty) break;
      } else {
        const batchContributors = [];
        for (let i = 0; i < funcs.length; i++) {
          const modifier = funcs[i];
          if (shouldSkipRecordedModifier(runRecord, arborist, modifier, mode, maxMarkedNodes)) continue;
          const previousArborist = arborist;
          const pendingBefore = previousArborist.getNumberOfChanges();
          const scriptBefore = previousArborist.script;
          const maxRunTimeMs = resolveMaxRunTimeMs(modifier);
          const nextArborist = maxRunTimeMs ?
            await runModifierInWorker(previousArborist, modifier, iteration, maxMarkedNodes, maxRunTimeMs) :
            runModifier(previousArborist, modifier, iteration, maxMarkedNodes);
          const threw = Boolean(runModifier.threw);
          const outcome = applyModifierOutcome(
            mode, previousArborist, nextArborist, pendingBefore, modifier.name || '<anonymous>');
          arborist = outcome.arborist;
          changesCounter += outcome.changes;
          if (mode === 'batch' && arborist.getNumberOfChanges() > pendingBefore) {
            batchContributors.push({modifier, threw, pendingBefore, scriptBefore});
          }
          maybeRecordModifierNoop(
            runRecord, arborist, modifier, mode, maxMarkedNodes, pendingBefore, scriptBefore, threw);
          if (outcome.empty) break;
        }

        const batch = commitBatchIfNeeded(mode, arborist);
        changesCounter += batch.applied;
        maybeRecordBatchRejection(options, arborist, mode, maxMarkedNodes, batch, batchContributors);
      }
      script = arborist.script;
      iteration++;
      logIterationComplete(iteration, iterationStartTime, changesCounter, arborist);
      if (script === iterationSource) break;
    }
    storeRunRecordHandoff(runRecord, arborist, script, arboristOptions);
  } catch (error) {
    if (runRecord) runRecord.handoff = null;
    if (error instanceof BatchCompatibilityError || error instanceof RangeError) throw error;
    if (isLogEnabled(logger.logLevels.ERROR)) {
      logger.error(`[-] Error on iteration #${iteration + 1}: ${error}\n${error.stack}`);
    }
  }
  return script;
}

/**
 * Async counterpart of {@link applyIterativelySafely} with worker timeouts.
 *
 * Same worker behavior as {@link applyIterativelyAsync}: `fn.maxRunTimeMs`
 * reconstructs the modifier in a `worker_threads` isolate via
 * `Function.prototype.toString` and `(0, eval)`. Marks already mirrored onto
 * the main Arborist still apply after `terminate()`. Isolation then runs on
 * the main thread; trials are not dispatched to workers.
 *
 * @example
 * mixed.maxRunTimeMs = 1000;
 * const {script, rejected} = await applyIterativelyAsyncSafely(source, [mixed]);
 *
 * @param {string} script Target source.
 * @param {Array<(arborist: Arborist) => Arborist>} funcs Ordered modifier functions.
 * @param {number|ApplyIterativelyOptions} [maxIterationsOrOptions=500] Numeric legacy limit or options.
 * @return {Promise<{script: string, rejected: import('./applyChangesSafely.js').RejectedChange[]}>} Kept source and dropped edits.
 */
async function applyIterativelyAsyncSafely(script, funcs, maxIterationsOrOptions = defaultMaxIterations) {
  const options = normalizeApplyOptions(maxIterationsOrOptions);
  const {maxIterations, currentIteration, maxMarkedNodes, mode, arboristOptions, runRecord} = options;
  if (maxIterations === 0) return {script, rejected: []};

  let iteration = currentIteration || 0;
  const rejected = [];
  let arborist;
  try {
    arborist = createArboristForRun(script, arboristOptions, runRecord);
    while (arborist.ast?.length && iteration < maxIterations) {
      const iterationSource = arborist.script;
      const logEnabled = isLogEnabled(logger.logLevels.LOG);
      const iterationStartTime = logEnabled ? Date.now() : 0;
      let changesCounter = 0;
      const passNumber = iteration + 1;

      if (mode === 'guarded') {
        const pass = await runGuardedPassAsync(
          arborist, funcs, iteration, maxMarkedNodes, true, passNumber, options);
        arborist = pass.arborist;
        changesCounter += pass.changes;
        for (let i = 0; i < pass.rejected.length; i++) rejected.push(pass.rejected[i]);
        if (pass.empty) break;
      } else {
        const batchContributors = [];
        for (let i = 0; i < funcs.length; i++) {
          const modifier = funcs[i];
          if (shouldSkipRecordedModifier(runRecord, arborist, modifier, mode, maxMarkedNodes)) continue;
          const previousArborist = arborist;
          const pendingBefore = previousArborist.getNumberOfChanges();
          const scriptBefore = previousArborist.script;
          const maxRunTimeMs = resolveMaxRunTimeMs(modifier);
          const nextArborist = maxRunTimeMs ?
            await runModifierInWorker(previousArborist, modifier, iteration, maxMarkedNodes, maxRunTimeMs) :
            runModifier(previousArborist, modifier, iteration, maxMarkedNodes);
          const threw = Boolean(runModifier.threw);
          const outcome = applyModifierOutcome(
            mode, previousArborist, nextArborist, pendingBefore, modifier.name || '<anonymous>',
            true, passNumber);
          arborist = outcome.arborist;
          changesCounter += outcome.changes;
          for (let j = 0; j < outcome.rejected.length; j++) rejected.push(outcome.rejected[j]);
          if (mode === 'batch' && arborist.getNumberOfChanges() > pendingBefore) {
            batchContributors.push({modifier, threw, pendingBefore, scriptBefore});
          }
          maybeRecordModifierNoop(
            runRecord, arborist, modifier, mode, maxMarkedNodes, pendingBefore, scriptBefore, threw);
          if (outcome.empty) break;
        }

        const batch = commitBatchIfNeeded(mode, arborist, true, passNumber);
        changesCounter += batch.applied;
        for (let i = 0; i < batch.rejected.length; i++) rejected.push(batch.rejected[i]);
        maybeRecordBatchRejection(options, arborist, mode, maxMarkedNodes, batch, batchContributors);
      }
      script = arborist.script;
      iteration++;
      logIterationComplete(iteration, iterationStartTime, changesCounter, arborist);
      if (script === iterationSource) break;
    }
    storeRunRecordHandoff(runRecord, arborist, script, arboristOptions);
  } catch (error) {
    if (runRecord) runRecord.handoff = null;
    if (error instanceof BatchCompatibilityError || error instanceof RangeError) throw error;
    if (isLogEnabled(logger.logLevels.ERROR)) {
      logger.error(`[-] Error on iteration #${iteration + 1}: ${error}\n${error.stack}`);
    }
  }
  return {script, rejected};
}

export {applyIteratively, applyIterativelyAsync, applyIterativelyAsyncSafely, applyIterativelySafely};
