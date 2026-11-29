import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Form } from 'react-bootstrap';
import { CIVILIZATIONS, DIFFICULTY_LEVELS } from '@shared/data/GameData';
import { LEADER_PORTRAITS } from '@shared/data/LeaderPortraits';
import LeaderPortrait from './LeaderPortrait';
import { useTranslation } from '../../i18n/useTranslation';
import { translateDynamic, type TranslationKey } from '@shared/i18n/index';
import LanguageSwitcher from './LanguageSwitcher';
import BattleRoomStage from './BattleRoomStage';
import InviteLinks from './InviteLinks';
import {
  createRoomWithSeats,
  defaultGameServer,
  joinRoom,
  listRooms,
  remoteJoinUrl,
  type LobbyResult,
  type RoomSummary,
} from '../../lobbyApi';
import { defaultNationIndexForBrowser } from '@shared/data/CivilizationByLanguage';
import { tGovernmentName } from '@shared/i18n/dataNames';
import '../../styles/gameModalShell.css';
import '../../styles/gameSetupModal.css';
import { isAutoScenario } from '@shared/data/GameConstants';
import { validateTeamAssignments } from '@shared/game/engine/TeamManager';
import { TEAM_COLORS } from '@shared/data/TeamConstants';
import { SIZE_LOCKED_MAP_TYPES, staticMapForMapType } from '@shared/data/maps/index';
import {
  MAP_DIM_MAX_HEIGHT,
  MAP_DIM_MAX_WIDTH,
  MAP_DIM_MIN_HEIGHT,
  MAP_DIM_MIN_WIDTH,
  MAP_SIZE_PRESETS,
  STANDARD_MAP_HEIGHT,
  STANDARD_MAP_WIDTH,
  clampMapHeight,
  clampMapWidth,
  mapTiles,
  presetForSize,
  sizeFactorLabel,
  tilesPerCiv,
  type MapSizePreset,
} from '@shared/data/MapSizePresets';

/** Translation keys for the map presets — the raw ids are for the engine. */
const MAP_TYPE_LABEL_KEYS: Record<string, TranslationKey> = {
  NORMAL_SKIRMISH: 'setup.mapLabel.NORMAL_SKIRMISH',
  EARTH: 'setup.mapLabel.EARTH',
  CLOSEUP_1V1: 'setup.mapLabel.CLOSEUP_1V1',
  CLOSEUP_BEATUP: 'setup.mapLabel.CLOSEUP_BEATUP',
  NAVAL_CLOSEUP: 'setup.mapLabel.NAVAL_CLOSEUP',
  NO_SETTLERS: 'setup.mapLabel.NO_SETTLERS',
  MANY_CITIES: 'setup.mapLabel.MANY_CITIES',
  TECH_LEVEL_10: 'setup.mapLabel.TECH_LEVEL_10',
  ALL_UNITS: 'setup.mapLabel.ALL_UNITS',
  AI_VS_AI: 'setup.mapLabel.AI_VS_AI',
  AI_VS_AI_SMALL: 'setup.mapLabel.AI_VS_AI_SMALL',
  AI_VS_AI_NAVAL: 'setup.mapLabel.AI_VS_AI_NAVAL',
  AEGEAN_CAMPAIGN: 'setup.mapLabel.AEGEAN_CAMPAIGN',
};

/** Full option text of the map preset select ("Label · description"). */
const MAP_TYPE_OPTION_KEYS: Record<string, TranslationKey> = {
  NORMAL_SKIRMISH: 'setup.mapOption.NORMAL_SKIRMISH',
  EARTH: 'setup.mapOption.EARTH',
  CLOSEUP_1V1: 'setup.mapOption.CLOSEUP_1V1',
  CLOSEUP_BEATUP: 'setup.mapOption.CLOSEUP_BEATUP',
  NAVAL_CLOSEUP: 'setup.mapOption.NAVAL_CLOSEUP',
  NO_SETTLERS: 'setup.mapOption.NO_SETTLERS',
  MANY_CITIES: 'setup.mapOption.MANY_CITIES',
  TECH_LEVEL_10: 'setup.mapOption.TECH_LEVEL_10',
  ALL_UNITS: 'setup.mapOption.ALL_UNITS',
  AI_VS_AI: 'setup.mapOption.AI_VS_AI',
  AI_VS_AI_SMALL: 'setup.mapOption.AI_VS_AI_SMALL',
  AI_VS_AI_NAVAL: 'setup.mapOption.AI_VS_AI_NAVAL',
  AEGEAN_CAMPAIGN: 'setup.mapOption.AEGEAN_CAMPAIGN',
};

/** Map type categories for organized dropdown with <optgroup>.
 *
 * Ordering rule: every human-playable group comes first, the AI-vs-AI
 * spectator group is ALWAYS last — never interleave them, a human browsing
 * the list must never trip over a self-playing map mid-way.
 */
interface MapTypeCategory {
  label: TranslationKey;
  types: string[];
}

const MAP_TYPE_CATEGORIES: MapTypeCategory[] = [
  {
    label: 'setup.mapCategory.standard',
    types: ['NORMAL_SKIRMISH', 'EARTH'],
  },
  {
    label: 'setup.mapCategory.closeup',
    types: ['CLOSEUP_1V1', 'CLOSEUP_BEATUP', 'NAVAL_CLOSEUP'],
  },
  {
    label: 'setup.mapCategory.scenarios',
    types: ['NO_SETTLERS', 'MANY_CITIES', 'TECH_LEVEL_10', 'ALL_UNITS'],
  },
  {
    label: 'setup.mapCategory.naval',
    types: ['AEGEAN_CAMPAIGN'],
  },
  {
    label: 'setup.mapCategory.ai_vs_ai',
    types: ['AI_VS_AI', 'AI_VS_AI_SMALL', 'AI_VS_AI_NAVAL'],
  },
];

/**
 * Fixed (hand-authored or size-pinned) maps: identical shores every game, so
 * the map-size tool is hidden for them and they carry the 🗺️ badge. Shared
 * with the engine's own size lock (`SIZE_LOCKED_MAP_TYPES` in data/maps) —
 * one list, both sides.
 */
const FIXED_MAP_TYPES: ReadonlySet<string> = SIZE_LOCKED_MAP_TYPES;

/**
 * One glanceable glyph per map, prefixed to the option text (native
 * `<option>` cannot render HTML, but emoji travel fine). 🤖 marks the
 * self-playing AI-vs-AI maps; everything else gets a flavor icon so the
 * list scans without reading every description.
 */
const MAP_TYPE_ICONS: Record<string, string> = {
  NORMAL_SKIRMISH: '⚔️',
  EARTH: '🌍',
  CLOSEUP_1V1: '🤺',
  CLOSEUP_BEATUP: '💥',
  NAVAL_CLOSEUP: '🌊',
  NO_SETTLERS: '🛡️',
  MANY_CITIES: '🏙️',
  TECH_LEVEL_10: '🔬',
  ALL_UNITS: '🎖️',
  AEGEAN_CAMPAIGN: '⚓',
  AI_VS_AI: '🤖',
  AI_VS_AI_SMALL: '🤖',
  AI_VS_AI_NAVAL: '🤖',
};

/** Icon prefix for a map option/summary label, e.g. "🤖", "🌍🗺️", or "". */
function mapTypeBadge(mapType: string): string {
  const icon = MAP_TYPE_ICONS[mapType] ?? '';
  const fixed = FIXED_MAP_TYPES.has(mapType) ? '🗺️' : '';
  return `${icon}${fixed}`;
}

/** Classify a room API failure; the component turns this into a message. */
function roomErrorCode(error: unknown): 'NO_FREE_SEAT' | 'UNREACHABLE' | 'UNKNOWN' {
  const reason = String((error as Error)?.message ?? error);
  if (reason === 'NO_FREE_SEAT') return 'NO_FREE_SEAT';
  if (reason === 'ROOM_LIST_FAILED'
    || /Failed to fetch|NetworkError|ECONNREFUSED|Load failed/i.test(reason)) {
    return 'UNREACHABLE';
  }
  return 'UNKNOWN';
}

type SeatRow = { seat: number; color: string | null; state: 'here' | 'waiting' | 'free' };

/**
 * Every seat of a running game with the state the join screen shows: *here* (a live event stream), *waiting* (an invite was minted but nobody is
 * connected) or *free* (claimable). The candidates come from the lobby's own
 * human-seat list, so a seat the game does not treat as human is never
 * offered.
 */
function seatRowsOf(room: RoomSummary): SeatRow[] {
  const seats = room.lobby.humanSeats?.length
    ? [...room.lobby.humanSeats]
    : Array.from({ length: room.lobby.numberOfCivilizations ?? 0 }, (_, i) => i);
  const invited = new Map(room.seats.map((s) => [s.seat, s]));
  const connected = new Set(room.connectedSeats);
  return seats.map((seat) => {
    const record = invited.get(seat);
    return {
      seat,
      color: record?.color ?? room.lobby.playerColors?.[seat] ?? null,
      state: connected.has(seat) ? 'here' : record ? 'waiting' : 'free',
    };
  });
}

type GameSetupModalProps = {
  show: boolean;
  /**
   * Open the shared options dialog over the council. The wizard is the first
   * screen now, so these two are how Settings and the Field Manual stay
   * reachable before a game exists.
   */
  onSettings?: () => void;
  onHelp?: () => void;
  /**
   * Whether the device has a connection. Offline grays the "Play online"
   * choice out and keeps the wizard on the local table — the online room
   * lives inside this step now, so there is nothing to fall back to.
   */
  online?: boolean;
  onStart: (settings: {
    playerCivilization: number;
    difficulty: string;
    numberOfCivilizations: number;
    mapType: string;
    devMode: boolean;
    mapWidth?: number;
    mapHeight?: number;
    landMass: number;
    temperature: number;
    climate: number;
    age: number;
    gameMode?: 'single' | 'hotseat';
    humanPlayerIds?: number[];
    playerCivilizations?: (number | null)[];
    playerColors?: (string | null)[];
    playerSpawns?: (number | null)[];
    fixedAlliances?: boolean;
    teamAssignments?: number[];
  }) => void;
};

/**
 * One row of the setup lobby: who this seat is, in every way the player can
 * set it before the first turn. Slot 0 is "you".
 */
type SetupPlayer = {
  /** CIVILIZATIONS index, or `-1` for a random unused nation. */
  civIndex: number;
  isHuman: boolean;
  /**
   * Only meaningful while `isHuman`: `false` = a **Human Hot Seat** (this
   * device, taking turns), `true` = a **Human Online** (their own device,
   * over the network). The seat types imply how the game starts: any online
   * seat makes it an online game.
   */
  online: boolean;
  /** '' = the faction's own colour; otherwise a per-seat override. */
  color: string;
  /** Team index (only meaningful with fixed alliances on). */
  team: number;
  /** `-1` = Auto; otherwise the 0-based spawn-point index (west → east). */
  spawn: number;
};

