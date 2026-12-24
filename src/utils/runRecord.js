const RUN_RECORD_VERSION_CAP = 10000;

/**
 * Build a compact browser-safe version key for a script string.
 *
 * @example
 * hashScript('const a = 1;') === hashScript('const a = 1;'); // true
 *
 * @param {string} script Source text.
 * @return {string} Combined hash and length key.
 */
export function hashScript(script) {
  let hashA = 2166136261;
  let hashB = 5381;
  for (let i = 0; i < script.length; i++) {
    const code = script.charCodeAt(i);
    hashA ^= code;
    hashA = Math.imul(hashA, 16777619);
    hashB = ((hashB << 5) + hashB) ^ code;
  }
  return `${hashA >>> 0}:${hashB >>> 0}:${script.length}`;
}

/**
 * Create a bounded run record for skipping proven no-op modifiers.
 *
 * @example
 * const record = createRunRecord();
 * record.stats.skipped; // 0
 *
 * @return {{versions: Map, stats: {skipped: number, recorded: number, reusedAsts: number}, order: string[], handoff: object|null}}
 *   Mutable run record.
 */
export function createRunRecord() {
  return {
    versions: new Map(),
    stats: {skipped: 0, recorded: 0, reusedAsts: 0},
    order: [],
    handoff: null,
  };
}

/**
 * Drop a retained Arborist from a run record.
 *
 * @example
 * releaseRunRecordAst(record);
 *
 * @param {ReturnType<typeof createRunRecord>|null|undefined} record Run record.
 * @return {void}
 */
export function releaseRunRecordAst(record) {
  if (record) record.handoff = null;
}

/**
 * Serialize Arborist options into a stable handoff key.
 *
 * @param {object} options Arborist construction options.
 * @return {string} Stable JSON key.
 */
export function serializeArboristOptions(options) {
  const source = options || {};
  const keys = Object.keys(source).sort();
  const normalized = {};
  for (let i = 0; i < keys.length; i++) normalized[keys[i]] = source[keys[i]];
  return JSON.stringify(normalized);
}

/**
 * Build the settings key used for no-op records.
 *
 * @param {string} mode Iterative mode.
 * @param {number|undefined} maxMarkedNodes Effective mark cap.
 * @return {string} Settings key.
 */
export function runRecordSettingsKey(mode, maxMarkedNodes) {
  return `${mode}:${maxMarkedNodes ?? ''}`;
}

/**
 * Look up a recorded no-op for one modifier invocation.
 *
 * @param {ReturnType<typeof createRunRecord>} record Run record.
 * @param {string} scriptVersionHash Script version key.
 * @param {Function} modifier Modifier function reference.
 * @param {string} settingsKey Mode and mark-cap key.
 * @return {boolean} Whether this invocation was recorded as a no-op.
 */
export function hasRecordedNoop(record, scriptVersionHash, modifier, settingsKey) {
  return Boolean(record.versions.get(scriptVersionHash)?.get(modifier)?.has(settingsKey));
}

/**
 * Record a modifier as a no-op for one script version and settings key.
 *
 * @param {ReturnType<typeof createRunRecord>} record Run record.
 * @param {string} scriptVersionHash Script version key.
 * @param {Function} modifier Modifier function reference.
 * @param {string} settingsKey Mode and mark-cap key.
 * @return {void}
 */
export function recordNoop(record, scriptVersionHash, modifier, settingsKey) {
  let byModifier = record.versions.get(scriptVersionHash);
  if (!byModifier) {
    if (record.order.length >= RUN_RECORD_VERSION_CAP) {
      const evicted = record.order.shift();
      record.versions.delete(evicted);
    }
    byModifier = new Map();
    record.versions.set(scriptVersionHash, byModifier);
    record.order.push(scriptVersionHash);
  }
  let bySettings = byModifier.get(modifier);
  if (!bySettings) {
    bySettings = new Set();
    byModifier.set(modifier, bySettings);
  }
  if (!bySettings.has(settingsKey)) {
    bySettings.add(settingsKey);
    record.stats.recorded++;
  }
}
