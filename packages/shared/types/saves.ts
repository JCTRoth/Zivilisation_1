/**
 * SAVE FORMAT CONTRACT — one version gate for the whole project.
 *
 * The engine (`GameEngine.loadGame`) and the UI (the file picker in
 * `App.tsx`) both have to answer "can this save be loaded?". When they
 * answer separately they drift: the picker used to accept versions 1–3 while
 * the engine wrote version 5, so a save written by the game could not be
 * loaded back through the menu.
 *
 * This module is the single source of truth. Both sides call
 * `isSupportedSaveVersion()` and read the metadata with `readSaveMetadata()`.
 */

/** The version this build writes. */
export const CURRENT_SAVE_VERSION = 6;

/** The oldest version this build can still migrate. */
export const MIN_SUPPORTED_SAVE_VERSION = 1;

/** The newest version this build can load. Bumped only with a migration. */
export const MAX_SUPPORTED_SAVE_VERSION = 6;

/** Every version this build accepts, oldest first. */
export const SUPPORTED_SAVE_VERSIONS: readonly number[] = Object.freeze(
  Array.from(
    { length: MAX_SUPPORTED_SAVE_VERSION - MIN_SUPPORTED_SAVE_VERSION + 1 },
    (_, i) => MIN_SUPPORTED_SAVE_VERSION + i,
  ),
);

/**
 * True when a save blob's `version` field is one this build can load.
 *
 * Rejects non-numbers, `NaN`, fractional values, strings and out-of-range
 * numbers — a save file is untrusted input (it comes off the player's disk),
 * so the check is deliberately strict.
 */
export function isSupportedSaveVersion(version: unknown): boolean {
  return (
    typeof version === 'number' &&
    Number.isInteger(version) &&
    version >= MIN_SUPPORTED_SAVE_VERSION &&
    version <= MAX_SUPPORTED_SAVE_VERSION
  );
}

/** Human-readable summary of what the file picker should tell the player. */
export function describeSaveVersionSupport(): string {
  return `save versions ${MIN_SUPPORTED_SAVE_VERSION}–${MAX_SUPPORTED_SAVE_VERSION}`;
}

/** The shape of a save blob this module cares about. Everything else is opaque. */
export interface SaveBlobShape {
  version?: unknown;
  timestamp?: unknown;
  currentTurn?: unknown;
  currentYear?: unknown;
  humanCivId?: unknown;
  gameSettings?: { humanPlayerIds?: unknown; [key: string]: unknown } | null;
  civilizations?: Array<{ id?: unknown; name?: unknown; isHuman?: unknown }> | null;
  [key: string]: unknown;
}

/** Metadata shown in the campaign list without loading the whole blob. */
export interface SaveMetadata {
  version: number;
  turn: number;
  year: number;
  civilizationName: string | null;
  /** Epoch millis of the save's own timestamp, or null when absent. */
  timestamp: number | null;
}

/**
 * Read the metadata out of a save blob without trusting the rest of it.
 *
 * Returns null when the JSON is malformed or the version is unsupported — the
 * caller then reports "invalid save file" instead of half-loading a game.
 */
export function readSaveMetadata(json: string): SaveMetadata | null {
  let data: SaveBlobShape;
  try {
    data = JSON.parse(json) as SaveBlobShape;
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  if (!isSupportedSaveVersion(data.version)) return null;

  const civilizations = Array.isArray(data.civilizations) ? data.civilizations : [];
  const humanId =
    typeof data.humanCivId === 'number'
      ? data.humanCivId
      : Array.isArray(data.gameSettings?.humanPlayerIds)
        ? (data.gameSettings.humanPlayerIds[0] as number | undefined)
        : undefined;
  const civ =
    civilizations.find((entry) => entry && entry.id === humanId) ??
    civilizations.find((entry) => entry && entry.isHuman) ??
    civilizations[0];

  return {
    version: data.version as number,
    turn: typeof data.currentTurn === 'number' && Number.isFinite(data.currentTurn) ? data.currentTurn : 1,
    year: typeof data.currentYear === 'number' && Number.isFinite(data.currentYear) ? data.currentYear : -4000,
    civilizationName: civ && typeof civ.name === 'string' ? civ.name : null,
    timestamp: typeof data.timestamp === 'number' && Number.isFinite(data.timestamp) ? data.timestamp : null,
  };
}

/** Why a save blob was rejected. Stable strings so the UI can localise them. */
export type SaveValidationFailure =
  | 'invalid-json'
  | 'invalid-blob'
  | 'unsupported-version'
  | 'missing-field'
  | 'invalid-field';

export type SaveValidationResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; reason: SaveValidationFailure; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate the parts of a save the engine dereferences unconditionally.
 *
 * This deliberately runs BEFORE the engine resets anything: a versioned but
 * malformed blob (a hand-edited file, a truncated write) must be rejected
 * without leaving the running game half-wiped. The deep per-entity checks
 * (duplicate ids, dangling references) live in `GameEngine.loadGame`, which has
 * the engine's own invariants to hand.
 */
export function validateSaveData(data: unknown): SaveValidationResult {
  if (!isRecord(data)) {
    return { ok: false, reason: 'invalid-blob', detail: 'save is not a JSON object' };
  }
  if (!isSupportedSaveVersion(data.version)) {
    return {
      ok: false,
      reason: 'unsupported-version',
      detail: `version ${String(data.version)} is not supported`,
    };
  }
  if (!isRecord(data.gameSettings)) {
    return { ok: false, reason: 'missing-field', detail: 'gameSettings' };
  }
  if (!isRecord(data.map)) {
    return { ok: false, reason: 'missing-field', detail: 'map' };
  }
  const map = data.map;
  if (
    typeof map.width !== 'number' ||
    !Number.isInteger(map.width) ||
    map.width <= 0 ||
    typeof map.height !== 'number' ||
    !Number.isInteger(map.height) ||
    map.height <= 0
  ) {
    return { ok: false, reason: 'invalid-field', detail: 'map.width/map.height' };
  }
  if (!Array.isArray(map.tiles)) {
    return { ok: false, reason: 'invalid-field', detail: 'map.tiles' };
  }

  for (const key of ['units', 'cities', 'civilizations', 'technologies'] as const) {
    if (!Array.isArray(data[key])) {
      return { ok: false, reason: 'missing-field', detail: key };
    }
    if (!(data[key] as unknown[]).every(isRecord)) {
      return { ok: false, reason: 'invalid-field', detail: key };
    }
  }

  if (data.playerStorage !== undefined && !isRecord(data.playerStorage)) {
    return { ok: false, reason: 'invalid-field', detail: 'playerStorage' };
  }
  if (data.unitPaths !== undefined && !isRecord(data.unitPaths)) {
    return { ok: false, reason: 'invalid-field', detail: 'unitPaths' };
  }

  return { ok: true, data };
}

/** Parse + validate a save blob. Never throws on malformed input. */
export function validateSaveJSON(json: string): SaveValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, reason: 'invalid-json', detail: 'not valid JSON' };
  }
  return validateSaveData(parsed);
}