/**
 * The war council — the fullscreen room where the player takes the seat
 * above the board before the first turn exists.
 *
 * Not a floating dialog: a fixed, full-viewport command screen (sky, map
 * table, sealed orders). The player is the mind above the board; this screen
 * is where they claim the chair.
 *
 * e2e contract (do not rename): the load-bearing strings ("Zivilisation 1",
 * "Choose Your Civilization" / "Fine-tune Your Challenge", "Your Setup",
 * "Next →" / "← Previous" / "🏛️ Start Game") live in the English dictionary
 * (`setup.*`), so with the default language the rendered text is identical.
 * Additionally: .setup-civ-card · .setup-footer · .setup-footer__selected-value
 * · .setup-summary · .setup-summary-title · LAST select.setup-setting__control
 * = map preset.
 */

function isStaticMapType(mapType: string): boolean {
  return FIXED_MAP_TYPES.has(mapType);
}

/**
 * Whether the world-shaping sliders (land mass, temperature, climate, age)
 * change the world for this map type.
 *
 * The engine has FOUR world generators, and only one of them reads those four
 * settings:
 *
 *  - `MapGenerator.generate()` — the 8-stage procedural one used by
 *    NORMAL_SKIRMISH, CLOSEUP_1V1, CLOSEUP_BEATUP, NO_SETTLERS, MANY_CITIES,
 *    TECH_LEVEL_10, ALL_UNITS and both AI-vs-AI procedural maps. All four
 *    sliders shape it (stages 1–6).
 *  - `MapGenerator.generateWaterOnly()` — NAVAL_CLOSEUP's all-ocean world. It
 *    writes one terrain and draws resources; every slider is inert.
 *  - `MapGenerator.generateFromStatic()` — the hand-authored maps (EARTH and
 *    both archipelago scenarios). The terrain is read from a JSON file. The
 *    only thing that varies is how many rivers `stage5_Rivers` draws, and that
 *    is a function of landMass + climate — a sprinkle, not a world setting.
 *
 * A slider that does nothing is a promise the engine does not keep, so the
 * dialog asks the generator's own trigger instead of imagining. Keep in sync
 * with the `staticMapType` list in `GameEngine` and the branch table in
 * `MapGenerator`.
 */
function worldShapingSettingsHaveEffect(mapType: string): boolean {
  return !FIXED_MAP_TYPES.has(mapType);
}

/**
 * Whether the Dev-Mode toggle has an effect. AI-vs-AI maps force it on (an
 * unwatchable spectator game is not a game), and so does a setup with no
 * human seat — in both cases the checkbox is a switch that cannot be
 * switched. `humanSeatCount` is the live count from the lobby.
 */
function devModeSettingHasEffect(mapType: string, humanSeatCount: number): boolean {
  return !isAutoScenario(mapType) && humanSeatCount > 0;
}

/**
 * The map size chooser — a true-scale world preview plus a preset ladder,
 * sliders and live statistics.
 *
 * The preview measures its own stage (ResizeObserver) and renders every
 * world at one constant scale, so a 24×16 duel visibly is a tenth of a
 * 240×150 epic: what the player drags is what the engine generates. The
 * dashed ghost is the standard 80×50 world (or the preset under the
 * pointer), always at the same scale.
 */
type MapSizeToolProps = {
  width: number;
  height: number;
  /** Civilizations in play — the density stat divides the world by this. */
  civCount: number;
  onChange: (width: number, height: number) => void;
};

/** Stage size assumed until the ResizeObserver reports the real content box. */
const STAGE_FALLBACK_WIDTH = 296;
const STAGE_FALLBACK_HEIGHT = 168;

type MapSizeFieldProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (next: number) => void;
};

/**
 * One dimension row: a range for the sweep, a number box for the exact
 * figure. The box edits a draft string while focused and commits on blur or
 * Enter, so typing "50" is never interrupted by the controlled value
 * clamping an intermediate "5".
 */
function MapSizeField({ label, value, min, max, onCommit }: MapSizeFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);

  const commitDraft = () => {
    if (draft === null) return;
    const text = draft.trim();
    setDraft(null);
    if (text === '') return;
    onCommit(Number(text));
  };

  return (
    <label className="map-size-tool__field">
      <span className="map-size-tool__field-label">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={1}
        value={value}
        onChange={(e) => onCommit(Number(e.currentTarget.value))}
        aria-label={label}
      />
      <input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        value={draft ?? String(value)}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onBlur={commitDraft}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commitDraft();
        }}
        className="map-size-tool__number"
        aria-label={label}
      />
    </label>
  );
}

function MapSizeTool({ width, height, civCount, onChange }: MapSizeToolProps) {
  const { t, formatNumber } = useTranslation();
  const [hoverPresetId, setHoverPresetId] = useState<string | null>(null);
  const [aspectLocked, setAspectLocked] = useState(false);
  const lockRatioRef = useRef(width / Math.max(1, height));
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageBox, setStageBox] = useState({
    width: STAGE_FALLBACK_WIDTH,
    height: STAGE_FALLBACK_HEIGHT,
  });

  // Measure the stage: one constant pixels-per-tile scale for the whole
  // tool, which is what makes two worlds comparable at a glance.
  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      setStageBox({ width: rect.width, height: rect.height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const scale = Math.min(
    stageBox.width / MAP_DIM_MAX_WIDTH,
    stageBox.height / MAP_DIM_MAX_HEIGHT,
  );

  const commit = useCallback(
    (nextWidth: number, nextHeight: number) =>
      onChange(clampMapWidth(nextWidth), clampMapHeight(nextHeight)),
    [onChange],
  );

  const setWidth = (raw: number) => {
    const nextW = clampMapWidth(raw);
    commit(nextW, aspectLocked ? nextW / lockRatioRef.current : height);
  };

  const setHeight = (raw: number) => {
    const nextH = clampMapHeight(raw);
    commit(aspectLocked ? nextH * lockRatioRef.current : width, nextH);
  };

  const applyPreset = (preset: MapSizePreset) => {
    // A preset is a statement about both axes — it re-anchors the locked
    // ratio instead of being squeezed through the old one.
    lockRatioRef.current = preset.width / preset.height;
    setHoverPresetId(null);
    commit(preset.width, preset.height);
  };

  const toggleLock = () => {
    if (aspectLocked) {
      setAspectLocked(false);
      return;
    }
    lockRatioRef.current = width / Math.max(1, height);
    setAspectLocked(true);
  };

  const activePreset = presetForSize(width, height);
  const hoveredPreset = hoverPresetId
    ? MAP_SIZE_PRESETS.find((p) => p.id === hoverPresetId) ?? null
    : null;
  const ghost =
    hoveredPreset && (hoveredPreset.width !== width || hoveredPreset.height !== height)
      ? { kind: 'preset' as const, width: hoveredPreset.width, height: hoveredPreset.height }
      : !hoveredPreset && (width !== STANDARD_MAP_WIDTH || height !== STANDARD_MAP_HEIGHT)
        ? { kind: 'standard' as const, width: STANDARD_MAP_WIDTH, height: STANDARD_MAP_HEIGHT }
        : null;

  const tiles = mapTiles(width, height);
  const factorLabel = sizeFactorLabel(width, height);
  const perCiv = tilesPerCiv(width, height, civCount);

  return (
    <div
      className="map-size-tool"
      role="group"
      aria-label={t('setup.mapSizeTitle')}
    >
      <div className="map-size-tool__stage-col">
        <div className="map-size-tool__stage" ref={stageRef} aria-hidden="true">
          <div
            className="map-size-tool__map"
            style={{ width: width * scale, height: height * scale }}
          >
            <div className="map-size-tool__grid" />
            {ghost && (
              <div
                className={`map-size-tool__ghost map-size-tool__ghost--${ghost.kind}`}
                style={{ width: ghost.width * scale, height: ghost.height * scale }}
              />
            )}
          </div>
        </div>
        <div className="map-size-tool__stage-foot">
          <div className="map-size-tool__readout" aria-hidden="true">
            {width}
            <span className="map-size-tool__times">×</span>
            {height}
          </div>
          <p className="map-size-tool__legend">
            <span className="map-size-tool__legend-swatch" aria-hidden="true" />
            {t('setup.sizeLegend')}
          </p>
        </div>
      </div>

      <div className="map-size-tool__panel">
        <div
          className="map-size-tool__presets"
          role="group"
          aria-label={t('setup.sizePresets')}
        >
          {MAP_SIZE_PRESETS.map((preset) => {
            const isActive = activePreset?.id === preset.id;
            const preview = () => setHoverPresetId(preset.id);
            const unpreview = () =>
              setHoverPresetId((current) => (current === preset.id ? null : current));
            return (
              <button
                key={preset.id}
                type="button"
                className={`map-size-tool__chip${isActive ? ' is-active' : ''}`}
                aria-pressed={isActive}
                onClick={() => applyPreset(preset)}
                onMouseEnter={preview}
                onMouseLeave={unpreview}
                onFocus={preview}
                onBlur={unpreview}
              >
                <span className="map-size-tool__chip-name">{t(preset.labelKey)}</span>
                <span className="map-size-tool__chip-dims">
                  {preset.width}×{preset.height}
                </span>
              </button>
            );
          })}
        </div>

        <div className="map-size-tool__sliders">
          <MapSizeField
            label={t('setup.sizeWidth')}
            value={width}
            min={MAP_DIM_MIN_WIDTH}
            max={MAP_DIM_MAX_WIDTH}
            onCommit={setWidth}
          />
          <MapSizeField
            label={t('setup.sizeHeight')}
            value={height}
            min={MAP_DIM_MIN_HEIGHT}
            max={MAP_DIM_MAX_HEIGHT}
            onCommit={setHeight}
          />
          <button
            type="button"
            className="map-size-tool__lock"
            aria-pressed={aspectLocked}
            onClick={toggleLock}
          >
            {t('setup.sizeLock')}
          </button>
        </div>

        <div className="map-size-tool__stats">
          <span className="map-size-tool__stat">
            <strong>{formatNumber(tiles)}</strong>
            {t('setup.sizeTiles')}
          </span>
          <span className="map-size-tool__stat">
            <strong>{factorLabel}×</strong>
            {t('setup.sizeVsStandard')}
          </span>
          <span className="map-size-tool__stat">
            <strong>{formatNumber(perCiv)}</strong>
            {t('setup.sizePerCiv')}
          </span>
        </div>
      </div>
    </div>
  );
}

function GameSetupModal({ show, onStart, onSettings, onHelp, online = true }: GameSetupModalProps) {
  // Subscribes the whole wizard to language changes.
  const { t, language, setLanguage } = useTranslation();
  // Drag-to-scroll on empty areas of the war table (desktop convenience).
  const bodyRef = useRef<HTMLDivElement>(null);
  const isPanningRef = useRef(false);
  const capturedRef = useRef(false);
  const panStartRef = useRef<{ x: number; y: number; scrollTop: number; scrollLeft: number } | null>(null);

  const isInteractive = useCallback((target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return true;
    // Controls routinely wrap their label in spans, so look up the tree, not
    // just at the pressed tag.
    if (target.closest('button, select, input, textarea, a, label, option, summary')) return true;
    return !!target.closest(
      '.setup-civ-card, .setup-summary, .setup-nameplate, .setup-footer, .setup-dossier',
    );
  }, []);

  const handleBodyPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (isInteractive(e.target)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = bodyRef.current;
    if (!el) return;
    isPanningRef.current = true;
    capturedRef.current = true;
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
    };
    el.classList.add('is-panning');
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events — pan still works via container handlers */
    }
  }, [isInteractive]);

  const handleBodyPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!isPanningRef.current || !panStartRef.current) return;
    const el = bodyRef.current;
    if (!el) return;
    const dx = e.clientX - panStartRef.current.x;
    const dy = e.clientY - panStartRef.current.y;
    el.scrollTop = panStartRef.current.scrollTop - dy;
    el.scrollLeft = panStartRef.current.scrollLeft - dx;
  }, []);

  const handleBodyPointerEnd = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capturedRef.current) {
      const el = bodyRef.current;
      el?.classList.remove('is-panning');
      try {
        el?.releasePointerCapture?.(e.pointerId);
      } catch {
        /* ignore */
      }
    }
    isPanningRef.current = false;
    capturedRef.current = false;
    panStartRef.current = null;
  }, []);

  const [currentStep, setCurrentStep] = useState(1);
  /**
   * Step-two entry: set up a fresh game here, or take a seat in one that is
   * already running. Both live in this same step — no page swap.
   */
  const [entry, setEntry] = useState<'new' | 'join'>('new');
  /**
   * Is the game server answering? The online human-player type needs this
   * *and* a connection, so it is probed while step two is on screen.
   */
  const [serverState, setServerState] = useState<'checking' | 'up' | 'down'>('checking');
  /** Set once the room exists: the invite links replace the Start button. */
  const [createdRoom, setCreatedRoom] = useState<LobbyResult | null>(null);
  /**
   * The seats that actually got an invite. The LAST human seat is never
   * invited — it stays open for the join list, so a room created here is
   * always joinable.
   */
  const [invitedSeats, setInvitedSeats] = useState<number[]>([]);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  /** The "Join a running game" list. */
  const [joinList, setJoinList] = useState<RoomSummary[] | null>(null);
  const [joinLoading, setJoinLoading] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinNonce, setJoinNonce] = useState(0);
  const [selectedRoom, setSelectedRoom] = useState<string | null>(null);
  // The nation the wizard opens on follows the browser's own language, which
  // is the only thing that knows whether you are en-US or en-GB — the game
  // language has already thrown the region away. Unrouted browsers keep the
  // standing default.
  const [selectedCiv, setSelectedCiv] = useState(() => defaultNationIndexForBrowser());
  const [difficulty, setDifficulty] = useState('PRINCE');
  const [numCivilizations, setNumCivilizations] = useState(2);
  const [mapType, setMapType] = useState('NORMAL_SKIRMISH');
  const [devMode, setDevMode] = useState(false);
  const [landMass, setLandMass] = useState(1);
  const [temperature, setTemperature] = useState(1);
  const [climate, setClimate] = useState(1);
  const [age, setAge] = useState(1);
  const [mapWidth, setMapWidth] = useState(80);
  const [mapHeight, setMapHeight] = useState(50);
  // ── Players lobby ────────────────────────────────────────────────────
  // One row per civilization slot — the single place that decides who is
  // human, what faction they play, their colour, team and spawn (the C&C-style
  // lobby). Slot 0 is "you" and mirrors the step-1 banner.
  const [players, setPlayers] = useState<SetupPlayer[]>(() =>
    Array.from({ length: numCivilizations }, (_, slot) => ({
      civIndex: slot === 0 ? selectedCiv : -1,
      isHuman: slot === 0,
      online: false,
      color: '',
      team: slot % 2,
      spawn: -1,
    })),
  );

  // Fixed alliances (locked teams) — the game rule; it only decides whether
  // the Team column means anything. Team indices are per civilization SLOT.
  const [fixedAlliances, setFixedAlliances] = useState(false);
  const [teamCount, setTeamCount] = useState(2);
  // Spawn points: only meaningful on fixed maps that ship hand-placed start
  // positions. `random` = the engine scatters/shuffles starts; `fixed` = each
  // seat picks one of the map's numbered points.
  const [spawnMode, setSpawnMode] = useState<'random' | 'fixed'>('random');
  const maxTeams = Math.max(2, Math.min(4, numCivilizations - 1));

  // AI-vs-AI scenarios are unwatchable without Dev Mode — force it on.
  useEffect(() => {
    if (isAutoScenario(mapType)) setDevMode(true);

    // Preset sizes mirror GameEngine defaults. Custom dimensions are separate
    // (see DEFAULT_MAP_PRESETS) so changing a map type restores its own base.
    const presets: Record<string, [number, number]> = {
      NORMAL_SKIRMISH: [80, 50],
      EARTH: [180, 90],
      CLOSEUP_1V1: [20, 20],
      CLOSEUP_BEATUP: [20, 20],
      NAVAL_CLOSEUP: [20, 20],
      NO_SETTLERS: [80, 50],
      MANY_CITIES: [80, 50],
      TECH_LEVEL_10: [80, 50],
      ALL_UNITS: [80, 50],
      AI_VS_AI: [40, 40],
      AI_VS_AI_SMALL: [16, 26],
      AI_VS_AI_NAVAL: [96, 60],
      AEGEAN_CAMPAIGN: [96, 60],
    };
    const next = presets[mapType] ?? [80, 50];
    setMapWidth(next[0]);
    setMapHeight(next[1]);
  }, [mapType]);

  // Resize the roster when the number of civilizations changes. Existing rows
  // are kept exactly as the player left them; only new seats get defaults.
  useEffect(() => {
    setPlayers((prev) => {
      if (prev.length === numCivilizations) return prev;
      return Array.from({ length: numCivilizations }, (_, slot) => prev[slot] ?? {
        civIndex: slot === 0 ? selectedCiv : -1,
        isHuman: slot === 0,
        online: false,
        color: '',
        team: slot % 2,
        spawn: -1,
      });
    });
  }, [numCivilizations, selectedCiv]);

  // Seat 0's faction is the step-1 banner pick: mirror it into the roster so
  // the table and the dossier never disagree.
  useEffect(() => {
    setPlayers((prev) => {
      if (!prev[0] || prev[0].civIndex === selectedCiv) return prev;
      const next = [...prev];
      next[0] = { ...next[0], civIndex: selectedCiv };
      return next;
    });
  }, [selectedCiv]);

  // A fixed-alliance game needs at least three civs: with two there is no
  // third party to ally against, and every "team" would be a singleton.
  useEffect(() => {
    if (numCivilizations < 3 && fixedAlliances) setFixedAlliances(false);
  }, [numCivilizations, fixedAlliances]);

  // Keep the team count inside what the current civilization count can
  // support (at least one team must have two members).
  useEffect(() => {
    setTeamCount((count) => Math.min(count, maxTeams));
  }, [maxTeams]);

  // ── Derived ─────────────────────────────────────────────────────────
  const humanSeats = players.map((p, i) => (p.isHuman ? i : -1)).filter((i) => i >= 0);
  const derivedGameMode: 'single' | 'hotseat' = humanSeats.length > 1 ? 'hotseat' : 'single';
  /**
   * The seat types ARE the where-to-play choice: one seat marked *Human
   * Online* makes the whole game an online one (everyone plays through the
   * room), all-hot-seat stays on this device.
   */
  const wantsOnline = players.some((p) => p.isHuman && p.online);

  // A game with no human seat is a spectator game: Dev Mode is FORCED on (the
  // whole map must be observable, and nothing waits for a player), exactly
  // like an AI-vs-AI scenario. Mirrored in GameEngine.initialize so every
  // caller gets the same rule.
  useEffect(() => {
    if (humanSeats.length === 0) setDevMode(true);
  }, [humanSeats]);
  const teamAssignments = players.map((p) => p.team);
  const teamValidation = validateTeamAssignments(
    teamAssignments.slice(0, numCivilizations),
    numCivilizations,
  );
  const teamSetupValid = !fixedAlliances || teamValidation.ok;
  const teamSizes = useMemo(() => {
    const sizes = new Array(Math.max(2, teamCount)).fill(0) as number[];
    for (let slot = 0; slot < players.length; slot++) {
      const team = players[slot]?.team ?? 0;
      if (team >= 0 && team < sizes.length) sizes[team] += 1;
    }
    return sizes;
  }, [players, teamCount]);

  // ── Roster editors ──────────────────────────────────────────────────
  const setPlayer = (slot: number, patch: Partial<SetupPlayer>) => {
    setPlayers((prev) => prev.map((p, i) => (i === slot ? { ...p, ...patch } : p)));
  };

  /** Lay every seat's team out evenly across `count` teams. */
  const balanceTeams = (count: number) => {
    setTeamCount(count);
    setPlayers((prev) => prev.map((p, slot) => ({ ...p, team: slot % count })));
  };

  // ── Spawn points ────────────────────────────────────────────────────
  // Only fixed maps ship hand-placed start positions; generated worlds scatter
  // starts, so a numbered spawn would mean nothing there.
  const spawnPointCount = staticMapForMapType(mapType)?.startPositions?.length ?? 0;
  const hasFixedSpawns = spawnPointCount > 0;
  const showSpawnCol = hasFixedSpawns && spawnMode === 'fixed';

  /**
   * Switch between Random (engine shuffles/scatters starts) and Fixed (each
   * seat picks a numbered point). Entering Fixed seeds every seat with a
   * distinct point so the game is immediately valid; Random clears them so the
   * engine takes over.
   */
  const changeSpawnMode = (mode: 'random' | 'fixed') => {
    setSpawnMode(mode);
    setPlayers((prev) => prev.map((p, slot) => ({
      ...p,
      spawn: mode === 'fixed' && spawnPointCount > 0 ? slot % spawnPointCount : -1,
    })));
  };

  // Faction colour helpers. `<input type="color">` wants #rrggbb, but the
  // nation palette carries 8-digit hex — normalise so the picker opens right.
  const toColorInput = (color: string): string => {
    const hex = (color || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(hex)) return hex;
    if (/^#[0-9a-fA-F]{8}$/.test(hex)) return hex.slice(0, 7);
    return '#888888';
  };
  const factionColor = (civIndex: number): string =>
    (civIndex >= 0 ? CIVILIZATIONS[civIndex]?.color : null) ?? '#888888';
  const rowColor = (p: SetupPlayer): string =>
    (p.color || '').trim() ? p.color : factionColor(p.civIndex);

  /** Grid template for header + rows: Player·Color·Faction·Team (+Spawn). */
  const lobbyColumns = ['1.15fr', '5.4rem', '1.95fr', '7rem']
    .concat(showSpawnCol ? ['7rem'] : [])
    .join(' ');

  const totalSteps = 2;
  const isFinalStep = currentStep === totalSteps;

  const difficultyOptions = useMemo<Array<{ id: string; label: string }>>(
    () => Object.entries(DIFFICULTY_LEVELS).map(([id, data]) => ({ id, label: data.name })),
    []
  );

  const civIcons = useMemo<Record<string, React.ReactNode>>(
    () =>
      CIVILIZATIONS.reduce(
        (acc, civ) => {
          let iconNode: React.ReactNode = civ.icon;
          if (typeof civ.icon === 'string') {
            const glyphCount = Array.from(civ.icon).length;
            const fontSize = glyphCount > 1 ? '24px' : '36px';
            iconNode = <span style={{ fontSize }}>{civ.icon}</span>;
          }
          if (civ.name === 'Egyptians') iconNode = <span className="civ-icon-egypt">{iconNode}</span>;
          if (civ.name === 'Russians') iconNode = <span className="civ-icon-russia">{iconNode}</span>;
          if (civ.name === 'Zulus') iconNode = <span className="civ-icon-zulu">{iconNode}</span>;
          acc[civ.name] = iconNode;
          return acc;
        },
        {} as Record<string, React.ReactNode>
      ),
    []
  );

  // Plain-text glyphs for `<option>` labels. A native `<option>` may only
  // contain text — never a `<span>` — so the lobby's faction dropdown must not
  // reuse the span-wrapped `civIcons` above. Rendering a span inside an option
  // triggers React's validateDOMNesting warning and produces invalid markup that
  // makes the native popup misbehave.
  const civIconText = useMemo<Record<string, string>>(
    () =>
      CIVILIZATIONS.reduce(
        (acc, civ) => {
          acc[civ.name] = typeof civ.icon === 'string' ? civ.icon : '';
          return acc;
        },
        {} as Record<string, string>
      ),
    []
  );

  const sortedCivilizations = useMemo(() => [...CIVILIZATIONS].sort((a, b) => a.name.localeCompare(b.name)), []);

  const selectedCivData = CIVILIZATIONS[selectedCiv] ?? CIVILIZATIONS[0];
  const difficultyName = translateDynamic(
    `data.difficulty.${difficulty}`,
    undefined,
    DIFFICULTY_LEVELS[difficulty]?.name ?? difficulty,
  );
  const mapTypeLabel = translateDynamic(
    `setup.mapLabel.${mapType}`,
    undefined,
    MAP_TYPE_LABEL_KEYS[mapType] ? t(MAP_TYPE_LABEL_KEYS[mapType]) : mapType,
  );
  const mapTypeBadgePrefix = mapTypeBadge(mapType);
  const mapTypeLabelWithBadge = mapTypeBadgePrefix ? `${mapTypeBadgePrefix} ${mapTypeLabel}` : mapTypeLabel;
  const leaderPortrait = LEADER_PORTRAITS[selectedCivData.leader] ?? null;

  // Slider value words (long forms on the sliders, short forms in the summary).
  const landMassNames = [t('setup.landMass.0'), t('setup.landMass.1'), t('setup.landMass.2')];
  const temperatureNames = [t('setup.temperature.0'), t('setup.temperature.1'), t('setup.temperature.2')];
  const climateNames = [t('setup.climate.0'), t('setup.climate.1'), t('setup.climate.2')];
  const ageNames = [t('setup.age.0'), t('setup.age.1'), t('setup.age.2')];
  const landMassShort = [t('setup.landMassShort.0'), t('setup.landMassShort.1'), t('setup.landMassShort.2')];
  const temperatureShort = [t('setup.temperatureShort.0'), t('setup.temperatureShort.1'), t('setup.temperatureShort.2')];
  const climateShort = [t('setup.climateShort.0'), t('setup.climateShort.1'), t('setup.climateShort.2')];
  const ageShort = [t('setup.ageShort.0'), t('setup.ageShort.1'), t('setup.ageShort.2')];

  const stepCopy =
    currentStep === 1
      ? {
          eyebrow: t('setup.step1Eyebrow'),
          title: t('setup.step1Title'),
          lede: t('setup.step1Lede'),
        }
      : {
          eyebrow: t('setup.step2Eyebrow'),
          title: t('setup.step2Title'),
          lede: t('setup.step2Lede'),
        };

  const nextStep = () => {
    if (currentStep < totalSteps) setCurrentStep(currentStep + 1);
  };

  const prevStep = () => {
    if (currentStep > 1) setCurrentStep(currentStep - 1);
  };

  const handleStart = (): void => {
    // Everything the lobby decides, in slot order. `null` entries mean "the
    // engine picks" — a random unused faction, the nation's own colour, or an
    // auto spawn — so an untouched row behaves exactly like a plain game.
    const humanPlayerIds = humanSeats;
    const playerCivilizations = players.map((p) => (p.civIndex >= 0 ? p.civIndex : null));
    const playerColors = players.map((p) => ((p.color || '').trim() ? p.color : null));
    // Fixed spawn points are only handed to the engine when the map actually
    // ships them AND the player chose Fixed mode; otherwise the engine
    // randomises starts (its original behaviour).
    const playerSpawns = showSpawnCol
      ? players.map((p) => (p.spawn >= 0 ? p.spawn : null))
      : players.map(() => null);
    onStart({
      playerCivilization: selectedCiv,
      difficulty,
      numberOfCivilizations: numCivilizations,
      mapType,
      devMode,
      mapWidth,
      mapHeight,
      landMass,
      temperature,
      climate,
      age,
      gameMode: derivedGameMode,
      humanPlayerIds,
      playerCivilizations,
      playerColors,
      playerSpawns,
      fixedAlliances: fixedAlliances && teamValidation.ok,
      teamAssignments: fixedAlliances && teamValidation.ok
        ? teamAssignments.slice(0, numCivilizations)
        : undefined,
    });
  };

  /**
   * "Where to Play" — the one choice that decides the rest of step two.
   *
   * Offline, the online card is grayed out and inert (its hint says why) and
   * the wizard stays on the local table. Online, the room table replaces the
   * local-only settings *below this same heading*: one page, one flow, no
   * jump to a separate lobby screen.
   */
  // ── Start a new game: on this device, or on the server with invites ────
  const describeRoomError = useCallback((error: unknown): string => {
    const code = roomErrorCode(error);
    if (code === 'NO_FREE_SEAT') return t('setup.joinNoFreeSeat');
    if (code === 'UNREACHABLE') return t('warroom.errorConnect');
    return t('warroom.errorUnknown');
  }, [t]);
  /** Exactly what is on screen right now — the room must not invent settings. */
  const roomFromSettings = () => ({
    mapType,
    mapWidth,
    mapHeight,
    landMass,
    temperature,
    climate,
    age,
    numberOfCivilizations: numCivilizations,
    humanSeats,
    playerCivilizations: players.map((p) => (p.civIndex >= 0 ? p.civIndex : null)),
    playerColors: players.map((p) => ((p.color || '').trim() ? p.color : null)),
    playerSpawns: showSpawnCol
      ? players.map((p) => (p.spawn >= 0 ? p.spawn : null))
      : players.map(() => null),
    difficulty,
    gameMode: derivedGameMode,
    fixedAlliances: fixedAlliances && teamValidation.ok,
    teamAssignments: fixedAlliances && teamValidation.ok
      ? teamAssignments.slice(0, numCivilizations)
      : undefined,
  });

  const startOnlineRoom = async (): Promise<void> => {
    setStarting(true);
    setStartError(null);
    try {
      // One invite per human seat EXCEPT the last: that seat stays open for
      // the join list, so a room created here is always joinable. A solo
      // online game (a single human seat) still invites its own host.
      const seats = humanSeats.length ? humanSeats : [0];
      const invited = seats.length > 1 ? seats.slice(0, -1) : seats;
      const room = await createRoomWithSeats(defaultGameServer(), roomFromSettings(), invited);
      setInvitedSeats(invited);
      setCreatedRoom(room);
    } catch {
      setStartError(t('warroom.errorCreate'));
    } finally {
      setStarting(false);
    }
  };

  const enterCreatedRoom = (): void => {
    if (!createdRoom) return;
    // Seat 0 is this player's own seat — the links above go to the others.
    window.location.href = remoteJoinUrl(
      createdRoom.roomId, 0, createdRoom.tokens['0'] ?? null, createdRoom.baseUrl,
    );
  };

  // ── Is the server there? ────────────────────────────────────────────────
  // The online human-player type needs a connection *and* a server that
  // answers, so probe it while step two is on screen. `/health` is the same
  // origin the join list uses, and the game server allows cross-origin GETs.
  useEffect(() => {
    if (currentStep !== 2) return;
    if (!online) {
      setServerState('down');
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setServerState('checking');
    fetch(`${defaultGameServer()}/health`, { signal: controller.signal })
      .then((response) => {
        if (!cancelled) setServerState(response.ok ? 'up' : 'down');
      })
      .catch(() => {
        if (!cancelled) setServerState('down');
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [currentStep, online]);

  /** Both conditions for playing online: the wire and the server. */
  const canPlayOnline = online && serverState === 'up';

  /** Why the online choices are off — shown where their info text would be. */
  const onlineUnavailableReason = !online
    ? t('setup.modeOnlineOffline')
    : serverState === 'checking'
      ? t('setup.checkingServer')
      : t('setup.modeOnlineNoServer');

  /**
   * One button, three seat states: AI → Human Hot Seat (this device) → Human
   * Online (their own device) → AI. Online is skipped when it cannot be had,
   * so the cycle never lands on a game this machine cannot start.
   *
   * ANY seat may be cycled — including seat 0 ("you"): a game with no human
   * seat at all is a spectator game the setup may start (Dev Mode is then
   * forced on, and the engine plays every civ). With humans present, seat 0
   * stays the primary perspective.
   */
  const cycleSeatKind = (slot: number): void => {
    setPlayers((prev) => prev.map((p, i) => {
      if (i !== slot) return p;
      if (!p.isHuman) return { ...p, isHuman: true, online: false };
      if (!p.online) {
        return canPlayOnline
          ? { ...p, online: true }
          : { ...p, isHuman: false, online: false };
      }
      return { ...p, isHuman: false, online: false };
    }));
  };

  // ── Join a running game ─────────────────────────────────────────────────
  // Losing the connection or the server drops a half-made online choice and
  // puts the player back on the local door — never a dead panel.
  useEffect(() => {
    if (canPlayOnline) return;
    // No wire, no server: nobody is playing over the network — and the join
    // door goes with it.
    setPlayers((prev) => (prev.some((p) => p.online)
      ? prev.map((p) => (p.online ? { ...p, online: false } : p))
      : prev));
    setEntry((current) => (current === 'join' ? 'new' : current));
  }, [canPlayOnline]);

  useEffect(() => {
    if (entry !== 'join') return;
    let cancelled = false;
    setJoinLoading(true);
    setJoinError(null);
    listRooms()
      .then((rooms) => {
        if (cancelled) return;
        setJoinList(rooms);
        setSelectedRoom((current) =>
          (current && rooms.some((room) => room.id === current) ? current : null));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setJoinError(describeRoomError(error));
      })
      .finally(() => {
        if (!cancelled) setJoinLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [entry, joinNonce, t, describeRoomError]);

  const selectedRoomData = joinList?.find((room) => room.id === selectedRoom) ?? null;

  const doJoin = async (): Promise<void> => {
    if (!selectedRoomData) return;
    setStarting(true);
    setJoinError(null);
    try {
      const { seat, token } = await joinRoom(selectedRoomData.id);
      window.location.href = remoteJoinUrl(selectedRoomData.id, seat, token);
    } catch (error) {
      setJoinError(describeRoomError(error));
      setStarting(false);
    }
  };

  /**
   * What do you want to do: a fresh table, or one that is already running.
   * Joining needs a connection, so it grays out offline.
   */
  const entryChoice = (
    <div className="gm-section">
      <div className="gm-section-title">{t('setup.entryTitle')}</div>
      <div className="setup-mode-grid">
        <button
          type="button"
          className={`setup-mode-card${entry === 'new' ? ' is-active' : ''}`}
          aria-pressed={entry === 'new'}
          onClick={() => setEntry('new')}
        >
          <span className="setup-mode-card__icon" aria-hidden="true">🎲</span>
          <strong>{t('setup.entryNew')}</strong>
          <small>{t('setup.entryNewHint')}</small>
        </button>
        <button
          type="button"
          className={`setup-mode-card${entry === 'join' ? ' is-active' : ''}${canPlayOnline ? '' : ' is-disabled'}`}
          aria-pressed={entry === 'join'}
          aria-disabled={!canPlayOnline}
          disabled={!canPlayOnline}
          onClick={() => {
            if (canPlayOnline) setEntry('join');
          }}
        >
          <span className="setup-mode-card__icon" aria-hidden="true">🌐</span>
          <strong>{t('setup.entryJoin')}</strong>
          <small>{canPlayOnline ? t('setup.entryJoinHint') : onlineUnavailableReason}</small>
        </button>
      </div>
    </div>
  );

  /**
   * How the humans play: side by side at this device (hot seat), or each on
   * their own over the network. Hovering — or focusing — a type shows what it
   * means; the online one is only selectable while the server answers and the
   * device is online, and says which of the two is missing otherwise.
   */
  /** Once the room exists, the links are the next step — not another form. */
  const inviteSection = createdRoom ? (
    <>
      <InviteLinks
        result={createdRoom}
        seats={invitedSeats}
        hint={humanSeats.length > 1 ? t('warroom.roomReadyHint') : t('setup.onlyOneHuman')}
      />
      {humanSeats.length > invitedSeats.length && (
        <p className="setup-setting__hint">{t('setup.inviteOpenSeat')}</p>
      )}
    </>
  ) : null;

  // What a joiner needs before taking a seat: the same card the start screen
  // seals its orders with, fed from the room's own settings — plus how far the
  // game already is and its seed, the two things only a joined game has.
  const joinLobby = selectedRoomData?.lobby ?? {};
  const joinMapType = joinLobby.mapType ?? 'EARTH';
  const joinMapLabel = MAP_TYPE_LABEL_KEYS[joinMapType]
    ? t(MAP_TYPE_LABEL_KEYS[joinMapType])
    : joinMapType;
  const joinMapBadge = mapTypeBadge(joinMapType);
  const joinSize = joinLobby.mapWidth && joinLobby.mapHeight
    ? `${joinLobby.mapWidth}×${joinLobby.mapHeight} ${t('setup.sizeTiles')}`
    : '—';
  const joinDifficulty = joinLobby.difficulty ?? 'PRINCE';
  const joinCivs = joinLobby.numberOfCivilizations ?? 0;
  const joinTeams = new Set(joinLobby.teamAssignments ?? []).size;
  const joinLandMass = joinLobby.landMass ?? 1;
  const joinTemperature = joinLobby.temperature ?? 1;
  const joinClimate = joinLobby.climate ?? 1;
  const joinAge = joinLobby.age ?? 1;

  const joinSection = (
    <>
      <div className="gm-section">
        <div className="gm-section-title setup-join__title">
          <span>{t('setup.joinTitle')}</span>
          <button
            type="button"
            className="setup-join__refresh"
            onClick={() => setJoinNonce((n) => n + 1)}
            disabled={joinLoading}
          >
            {t('setup.joinRefresh')}
          </button>
        </div>
        {joinLoading && <p className="setup-setting__hint">{t('setup.joinLoading')}</p>}
        {joinError && <div className="war-lobby__error" role="alert">{joinError}</div>}
        {!joinLoading && !joinError && (joinList?.length ?? 0) === 0 && (
          <p className="setup-setting__hint">{t('setup.joinEmpty')}</p>
        )}
        <div className="setup-join__list">
          {(joinList ?? []).map((room) => (
            <button
              key={room.id}
              type="button"
              className={`setup-join__game${selectedRoom === room.id ? ' is-selected' : ''}`}
              aria-pressed={selectedRoom === room.id}
              onClick={() => setSelectedRoom(room.id)}
            >
              <span className="setup-join__id">{room.id}</span>
              <span className="setup-join__meta">
                {t('common.turn', { turn: room.turn })} ·{' '}
                {room.lobby.numberOfCivilizations ?? '?'} {t('setup.joinCivs')} ·{' '}
                {translateDynamic(`data.difficulty.${room.lobby.difficulty ?? 'PRINCE'}`,
                  undefined, room.lobby.difficulty ?? 'PRINCE')}
              </span>
              <span className="setup-join__taken">
                {t('setup.joinSeatsTaken', {
                  taken: room.seats.length,
                  total: room.lobby.humanSeats?.length
                    ?? room.lobby.numberOfCivilizations
                    ?? 0,
                })}
              </span>
            </button>
          ))}
        </div>
      </div>

      {selectedRoomData && (
        <div className="gm-section">
          <div className="setup-summary" aria-label={t('setup.joinSummaryTitle')}>
            <div className="setup-summary-header">
              <h4 className="setup-summary-title">{t('setup.joinSummaryTitle')}</h4>
            </div>
            <div className="setup-summary-grid">
              <div className="setup-summary-item">
                <span className="label">{t('setup.mapType')}</span>
                <span className="value">{joinMapBadge}{joinMapLabel}</span>
              </div>
              <div className="setup-summary-item">
                <span className="label">{t('setup.mapSizeTitle')}</span>
                <span className="value">{joinSize}</span>
              </div>
              {worldShapingSettingsHaveEffect(joinMapType) && (
                <>
                  <div className="setup-summary-item">
                    <span className="label">{t('setup.landMass')}</span>
                    <span className="value">{landMassShort[joinLandMass]}</span>
                  </div>
                  <div className="setup-summary-item">
                    <span className="label">{t('setup.temperature')}</span>
                    <span className="value">{temperatureShort[joinTemperature]}</span>
                  </div>
                  <div className="setup-summary-item">
                    <span className="label">{t('setup.climate')}</span>
                    <span className="value">{climateShort[joinClimate]}</span>
                  </div>
                  <div className="setup-summary-item">
                    <span className="label">{t('setup.age')}</span>
                    <span className="value">{ageShort[joinAge]}</span>
                  </div>
                </>
              )}
              <div className="setup-summary-item">
                <span className="label">{t('setup.summaryCivilizations')}</span>
                <span className="value">{joinCivs || '—'}</span>
              </div>
              <div className="setup-summary-item">
                <span className="label">{t('setup.difficulty')}</span>
                <span className="value">
                  {translateDynamic(`data.difficulty.${joinDifficulty}`, undefined, joinDifficulty)}
                </span>
              </div>
              {joinLobby.fixedAlliances && joinTeams > 0 && (
                <div className="setup-summary-item">
                  <span className="label">{t('setup.teams.summary')}</span>
                  <span className="value">
                    {t('setup.teams.summaryValue', { teams: joinTeams, civs: joinCivs })}
                  </span>
                </div>
              )}
              {/* The two only a joined game can show: how far it has already
                  run, and the seed that made this world. */}
              <div className="setup-summary-item">
                <span className="label">{t('common.turn', { turn: '' }).trim()}</span>
                <span className="value">{selectedRoomData.turn}</span>
              </div>
              {typeof joinLobby.seed === 'number' && (
                <div className="setup-summary-item">
                  <span className="label">{t('setup.seedLabel')}</span>
                  <span className="value">{joinLobby.seed}</span>
                </div>
              )}
            </div>
          </div>

          <div className="gm-section-title">{t('setup.players.title')}</div>
          <ul className="setup-join__seats">
            {seatRowsOf(selectedRoomData).map((row) => (
              <li key={row.seat} className="setup-join__seat">
                <span
                  className="setup-join__seat-dot"
                  aria-hidden="true"
                  style={row.color ? { background: row.color } : undefined}
                />
                <span className="setup-join__seat-name">
                  {row.seat === 0 ? t('warroom.hostSeat') : t('warroom.guestSeat', { n: row.seat })}
                </span>
                <span className={`setup-join__state is-${row.state}`}>
                  {row.state === 'here'
                    ? t('setup.joinSeatHere')
                    : row.state === 'waiting'
                      ? t('setup.joinSeatWaiting')
                      : t('setup.joinSeatFree')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );

  if (!show) return null;

  return (
    <div className="setup-screen" role="dialog" aria-modal="true" aria-label={t('setup.ariaDialog')}>
      {/* Pure-CSS 3D war room, shared with the hub, lobby and pause screens. */}
      <BattleRoomStage />

      <div className="setup-screen__frame">
        {/* Nameplate — the seal of the room */}
        <header className="setup-nameplate">
          <div className="setup-nameplate__left">
            <h2 className="modal-title">🏛️ Zivilisation 1</h2>
          </div>
          <div className="setup-nameplate__right">
            {/* Settings and the Field Manual moved in with the wizard: there
                is no hub screen in front of it to host them any more. */}
            {(onSettings || onHelp) && (
              <div className="setup-nameplate__tools">
                {onSettings && (
                  <button
                    type="button"
                    className="setup-nameplate__tool"
                    onClick={onSettings}
                    aria-label={t('warroom.settings')}
                    title={t('warroom.settings')}
                  >
                    <span aria-hidden="true">⚙️</span>
                  </button>
                )}
                {onHelp && (
                  <button
                    type="button"
                    className="setup-nameplate__tool"
                    onClick={onHelp}
                    aria-label={t('warroom.help')}
                    title={t('warroom.help')}
                  >
                    <span aria-hidden="true">📖</span>
                  </button>
                )}
              </div>
            )}
            <LanguageSwitcher value={language} onChange={setLanguage} compact />
            <span className="setup-nameplate__tag">{t('setup.nameplateTag')}</span>
            <span className="setup-nameplate__steps" aria-hidden="true">
              <span className={`setup-nameplate__dot${currentStep >= 1 ? ' is-on' : ''}`} />
              <span className={`setup-nameplate__dot${currentStep >= 2 ? ' is-on' : ''}`} />
            </span>
          </div>
        </header>

        {/* Scrollable table surface */}
        <div
          className="setup-screen__scroll"
          ref={bodyRef}
          onPointerDown={handleBodyPointerDown}
          onPointerMove={handleBodyPointerMove}
          onPointerUp={handleBodyPointerEnd}
          onPointerCancel={handleBodyPointerEnd}
        >
          <header className="setup-hero">
            <div className="setup-hero__text">
              <div className="setup-hero__eyebrow">{stepCopy.eyebrow}</div>
              <h3
                className="setup-hero__title"
                id={currentStep === 1 ? 'setup-step-civilization' : 'setup-step-settings'}
              >
                {stepCopy.title}
              </h3>
              <p className="setup-hero__lede">{stepCopy.lede}</p>
            </div>
            <div className="setup-hero__rule" aria-hidden="true" />
          </header>

          <div className="setup-content">
            {/* ---- Step 1: banners ---- */}
            {currentStep === 1 && (
              <section className="setup-section setup-section--banners" aria-labelledby="setup-step-civilization">
                {/* Commander's dossier — who you are about to become */}
                <div className="setup-dossier" aria-live="polite">
                  <div className="setup-dossier__seal" aria-hidden="true">
                    {civIcons[selectedCivData.name] ?? selectedCivData.name.charAt(0)}
                  </div>
                  <div className="setup-dossier__body">
                    <span className="setup-dossier__kicker">{t('setup.yourBannerKicker')}</span>
                    <strong className="setup-dossier__name" style={{ color: selectedCivData.color }}>
                      {selectedCivData.name}
                    </strong>
                    <span className="setup-dossier__leader">
                      {t('setup.commanderInChief')} · <strong>{selectedCivData.leader}</strong>
                    </span>
                    <span className="setup-dossier__swatch" style={{ background: selectedCivData.color }} />
                  </div>
                  {/* Leader face, cropped to the head — the third of the portrait */}
                  <div className="setup-dossier__portrait" aria-hidden="true">
                    {leaderPortrait ? (
                      <LeaderPortrait
                        config={leaderPortrait}
                        mood="neutral"
                        size={110}
                        leaderName={selectedCivData.leader}
                      />
                    ) : (
                      <span className="setup-dossier__portrait-fallback">
                        {selectedCivData.leader.slice(0, 1)}
                      </span>
                    )}
                  </div>
                </div>

                <div className="gm-section setup-peoples">
                  <div className="gm-section-title">{t('setup.raiseBanner')}</div>
                  <div className="setup-civ-list" role="list">
                    {sortedCivilizations.map((civ) => {
                      const originalIndex = CIVILIZATIONS.findIndex((orig) => orig.name === civ.name);
                      const isSelected = selectedCiv === originalIndex;
                      const icon = civIcons[civ.name] ?? civ.name.charAt(0);
                      return (
                        <button
                          key={civ.name}
                          type="button"
                          className={`setup-civ-card ${isSelected ? 'is-selected' : ''}`}
                          onClick={() => {
                            if (originalIndex >= 0) setSelectedCiv(originalIndex);
                          }}
                          aria-pressed={isSelected}
                        >
                          <span className="setup-civ-card__seal" aria-hidden="true">
                            ✔
                          </span>
                          <span className="setup-civ-card__icons-row">
                            <span className="setup-civ-card__icon">{icon}</span>
                          </span>
                          <span className="setup-civ-card__name-row">
                            <span className="setup-civ-card__name" style={{ color: civ.color }}>
                              {civ.name}
                            </span>
                          </span>
                          <span className="setup-civ-card__leader-row">
                            <span className="setup-civ-card__leader">{civ.leader}</span>
                          </span>
                          <span className="setup-civ-card__swatch" style={{ background: civ.color }} aria-hidden="true" />
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>
            )}

            {/* ---- Step 2, start a new game: identical settings offline
                 and online — online only adds the invite links. ---- */}
            {currentStep === 2 && entry === 'new' && (
              <section className="setup-section" aria-labelledby="setup-step-settings">
                {entryChoice}

                <div className="gm-section">
                  <div className="gm-section-title">{t('setup.terms')}</div>
                  <div className="setup-settings-grid">
                    <div className="setup-setting">
                      <span className="setup-setting__label">{t('setup.difficulty')}</span>
                      <Form.Select
                        value={difficulty}
                        onChange={(e) => setDifficulty(e.target.value)}
                        className="setup-setting__control"
                        aria-label={t('setup.difficulty')}
                      >
                        {difficultyOptions.map(({ id, label }) => (
                          <option key={id} value={id}>
                            {translateDynamic(`data.difficulty.${id}`, undefined, label)}
                          </option>
                        ))}
                      </Form.Select>
                      <span className="setup-setting__hint">{t('setup.difficultyHint')}</span>
                    </div>

                    <div className="setup-setting">
                      <span className="setup-setting__label">
                        {t('setup.civsCount')} <span className="setup-setting__value">{numCivilizations}</span>
                      </span>
                      <Form.Range
                        min="2"
                        max="7"
                        value={numCivilizations}
                        onChange={(e) => {
                          setNumCivilizations(Number(e.target.value));
                        }}
                        className="setup-setting__control"
                        aria-label={t('setup.civsCount')}
                      />
                      <span className="setup-setting__hint">{t('setup.civsCountHint')}</span>
                    </div>
                  </div>
                </div>

                <div className="gm-section setup-lobby">
                  <div className="gm-section-title">{t('setup.players.title')}</div>
                  <p className="setup-setting__hint">{t('setup.players.lede')}</p>
                  <Form.Check
                    type="checkbox"
                    id="fixedAlliancesCheckbox"
                    label={t('setup.teams.enable')}
                    checked={fixedAlliances}
                    disabled={numCivilizations < 3}
                    onChange={(e) => {
                      const on = e.target.checked;
                      setFixedAlliances(on);
                      if (on) balanceTeams(teamCount);
                    }}
                    className="setup-teams__check"
                  />
                  <p className="setup-setting__hint">
                    {numCivilizations < 3
                      ? t('setup.teams.needThreeCivs')
                      : t('setup.teams.hint')}
                  </p>

                  {fixedAlliances && (
                    <div className="setup-teams__toolbar">
                      <span className="setup-setting__label">{t('setup.teams.count')}</span>
                      <Form.Range
                        min="2"
                        max={maxTeams}
                        value={Math.min(teamCount, maxTeams)}
                        onChange={(e) => balanceTeams(Number(e.target.value))}
                        className="setup-setting__control setup-teams__slider"
                        aria-label={t('setup.teams.count')}
                      />
                      <span className="setup-teams__count-value" aria-live="polite">
                        {t('setup.teams.countValue', { n: teamCount })}
                      </span>
                    </div>
                  )}

                  {/* Spawn points: only fixed maps carry hand-placed start
                      points, so the choice between random and fixed starts is
                      offered there and hidden on generated worlds. */}
                  {hasFixedSpawns && (
                    <div className="setup-lobby__spawn-mode">
                      <span className="setup-setting__label">{t('setup.lobby.spawnMode')}</span>
                      <div
                        className="setup-lobby__segmented"
                        role="radiogroup"
                        aria-label={t('setup.lobby.spawnMode')}
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={spawnMode === 'random'}
                          className={`setup-lobby__seg ${spawnMode === 'random' ? 'is-active' : ''}`}
                          onClick={() => changeSpawnMode('random')}
                        >
                          {t('setup.lobby.random')}
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={spawnMode === 'fixed'}
                          className={`setup-lobby__seg ${spawnMode === 'fixed' ? 'is-active' : ''}`}
                          onClick={() => changeSpawnMode('fixed')}
                        >
                          {t('setup.lobby.spawnFixed')}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* The lobby — every seat, every way the player sets it up.
                      Faction, colour, team and spawn are each live controls. */}
                  <div className="setup-lobby__table" role="table" aria-label={t('setup.players.title')}>
                    <div className="setup-lobby__head" role="row" style={{ gridTemplateColumns: lobbyColumns }}>
                      <span role="columnheader">{t('setup.lobby.colPlayer')}</span>
                      <span role="columnheader">{t('setup.lobby.colColor')}</span>
                      <span role="columnheader">{t('setup.lobby.colFaction')}</span>
                      <span role="columnheader">{t('setup.lobby.colTeam')}</span>
                      {showSpawnCol && (
                        <span role="columnheader">{t('setup.lobby.colSpawn')}</span>
                      )}
                    </div>
                    {players.map((p, slot) => {
                      const human = p.isHuman;
                      const teamColor = TEAM_COLORS[(p.team ?? 0) % TEAM_COLORS.length];
                      return (
                        <div
                          key={slot}
                          className="setup-lobby__row"
                          role="row"
                          style={{ gridTemplateColumns: lobbyColumns, borderLeftColor: fixedAlliances ? teamColor : 'transparent' }}
                        >
                          {/* Player + Human/AI */}
                          <span className="setup-lobby__cell setup-lobby__player" role="cell">
                            <span className="setup-lobby__seat">
                              {slot === 0 && human
                                ? t('setup.lobby.you')
                                : t('setup.lobby.playerN', { n: slot + 1 })}
                            </span>
                            <button
                              type="button"
                              className={`setup-lobby__type ${
                                !human ? 'is-ai' : p.online ? 'is-online' : 'is-human'
                              }`}
                              onClick={() => cycleSeatKind(slot)}
                              title={
                                human && !canPlayOnline
                                  ? onlineUnavailableReason
                                  : t('setup.lobby.typeHint')
                              }
                            >
                              {!human
                                ? t('setup.lobby.ai')
                                : p.online
                                  ? t('setup.seatOnline')
                                  : t('setup.seatHotSeat')}
                            </button>
                          </span>

                          {/* Colour */}
                          <span className="setup-lobby__cell setup-lobby__color" role="cell">
                            <input
                              type="color"
                              className="setup-lobby__swatch"
                              value={toColorInput(rowColor(p))}
                              onChange={(e) => setPlayer(slot, { color: e.target.value })}
                              aria-label={t('setup.lobby.colColor')}
                            />
                            {p.color && (
                              <button
                                type="button"
                                className="setup-lobby__color-reset"
                                onClick={() => setPlayer(slot, { color: '' })}
                                title={t('setup.lobby.colorReset')}
                              >
                                ↺
                              </button>
                            )}
                          </span>

                          {/* Faction */}
                          <span className="setup-lobby__cell" role="cell">
                            <Form.Select
                              value={String(p.civIndex)}
                              onChange={(e) => {
                                const picked = Number(e.target.value);
                                if (slot === 0 && picked >= 0) setSelectedCiv(picked);
                                setPlayer(slot, { civIndex: picked });
                              }}
                              className="setup-setting__control setup-lobby__select"
                              aria-label={t('setup.lobby.colFaction')}
                              style={{ color: rowColor(p) }}
                            >
                              {slot !== 0 && <option value="-1">{t('setup.lobby.random')}</option>}
                              {sortedCivilizations.map((c) => {
                                const originalIndex = CIVILIZATIONS.findIndex((orig) => orig.name === c.name);
                                const takenByOther = players.some((q, i) => i !== slot && q.civIndex === originalIndex);
                                return (
                                  <option key={c.name} value={String(originalIndex)} disabled={takenByOther}>
                                    {civIconText[c.name] ? `${civIconText[c.name]} ` : ''}{c.name} — {c.leader}
                                  </option>
                                );
                              })}
                            </Form.Select>
                          </span>

                          {/* Team */}
                          <span className="setup-lobby__cell" role="cell">
                            {fixedAlliances ? (
                              <Form.Select
                                value={String(p.team ?? 0)}
                                onChange={(e) => setPlayer(slot, { team: Number(e.target.value) })}
                                className="setup-setting__control setup-lobby__select"
                                aria-label={t('setup.lobby.colTeam')}
                                style={{ borderColor: teamColor }}
                              >
                                {Array.from({ length: teamCount }, (_, teamIndex) => (
                                  <option key={teamIndex} value={String(teamIndex)}>
                                    {t('setup.teams.teamN', { n: teamIndex + 1 })}
                                  </option>
                                ))}
                              </Form.Select>
                            ) : (
                              <span className="setup-lobby__muted">—</span>
                            )}
                          </span>

                          {/* Spawn (fixed maps only, in Fixed mode) */}
                          {showSpawnCol && (
                            <span className="setup-lobby__cell" role="cell">
                              <Form.Select
                                value={String(p.spawn)}
                                onChange={(e) => setPlayer(slot, { spawn: Number(e.target.value) })}
                                className="setup-setting__control setup-lobby__select"
                                aria-label={t('setup.lobby.colSpawn')}
                              >
                                <option value="-1">{t('setup.lobby.random')}</option>
                                {Array.from({ length: spawnPointCount }, (_, s) => (
                                  <option key={s} value={String(s)}>{s + 1}</option>
                                ))}
                              </Form.Select>
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {showSpawnCol && (
                    <p className="setup-setting__hint">{t('setup.lobby.spawnHint')}</p>
                  )}

                  {fixedAlliances && (
                    <div className="setup-teams__sizes" aria-live="polite">
                      {teamSizes.map((size, index) => (
                        <span
                          key={index}
                          className="setup-teams__size"
                          style={{ borderColor: TEAM_COLORS[index % TEAM_COLORS.length] }}
                        >
                          {t('setup.teams.teamN', { n: index + 1 })}: {size}
                        </span>
                      ))}
                    </div>
                  )}

                  {fixedAlliances && !teamValidation.ok && (
                    <p className="setup-teams__error" role="alert">
                      {t('setup.teams.invalid')}
                    </p>
                  )}

                  {/* The seat types decide how the game starts: say why an
                      online seat cannot be had, and surface a room that
                      failed to open. */}
                  {!canPlayOnline && (
                    <p className="setup-setting__hint">{onlineUnavailableReason}</p>
                  )}
                  {startError && (
                    <div className="war-lobby__error" role="alert">{startError}</div>
                  )}
                </div>

                <div className="gm-section">
                  <div className="gm-section-title">{t('setup.worldSection')}</div>
                  <div className="setup-settings-grid">
                    <div className="setup-setting">
                      <span className="setup-setting__label">{t('setup.mapType')}</span>
                      <Form.Select
                        value={mapType}
                        onChange={(e) => setMapType(e.target.value)}
                        className="setup-setting__control"
                        aria-label={t('setup.mapType')}
                      >
                        {MAP_TYPE_CATEGORIES.map((category) => (
                          <optgroup key={category.label} label={t(category.label)}>
                            {category.types.map((id) => {
                              const key = MAP_TYPE_OPTION_KEYS[id];
                              if (!key) return null;
                              const badge = mapTypeBadge(id);
                              return (
                                <option key={id} value={id}>
                                  {badge ? `${badge} ${t(key)}` : t(key)}
                                </option>
                              );
                            })}
                          </optgroup>
                        ))}
                      </Form.Select>
                      <span className="setup-setting__hint">{t('setup.mapTypeHint')}</span>
                      <span className="setup-setting__hint" aria-hidden="true">
                        {t('setup.mapIconLegend')}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Advanced world shaping is collapsed by default: most games
                    are fine with the preset, and the heavy size preview does
                    not need to render until a player asks for it. */}
                <details className="setup-advanced-world">
                  <summary className="setup-advanced-world__summary">
                    <span>{t('setup.advancedWorld')}</span>
                    <small>{t('setup.advancedWorldHint')}</small>
                  </summary>

                {!isStaticMapType(mapType) && (
                  <div className="gm-section setup-map-size">
                    <div className="gm-section-title">{t('setup.mapSizeTitle')}</div>
                    <MapSizeTool
                      width={mapWidth}
                      height={mapHeight}
                      civCount={numCivilizations}
                      onChange={(w, h) => {
                        // The tool clamps to the engine-safe range itself.
                        setMapWidth(w);
                        setMapHeight(h);
                      }}
                    />
                    <span className="setup-setting__hint">{t('setup.mapSizeHint')}</span>
                  </div>
                )}

                {worldShapingSettingsHaveEffect(mapType) && (
                  <div className="gm-section">
                    <div className="gm-section-title">{t('setup.landSection')}</div>
                    <div className="setup-settings-grid setup-settings-grid--pairs">
                      <div className="setup-setting">
                        <span className="setup-setting__label">
                          {t('setup.landMass')}{' '}
                          <span className="setup-setting__value">{landMassNames[landMass]}</span>
                        </span>
                        <Form.Range
                          min="0"
                          max="2"
                          step="1"
                          value={landMass}
                          onChange={(e) => setLandMass(Number(e.target.value))}
                          className="setup-setting__control"
                          aria-label={t('setup.landMass')}
                        />
                        <span className="setup-setting__hint">{t('setup.landMassHint')}</span>
                      </div>

                      <div className="setup-setting">
                        <span className="setup-setting__label">
                          {t('setup.temperature')}{' '}
                          <span className="setup-setting__value">{temperatureNames[temperature]}</span>
                        </span>
                        <Form.Range
                          min="0"
                          max="2"
                          step="1"
                          value={temperature}
                          onChange={(e) => setTemperature(Number(e.target.value))}
                          className="setup-setting__control"
                          aria-label={t('setup.temperature')}
                        />
                        <span className="setup-setting__hint">{t('setup.temperatureHint')}</span>
                      </div>

                      <div className="setup-setting">
                        <span className="setup-setting__label">
                          {t('setup.climate')}{' '}
                          <span className="setup-setting__value">{climateNames[climate]}</span>
                        </span>
                        <Form.Range
                          min="0"
                          max="2"
                          step="1"
                          value={climate}
                          onChange={(e) => setClimate(Number(e.target.value))}
                          className="setup-setting__control"
                          aria-label={t('setup.climate')}
                        />
                        <span className="setup-setting__hint">{t('setup.climateHint')}</span>
                      </div>

                      <div className="setup-setting">
                        <span className="setup-setting__label">
                          {t('setup.age')} <span className="setup-setting__value">{ageNames[age]}</span>
                        </span>
                        <Form.Range
                          min="0"
                          max="2"
                          step="1"
                          value={age}
                          onChange={(e) => setAge(Number(e.target.value))}
                          className="setup-setting__control"
                          aria-label={t('setup.age')}
                        />
                        <span className="setup-setting__hint">{t('setup.ageHint')}</span>
                      </div>
                    </div>
                  </div>
                )}

                {!worldShapingSettingsHaveEffect(mapType) && (
                  <div className="gm-section">
                    <div className="gm-section-title">{t('setup.landSection')}</div>
                    <p className="gm-note">{t('setup.fixedWorldNote')}</p>
                  </div>
                )}

                {devModeSettingHasEffect(mapType, humanSeats.length) ? (
                  <div className="gm-section setup-dev">
                    <div className="gm-section-title">{t('setup.devSection')}</div>
                    <Form.Check
                      type="checkbox"
                      id="devModeCheckbox"
                      label={t('setup.devMode')}
                      checked={devMode}
                      onChange={(e) => setDevMode(e.target.checked)}
                      className="setup-dev__check"
                    />
                    <p className="gm-note">{t('setup.devNote')}</p>
                  </div>
                ) : (
                  <div className="gm-section setup-dev">
                    <div className="gm-section-title">{t('setup.devSection')}</div>
                    <p className="gm-note">{t('setup.devForcedNote')}</p>
                  </div>
                )}

                </details>

                {/* Sealed orders — everything your people ride out under */}
                <div className="setup-summary" aria-label={t('setup.summaryTitle')}>
                  <div className="setup-summary-header">
                    <h4 className="setup-summary-title">{t('setup.summaryTitle')}</h4>
                    <span className="setup-summary-subtitle">{t('setup.summarySubtitle')}</span>
                  </div>
                  <div className="setup-summary-grid">
                    <div className="setup-summary-item">
                      <span className="label">{t('setup.summaryCiv')}</span>
                      <span className="value" style={{ color: selectedCivData.color }}>
                        {selectedCivData.name}
                      </span>
                    </div>
                    <div className="setup-summary-item">
                      <span className="label">{t('setup.summaryLeader')}</span>
                      <span className="value">{selectedCivData.leader}</span>
                    </div>
                    <div className="setup-summary-item">
                      <span className="label">{t('setup.difficulty')}</span>
                      <span className="value">{difficultyName}</span>
                    </div>
                    <div className="setup-summary-item">
                      <span className="label">{t('setup.summaryCivilizations')}</span>
                      <span className="value">{numCivilizations}</span>
                    </div>
                    {fixedAlliances && (
                      <div className="setup-summary-item">
                        <span className="label">{t('setup.teams.summary')}</span>
                        <span className="value">
                          {t('setup.teams.summaryValue', { teams: teamCount, civs: numCivilizations })}
                        </span>
                      </div>
                    )}
                    <div className="setup-summary-item">
                      <span className="label">{t('setup.mapType')}</span>
                      <span className="value">{mapTypeLabelWithBadge}</span>
                    </div>
                    {worldShapingSettingsHaveEffect(mapType) && (
                      <>
                        <div className="setup-summary-item">
                          <span className="label">{t('setup.landMass')}</span>
                          <span className="value">{landMassShort[landMass]}</span>
                        </div>
                        <div className="setup-summary-item">
                          <span className="label">{t('setup.temperature')}</span>
                          <span className="value">{temperatureShort[temperature]}</span>
                        </div>
                        <div className="setup-summary-item">
                          <span className="label">{t('setup.climate')}</span>
                          <span className="value">{climateShort[climate]}</span>
                        </div>
                        <div className="setup-summary-item">
                          <span className="label">{t('setup.age')}</span>
                          <span className="value">{ageShort[age]}</span>
                        </div>
                      </>
                    )}
                  </div>
                  <div className="setup-summary-details">
                    <h5>{t('setup.ordersTitle')}</h5>
                    {mapType === 'NORMAL_SKIRMISH' && (
                      <ul>
                        <li>
                          {t('setup.o.map')}{' '}
                          <strong>{`${mapWidth}×${mapHeight} ${t('setup.sizeTiles')}`}</strong>
                        </li>
                        <li>
                          {t('setup.o.year')} <strong>{t('setup.v.year4000')}</strong>
                        </li>
                        <li>
                          {t('setup.o.units')} <strong>{t('setup.v.oneSettler')}</strong>
                        </li>
                        <li>
                          {t('setup.o.treasury')} <strong>{t('setup.v.gold50')}</strong>
                        </li>
                        <li>
                          {t('setup.o.tech')} <strong>{t('setup.v.startTechs')}</strong>
                        </li>
                        <li>
                          {t('setup.o.government')}{' '}
                          <strong>{tGovernmentName('despotism', 'Despotism')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'EARTH' && (
                      <ul>
                        <li>
                          {t('setup.o.map')} <strong>{t('setup.v.mapEarth')}</strong>
                        </li>
                        <li>
                          {t('setup.o.source')} <strong>{t('setup.v.earthSource')}</strong>
                        </li>
                        <li>
                          {t('setup.o.year')} <strong>{t('setup.v.year4000')}</strong>
                        </li>
                        <li>
                          {t('setup.o.units')} <strong>{t('setup.v.oneSettler')}</strong>
                        </li>
                        <li>
                          {t('setup.o.treasury')} <strong>{t('setup.v.gold50')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'CLOSEUP_1V1' && (
                      <ul>
                        <li>
                          {t('setup.o.map')}{' '}
                          <strong>{`${mapWidth}×${mapHeight} ${t('setup.sizeTiles')}`}</strong>
                        </li>
                        <li>
                          {t('setup.o.units')} <strong>{t('setup.v.oneSettler')}</strong>
                        </li>
                        <li>
                          {t('setup.o.treasury')} <strong>{t('setup.v.gold50')}</strong>
                        </li>
                        <li>
                          {t('setup.o.mode')} <strong>{t('setup.v.quickDuel')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'CLOSEUP_BEATUP' && (
                      <ul>
                        <li>
                          {t('setup.o.map')}{' '}
                          <strong>{`${mapWidth}×${mapHeight} ${t('setup.sizeTiles')}`}</strong>
                        </li>
                        <li>
                          {t('setup.o.units')} <strong>{t('setup.v.settlerAnd5')}</strong>
                        </li>
                        <li>
                          {t('setup.o.treasury')} <strong>{t('setup.v.gold50')}</strong>
                        </li>
                        <li>
                          {t('setup.o.mode')} <strong>{t('setup.v.combatFocused')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'NAVAL_CLOSEUP' && (
                      <ul>
                        <li>
                          {t('setup.o.map')} <strong>{t('setup.v.mapWater')}</strong>
                        </li>
                        <li>
                          {t('setup.o.units')} <strong>{t('setup.v.twoTriremes')}</strong>
                        </li>
                        <li>
                          {t('setup.o.resources')} <strong>{t('setup.v.fishAvailable')}</strong>
                        </li>
                        <li>
                          {t('setup.o.mode')} <strong>{t('setup.v.navalWarfare')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'NO_SETTLERS' && (
                      <ul>
                        <li>
                          {t('setup.o.map')}{' '}
                          <strong>{`${mapWidth}×${mapHeight} ${t('setup.sizeTiles')}`}</strong>
                        </li>
                        <li>
                          {t('setup.o.units')} <strong>{t('setup.v.noSettlersUnits')}</strong>
                        </li>
                        <li>
                          {t('setup.o.treasury')} <strong>{t('setup.v.gold50')}</strong>
                        </li>
                        <li>
                          {t('setup.o.mode')} <strong>{t('setup.v.pureCombat')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'MANY_CITIES' && (
                      <ul>
                        <li>
                          {t('setup.o.map')}{' '}
                          <strong>{`${mapWidth}×${mapHeight} ${t('setup.sizeTiles')}`}</strong>
                        </li>
                        <li>
                          {t('setup.o.cities')} <strong>{t('setup.v.fourCities')}</strong>
                        </li>
                        <li>
                          {t('setup.o.units')} <strong>{t('setup.v.twoWarriors')}</strong>
                        </li>
                        <li>
                          {t('setup.o.improvements')} <strong>{t('setup.v.roadsIrrigation')}</strong>
                        </li>
                        <li>
                          {t('setup.o.mode')} <strong>{t('setup.v.cityFocus')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'TECH_LEVEL_10' && (
                      <div className="map-type-description">
                        <span className="hint-icon">💡</span>
                        <span>{t('setup.v.techLevel10Hint')}</span>
                      </div>
                    )}
                    {mapType === 'ALL_UNITS' && (
                      <div className="map-type-description">
                        <span className="hint-icon">🎮</span>
                        <span>{t('setup.v.allUnitsHint')}</span>
                      </div>
                    )}
                    {mapType === 'AI_VS_AI' && (
                      <ul>
                        <li>
                          {t('setup.o.map')}{' '}
                          <strong>{`${mapWidth}×${mapHeight} ${t('setup.sizeTiles')}`}</strong>
                        </li>
                        <li>
                          {t('setup.o.players')} <strong>{t('setup.v.allAi')}</strong>
                        </li>
                        <li>
                          {t('setup.o.mode')} <strong>{t('setup.v.autoNoInput')}</strong>
                        </li>
                        <li>
                          {t('setup.o.log')} <strong>{t('setup.v.everyMoveLogged')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'AI_VS_AI_NAVAL' && (
                      <ul>
                        <li>
                          {t('setup.o.map')} <strong>{t('setup.v.mapNaval')}</strong>
                        </li>
                        <li>
                          {t('setup.o.players')} <strong>{t('setup.v.allAiOneIsland')}</strong>
                        </li>
                        <li>
                          {t('setup.o.mode')} <strong>{t('setup.v.autoNavalDuel')}</strong>
                        </li>
                        <li>
                          {t('setup.o.requires')} <strong>{t('setup.v.ferriesRequired')}</strong>
                        </li>
                        <li>
                          {t('setup.o.log')} <strong>{t('setup.v.everyMoveLogged')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'AEGEAN_CAMPAIGN' && (
                      <ul>
                        <li>
                          {t('setup.o.map')} <strong>{t('setup.v.mapAegean')}</strong>
                        </li>
                        <li>
                          {t('setup.o.players')} <strong>{t('setup.v.mixedHumanAi')}</strong>
                        </li>
                        <li>
                          {t('setup.o.mode')} <strong>{t('setup.v.navalCampaign')}</strong>
                        </li>
                        <li>
                          {t('setup.o.features')} <strong>{t('setup.v.aegeanFeatures')}</strong>
                        </li>
                        <li>
                          {t('setup.o.requires')} <strong>{t('setup.v.navalTechRequired')}</strong>
                        </li>
                        <li>
                          {t('setup.o.log')} <strong>{t('setup.v.everyMoveLogged')}</strong>
                        </li>
                      </ul>
                    )}
                    {mapType === 'AI_VS_AI_SMALL' && (
                      <ul>
                        <li>
                          {t('setup.o.map')}{' '}
                          <strong>{`${mapWidth}×${mapHeight} ${t('setup.sizeTiles')}`}</strong>
                        </li>
                        <li>
                          {t('setup.o.players')} <strong>{t('setup.v.allAi')}</strong>
                        </li>
                        <li>
                          {t('setup.o.mode')} <strong>{t('setup.v.fastTightCombat')}</strong>
                        </li>
                        <li>
                          {t('setup.o.log')} <strong>{t('setup.v.everyMoveLogged')}</strong>
                        </li>
                      </ul>
                    )}
                  </div>
                </div>
                {inviteSection}
              </section>
            )}

            {/* ---- Step 2, join a running game: the list, then the chosen
                 game's settings with its players underneath. ---- */}
            {currentStep === 2 && entry === 'join' && (
              <section className="setup-section" aria-labelledby="setup-step-settings">
                {entryChoice}
                {joinSection}
              </section>
            )}
          </div>
        </div>

        {/* Command bar — always reachable, thumb-friendly on phones */}
        <footer className="setup-footer">
          {currentStep === 1 && (
            <div className="setup-footer__selected">
              <span className="setup-footer__swatch" style={{ background: selectedCivData.color }} aria-hidden="true" />
              <span className="setup-footer__selected-label">{t('setup.yourBanner')}</span>
              <span className="setup-footer__selected-value" style={{ color: selectedCivData.color }}>
                {selectedCivData.name}
              </span>
              <span className="setup-footer__selected-leader">
                {t('setup.ledBy')} {selectedCivData.leader}
              </span>
            </div>
          )}

          <div className="setup-footer__nav">
            {currentStep > 1 && (
              <button type="button" onClick={prevStep} className="touch-btn touch-btn--ghost setup-footer__button">
                {t('setup.previous')}
              </button>
            )}

            {!isFinalStep ? (
              <button
                type="button"
                onClick={nextStep}
                className="touch-btn touch-btn--primary setup-footer__button setup-footer__button--primary"
              >
                {t('setup.next')}
              </button>
            ) : entry === 'join' ? (
              <button
                type="button"
                onClick={() => void doJoin()}
                disabled={!selectedRoomData || starting}
                title={!selectedRoomData ? t('setup.joinHint') : undefined}
                className="touch-btn touch-btn--primary setup-footer__button setup-footer__button--primary"
              >
                {starting ? t('warroom.creating') : t('setup.joinCta')}
              </button>
            ) : createdRoom ? (
              // The room exists with exactly the settings above: the links
              // are on screen, and this is the door into the seat.
              <button
                type="button"
                onClick={enterCreatedRoom}
                className="touch-btn touch-btn--success setup-footer__button setup-footer__button--success"
              >
                {t('setup.enterGame')}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  if (wantsOnline) void startOnlineRoom();
                  else handleStart();
                }}
                disabled={!teamSetupValid || starting}
                title={!teamSetupValid ? t('setup.teams.invalid') : undefined}
                className="touch-btn touch-btn--success setup-footer__button setup-footer__button--success"
              >
                {starting ? t('warroom.creating') : t('setup.startGame')}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}

export default GameSetupModal;
