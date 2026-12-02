import { SquareGrid } from '../SquareGrid';
import { Constants, TERRAIN_PROPS, UNIT_PROPS } from '../../utils/Constants';
import { CIVILIZATIONS, TECHNOLOGIES } from '../../data/GameData';
import { SMALL_ISLAND_MAX_TILES, VERY_SMALL_ISLAND_MAX_TILES, RESEARCH_UNLOCK_ROUND, isAutoScenario, isSpectatorGame, clampGameSpeedStep, SPEED_STEP_MOVE_DELAY_MS, SPEED_STEP_TURN_DELAY_MS, PURCHASE_GOLD_PER_SHIELD } from '../../data/GameConstants';
import { headlessRuntime, type GameRuntime } from '../../ports/runtime';
import { createGameplayRng, type Rng } from './Rng';
import { browserSaveStore, type SaveStore } from '../../ports/saveStore';
import { validateSaveJSON, CURRENT_SAVE_VERSION } from '../../types/saves';
import { staticMapForMapType, SIZE_LOCKED_MAP_TYPES } from '../../data/maps/index';
import { TECHNOLOGIES_DATA } from '../../data/TechnologyData';
import { IMPROVEMENT_PROPERTIES, IMPROVEMENT_REQUIREMENTS, IMPROVEMENT_TYPES } from '../../data/TileImprovementConstants';
import { BUILDING_PROPERTIES, WONDER_PROPERTIES } from '../../data/BuildingConstants';
import { TERRAIN_RESOURCES, TERRAIN_TYPES, WATER_TERRAIN_TYPES } from '../../data/TerrainConstants';
import { FISHER_BOAT_STORAGE, fisherFoodPerFish, UNIT_TYPES } from '../../data/UnitConstants';
import { NOMAD_CIV_ID, NOMAD_TRADE_ROUTE_SLOT_BONUS } from '../../data/NomadConstants';
import {
  BARBARIAN_CIV_ID,
  VILLAGE_OUTCOME,
  VILLAGE_OUTCOMES,
  VILLAGE_FREE_BUILDINGS,
  VILLAGE_GOLD_AMOUNTS,
  VILLAGE_BARBARIAN_TYPES,
  VILLAGE_BARBARIAN_MIN,
  VILLAGE_BARBARIAN_MAX,
  VILLAGE_CITYLESS_SETTLER_CHANCE,
  VILLAGE_CITYLESS_CITY_CHANCE,
} from '../../data/VillageConstants';
import { CombatSystem } from './CombatSystem';
import {
  COMBAT_XP,
  awardCombatExperience,
  createRookieRankState,
  normalizeUnitRankFields,
} from './UnitRankSystem';
import {
  cityBuildingEffects,
  isDefensiveBuilding,
  isPalaceBuilding,
  storedBuildingId,
  stripDefensiveBuildings,
  stripPalaceBuildings,
} from './BuildingEffects';
import { isWideRiverTile } from './RiverRules';
import { ProductionManager } from './ProductionManager';
import { AutoProduction, type AutoProductionState } from './AutoProduction';
import { UnitActionManager } from './UnitActionManager';
import { TurnManager, TurnPhase } from './TurnManager';
import { VictoryManager } from './VictoryManager';
import { EnemySearcher, EnemyLocation, SearchResult } from './EnemySearcher';
import { ScoutMemory } from './ScoutMemory';
import { GoToManager } from './GoToManager';
import { AIManager, type AIManagerState } from './AI/AIManager';
import { AIEconomicManager, type AIEconomicManagerState } from './AI/AIEconomicManager';
import { AICityManager } from './AI/AICityManager';
import { BarbarianManager } from './BarbarianManager';
import { UnitTurnQueue } from './UnitTurnQueue';
import { DiplomacyManager } from './DiplomacyManager';
import { TeamManager } from './TeamManager';
import { TeamCoordinator, type TeamCoordinatorState } from './AI/TeamCoordinator';
import { NomadManager, type NomadManagerState } from './nomad/NomadManager';
import type {
  DiplomatAction,
  DiplomatActionOptions,
  DiplomatActionResult,
  DiplomatTarget,
  DiplomacyProposal,
  DiplomaticRelation,
  DiplomacyEvent,
} from './DiplomacyTypes';
import { diplomatActionsFor } from './diplomacy/DiplomatAbilities';
import { seededNoise } from './diplomacy/ProposalScoring';
import { CIV_PRODUCTION_PROFILES, canBuildUnit, getCivProductionProfile, getCivPersonality } from './AI/AITypes';
import { EconomicManager } from './EconomicManager';
import { GovernmentManager } from './GovernmentManager';
import { DisasterManager } from './DisasterManager';
import { ResearchManager } from './ResearchManager';
import { WonderManager } from './WonderManager';
import { WonderEffects } from './WonderEffects';
import { AIResearch } from './AI/AIResearch';
import MapGenerator from './MapGenerator/MapGenerator';
import { MIN_CITY_CENTER_DISTANCE } from './SettlementEvaluator';
import type { GameActions, Unit, City, CityGovernorMode, Civilization, VillageResult, Technology, ProductionItem, TradeRoute, SpecialistType, GameResult } from '../../types/game';
import type { Command, CommandContext, CommandRejection, CommandResult, SimpleCommandName } from '../../types/commands';
import { debugLog } from '../../utils/DevLog';


/** Civ1 "Bridge Building" tech — mapped to the existing Engineering tech. */
const BRIDGE_BUILDING_TECH = 'engineering';

/**
 * What a diplomat demands when nobody said how much: a round, payable figure.
 * The player sets the real number on the negotiation screen, which opens on the
 * other side of every demand.
 */
const DEFAULT_TRIBUTE_DEMAND = 50;

/** Finite-number coercion for untrusted save fields. */
const finiteNumber = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

/** Gold per turn a trade agreement pays when nobody said how much. */
const DEFAULT_TRADE_GOLD_PER_TURN = 2;

/** Max permanent trade routes a city can hold (Civ1). */
/**
 * How many permanent trade routes one city can hold — the Civ1 number.
 *
 * Three, and when a fourth arrives the **oldest** is dropped (see
 * `addTradeRoute`). The coordinator (`AI/CaravanCoordinator.ts`) decides which
 * three cities are worth the slots, so a caravan is never sent to a city whose
 * routes are already the best it will get.
 */
export const MAX_TRADE_ROUTES = 3;

/**
 * Trade-route pricing: how much the long haul is worth.
 *
 * `payout = round((homePop + destPop) × DISTANCE_WEIGHT × distance × multipliers)`
 * — distance *multiplies*, where it used to add a fifth. A route between two
 * size-3 cities 8 tiles apart now pays 96 gold instead of 14, which is what
 * repays a 50-shield caravan and a twenty-turn walk. Without it the trade-route
 * system was strictly worse than building a warrior, so no civ — human or AI —
 * ever used it: a profiled 1,000-round AI game delivered ZERO routes.
 */
export const TRADE_ROUTE_DISTANCE_WEIGHT = 4;

/** Population the permanent per-turn route trade is divided by. */
export const TRADE_ROUTE_POP_DIVISOR = 2;

/**
 * Blast radius of a nuclear weapon, in Chebyshev tiles from the epicentre.
 * Two covers a city plus the field stack defending it — a nuke is a strategic
 * weapon (a city halved, its garrison gone), not a very strong artillery
 * shell, and not a front-wide wipe either.
 */
export const NUCLEAR_BLAST_RADIUS = 2;

/**
 * SDI interception — the Civilopedia numbers, as engine constants.
 *
 * A battery kills an engaged warhead with `SDI_INTERCEPT_CHANCE` (the 70%
 * hit rate), and flies `SDI_ENGAGEMENTS_PER_ROUND` engagements per round:
 * a four-nuke raid spends the whole budget, so a saturation attack of ten or
 * more leaks through somewhere. Coverage is the `SDI_COVERAGE_RADIUS`-tile
 * umbrella around every city carrying the `missileDefense` effect — each
 * city needs its own SDI Defense, and overlapping umbrellas stack because
 * every battery rolls (and spends) separately.
 */
const SDI_INTERCEPT_CHANCE = 0.7;
const SDI_ENGAGEMENTS_PER_ROUND = 4;
const SDI_COVERAGE_RADIUS = 16;


/**
 * How long a defeated unit stays in `units` before it is really removed.
 * It must cover the combat animation the renderer plays (💥 cloud 800 ms +
 * a short death fade 450 ms) — otherwise the corpse is yanked from the map
 * while it is still fading out. It is inert in the meantime: it is skipped by
 * targeting, the turn queue, movement and combat.
 */
export const DEFEATED_UNIT_REMOVAL_DELAY_MS = 1500;


export interface GameSettings {
  difficulty: string;
  mapType: string;
  numberOfCivilizations: number;
  playerCivilization: number;
  startingYear: number;
  startingGold: number;
  /** Civ1 map parameters [0-2]. */
  landMass?: number;
  temperature?: number;
  climate?: number;
  age?: number;
  /**
   * Pin the generated world. Left undefined in real games (a new map every
   * time); tests and AI-vs-AI diagnostics set it so a run is reproducible.
   */
  mapSeed?: number;
  /**
   * Seed for ALL gameplay rolls (combat, villages, AI, nomads, …), kept
   * distinct from `mapSeed` so map generation does not consume the gameplay
   * stream. Set by the lobby; omit to use the ambient `Math.random`.
   */
  rngSeed?: number;
  mapWidth?: number;
  mapHeight?: number;
  /**
   * Multiplayer mode. `single` (default) — one human player (civ 0).
   * `hotseat` — two or more humans share one device, taking turns.
   */
  gameMode?: 'single' | 'hotseat';
  /**
   * Which civilization slots are human-controlled. Defaults to [0] in single
   * player; in hotseat mode every entry is a human seat (e.g. [0, 1]).
   */
  humanPlayerIds?: number[];
  /**
   * Per-slot nation picks: `playerCivilizations[slot]` is the CIVILIZATIONS
   * index that slot plays, or `null`/omitted for a random unused nation. When
   * present it covers every slot in play, so the setup lobby can pin each
   * player's faction. A missing/invalid entry falls back to a random unused
   * nation so a slot is never empty and never duplicates a pick.
   */
  playerCivilizations?: (number | null)[];
  /**
   * Per-slot color overrides (`0..numberOfCivilizations-1`), or `null`/omitted
   * to keep the nation's default colour. Lets the setup lobby recolour a
   * player without changing its faction.
   */
  playerColors?: (string | null)[];
  /**
   * Per-slot start-position preference (`0..numberOfCivilizations-1`), or
   * `null`/omitted for auto. A slot's spawn index is the position it claims in
   * the generated order of start positions, so it controls where a player
   * begins relative to the others instead of leaving it to the scatter.
   */
  playerSpawns?: (number | null)[];
  /**
   * Fixed alliances (locked teams). When true, `teamAssignments` divides the
   * civilizations into permanent teams that cannot fight each other and win
   * or lose together.
   */
  fixedAlliances?: boolean;
  /**
   * Team index per civilization slot (`0..numberOfCivilizations-1`). Only
   * meaningful when `fixedAlliances` is true. Indexed by slot, not by
   * CIVILIZATIONS index, because AI nations are chosen randomly.
   */
  teamAssignments?: number[];
}

export interface MapTile {
  terrain: string;
  resource?: string;
  improvement?: string;
  /** Whether this tile contains a Civ1 village (goody hut). */
  village?: boolean;
  /** A nomad settlement planted beside a city (drains its food, raises defenders). */
  nomadSettlement?: boolean;
  /** A nomad pitch — its map marker and defensive cover. */
  nomadTent?: boolean;
  /** Clan whose mark appears on a nomad camp or settlement tile. */
  nomadTentClanId?: string;
  visible: boolean;
  explored: boolean;
  col: number;
  row: number;
  type?: string;
  /** Legacy improvement flags (some saves set these alongside `improvement`). */
  road?: boolean;
  railroad?: boolean;
  hasRoad?: boolean;
  hasRiver?: boolean;
}

/** Outcome of one city-assault round (see `GameEngine.resolveCityCombat`). */
interface CityAssaultOutcome {
  result: 'captured' | 'hit' | 'city_destroyed' | 'defended';
  /** Damage dealt TO the attacker this round (0 on a won assault). */
  attackerDamage: number;
  /** Whether the attacker's health reached 0 this round. */
  attackerDestroyed: boolean;
  /** Garrison unit killed this round (for its damage popup), if any. */
  killedDefender?: Unit;
  /** Damage the killed garrison unit took. */
  defenderDamage: number;
  /** Whether the city itself was hit this round. */
  cityHit: boolean;
}

interface MapData {
  width: number;
  height: number;
  tiles: MapTile[];
  // Fog-of-war arrays are only populated for some maps (the renderer reads
  // them with optional chaining); optional so generated maps that don't fill
  // them still type-check.
  visibility?: boolean[];
  revealed?: boolean[];
}

export interface PlayerTurnStorage {
  civilizationId: number;
  visibility: boolean[]; // Current visibility (fog of war)
  explored: boolean[]; // Permanently explored tiles
  lastKnownUnits: Map<string, Unit>; // Last known enemy unit positions
  lastKnownCities: Map<string, City>; // Last known enemy city positions
  enemyLocations: Map<number, EnemyLocation[]>; // Enemy locations per civilization [enemyCivId -> locations]
  scoutZones: Array<{ minCol: number; maxCol: number; minRow: number; maxRow: number }>; // Scout assignment zones
  turnData: Record<string, unknown>; // Custom per-turn data storage
}

/** The storage shape of a save after JSON round-tripping (maps are arrays). */
interface SavePlayerStorage {
  civilizationId?: number;
  visibility?: boolean[];
  explored?: boolean[];
  lastKnownUnits?: Array<[string, Unit]>;
  lastKnownCities?: Array<[string, City]>;
  enemyLocations?: Array<[number, EnemyLocation[]]>;
  scoutZones?: Array<{ minCol: number; maxCol: number; minRow: number; maxRow: number }>;
  turnData?: unknown;
}

/**
 * The v6 save envelope. The entities are left as records here because the
 * on-disk shape deliberately differs from the live one (Sets become arrays,
 * `capital` becomes an id). Normalisation happens once, in `loadGame`.
 */
interface SaveFileData {
  version: number;
  timestamp?: number;
  gameSettings: GameSettings;
  devMode?: boolean;
  rngState?: number | null;
  disasterRngState?: number;
  commandSeqs?: Record<string, number>;
  currentTurn?: number;
  currentYear?: number;
  activePlayer?: number;
  phase?: string | null;
  humanCivId?: number | null;
  humanVisibility?: boolean[];
  humanExplored?: boolean[];
  roundNumber?: number;
  map: MapData;
  units: Array<Record<string, unknown>>;
  cities: Array<Record<string, unknown>>;
  civilizations: Array<Record<string, unknown>>;
  technologies: Array<Record<string, unknown>>;
  playerStorage?: Record<string, SavePlayerStorage>;
  scoutDiscoveries?: Record<string, unknown[]>;
  scoutMemoryRound?: number;
  diplomacyRelations?: DiplomaticRelation[];
  diplomacyEvents?: DiplomacyEvent[];
  diplomacyContact?: string[];
  diplomacyEmbassies?: string[];
  warExhaustion?: Array<[number, number]>;
  proposalSequence?: number;
  unitLedger?: Record<string, { lost?: number; disbanded?: number }>;
  unitPaths?: Record<string, Array<{ col: number; row: number }>>;
  idCounters?: {
    generic?: Array<[string, number]>;
    units?: Array<[string, number]>;
    cities?: Array<[number, number]>;
  };
  victory?: { isGameOver?: boolean; result?: GameResult | null };
  ai?: AIManagerState;
  autoProduction?: AutoProductionState;
  aiEconomic?: AIEconomicManagerState | null;
  teamCoordinator?: TeamCoordinatorState;
  nomads?: NomadManagerState;
}

/**
 * Main Game Engine for React Civilization Clone
 * Manages all game systems and state
 */
export default class GameEngine {
  // Static references for TurnManager to access
  static UNIT_PROPS = UNIT_PROPS;
  static TECHNOLOGIES = TECHNOLOGIES;

  /** How far, in orthogonal steps, fresh water may be reached to irrigate a tile. */
  private static readonly IRRIGATION_WATER_REACH = 5;
  
  storeActions: GameActions | null;
  /** Presentation/timing port. Headless by default; the web app injects its own. */
  readonly runtime: GameRuntime;
  /** Storage port for save/load. Defaults to the browser's localStorage. */
  readonly saveStore: SaveStore;

  private _rng: Rng = () => Math.random();

  /** The single stream every gameplay roll draws from. */
  get rng(): Rng {
    return this._rng;
  }

  /** Install a custom stream (test harness, replay, server room). */
  setRng(random: Rng): void {
    this._rng = random;
  }

  /** Pin the gameplay stream from a lobby seed. */
  seedRng(seed: number): void {
    this._rng = createGameplayRng(seed);
  }

  // ── Simulation clock ───────────────────────────────────────────────
  // The browser keeps wall-clock timers so death animations look right. A
  // server room enables the tick clock: every deferred removal then becomes a
  // deadline on `currentTick`, so replaying N ticks is deterministic.
  static readonly TICK_MS = 100;
  currentTick = 0;
  private tickClockEnabled = false;
  private tickDeadlines: Array<{ tick: number; run: () => void }> = [];
  /**
   * Incremented at the start of every load. Long-running async work (the AI
   * turn, GoTo execution) captures it and aborts when it changes, so a turn
   * that was in flight when the player loaded cannot keep mutating the NEW
   * world after the load completed.
   */
  private loadEpoch = 0;
  /** Last load failure reason, for the UI/server log. */
  private lastLoadError: string | null = null;
  /** Last serialization/write failure reason, for the UI/server log. */
  private lastSaveError: string | null = null;

  enableTickClock(): void {
    this.tickClockEnabled = true;
  }

  /** True when a server room is driving this engine with `advanceTick()`. */
  get usesTickClock(): boolean {
    return this.tickClockEnabled;
  }

  /** Schedule a callback on the simulation clock; returns a cancel handle. */
  scheduleTickDeadline(ticks: number, run: () => void): () => void {
    const deadline = { tick: this.currentTick + ticks, run };
    this.tickDeadlines.push(deadline);
    return () => {
      this.tickDeadlines = this.tickDeadlines.filter((d) => d !== deadline);
    };
  }

  /** Convert a millisecond budget into whole simulation ticks. */
  ticksFor(ms: number): number {
    return Math.max(1, Math.ceil(ms / GameEngine.TICK_MS));
  }

  /** Defer a corpse removal by the animation window, in sim time when pinned. */
  scheduleCorpseRemoval(run: () => void): void {
    if (!this.tickClockEnabled) {
      setTimeout(run, DEFEATED_UNIT_REMOVAL_DELAY_MS);
      return;
    }
    this.scheduleTickDeadline(this.ticksFor(DEFEATED_UNIT_REMOVAL_DELAY_MS), run);
  }

  /** Advance simulation time and run every deadline that has come due. */
  advanceTick(): void {
    if (!this.tickClockEnabled) return;
    this.currentTick++;
    const due = this.tickDeadlines.filter((d) => d.tick <= this.currentTick);
    this.tickDeadlines = this.tickDeadlines.filter((d) => d.tick > this.currentTick);
    for (const deadline of due) deadline.run();
  }

  /** Monotonic load generation. Async work must stop when this changes. */
  getLoadEpoch(): number {
    return this.loadEpoch;
  }

  /** Start a new load generation; every older async turn is now stale. */
  bumpLoadEpoch(): number {
    return ++this.loadEpoch;
  }

  /** Why the last load failed, or null after a successful load. */
  getLastLoadError(): string | null {
    return this.lastLoadError;
  }

  /** Why the last save/serialization failed, or null after a success. */
  getLastSaveError(): string | null {
    return this.lastSaveError;
  }

  /** Cancel every pending tick deadline (load replaces the simulation). */
  private clearTickDeadlines(): void {
    this.tickDeadlines = [];
    this.currentTick = 0;
  }

  /** Highest command seq accepted per seat — persisted for idempotent retries. */
  private readonly commandSeqs = new Map<number, number>();

  getLastCommandSeq(seat: number): number {
    return this.commandSeqs.get(seat) ?? 0;
  }

  noteCommand(seat: number, seq: number): void {
    this.commandSeqs.set(seat, Math.max(this.getLastCommandSeq(seat), seq));
  }

  /** Restore command sequences from a save blob (dupe protection after restart). */
  restoreCommandSeqs(seqs: unknown): void {
    if (!seqs || typeof seqs !== 'object') return;
    for (const [seat, seq] of Object.entries(seqs as Record<string, unknown>)) {
      const seatId = Number(seat);
      if (Number.isFinite(seatId) && typeof seq === 'number') this.noteCommand(seatId, seq);
    }
  }

  private readonly idCounters = new Map<string, number>();

  /**
   * Deterministic per-engine id. Replaces timestamp+random ids so the same
   * seed and command sequence produces byte-identical saves and replays.
   */
  nextId(prefix: string): string {
    let next = (this.idCounters.get(prefix) ?? 0) + 1;
    // Loading a save resets the counters but not the ids on board: skip any
    // suffix already in use so a post-load spawn can never alias a live unit.
    while (this.units?.some((u) => u.id === `${prefix}_${next}`)
      || this.cities?.some((c) => c.id === `${prefix}_${next}`)) {
      next++;
    }
    this.idCounters.set(prefix, next);
    return `${prefix}_${next}`;
  }

  /** Snapshot every id counter so dead suffixes are never reused after a load. */
  private exportIdCounters(): NonNullable<SaveFileData['idCounters']> {
    return {
      generic: [...this.idCounters.entries()],
      units: [...this.unitIdCounters.entries()],
      cities: [...this.cityIdCounters.entries()],
    };
  }

  /**
   * Restore the monotonic counters. Saves before v6 have none: derive the
   * per-(civ,type) and per-civ floors from the live ids so a new spawn cannot
   * collide with something already on the board. Dead suffixes from those old
   * saves are unknowable, which is why v6 stores the counters explicitly.
   */
  private restoreIdCounters(data: SaveFileData['idCounters']): void {
    this.idCounters.clear();
    this.unitIdCounters.clear();
    this.cityIdCounters.clear();
    if (!data) {
      this.seedIdCountersFromLiveState();
      return;
    }
    if (Array.isArray(data.generic)) {
      for (const entry of data.generic) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [prefix, value] = entry;
        if (typeof prefix === 'string' && typeof value === 'number' && Number.isFinite(value)) {
          this.idCounters.set(prefix, Math.max(0, Math.floor(value)));
        }
      }
    }
    if (Array.isArray(data.units)) {
      for (const entry of data.units) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [key, value] = entry;
        if (typeof key === 'string' && typeof value === 'number' && Number.isFinite(value)) {
          this.unitIdCounters.set(key, Math.max(0, Math.floor(value)));
        }
      }
    }
    if (Array.isArray(data.cities)) {
      for (const entry of data.cities) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [civId, value] = entry;
        if (typeof civId === 'number' && typeof value === 'number' && Number.isFinite(value)) {
          this.cityIdCounters.set(civId, Math.max(0, Math.floor(value)));
        }
      }
    }
    this.seedIdCountersFromLiveState();
  }

  /** Raise the id-counter floors to the highest suffix on the loaded board. */
  private seedIdCountersFromLiveState(): void {
    for (const unit of this.units) {
      if (!unit || typeof unit.id !== 'string' || typeof unit.type !== 'string') continue;
      if (typeof unit.civilizationId !== 'number') continue;
      const prefix = `${unit.type}_${unit.civilizationId}_`;
      if (!unit.id.startsWith(prefix)) continue;
      const suffix = parseInt(unit.id.slice(prefix.length), 10);
      if (!Number.isInteger(suffix) || suffix < 0) continue;
      const key = `${unit.civilizationId}:${unit.type}`;
      this.unitIdCounters.set(key, Math.max(this.unitIdCounters.get(key) ?? -1, suffix));
    }
    for (const city of this.cities) {
      if (!city || typeof city.id !== 'string' || typeof city.civilizationId !== 'number') continue;
      const prefix = `city_${city.civilizationId}_`;
      if (!city.id.startsWith(prefix)) continue;
      const suffix = parseInt(city.id.slice(prefix.length), 10);
      if (!Number.isInteger(suffix) || suffix < 0) continue;
      this.cityIdCounters.set(
        city.civilizationId,
        Math.max(this.cityIdCounters.get(city.civilizationId) ?? -1, suffix),
      );
    }
  }

  squareGrid: SquareGrid | null;
  map: MapData | null;
  units: Unit[];
  cities: City[];
  civilizations: Civilization[];
  technologies: Technology[];
  gameSettings: GameSettings;
  isInitialized: boolean;
  currentTurn: number;
  currentYear: number;
  activePlayer: number;
  onStateChange: ((eventType: string, eventData?: Record<string, unknown>) => void) | null;
  productionManager: ProductionManager;
  autoProduction: AutoProduction;
  economicManager: EconomicManager;
  governmentManager: GovernmentManager;
  researchManager: ResearchManager;
  /** The seven Civ1 disasters: rare city events with prevention rules. */
  disasterManager: DisasterManager;
  /** World Wonder ownership, uniqueness and obsolescence. */
  wonderManager: WonderManager;
  /** World Wonder effect computation (science, happiness, movement, …). */
  wonderEffects: WonderEffects;
  playerStorage: Map<number, PlayerTurnStorage>; // Per-player persistent storage
  /**
   * Per-civ tally of the units a civilization has lost: destroyed in battle
   * versus disbanded. The statistics screen reports both, and they mean
   * different things — a lost unit is a battle the civ could not win, a
   * disbanded one is a treasury it could not feed.
   *
   * A plain map on the engine so it serialises with everything else rather
   * than living in the UI store and vanishing on load.
   */
  unitLedger: Map<number, { lost: number; disbanded: number }> = new Map();
  /**
   * Unit ids already counted as lost. `UNIT_DEFEATED` is emitted by every
   * combat path and a delayed removal follows it, so without this a single
   * death could be counted twice.
   */
  private countedDefeats = new Set<string>();
  devMode: boolean; // Developer mode flag
  roundManager: TurnManager; // kept property name for compatibility
  goToManager: GoToManager;
  victoryManager: VictoryManager;
  isGameOver: boolean;
  isPaused: boolean; // When true, turn processing and AI actions are halted
  scoutMemory: ScoutMemory; // Phase 3.1: Scout persistence across turns
  aiManager: AIManager;
  /** AI rate/reserve policy (Food/Money management hook before the economy runs). */
  aiEconomicManager: AIEconomicManager | null;
  /** AI city governor: food security, specialists, growth (Food/Production/Money). */
  aiCityManager: AICityManager | null;
  /** AI building auditor: scores every building against its upkeep and the civ strategy, sells the dead weight. */
  barbarianManager: BarbarianManager; // Dedicated aggressive AI for the phantom barbarian civ
  unitTurnQueue: UnitTurnQueue; // Unit turn queue for managing unit order
  /** Monotonic per-(civ,type) unit-id suffix counters. Kept so a unit id is
   *  NEVER reused after its unit dies — the old `${type}_${civ}_${count}` scheme
   *  reused ids once a unit was removed (count = live-array length shrank), so a
   *  removal-by-id could delete a brand-new unit that inherited the corpse's id
   *  (units silently going missing). */
  private unitIdCounters: Map<string, number> = new Map();
  /**
   * Monotonic per-civ city-id suffix counter.
   *
   * The old scheme was `city_${civId}_${this.cities.length}`, which REUSED an
   * id as soon as a city was destroyed: a razed size-1 city freed a slot, the
   * next founding took the freed number, and two live cities ended up with the
   * same id. Every `cities.find(c => c.id === …)` (production, governor,
   * capital, save/load, the city screen) then addressed the wrong city.
   */
  private cityIdCounters: Map<number, number> = new Map();
  /**
   * SDI engagements flown this round, keyed `${cityId}:${round}`.
   * Transient pacing state, not game state: a save in mid-raid does not need
   * to remember who shot at what, so it is deliberately outside `getSaveJSON`.
   */
  private sdiEngagements = new Map<string, number>();
  diplomacyManager: DiplomacyManager; // Civ I–style diplomacy system
  /** Fixed alliances (locked teams); disabled in a normal free-for-all game. */
  teamManager: TeamManager;
  /**
   * Per-round team coordination (fixed alliances only): scout-region claims,
   * POI registry, and (in later phases) war plans and defense missions. A
   * pure directive layer — member AIs work without it.
   */
  teamCoordinator: TeamCoordinator;
  /**
   * The opening visitors (single-human games): a neutral horde camps near
   * the player, parleys once, and can be hired by anyone before it walks off.
   * v6 persists the whole tribe; saves before v6 still load with the old
   * wipe (there is no tribe block to reconstruct).
   */
  nomadManager: NomadManager;

  // Human-readable recap of the most recent auto-end (what was skipped), used
  // for the post-end summary notification.
  lastAutoEndSummary: string | null = null;

  /** Monotonic sequence counter for checkAndEndTurnIfNoMoves calls, so the
   *  auto-end trace can be correlated across GameEngine → router → App. */
  private autoEndCheckCounter = 0;

  // Getter for turnManager (alias for roundManager)
  get turnManager() {
    return this.roundManager;
  }

  constructor(
    storeActions: GameActions | null = null,
    runtime: GameRuntime = headlessRuntime,
    saveStore: SaveStore = browserSaveStore,
  ) {
    this.storeActions = storeActions;
    this.runtime = runtime;
    this.saveStore = saveStore;
    this.squareGrid = null;
    this.map = null;
    this.units = [];
    this.cities = [];
    this.civilizations = [];
    this.technologies = [];
    
    // Game settings
    this.gameSettings = {
      difficulty: 'PRINCE',
      mapType: 'EARTH',
      numberOfCivilizations: 4,
      playerCivilization: 0,
      startingYear: -4000, // 4000 BC
      startingGold: 50
    };
    
    // Game state
    this.isInitialized = false;
    this.currentTurn = 1;
    this.currentYear = -4000; // 4000 BC
    this.activePlayer = 0;
    
    // Callbacks for React state updates
    this.onStateChange = null;
    this.productionManager = new ProductionManager(this);
    // The AI coordinator first: AutoProduction's works corps reads the
    // outstanding-works count off it at construction. Built the other way round
    // the source stayed null forever and the empire never paved a field.
    this.aiManager = new AIManager(this);
    this.autoProduction = new AutoProduction(this);
    this.economicManager = new EconomicManager(this);
    this.governmentManager = new GovernmentManager(this);
    this.disasterManager = new DisasterManager(this);
    this.researchManager = new ResearchManager(this);
    this.wonderManager = new WonderManager(this);
    this.wonderEffects = new WonderEffects(this);
    this.roundManager = new TurnManager(this);
    this.goToManager = new GoToManager(this, this.roundManager);
    this.playerStorage = new Map();
    this.scoutMemory = new ScoutMemory(); // Phase 3.1: Initialize scout memory
    // Advanced AI economy: rate/reserve policy + the city governor.
    this.aiEconomicManager = new AIEconomicManager(this, this.economicManager);
    this.aiCityManager = new AICityManager(this, this.economicManager);
    this.barbarianManager = new BarbarianManager(this);
    this.unitTurnQueue = new UnitTurnQueue(this); // Initialize unit turn queue
    this.diplomacyManager = new DiplomacyManager(this);
    this.teamManager = new TeamManager(this);
    this.teamCoordinator = new TeamCoordinator(this);
    this.nomadManager = new NomadManager(this);
    this.devMode = false;
    this.victoryManager = new VictoryManager(this);
    this.isGameOver = false;
    this.isPaused = false;
    this.victoryManager.syncStoreActions(this.storeActions);
  }

  /**
   * Spawn a barbarian unit (civ id BARBARIAN_CIV_ID) at a tile. Public so the
   * BarbarianManager can seed captured cities with new raiders.
   */
  public spawnBarbarianUnit(type: string, col: number, row: number): void {
    this.createUnit(BARBARIAN_CIV_ID, type, col, row);
  }

  /**
   * Ensure the barbarian faction exists in civilizations[] (id BARBARIAN_CIV_ID).
   * Called the moment barbarians hold a city so they count as a real faction:
   * they appear in the civ list and — crucially — the game is NOT won until
   * every barbarian unit and city is destroyed. Idempotent.
   */
  public ensureBarbarianCivilization(): Civilization {
    const existing = this.civilizations.find((c) => c.id === BARBARIAN_CIV_ID);
    if (existing) return existing;

    const barbarianCiv: Civilization = {
      id: BARBARIAN_CIV_ID,
      name: 'Barbarians',
      leader: 'Barbarian Chief',
      color: '#8a2b2b',
      isAlive: true,
      isHuman: false,
      isAI: true,
      resources: { food: 0, production: 0, trade: 0, science: 0, gold: 0 },
      technologies: [],
      currentResearch: null,
      researchProgress: 0,
      scienceRate: 0,
      taxRate: 100,
      luxuryRate: 0,
      government: 'despotism',
      productionProfile: 'military_expansion',
      personality: { aggression: 1, expansion: 0.5, science: 0, diplomacy: 0 },
      score: 0,
      cityNames: ['Barbarian Camp', 'Barbarian Horde', 'Barbarian Outpost'],
      nextCityNameIndex: 0,
    };
    this.civilizations.push(barbarianCiv);
    this.initializePlayerStorage(BARBARIAN_CIV_ID);
    this.storeActions?.updateCivilizations?.([...this.civilizations]);

    return barbarianCiv;
  }

  /**
   * Pause the game: halts turn processing, auto-end and AI actions until
   * resume() is called. The UI shows the pause screen while paused.
   *
   * Resuming also re-drives whatever the pause interrupted: a pause that lands
   * between two turn phases skips the pending `startTurn`/`advanceTurn`, and
   * without this the cycle would never be picked up again.
   */
  setPaused(paused: boolean): void {
    this.isPaused = paused;
    debugLog(`[GameEngine] ${paused ? '⏸️ Paused' : '▶ Resumed'}`);
    if (!paused) {
      this.roundManager?.onGameResumed?.();
    }
  }

  /**
   * Current rung of the spectator speed ladder (0 = full speed). Lives on the
   * engine as well as in the store because the pacing that honours it runs
   * inside the AI turn, far away from any React component.
   */
  getGameSpeedStep(): number {
    return clampGameSpeedStep(this.runtime.gameSpeedStep());
  }

  /**
   * Initialize player storage for a civilization
   */
  private initializePlayerStorage(civilizationId: number): void {
    if (!this.playerStorage.has(civilizationId)) {
      const size = this.fogArraySize();
      this.playerStorage.set(civilizationId, {
        civilizationId,
        visibility: new Array(size).fill(false),
        explored: new Array(size).fill(false),
        lastKnownUnits: new Map(),
        lastKnownCities: new Map(),
        enemyLocations: new Map(), // Map from enemy civId to EnemyLocation[]
        scoutZones: [], // Scout zone assignments
        turnData: {}
      });

    }
  }

  /**
   * Number of fog cells for the CURRENT map. The old code always allocated the
   * default 80×50, but every index is computed with the actual map width, so
   * any other map size either wrote out of bounds (wider maps) or used the
   * wrong stride (narrower maps).
   */
  private fogArraySize(): number {
    const width = this.map?.width ?? Constants.MAP_WIDTH;
    const height = this.map?.height ?? Constants.MAP_HEIGHT;
    return width * height;
  }

  /**
   * Resize every civ's fog arrays to the current map. Called after the map is
   * assigned during a load, before the saved cells are copied in. Existing
   * values are preserved up to the shorter length.
   */
  private resizePlayerStorageForMap(): void {
    const size = this.fogArraySize();
    const resize = (source: boolean[]): boolean[] => {
      const next = new Array<boolean>(size).fill(false);
      const limit = Math.min(size, source.length);
      for (let i = 0; i < limit; i++) next[i] = source[i] === true;
      return next;
    };
    for (const storage of this.playerStorage.values()) {
      storage.visibility = resize(storage.visibility);
      storage.explored = resize(storage.explored);
    }
  }

  /**
   * Get player storage for a civilization
   */
  getPlayerStorage(civilizationId: number): PlayerTurnStorage | undefined {
    return this.playerStorage.get(civilizationId);
  }

  /**
   * Index into a player's fog arrays. The storage arrays are allocated with the
   * default 80x50 size, but the stride MUST be the actual map width — using
   * `Constants.MAP_WIDTH` shifted the whole fog pattern on non-80-wide maps
   * (e.g. the 40x40 AI-vs-AI map) and corrupted save/load of visibility.
   */
  private fogIndex(col: number, row: number): number {
    const width = this.map?.width ?? Constants.MAP_WIDTH;
    return row * width + col;
  }

  /**
   * Update visibility for a player at a specific tile
   */
  setPlayerVisibility(civilizationId: number, col: number, row: number, visible: boolean, explored: boolean = false): void {
    const storage = this.playerStorage.get(civilizationId);
    if (!storage) return;
    
    const index = this.fogIndex(col, row);
    storage.visibility[index] = visible;
    if (explored) {
      storage.explored[index] = true;
    }
  }

  /**
   * Check if a tile is visible to a player
   */
  isVisibleToPlayer(civilizationId: number, col: number, row: number): boolean {
    // Dev mode: everything is visible — except in spectator (AI-vs-AI / all-AI)
    // games, where the AIs must keep their own fog of war for decision-making.
    // The human observer's full vision is handled by the store, not here.
    if (this.devMode && !isSpectatorGame(this.gameSettings)) return true;
    
    const storage = this.playerStorage.get(civilizationId);
    if (!storage) return false;
    
    const index = this.fogIndex(col, row);
    return storage.visibility[index] || false;
  }

  /**
   * Check if a tile has been explored by a player
   */
  isExploredByPlayer(civilizationId: number, col: number, row: number): boolean {
    // Dev mode: everything is explored — except in spectator (AI-vs-AI / all-AI)
    // games, where the AIs must keep their own fog of war for decision-making.
    if (this.devMode && !isSpectatorGame(this.gameSettings)) return true;
    
    const storage = this.playerStorage.get(civilizationId);
    if (!storage) return false;
    
    const index = this.fogIndex(col, row);
    return storage.explored[index] || false;
  }

  /**
   * Get all units visible to a player (respects fog of war)
   */
  getVisibleUnits(civilizationId: number): Unit[] {
    // Dev mode: see all units, except in spectator games where AIs must keep
    // their own fog of war for decision-making.
    if (this.devMode && !isSpectatorGame(this.gameSettings)) return this.units;
    
    return this.units.filter(unit => {
      // Always see own units
      if (unit.civilizationId === civilizationId) return true;
      
      // See enemy units only if their tile is currently visible
      return this.isVisibleToPlayer(civilizationId, unit.col, unit.row);
    });
  }

  /**
   * Get all cities visible to a player (respects fog of war)
   */
  getVisibleCities(civilizationId: number): City[] {
    // Dev mode: see all cities, except in spectator games where AIs must keep
    // their own fog of war for decision-making.
    if (this.devMode && !isSpectatorGame(this.gameSettings)) return this.cities;
    // International Space Station: the owner sees every city on the map.
    if (this.wonderEffects?.seesAllCities(civilizationId)) return this.cities;

    return this.cities.filter(city => {
      // Always see own cities
      if (city.civilizationId === civilizationId) return true;
      
      // See enemy cities only if their tile has been explored
      return this.isExploredByPlayer(civilizationId, city.col, city.row);
    });
  }

  /**
   * Update visibility for all tiles based on current player's unit positions
   */
  updatePlayerVisibility(civilizationId: number): void {
    const storage = this.playerStorage.get(civilizationId);
    if (!storage) return;
    

    
    // Dev mode: reveal everything, except in spectator games where AIs must
    // keep their own fog of war for decision-making. The spectator view is
    // handled separately by the store's updateVisibility.
    if (this.devMode && !isSpectatorGame(this.gameSettings)) {
      storage.visibility.fill(true);
      storage.explored.fill(true);
      this.recordContactsFromSight(civilizationId);

      return;
    }
    
    // Reset current visibility (but keep explored)
    storage.visibility.fill(false);
    
    // Calculate visibility from all player units
    const playerUnits = this.units.filter(u => u.civilizationId === civilizationId);

    // Silk Road: +1 vision range for all units and cities of the owner.
    const visionBonus = this.wonderEffects?.visionBonus(civilizationId) ?? 0;

    for (const unit of playerUnits) {
      // Get unit sight range (minimum radius 2 so the map isn't a tiny peephole)
      let sightRange = 2; // Default
      if (UNIT_PROPS && UNIT_PROPS[unit.type]) {
        sightRange = Math.max(2, UNIT_PROPS[unit.type].sightRange || 2) + visionBonus;
      }
      
      // Reveal tiles around unit
      for (let dr = -sightRange; dr <= sightRange; dr++) {
        for (let dc = -sightRange; dc <= sightRange; dc++) {
          const targetCol = unit.col + dc;
          const targetRow = unit.row + dr;
          
          if (this.isValidHex(targetCol, targetRow)) {
            const distance = Math.max(Math.abs(dc), Math.abs(dr));
            if (distance <= sightRange) {
              const index = this.fogIndex(targetCol, targetRow);
              storage.visibility[index] = true;
              storage.explored[index] = true;
            }
          }
        }
      }
    }
    
    // Calculate visibility from all player cities
    const playerCities = this.cities.filter(c => c.civilizationId === civilizationId);
    const citySightRange = 2 + visionBonus; // Cities can see 2 tiles (+wonder bonus)
    
    for (const city of playerCities) {
      for (let dr = -citySightRange; dr <= citySightRange; dr++) {
        for (let dc = -citySightRange; dc <= citySightRange; dc++) {
          const targetCol = city.col + dc;
          const targetRow = city.row + dr;
          
          if (this.isValidHex(targetCol, targetRow)) {
            const distance = Math.max(Math.abs(dc), Math.abs(dr));
            if (distance <= citySightRange) {
              const index = this.fogIndex(targetCol, targetRow);
              storage.visibility[index] = true;
              storage.explored[index] = true;
            }
          }
        }
      }
    }
    
    this.recordContactsFromSight(civilizationId);
  }

  /**
   * Diplomacy contact is discovered by sight: a foreign unit or city standing on
   * a tile this civilization can currently see means the two have met.
   *
   * Runs for EVERY civilization (updateVisibility loops them all), so AI-vs-AI
   * contact is recorded too and feeds the research "known tech" penalty. Only
   * pairs involving the human emit a notification.
   */
  private recordContactsFromSight(observerId: number): void {
    for (const unit of this.units ?? []) {
      if (unit.civilizationId === observerId || unit.civilizationId < 0) continue;
      if (!this.isVisibleToPlayer(observerId, unit.col, unit.row)) continue;
      this.registerFirstContact(observerId, unit.civilizationId);
    }
    for (const city of this.cities ?? []) {
      if (city.civilizationId === observerId || city.civilizationId < 0) continue;
      if (!this.isVisibleToPlayer(observerId, city.col, city.row)) continue;
      this.registerFirstContact(observerId, city.civilizationId);
    }
  }

  /** Mark the pair as met and, when the human is involved, announce it once. */
  private registerFirstContact(observerId: number, otherId: number): void {
    if (!this.diplomacyManager?.markContact?.(observerId, otherId)) return;
    const observer = this.civilizations?.[observerId];
    const other = this.civilizations?.[otherId];
    // AI-vs-AI meetings are recorded silently — the player has no business
    // seeing them.
    if (observer?.isHuman !== true && other?.isHuman !== true) return;
    const message =
      observer?.isHuman === true
        ? `You have made contact with the ${other?.name ?? 'unknown civilization'}.`
        : `The ${observer?.name ?? 'unknown civilization'} have made contact with you.`;
    this.onStateChange?.('DIPLOMACY_EVENT', {
      message,
      fromCivId: observerId,
      toCivId: otherId,
    });
  }

  /**
   * Set or queue production for a city by id.
   * If queue=true the item will be added to city's build queue, otherwise it will become current production.
   */
  setCityProduction(cityId: string, item: ProductionItem, queue: boolean = false) {
    return this.productionManager.setCityProduction(cityId, item, queue);
  }

  purchaseCityProduction(cityId: string, item: ProductionItem, civId?: number) {
    return this.productionManager.purchaseCityProduction(cityId, item, civId);
  }

  /**
   * Remove an item from a city's build queue by index.
   */
  removeCityQueueItem(cityId: string, index: number) {
    return this.productionManager.removeCityQueueItem(cityId, index);
  }

  /**
   * Move an item in a city's build queue from one index to another.
   */
  moveCityQueueItem(cityId: string, fromIndex: number, toIndex: number) {
    return this.productionManager.moveCityQueueItem(cityId, fromIndex, toIndex);
  }

  /**
   * Promote a queued item to be produced right now (it swaps with the current
   * production, which moves one slot down). Used by the city screen's queue.
   */
  promoteQueuedItemToCurrent(cityId: string, index: number) {
    return this.productionManager.promoteQueuedItemToCurrent(cityId, index);
  }

  /**
   * Postpone the item being produced by one slot (swap with the next queued
   * item). Used by the city screen's production queue.
   */
  moveCurrentProductionDown(cityId: string) {
    return this.productionManager.moveCurrentProductionDown(cityId);
  }

  /**
   * Remove current production from a city
   */
  removeCurrentProduction(cityId: string) {
    return this.productionManager.removeCurrentProduction(cityId);
  }

  /**
   * Toggle auto-production for a city
   */
  toggleAutoProduction(cityId: string, enabled: boolean) {
    const city = this.cities.find(c => c.id === cityId);
    if (city) {
      city.autoProduction = enabled;
      console.log(`[GameEngine] Auto-production ${enabled ? 'enabled' : 'disabled'} for city ${cityId}`);
      
      // If enabling and city has no current production, set one immediately
      if (enabled && !city.currentProduction) {
        this.autoProduction.setAutoProduction(cityId);
      }
      
      if (this.onStateChange) {
        this.onStateChange('CITY_AUTO_PRODUCTION_CHANGED', { cityId, enabled });
      }
      return true;
    }
    return false;
  }

  /**
   * Visual pacing only. The browser uses a wall-clock timer; a tick-driven
   * server resolves the wait after `ms` of simulation time instead, so an AI
   * turn cannot finish sooner on a fast machine and diverge from a replay.
   * A tick-driven engine MUST be advanced by `advanceTick()` or these waits
   * never resolve — `GameRoom` owns that loop.
   */
  sleep(ms: number): Promise<void> {
    if (this.tickClockEnabled) {
      return new Promise((resolve) => {
        this.scheduleTickDeadline(this.ticksFor(ms), resolve);
      });
    }
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Delay between AI unit moves (visual pacing only).
   * In AI-vs-AI auto mode there is no human watching, so moves run fast;
   * in normal games a short pause keeps the action readable without making
   * turns crawl when the AI fields many units.
   */
  /**
   * Delay between AI unit moves (visual pacing only).
   *
   * A watched game always pays a readable pause so the action can be followed.
   * A self-playing scenario pays nothing at full speed, and only starts paying
   * when an observer steps the speed down — one uniform increment per rung, so
   * the pacing a player chose is exactly the pacing they get back.
   */
  getAIMoveDelay(): number {
    if (isAutoScenario(this.gameSettings?.mapType)) {
      return this.getGameSpeedStep() * SPEED_STEP_MOVE_DELAY_MS;
    }
    return 200;
  }

  /**
   * Delay before an AI turn starts (visual pacing only). Same ladder as
   * `getAIMoveDelay`; this is the coarse knob and does the visible work.
   */
  getAITurnStartDelay(): number {
    if (isAutoScenario(this.gameSettings?.mapType)) {
      return this.getGameSpeedStep() * SPEED_STEP_TURN_DELAY_MS;
    }
    return 250;
  }

  /**
   * Execute a function while measuring its duration (used by AI subsystems).
   * Returns the function result (or null on error) and logs the elapsed ms.
   */
  measurePerformance<T>(label: string, fn: () => T): T | null {
    const start = performance.now();
    try {
      const result = fn();
      const elapsed = Math.round(performance.now() - start);
      debugLog(`[PERF] ${label}: ${elapsed}ms`);
      return result;
    } catch (err) {
      console.warn(`[PERF] ${label} failed:`, err);
      return null;
    }
  }

  /**
   * Emit a structured log line (category + message + optional detail).
   * The GameLogger (via onStateChange 'GAME_LOG') persists it to disk.
   */
  log(category: string, message: string, detail: Record<string, unknown> = {}): void {
    debugLog(`[${category}] ${message}`);
    if (this.onStateChange) {
      this.onStateChange('GAME_LOG', { category, message, ...detail });
    }
  }

  /**
   * Check and update the areTurnsDone flag for a unit
   * Sets to true if unit has no moves left OR is fortified OR is sleeping
   */
  private updateUnitTurnsDoneFlag(unit: Unit): void {
    const noMovesLeft = (unit.movesRemaining || 0) <= 0;
    const isFortified = unit.isFortified === true;
    const isSleeping = unit.isSleeping === true;
    
    unit.areTurnsDone = noMovesLeft || isFortified || isSleeping;
    
    if (unit.areTurnsDone) {
      debugLog(`[GameEngine] Unit ${unit.id} turns done: movesRemaining=${unit.movesRemaining}, isFortified=${isFortified}, isSleeping=${isSleeping}`);
    }
  }

  // Legacy highlightAITarget and chooseAITarget removed — now in AIManager


  /**
   * Record enemy location in player's intelligence storage
   * Allows AI to make coordinated decisions based on known enemy positions
   *
   * @param civilizationId Civilization recording the location
   * @param enemy Search result from EnemySearcher
   */
  public recordEnemyLocation(civilizationId: number, enemy: SearchResult): void {
    const storage = this.getPlayerStorage(civilizationId);
    if (!storage || !enemy) return;

    const enemyCivId = this.getEnemyCivIdAt(enemy.col, enemy.row, civilizationId);
    // null = nothing hostile at that square (skip). The barbarian faction has
    // civilization id -1, which IS a valid enemy — so this guard must NOT
    // reject negative ids, or barbarian cities would never be recorded and the
    // AI could never plan an assault against them.
    if (enemyCivId === null) return;

    const round = this.roundManager?.getRoundNumber?.() ?? 0;
    const location: EnemyLocation = {
      col: enemy.col,
      row: enemy.row,
      type: enemy.targetType,
      id: enemy.targetId,
      discoveredRound: round,
      lastSeenRound: round,
    };

    const list = storage.enemyLocations.get(enemyCivId) ?? [];
    const existing = list.find(e => e.id === enemy.targetId);
    if (existing) {
      existing.col = enemy.col;
      existing.row = enemy.row;
      existing.lastSeenRound = round;
    } else {
      list.push(location);
      // Prune old enemy locations (keep last 30 per enemy civ)
      if (list.length > 30) {
        list.sort((a, b) => b.lastSeenRound - a.lastSeenRound);
        list.length = 30;
      }
      storage.enemyLocations.set(enemyCivId, list);
    }

    // Feed the scout memory so scouts re-visit areas that were not seen for
    // a long time ("long time no visits"). Without this the stale re-scout
    // logic always had an empty discovery store and never fired.
    this.scoutMemory?.recordDiscovery(enemyCivId, location);
  }

  /**
   * Resolve the civilization id of whatever hostile occupies a square, or null
   * if there is nothing belonging to another civ. Note the barbarian faction
   * uses id -1 — that is a legitimate enemy id and must be returned as-is
   * (only null signals "no enemy here").
   */
  private getEnemyCivIdAt(col: number, row: number, ownCivId: number): number | null {
    const unit = this.getUnitAt(col, row);
    if (unit && unit.civilizationId !== ownCivId) return unit.civilizationId;
    const city = this.getCityAt(col, row);
    if (city && city.civilizationId !== ownCivId) return city.civilizationId;
    return null;
  }

  /**
   * Get known enemy locations for a civilization
   * Used by AI to make coordinated decisions
   */
  public getKnownEnemyLocations(civilizationId: number, enemyCivId: number): EnemyLocation[] {
    const storage = this.getPlayerStorage(civilizationId);
    return storage?.enemyLocations.get(enemyCivId) || [];
  }

  /**
   * Initialize and assign scout zones for a civilization
   * Scouts coordinate by being assigned different zones to search
   */
  public assignScoutZones(civilizationId: number): void {
    const storage = this.getPlayerStorage(civilizationId);
    if (!storage) return;

    // Count scouts for this civilization
    const scouts = this.units.filter(u => u.civilizationId === civilizationId && u.type === 'scout');
    
    // Phase 4: Measure zone calculation performance
    const startTime = performance.now();
    storage.scoutZones = EnemySearcher.calculateScoutZones(scouts.length, this.map!.width, this.map!.height);
    const endTime = performance.now();
    
    if (this.devMode && (endTime - startTime) > 2) {
      debugLog(`[PERF] Zone calculation took ${(endTime - startTime).toFixed(2)}ms`);
    }

    // Phase 1.2: Enhanced logging for scout coordination
    debugLog(`[AI-COORDINATION] Assigned ${scouts.length} scouts with zones:`);
    storage.scoutZones.forEach((zone, idx) => {
      debugLog(`  Scout ${idx + 1}: cols ${zone.minCol}-${zone.maxCol}, rows ${zone.minRow}-${zone.maxRow}`);
    });
  }

  /**
   * Phase 3.2: Dynamic Scout Reassignment - Called when a scout dies
   * Recalculates scout zones for remaining scouts
   */
  public onScoutDeath(scoutUnit: Unit): void {
    debugLog(`[AI-COORDINATION] Scout ${scoutUnit.id} died, reassigning zones for civilization ${scoutUnit.civilizationId}`);
    
    // Recalculate zones for remaining scouts
    this.assignScoutZones(scoutUnit.civilizationId);
    
    // Log remaining scouts
    const remainingScouts = this.units.filter(u => 
      u.civilizationId === scoutUnit.civilizationId && 
      u.type === 'scout' && 
      u.id !== scoutUnit.id
    );
    debugLog(`[AI-COORDINATION] ${remainingScouts.length} scouts remaining after reassignment`);
  }

  /**
   * Phase 3.2: Dynamic Scout Reassignment - Called when a scout is created
   * Re-initializes zones to include the new scout
   */
  public onScoutCreated(scoutUnit: Unit): void {
    debugLog(`[AI-COORDINATION] Scout ${scoutUnit.id} created, reassigning zones for civilization ${scoutUnit.civilizationId}`);
    
    // Re-initialize zones to include new scout
    this.assignScoutZones(scoutUnit.civilizationId);
    
    // Log total scouts
    const totalScouts = this.units.filter(u => 
      u.civilizationId === scoutUnit.civilizationId && 
      u.type === 'scout'
    );
    debugLog(`[AI-COORDINATION] ${totalScouts.length} scouts active after reassignment`);
  }

  /**
   * Check if position is in scout's assigned zone
   * Helps scouts coordinate and avoid searching same areas
   */
  public isInScoutZone(civilizationId: number, scoutIndex: number, col: number, row: number): boolean {
    const storage = this.getPlayerStorage(civilizationId);
    if (!storage || !storage.scoutZones[scoutIndex]) return true; // No zone restriction
    
    return EnemySearcher.isInZone(col, row, storage.scoutZones[scoutIndex]);
  }

  /**
   * Process AI turn for a civilization (public method for RoundManager)
   */
  processAITurn(civilizationId: number) {
    return this.aiManager.processAITurn(civilizationId);
  }

  // Legacy runAITurn removed — AI turn logic now lives in AIManager.processAITurn()


  /**
   * Initialize the game engine with settings
   */
  async initialize(settings: Partial<GameSettings> & { devMode?: boolean } = {}) {
    console.log('Initializing game engine...');
    
    // Merge custom settings
    this.gameSettings = { ...this.gameSettings, ...settings };
    // One RNG for the whole simulation. A pinned seed makes a lobby game
    // reproducible; without one the stream follows the ambient Math.random so
    // the seeded test harness keeps controlling every roll.
    if (typeof settings.rngSeed === 'number') {
      this.seedRng(settings.rngSeed);
      this.disasterManager.reseed(settings.rngSeed);
    }

    // Fresh game setup resets victory checks and player visibility storage
    this.isGameOver = false;
    this.victoryManager.reset();
    this.victoryManager.syncStoreActions(this.storeActions);
    this.playerStorage.clear();
    this.unitLedger.clear();
    this.countedDefeats.clear();
    
    // Phase 3.1: Reset scout memory for new game
    this.scoutMemory.clear();
    this.scoutMemory.setCurrentRound(0);
    
    // Reset diplomacy and fixed-alliance state
    this.diplomacyManager.reset();
    this.teamManager.reset();
    this.teamCoordinator.reset();
    this.nomadManager.reset();

    // Reset every engine-level AI memory and transient simulation bookkeeping.
    // A restart used to inherit caravan/naval/settler memories, doctrine
    // caches, id counters and command high-water marks from the previous game.
    this.aiManager.reset();
    this.autoProduction.reset();
    this.aiEconomicManager?.reset();
    this.barbarianManager.reset();
    this.roundManager.reset();
    this.unitTurnQueue.reset();
    this.goToManager.reset();
    this.clearTickDeadlines();
    this.sdiEngagements.clear();
    this.lastAutoEndSummary = null;
    this.autoEndCheckCounter = 0;
    this.commandSeqs.clear();
    this.idCounters.clear();
    this.unitIdCounters.clear();
    this.cityIdCounters.clear();
    
    // Set dev mode from settings
    this.devMode = settings.devMode || false;
    // A game nobody sits at is a game somebody watches: an explicitly empty
    // `humanPlayerIds` (every seat AI) forces Dev Mode so the whole board is
    // observable. Unset keeps its historical default of human seat 0, so
    // older callers, saves and tests are untouched.
    if (Array.isArray(settings.humanPlayerIds) && settings.humanPlayerIds.length === 0) {
      this.devMode = true;
    }
    console.log(`[GameEngine] Developer mode: ${this.devMode ? 'ENABLED' : 'DISABLED'}`);
    
    // Validate playerCivilization index
    if (this.gameSettings.playerCivilization < 0 || 
        this.gameSettings.playerCivilization >= CIVILIZATIONS.length) {
      console.error('Invalid playerCivilization index:', this.gameSettings.playerCivilization);
      this.gameSettings.playerCivilization = 0; // Default to first civilization
    }
    
    // Determine map size based on map type
    const mapType = this.gameSettings.mapType || 'NORMAL_SKIRMISH';
    let mapWidth = Constants.MAP_WIDTH;
    let mapHeight = Constants.MAP_HEIGHT;

    const userWidth = Number(this.gameSettings.mapWidth);
    const userHeight = Number(this.gameSettings.mapHeight);
    const hasUserSize = Number.isFinite(userWidth) && Number.isFinite(userHeight)
      && userWidth >= 10 && userHeight >= 8;
    const staticMapType = SIZE_LOCKED_MAP_TYPES.has(mapType);

    if (hasUserSize && !staticMapType) {
      mapWidth = Math.max(10, Math.min(300, Math.round(userWidth)));
      mapHeight = Math.max(8, Math.min(200, Math.round(userHeight)));
      console.log(`[GameEngine] Using custom map size for ${mapType}: ${mapWidth}x${mapHeight}`);
    } else if (['CLOSEUP_1V1', 'CLOSEUP_BEATUP', 'NAVAL_CLOSEUP'].includes(mapType)) {
      mapWidth = 20;
      mapHeight = 20;
      console.log(`[GameEngine] Using small map size for ${mapType}: ${mapWidth}x${mapHeight}`);
    } else if (mapType === 'EARTH') {
      // Static world map (src/data/maps/earth-180x90.json) — must match the
      // static map's dimensions so every tile of it is used.
      mapWidth = 180;
      mapHeight = 90;
      console.log(`[GameEngine] Using Earth world map size: ${mapWidth}x${mapHeight}`);
    } else if (mapType === 'AI_VS_AI') {
      mapWidth = 40;
      mapHeight = 40;
      console.log(`[GameEngine] Using medium map size for ${mapType}: ${mapWidth}x${mapHeight}`);
    } else if (mapType === 'AI_VS_AI_SMALL') {
      mapWidth = 16;
      mapHeight = 26;
      console.log(`[GameEngine] Using small tall map for ${mapType}: ${mapWidth}x${mapHeight}`);
    } else if (mapType === 'AI_VS_AI_NAVAL') {
      // Static archipelago (src/data/maps/naval-archipelago-96x60.json) — must
      // match the static map's dimensions so every tile of it is used.
      mapWidth = 96;
      mapHeight = 60;
      console.log(`[GameEngine] Using naval archipelago map size for ${mapType}: ${mapWidth}x${mapHeight}`);
    } else if (mapType === 'AEGEAN_CAMPAIGN') {
      // Static Aegean basin (src/data/maps/naval-aegean-96x60.json). Same
      // dimensions as the archipelago, but a human-playable naval campaign:
      // the mainland, Euboea, Crete, Anatolia and the Dodecanese rim one sea.
      mapWidth = 96;
      mapHeight = 60;
      console.log(`[GameEngine] Using Aegean campaign map size for ${mapType}: ${mapWidth}x${mapHeight}`);
    }
    
    // Create hex grid system with appropriate size
    this.squareGrid = new SquareGrid(mapWidth, mapHeight);
    
    // Generate initial game state. `mapSeed` makes the world reproducible
    // (tests and diagnostics pin it); games leave it undefined for variety.
    await this.generateWorld(mapWidth, mapHeight, mapType, settings.mapSeed);
    await this.createCivilizations(mapType);
    await this.initializeTechnologies(mapType);

    // Fixed alliances: resolve the setup assignment against the civilizations
    // that actually exist (the count is clamped to the nation list), then
    // write the denormalised teamId used by the UI and save file.
    this.teamManager.configure(this.gameSettings, this.civilizations.length);
    this.teamManager.applyToCivilizations();

    // Push freshly generated state into the store if available before computing visibility
    if (this.storeActions) {
      this.storeActions.clearGameResult?.();
      this.storeActions.updateMap(this.map);
      this.storeActions.updateUnits(this.units);
      this.storeActions.updateCities(this.cities);
      this.storeActions.updateCivilizations(this.civilizations);
      this.storeActions.updateTechnologies(this.technologies);
    }

    // Initialize diplomacy between all civilizations
    this.diplomacyManager.initialize(this.civilizations.map((c: Civilization) => c.id));
    // Locked teams are applied last so they override the default peace state
    // and any stale relation data.
    this.diplomacyManager.applyTeamInvariants();
    console.log('[GameEngine] Diplomacy initialized for', this.civilizations.length, 'civilizations');

    // Initialize fog of war visibility
    this.updateVisibility();
    
    this.isInitialized = true;
    console.log('Game engine initialized successfully');
    console.log(`Starting year: ${this.formatYear(this.currentYear)}`);
    console.log(`Player civilization: ${this.civilizations[0].name}`);
    
    // Start the first turn for the active player (human player 0)
    console.log('[GameEngine] Starting first turn for player', this.activePlayer);
    this.roundManager.startTurn(this.activePlayer);

    // The chronicle opens: a huge illustrated card greets the player before
    // the first turn. This goes through the storeActions channel (wired at
    // construction) because `onStateChange` is not attached yet at the end
    // of initialize — and a spectated AI-vs-AI run has nobody to tell.
    if (this.civilizations.some((c: Civilization) => c.isHuman === true)) {
      this.storeActions?.queueStory?.({ storyId: 'dawn' });
    }
  }

  /**
   * Generate the game world with terrain.
   *
   * Delegates the heavy lifting to `MapGenerator` which implements the
   * Civ1-style multi-stage pipeline (continents → temperature → climate →
   * age → rivers → polar caps → resources → flood-fill → build sites).
   * The generator is seeded from `Date.now()` so every game gets a unique
   * but reproducible world.
   */
  /**
   * A small deterministic PRNG for setup decisions (civ assignment, start
   * shuffling). Falls back to Math.random when no seed is pinned, so an
   * ordinary game still varies.
   */
  private makeSeededRng(seed: number | undefined, salt: number): () => number {
    if (typeof seed !== 'number') return Math.random;
    let a = (seed ^ salt) >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  async generateWorld(mapWidth: number = Constants.MAP_WIDTH, mapHeight: number = Constants.MAP_HEIGHT, mapType: string = 'NORMAL_SKIRMISH', seed?: number) {
    console.log(`[GameEngine] Generating world: ${mapWidth}x${mapHeight}, type: ${mapType}`);

    // A caller may pin the world (tests, replays, AI-vs-AI diagnostics). Without
    // it the map is different on every run, which is why so many engine tests
    // had to tolerate random continents.
    const worldSeed = seed ?? Date.now();

    const generator = new MapGenerator({
      mapWidth,
      mapHeight,
      seed: worldSeed,
      landMass: this.gameSettings.landMass,
      temperature: this.gameSettings.temperature,
      climate: this.gameSettings.climate,
      age: this.gameSettings.age,
    });

    let tiles: ReturnType<MapGenerator['generate']>;

    const staticMap = staticMapForMapType(mapType);

    if (mapType === 'NAVAL_CLOSEUP') {
      // Water-only map — no land, no rivers.
      tiles = generator.generateWaterOnly();
    } else if (mapType === 'EARTH') {
      // Predefined Earth geography map.
      tiles = generator.generateEarth();
    } else if (staticMap) {
      // A scenario world that ships a hand-tuned static map (the naval
      // archipelago). Generated data would give a different archipelago on
      // every machine, and a naval game needs the same islands every time.
      console.log(`[GameEngine] Generating static map "${staticMap.id}" for ${mapType}`);
      tiles = generator.generateFromStatic(staticMap);
    } else {
      // Full Civ1-style terrain generation.
      tiles = generator.generate();
    }

    this.map = {
      width: mapWidth,
      height: mapHeight,
      tiles,
    };

    console.log(`[GameEngine] World generated: ${tiles.length} tiles (seed ${generator['seed']})`);
  }

  /**
   * Create civilizations and place starting units
   */
  async createCivilizations(mapType: string = 'NORMAL_SKIRMISH') {
    const numCivs = Math.min(this.gameSettings.numberOfCivilizations, CIVILIZATIONS.length);
    const selectedCivs = [];

    // Which civ gets which island must be reproducible when a seed is pinned,
    // otherwise two runs of the same scenario are different games and no
    // before/after comparison means anything (the naval archipelago produced
    // wildly different 120-round outcomes run to run).
    const startRng = this.makeSeededRng(this.gameSettings.mapSeed, 0x5eed);

    // Hotseat: each human seat picks its own nation. `playerCivilizations`
    // lists the chosen CIVILIZATIONS indices, seat 0 first; the remaining slots
    // are filled randomly from the nations nobody picked. A missing/invalid
    // entry falls back to the single-player pick so the seat is never empty.
    const perPlayer = Array.isArray(this.gameSettings.playerCivilizations)
      ? this.gameSettings.playerCivilizations
      : null;
    const usedCivIndices = new Set<number>();
    if (perPlayer && perPlayer.length > 0) {
      for (let i = 0; i < numCivs; i++) {
        const picked = perPlayer[i];
        let pickIdx: number;
        if (
          typeof picked === 'number' && Number.isInteger(picked)
          && picked >= 0 && picked < CIVILIZATIONS.length && !usedCivIndices.has(picked)
        ) {
          pickIdx = picked;
        } else {
          // `null` / omitted / invalid = a random UNUSED nation. Random (not
          // "first unused") so an unspecified slot behaves like the single-player
          // fill and two runs do not always hand out the same leftovers.
          const unused = CIVILIZATIONS.map((_, idx) => idx).filter((idx) => !usedCivIndices.has(idx));
          pickIdx = unused.length > 0
            ? unused[Math.floor(startRng() * unused.length)]
            : i % CIVILIZATIONS.length;
        }
        usedCivIndices.add(pickIdx);
        selectedCivs.push(CIVILIZATIONS[pickIdx]);
      }
    } else {
      // Single player: the chosen civilization goes first.
      selectedCivs.push(CIVILIZATIONS[this.gameSettings.playerCivilization]);
      usedCivIndices.add(this.gameSettings.playerCivilization);
    }

    // Add other random civilizations to fill any remaining slots.
    const availableCivs = CIVILIZATIONS.filter((_, idx) => !usedCivIndices.has(idx));
    while (selectedCivs.length < numCivs && availableCivs.length > 0) {
      const randomIdx = Math.floor(startRng() * availableCivs.length);
      selectedCivs.push(availableCivs.splice(randomIdx, 1)[0]);
    }

    this.civilizations = [];
    this.units = [];
    this.cities = [];

    // Static world maps ship hand-placed start positions (the Freeciv Earth map
    // has 30 balanced grassland spawns) — shuffle them once so each civ gets a
    // different, far-apart spawn instead of a random tile (which could be ice).
    const staticStarts = [...(staticMapForMapType(mapType)?.startPositions ?? [])];
    for (let i = staticStarts.length - 1; i > 0; i--) {
      const j = Math.floor(startRng() * (i + 1));
      [staticStarts[i], staticStarts[j]] = [staticStarts[j], staticStarts[i]];
    }
    const mapWidth = this.map?.width || Constants.MAP_WIDTH;
    const minDist = mapWidth <= 20 ? 5 : 12; // Smaller distance for small maps
    // Water worlds start their civs ON the water: see `startsOnWater`.
    const navalStart = this.startsOnWater(mapType);

    // A spawn pick only means anything when someone actually chose one. With no
    // explicit spawns we keep the original inline generation + assignment (civ i
    // finds its own start in order) so a seeded game is byte-for-byte what it
    // always was. When a spawn IS chosen we compute the start points up front
    // and hand them out by spawn index — see `computeStartPositions` and
    // `assignStartPositions`.
    const explicitSpawns = (this.gameSettings.playerSpawns ?? []).some(
      (s) => typeof s === 'number' && Number.isInteger(s) && s >= 0,
    );
    const upFrontPositions = explicitSpawns
      ? this.assignStartPositions(
          this.computeStartPositions(numCivs, mapType, navalStart, startRng, minDist),
          numCivs,
          startRng,
        )
      : null;

    // Which strategic personality each AI slot gets. In a normal game slot 0 is
    // the human, so profiles stay pinned to the index (a civ keeps its identity
    // across saves). In an all-AI game nothing depends on the order, and pinning
    // it meant every duel was the same match-up: "early_expansion" sat in slot 0
    // and lost all six batch games, which looked like a bad personality when it
    // could equally have been a bad start. Rotating by seed makes each game a
    // different match-up and makes batch results mean something.
    const profileOrder = [...CIV_PRODUCTION_PROFILES];
    const rotateProfiles =
      mapType === 'AI_VS_AI' || mapType === 'AI_VS_AI_SMALL' || mapType === 'AI_VS_AI_NAVAL';
    if (rotateProfiles && typeof this.gameSettings.mapSeed === 'number') {
      const profileRng = this.makeSeededRng(this.gameSettings.mapSeed, 0x9109d);
      const offset = Math.floor(profileRng() * profileOrder.length);
      profileOrder.push(...profileOrder.splice(0, offset));
    }

    for (let i = 0; i < selectedCivs.length; i++) {
      const civData = selectedCivs[i];
      const profileForSlot = rotateProfiles
        ? (profileOrder[i % profileOrder.length] ?? 'balanced_growth')
        : getCivProductionProfile(i);
      
      // In AI_VS_AI mode every civilization is AI-controlled (no human player).
      // The Aegean campaign is human-playable, so slot 0 keeps the chair: the
      // player is the admiral on the Greek mainland, the AIs take the rest.
      // In hotseat mode, all `humanPlayerIds` slots are human-controlled.
      const humanSeats = this.gameSettings.humanPlayerIds ?? [0];
      const isHuman =
        humanSeats.includes(i) &&
        mapType !== 'AI_VS_AI' &&
        mapType !== 'AI_VS_AI_SMALL' &&
        mapType !== 'AI_VS_AI_NAVAL';
      const civ = {
        id: i,
        name: civData.name,
        leader: civData.leader,
        // Per-slot colour override from the setup lobby; falls back to the
        // nation's own colour so recolouring never blanks a player out.
        color: (this.gameSettings.playerColors?.[i] ?? '').trim() || civData.color,
        cityNames: [...civData.cityNames],
        nextCityNameIndex: 0,
        isAlive: true,
        isHuman: isHuman,
        isAI: !isHuman,
        resources: {
          food: 0,
          production: 0,
          trade: 0,
          science: 0,
          gold: this.gameSettings.startingGold
        },
        technologies: ['irrigation', 'mining', 'roads'],
        currentResearch: null,
        researchProgress: 0,
        scienceRate: 50,
        taxRate: 50,
        luxuryRate: 0,
        government: 'despotism',
        productionProfile: profileForSlot,
        // Personality must follow the ROTATED profile, not the slot index: they
        // drive different systems (personality weights research and aggression),
        // so deriving one from the index and the other from the rotation gave
        // civs a military_expansion build order with an early_expansion
        // temperament.
        personality: getCivPersonality(profileForSlot),
        // Filled in once the start tile is known (see below): a civ that begins
        // on an island knows from turn one that a fleet is the only way out.
        startsOnIsland: false,
        score: 0
      };

      // Start position. Default: the original inline search (civ i finds its
      // own start in order, honouring the seeded scatter). With an explicit
      // spawn pick: the up-front slot this player asked for.
      const startPos = upFrontPositions
        ? (upFrontPositions[i] ?? null)
        : this.findInlineStartPosition(staticStarts, startRng, minDist, navalStart);

      if (startPos) {
        // Remember whether this civ begins on an island. The AI needs it from
        // turn one: before the first city exists there is no "coastal city" to
        // judge by, and a landlocked-looking civ never opens the naval branch —
        // which on an archipelago meant no ship was ever built.
        civ.startsOnIsland = this.isOnIsland(startPos.col, startPos.row);

        // Create starting units based on map type
        console.log(`[INIT] Creating starting units for civ ${i} (${civData.name}) at (${startPos.col},${startPos.row}), mapType: ${mapType} island=${civ.startsOnIsland}`);
        this.createStartingUnits(i, startPos, mapType);
        
        // Create starting cities. MANY_CITIES opens with four; NO_SETTLERS gets
        // exactly one — see `startingCityCount`.
        const cityCount = this.startingCityCount(mapType);
        if (cityCount > 0) {
          this.createStartingCities(i, civ, startPos, cityCount);
        }
      } else {
        console.warn(`[INIT] No start position available for civ ${i} (${civData.name}) — map is full or unspawnable`);
      }

      this.civilizations.push(civ);
    }

    console.log('Created', this.civilizations.length, 'civilizations');
    console.log('Player civilization:', this.civilizations[0].name, 'led by', this.civilizations[0].leader);
    console.log(`Map type: ${mapType}`);
    
    // Initialize player storage for each civilization
    for (let i = 0; i < this.civilizations.length; i++) {
      this.initializePlayerStorage(i);
    }

    // Scatter villages (goody huts) away from starting settler placements.
    this.placeVillages();
  }

  /**
   * Create starting units for a civilization based on map type
   */
  /**
   * The single answer to "may a unit or city be placed here?".
   *
   * The dry-land rule used to be written out at seven different sites, and
   * most of them wrote only part of it — a check against `OCEAN` alone walked
   * straight past an inland lake, and `ALL_UNITS` placement checked only the
   * map bounds. That is how starting units ended up on water. Everything that
   * places something on the board at setup goes through here, so there is one
   * definition of "land" and one place to change it.
   *
   * `naval` asks the same question with the opposite answer: a trireme belongs
   * in the water and a settler does not. Both are "is this a legal start", and
   * answering it once means a ship can never be beached by a rule that only
   * knew about land.
   */
  private isSpawnableTile(col: number, row: number, naval = false): boolean {
    const width = this.map?.width ?? 0;
    const height = this.map?.height ?? 0;
    if (col < 0 || row < 0 || col >= width || row >= height) return false;
    if (this.squareGrid && !this.squareGrid.isValidSquare(col, row)) return false;
    const tile = this.getTileAt(col, row);
    if (!tile) return false;
    const type = String(tile.type ?? '').trim().toLowerCase();
    const isWater = WATER_TERRAIN_TYPES.includes(type);
    if (naval) return isWater;
    // Land units: every kind of water, plus the mountains they cannot start on.
    return !isWater && type !== Constants.TERRAIN.MOUNTAINS;
  }

  /**
   * The nearest spawnable tile to (col, row), searching outward in rings.
   *
   * Offset placements — `ALL_UNITS` lays its grid out two tiles apart, the
   * skirmish variants drop a unit on each side of the start — need this:
   * their anchor is validated, their neighbours are not, and a lake two tiles
   * from a valid start silently swallowed a unit. Returns null when there is
   * nothing usable within `maxRadius`, so the caller can skip the unit rather
   * than place it somewhere illegal.
   */
  private nearestSpawnableTile(
    col: number,
    row: number,
    naval = false,
    maxRadius = 3,
  ): { col: number; row: number } | null {
    if (this.isSpawnableTile(col, row, naval)) return { col, row };
    for (let radius = 1; radius <= maxRadius; radius++) {
      for (let dr = -radius; dr <= radius; dr++) {
        for (let dc = -radius; dc <= radius; dc++) {
          // Ring only: anything closer was already tested in a smaller ring.
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== radius) continue;
          if (this.isSpawnableTile(col + dc, row + dr, naval)) return { col: col + dc, row: row + dr };
        }
      }
    }
    return null;
  }

  /** Whether this unit type belongs in the water rather than on it. */
  private isNavalUnitType(type: string): boolean {
    const props = UNIT_PROPS[type] as { naval?: boolean } | undefined;
    return props?.naval === true;
  }

  /**
   * Whether a civ's starting units on THIS map belong in the water.
   *
   * NAVAL_CLOSEUP generates an all-ocean world (`MapGenerator.generateWaterOnly`)
   * and arms every civ with triremes — but the start search below asks
   * `isSpawnableTile`, whose default answer is DRY LAND. On a map with no land
   * at all it therefore ran its 100 attempts, found nothing, and created every
   * civ with no position: no units, no city, nothing. The game was over before
   * it began (measured: 0 units on the board, game-over on turn 1).
   *
   * A water start is legal for exactly one map, and the engine decides it from
   * the map's own generator rather than from anything the dialog can tilt.
   */
  private startsOnWater(mapType: string): boolean {
    return mapType === 'NAVAL_CLOSEUP';
  }

  /**
   * How many pre-placed cities a civ opens with on this map.
   *
   *  - MANY_CITIES — four (its whole point).
   *  - NO_SETTLERS — one. "No settlers" means the player cannot FOUND more
   *    cities, not that the empire never existed: a civ with no city and no
   *    settler has no economy, no production and no way to replace its losses,
   *    so the skirmish is unwinnable-by-construction and over in minutes. One
   *    capital gives it something to build from.
   *  - everything else — zero: the civ founds its own first city with its
   *    settler (or on a water map, never).
   */
  private startingCityCount(mapType: string): number {
    if (mapType === 'MANY_CITIES') return 4;
    if (mapType === 'NO_SETTLERS') return 1;
    return 0;
  }

  /** Place one unit on a legal tile of the right kind for its type. */
  private spawnStartingUnit(civId: number, type: string, col: number, row: number): void {
    const naval = this.isNavalUnitType(type);
    // `ALL_UNITS` spreads its grid across the whole map and puts its ships in
    // the middle of the land half: a vessel at the far edge of that grid is
    // nine or ten tiles from open water. Three rings stranded them on grass.
    const spot = this.nearestSpawnableTile(col, row, naval, naval ? 14 : 3)
      ?? (naval ? { col, row } : null);
    if (!spot) {
      console.warn(`[UNITS] No dry tile near (${col},${row}) for a ${type} of civ ${civId} — skipped`);
      return;
    }
    if (spot.col !== col || spot.row !== row) {
      console.log(`[UNITS] ${type} for civ ${civId} moved (${col},${row}) → (${spot.col},${spot.row}) — off ${naval ? 'land' : 'water'}`);
    } else if (naval && !this.isSpawnableTile(col, row, true)) {
      // Genuinely landlocked start: nothing to float a ship on. The old
      // behaviour kept it here, and deleting a unit the scenario asked for
      // would be the worse surprise — but say so, because a beached ship is a
      // broken unit and a silent one is a broken unit nobody can diagnose.
      console.warn(`[UNITS] ${type} for civ ${civId} has no water within reach of (${col},${row}) — beached`);
    }
    this.createUnit(civId, type, spot.col, spot.row);
  }

  /**
   * The original per-civ start search: a static map's hand-placed spawn if one
   * is usable and clear of the units already on the board, else a seeded
   * scatter that keeps its distance from them. Called once per civ IN ORDER,
   * with earlier civs' units already placed, so a seeded game reproduces the
   * exact same starts it always did. Used when no player picked a spawn.
   */
  private findInlineStartPosition(
    staticStarts: Array<{ col: number; row: number }>,
    startRng: () => number,
    minDist: number,
    navalStart: boolean,
  ): { col: number; row: number } | null {
    const mapWidth = this.map?.width || Constants.MAP_WIDTH;
    const mapHeight = this.map?.height || Constants.MAP_HEIGHT;
    let startPos: { col: number; row: number } | null = null;

    // Prefer the static map's hand-placed starts (skipping any that are
    // unusable or too close to a civ that already settled).
    while (!startPos && staticStarts.length > 0) {
      const candidate = staticStarts.shift()!;
      // Settlers must never spawn on (or beside) water at game start — the one
      // definition of "dry land" lives in isSpawnableTile.
      if (!this.isSpawnableTile(candidate.col, candidate.row, navalStart)) continue;
      const tooClose = this.units.some(
        (u) => this.squareGrid.squareDistance(candidate.col, candidate.row, u.col, u.row) < minDist,
      );
      if (!tooClose) startPos = { col: candidate.col, row: candidate.row };
    }

    let attempts = 0;
    while (!startPos && attempts < 100) {
      // Seeded like everything else in setup, so a pinned mapSeed gives the
      // same start positions every time.
      const col = Math.floor(startRng() * (mapWidth - 4)) + 2;
      const row = Math.floor(startRng() * (mapHeight - 4)) + 2;

      if (this.isSpawnableTile(col, row, navalStart)) {
        let validPosition = true;
        for (const otherCiv of this.civilizations) {
          const otherUnits = this.units.filter(u => u.civilizationId === otherCiv.id);
          for (const unit of otherUnits) {
            if (this.squareGrid.squareDistance(col, row, unit.col, unit.row) < minDist) {
              validPosition = false;
              break;
            }
          }
        }
        if (validPosition) startPos = { col, row };
      }
      attempts++;
    }
    return startPos;
  }

  /**
   * Build the ordered list of start positions for a fresh game: as many of the
   * static map's hand-placed spawns as are usable and far enough apart, then a
   * scatter of spawnable land until every civ has one. Seeded by `startRng` so
   * a pinned `mapSeed` reproduces the same starts. The returned order is the
   * "spawn slots" that {@link assignStartPositions} hands out. Only used when a
   * player actually picked a spawn.
   */
  private computeStartPositions(
    numCivs: number,
    mapType: string,
    navalStart: boolean,
    startRng: () => number,
    minDist: number,
  ): Array<{ col: number; row: number }> {
    const mapWidth = this.map?.width || Constants.MAP_WIDTH;
    const mapHeight = this.map?.height || Constants.MAP_HEIGHT;

    const fixedPoints = staticMapForMapType(mapType)?.startPositions ?? [];
    const positions: Array<{ col: number; row: number }> = [];
    const farEnough = (col: number, row: number) =>
      positions.every((p) => this.squareGrid.squareDistance(col, row, p.col, p.row) >= minDist);

    if (fixedPoints.length > 0) {
      // Fixed map: use the hand-placed start points in their DEFINED order, so
      // a spawn index always names the same physical point on the board (the
      // whole point of a fixed spawn). Never shuffled and never re-sorted —
      // point N is point N.
      for (const p of fixedPoints) positions.push({ col: p.col, row: p.row });
    }

    // Pad with a scatter until every civ has a point. A generated map (no hand
    // -placed points) reaches here for every seat; a fixed map only when it
    // ships fewer points than there are players.
    let attempts = 0;
    const maxAttempts = numCivs * 100;
    while (positions.length < numCivs && attempts < maxAttempts) {
      const col = Math.floor(startRng() * (mapWidth - 4)) + 2;
      const row = Math.floor(startRng() * (mapHeight - 4)) + 2;
      if (this.isSpawnableTile(col, row, navalStart) && farEnough(col, row)) {
        positions.push({ col, row });
      }
      attempts++;
    }

    // Generated worlds have no authored order: sort west → east so a spawn index
    // still has a stable meaning. Fixed maps keep their authored order above.
    if (fixedPoints.length === 0) {
      positions.sort((a, b) => (a.col - b.col) || (a.row - b.row));
    }
    return positions;
  }

  /**
   * Hand out the computed start positions by spawn preference. A slot may name
   * the spawn index it wants (`playerSpawns`); it claims that position if it is
   * still free. Slots on "Auto" take the leftover positions in a SHUFFLED order
   * (so an unpicked game still varies run to run), never colliding, so a stale
   * preference can never stack two players on one tile.
   */
  private assignStartPositions(
    positions: Array<{ col: number; row: number }>,
    numCivs: number,
    startRng: () => number,
  ): Array<{ col: number; row: number } | null> {
    const prefs = this.gameSettings.playerSpawns;
    const assigned: Array<{ col: number; row: number } | null> = new Array(numCivs).fill(null);
    const taken = new Set<number>();

    // First honour every explicit spawn preference that resolves to a free slot.
    for (let i = 0; i < numCivs; i++) {
      const s = prefs?.[i];
      if (typeof s === 'number' && Number.isInteger(s) && s >= 0 && s < positions.length && !taken.has(s)) {
        assigned[i] = positions[s];
        taken.add(s);
      }
    }

    // Then deal the remaining positions to the auto slots in a shuffled order,
    // so an all-auto game keeps the variety the old scatter gave it.
    const free: number[] = [];
    for (let s = 0; s < positions.length; s++) if (!taken.has(s)) free.push(s);
    for (let i = free.length - 1; i > 0; i--) {
      const j = Math.floor(startRng() * (i + 1));
      [free[i], free[j]] = [free[j], free[i]];
    }
    let cursor = 0;
    for (let i = 0; i < numCivs; i++) {
      if (assigned[i]) continue;
      if (cursor < free.length) {
        assigned[i] = positions[free[cursor]];
        cursor++;
      }
    }
    return assigned;
  }

  private createStartingUnits(civId: number, startPos: { col: number; row: number }, mapType: string) {
    console.log(`[UNITS] createStartingUnits called for civId ${civId}, mapType: ${mapType}, position: (${startPos.col},${startPos.row})`);
    switch (mapType) {
      case 'ALL_UNITS': {
        // Create every single unit type on the board
        console.log(`[UNITS] Creating ALL unit types for civ ${civId}`);
        const allUnitTypes = Object.keys(UNIT_PROPS);
        let offsetCol = 0;
        let offsetRow = 0;
        const maxUnitsPerRow = 10; // Arrange units in a grid
        
        allUnitTypes.forEach((unitType, index) => {
          offsetCol = (index % maxUnitsPerRow) - Math.floor(maxUnitsPerRow / 2);
          offsetRow = Math.floor(index / maxUnitsPerRow);
          
          const col = startPos.col + offsetCol * 2; // Space units 2 tiles apart
          const row = startPos.row + offsetRow * 2;
          
          // Every grid slot is two tiles from the last, so an inland lake
          // anywhere near the start swallowed units — a settler included. The
          // spawn itself moves the unit to the nearest dry tile.
          if (this.squareGrid?.isValidSquare(col, row)
              ?? (col >= 0 && col < (this.map?.width ?? Constants.MAP_WIDTH)
                && row >= 0 && row < (this.map?.height ?? Constants.MAP_HEIGHT))) {
            this.spawnStartingUnit(civId, unitType, col, row);
          }
        });
        break;
      }

      case 'NORMAL_SKIRMISH':
      case 'CLOSEUP_1V1':
      case 'AI_VS_AI':
      case 'AI_VS_AI_SMALL':
      case 'TECH_LEVEL_10':
        // Standard: 1 settler
        console.log(`[UNITS] Creating 1 settler for civ ${civId}`);
        this.spawnStartingUnit(civId, 'settler', startPos.col, startPos.row);
        break;
        
      case 'CLOSEUP_BEATUP':
        // 1 settler + variety of military units
        this.spawnStartingUnit(civId, 'settler', startPos.col, startPos.row);
        this.spawnStartingUnit(civId, 'warriors', startPos.col + 1, startPos.row);
        this.spawnStartingUnit(civId, 'phalanx', startPos.col - 1, startPos.row);
        this.spawnStartingUnit(civId, 'legion', startPos.col, startPos.row + 1);
        this.spawnStartingUnit(civId, 'musketeers', startPos.col, startPos.row - 1);
        this.spawnStartingUnit(civId, 'riflemen', startPos.col + 1, startPos.row + 1);
        break;
        
      case 'NAVAL_CLOSEUP':
        // Naval units only. Routed through the same spawn: the rule knows about
        // water, so a trireme seeks the sea rather than starting on the dry
        // anchor tile the position search guarantees.
        this.spawnStartingUnit(civId, 'trireme', startPos.col, startPos.row);
        this.spawnStartingUnit(civId, 'trireme', startPos.col + 1, startPos.row);
        break;
        
      case 'NO_SETTLERS':
        // Variety of military units, no settlers
        this.spawnStartingUnit(civId, 'warriors', startPos.col, startPos.row);
        this.spawnStartingUnit(civId, 'warriors', startPos.col + 1, startPos.row);
        this.spawnStartingUnit(civId, 'phalanx', startPos.col - 1, startPos.row);
        this.spawnStartingUnit(civId, 'legion', startPos.col, startPos.row + 1);
        this.spawnStartingUnit(civId, 'musketeers', startPos.col, startPos.row - 1);
        break;
        
      case 'MANY_CITIES':
        // 2 warriors (cities created separately)
        this.spawnStartingUnit(civId, 'warriors', startPos.col, startPos.row);
        this.spawnStartingUnit(civId, 'warriors', startPos.col + 1, startPos.row);
        break;
        
      default:
        this.spawnStartingUnit(civId, 'settler', startPos.col, startPos.row);
    }
  }

  /**
   * Generates a unique unit id for a civ/type in the `type_civId_index` format
   * used across the codebase. The index is monotonic per (civ, type) and always
   * greater than the highest index of any LIVE unit of that (civ, type) — so an
   * id is never reused after a unit dies (which would otherwise make
   * removal-by-id delete the corpse AND a newly spawned unit sharing the id).
   */
  /**
   * A city id that is never reused, even after the city is destroyed.
   * Mirrors `nextUnitId`: the live-array length is only a floor for ids that
   * already exist (e.g. loaded from a save), the counter guarantees novelty.
   */
  private nextCityId(civId: number): string {
    const prefix = `city_${civId}_`;
    let maxSuffix = -1;
    for (const city of this.cities) {
      if (!city || city.civilizationId !== civId || typeof city.id !== 'string') continue;
      if (!city.id.startsWith(prefix)) continue;
      const n = parseInt(city.id.slice(prefix.length), 10);
      if (Number.isInteger(n) && n > maxSuffix) maxSuffix = n;
    }
    const next = Math.max(this.cityIdCounters.get(civId) ?? -1, maxSuffix) + 1;
    this.cityIdCounters.set(civId, next);
    return `${prefix}${next}`;
  }

  private nextUnitId(civId: number, type: string): string {
    const key = `${civId}:${type}`;
    const prefix = `${type}_${civId}_`;
    let maxSuffix = -1;
    for (const u of this.units) {
      if (u.civilizationId !== civId || u.type !== type || typeof u.id !== 'string') continue;
      if (!u.id.startsWith(prefix)) continue;
      const n = parseInt(u.id.slice(prefix.length), 10);
      if (Number.isInteger(n) && n > maxSuffix) maxSuffix = n;
    }
    const next = Math.max(this.unitIdCounters.get(key) ?? -1, maxSuffix) + 1;
    this.unitIdCounters.set(key, next);
    return `${prefix}${next}`;
  }

  /**
   * Create a single unit
   */
  /**
   * Create a unit of `type` for `civId` at a tile. Public so neutral
   * factions (the nomads' horde) can be spawned by their own manager.
   * Returns the created unit.
   */
  public createUnit(civId: number, type: string, col: number, row: number): Unit {
    const unitProps: { movement: number; attack: number; defense: number; icon?: string; hitPoints?: number; name?: string; type?: string; maintenance?: number } = UNIT_PROPS[type] || { movement: 1, attack: 1, defense: 1, icon: '⚔️' };
    const unitId = this.nextUnitId(civId, type);
    // Lighthouse / Magellan: the owner's sea units start with +N movement.
    const navalMoveBonus = UNIT_PROPS[type]?.naval
      ? this.wonderEffects?.navalMoveBonus(civId) ?? 0
      : 0;
    const maxMoves = (unitProps.movement || 1) + navalMoveBonus;

    const unit = {
      id: unitId,
      civilizationId: civId,
      type: type,
      name: unitProps.name || type,
      col: col,
      row: row,
      health: 100,
      hitPoints: unitProps.hitPoints ?? 2,
      maxHitPoints: unitProps.hitPoints ?? 2,
      movesRemaining: maxMoves,
      maxMoves: maxMoves,
      // Civ1: a newly created unit has not acted this turn, so the
      // Minimum-1-Move exception applies to its first move.
      hasMovedThisTurn: false,
      ...createRookieRankState(),
      attack: unitProps.attack || 0,
      defense: unitProps.defense || 1,
      maintenance: 0,
      icon: unitProps.icon || '⚔️',
      orders: null,
      homeCityId: null,
      isNoneUnit: true,
      foodSupport: 0,
      shieldSupport: 0,
    };
    
    this.units.push(unit);
    console.log(`[UNIT] Created ${type} for civ ${civId} at (${col},${row})`);
    
    // Phase 3.2: If a scout was created, reassign zones — real civs only:
    // a neutral scout (the nomads) owns no zones and needs no fog storage.
    if (type === 'scout' && civId >= 0) {
      this.onScoutCreated(unit);
    }
    return unit;
  }

  /**
   * Create starting cities for MANY_CITIES mode
   */
  private createStartingCities(
    civId: number,
    civ: Civilization,
    startPos: { col: number; row: number },
    count: number = 4,
  ) {
    const cityPositions = [
      { col: startPos.col, row: startPos.row },
      { col: startPos.col + 5, row: startPos.row },
      { col: startPos.col, row: startPos.row + 5 },
      { col: startPos.col - 5, row: startPos.row }
    ];
    
    // The scenario promises `count` cities — water, mountains, map edges and
    // another civ's start must not silently shrink that number. Each planned
    // position that fails falls back to a spiral search around the start, so
    // "4 cities with infrastructure" is true on every generated world.
    const isFree = (col: number, row: number): boolean =>
      this.isSpawnableTile(col, row) && !this.getCityAt(col, row);

    for (let i = 0; i < count; i++) {
      const wanted = cityPositions[i];
      let pos: { col: number; row: number } | null = null;
      if (wanted && isFree(wanted.col, wanted.row)) {
        pos = wanted;
      } else {
        search:
        for (let r = 1; r <= 10; r++) {
          for (let dc = -r; dc <= r; dc++) {
            for (let dr = -r; dr <= r; dr++) {
              if (Math.max(Math.abs(dc), Math.abs(dr)) !== r) continue;
              const col = startPos.col + dc;
              const row = startPos.row + dr;
              if (isFree(col, row)) {
                pos = { col, row };
                break search;
              }
            }
          }
        }
      }
      if (!pos) break; // genuinely no room left near the start

      {
        // City name: sequential from the civ's list (civ may not be in
        // this.civilizations yet at init, so pass it explicitly).
        const cityName = this.getNextCityName(civId, civ);
        
        const cityId = this.nextCityId(civId);
        const city = {
          id: cityId,
          name: cityName,
          civilizationId: civId,
          col: pos.col,
          row: pos.row,
          population: 1,
          food: 0,
          foodStored: 0,
          foodNeeded: 20,
          production: 0,
          productionStored: 0,
          productionProgress: 0,
          gold: 0,
          science: 0,
          culture: 0,
          happiness: 0,
          yields: { food: 2, production: 2, trade: 0 },
          currentProduction: civ.isAI ? this.pickInitialAIProduction(civ.id) : null,
          buildQueue: civ.isAI ? [] : [],
          buildings: [],
          tiles: [],
          autoProduction: true // New cities default to Auto Production ON
        };
        
        this.markCityOwned(civId);
        this.cities.push(city);
        console.log(`[CITY] Created ${cityName} for civ ${civId} at (${pos.col},${pos.row})`);
        
        // Add improvements around city (roads and irrigation)
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const tileCol = pos.col + dc;
            const tileRow = pos.row + dr;
            const targetTile = this.getTileAt(tileCol, tileRow);
            
            if (targetTile && targetTile.type !== Constants.TERRAIN.OCEAN) {
              targetTile.improvement = (dr === 0 || dc === 0) ? 'road' : 'irrigation';
            }
          }
        }
      }
    }
  }

  /**
   * Reveal map tiles around a position for a viewer (default: the active
   * player). Callers outside the turn cycle — the nomads' visit — name the
   * viewer explicitly, because at a round boundary `activePlayer` still
   * points at the previous seat.
   */
  revealArea(centerCol, centerRow, radius, viewerId: number = this.activePlayer) {
    // Fixed alliances share sight: the reveal lands in the active player's fog
    // and in every locked teammate's, so a unit that scouts a tile lights it
    // for the whole alliance. Free-for-all has no teammates, so this is just
    // the active player (unchanged behaviour).
    const viewers = [
      viewerId,
      ...(this.teamManager?.getTeammates(viewerId) ?? []),
    ];
    for (const viewerId of viewers) {
      const storage = this.playerStorage.get(viewerId);
      if (!storage) continue;
      for (let row = centerRow - radius; row <= centerRow + radius; row++) {
        for (let col = centerCol - radius; col <= centerCol + radius; col++) {
          if (this.isValidHex(col, row)) {
            const distance = Math.max(Math.abs(col - centerCol), Math.abs(row - centerRow));
            if (distance <= radius) {
              const index = this.fogIndex(col, row);
              storage.visibility[index] = true;
              storage.explored[index] = true;
            }
          }
        }
      }
    }

    // Only update the store (UI visibility) when the VIEWER sits in a human
    // seat: AI exploration stays in per-player storage and must not leak to
    // the minimap. (The store's own updateVisibility already widens the fog
    // to teammates. The old `activePlayer === 0` gate missed reveals by a
    // human who is not seat 0, and could leak a seat-0 AI's reveal.)
    const humanSeats = this.gameSettings?.humanPlayerIds ?? [0];
    if (this.storeActions && humanSeats.includes(viewerId)) {
      this.storeActions.revealArea(centerCol, centerRow, radius);
    }
  }

  /**
   * Update fog of war visibility for all tiles
   * Delegates to store actions for centralized visibility management
   */
  updateVisibility() {
    // Update store visibility for UI rendering
    if (this.storeActions) {
      this.storeActions.updateVisibility();
    }

    // Update per-player visibility storage for game logic (EnemySearcher, AI decisions, etc.)
    for (const civ of this.civilizations) {
      this.updatePlayerVisibility(civ.id);
    }

    // Fixed alliances share sight: union every teammate's fog so the AI (and
    // any logic reading playerStorage) sees the whole team's vision. Contact is
    // deliberately NOT shared here — `recordContactsFromSight` already ran with
    // each civ's own vision above, so diplomacy meetings stay per-civilization.
    this.shareTeamVision();
  }

  /**
   * Fixed alliances share vision: every member of a team sees exactly what the
   * team sees. This unions each member's sight and explored ground so a scout
   * on one flank lights the map for the whole alliance. Runs once after each
   * civilization's own visibility has been computed (see `updateVisibility`).
   */
  private shareTeamVision(): void {
    const teams = this.teamManager;
    if (!teams?.enabled) return;
    const width = this.map?.width ?? Constants.MAP_WIDTH;
    const height = this.map?.height ?? Constants.MAP_HEIGHT;
    const size = width * height;

    for (const teamId of teams.getTeamIds()) {
      const members = teams.getTeamMembers(teamId);
      if (members.length < 2) continue;
      const storages = members
        .map((id) => this.playerStorage.get(id))
        .filter((s): s is PlayerTurnStorage => !!s);
      if (storages.length < 2) continue;

      // Union of the team's sight and explored ground.
      const visibility = new Array<boolean>(size).fill(false);
      const explored = new Array<boolean>(size).fill(false);
      for (const s of storages) {
        for (let i = 0; i < size; i++) {
          if (s.visibility[i]) visibility[i] = true;
          if (s.explored[i]) explored[i] = true;
        }
      }
      // Every member now sees what the team sees.
      for (const s of storages) {
        for (let i = 0; i < size; i++) {
          if (visibility[i]) s.visibility[i] = true;
          if (explored[i]) s.explored[i] = true;
        }
      }
    }
  }

  /**
   * Set visibility (but not explored) for an area
   */
  setVisibilityArea(centerCol, centerRow, radius) {
    if (!this.map) return;
    
    for (let row = centerRow - radius; row <= centerRow + radius; row++) {
      for (let col = centerCol - radius; col <= centerCol + radius; col++) {
        const tile = this.getTileAt(col, row);
        if (tile && this.squareGrid.squareDistance(centerCol, centerRow, col, row) <= radius) {
          tile.visible = true;
          // Also mark as explored when first seen
          if (!tile.explored) {
            tile.explored = true;
          }
        }
      }
    }
  }

  /**
   * Initialize technology tree
   */
  async initializeTechnologies(mapType: string = 'NORMAL_SKIRMISH') {
    // For TECH_LEVEL_10 mode, grant all technologies to all civilizations.
    // The grant walks TECHNOLOGIES_DATA — the real, researchable tree (54
    // techs). The old code walked the legacy `TECHNOLOGIES` record (22 keys),
    // so the scenario's "all technologies already researched" was only half
    // true: half the tree stayed dark and mid-game units/buildings gated on
    // the missing techs never appeared.
    //
    // `moonshot` is excluded: it is not a normal tech but the VICTORY marker
    // (VictoryManager.hasMoonshot checks `technologies.includes('moonshot')`),
    // and granting it would end the game on round 0 for the first civ.
    if (mapType === 'TECH_LEVEL_10') {
      console.log('[TECH] Granting all technologies for TECH_LEVEL_10 mode');
      const allTechs = TECHNOLOGIES_DATA.map((t) => t.id).filter((id) => id !== 'moonshot');
      
      for (const civ of this.civilizations) {
        civ.technologies = [...allTechs];
        console.log(`[TECH] Civilization ${civ.name} received ${allTechs.length} technologies`);
      }
    }

    // Build the full researchable technology tree (deep-cloned from the data
    // table). This is REQUIRED for setResearch(): previously the tree stayed
    // empty for non-TECH_LEVEL_10 maps, so setResearch() could never find a
    // tech, civ.currentResearch stayed null, and the AI re-selected the same
    // tech every turn without ever completing it.
    this.technologies = TECHNOLOGIES_DATA.map((t) => ({
      ...t,
      researched: false,
      researching: false,
      // Root techs (no prerequisites) are immediately researchable.
      available: t.available === true || (t.prerequisites?.length ?? 0) === 0,
    }));

    // Mark each civ's starting technologies as researched on the shared tree.
    for (const civ of this.civilizations) {
      for (const techId of civ.technologies ?? []) {
        const tech = this.technologies.find((t) => t.id === String(techId));
        if (tech) tech.researched = true;
      }
    }

    // Unlock any techs whose prerequisites are already met (across all civs).
    this.updateTechnologyAvailability();

    console.log(`Technology tree initialized (${this.technologies.length} techs)`);
  }

  /**
   * Format year for display (4000 BC, 1000 AD, etc.)
   */
  formatYear(year) {
    if (year < 0) {
      return `${Math.abs(year)} BC`;
    } else if (year > 0) {
      return `${year} AD`;
    } else {
      return '1 BC'; // Year 0 doesn't exist historically
    }
  }

  /**
   * Get the next city name for a civilization.
   *
   * Civ1 behaviour: cities are named ONE AFTER ANOTHER from the civilization's
   * `cityNames` list (e.g. Berlin → Hamburg → Munich…), advancing the index as
   * each name is consumed. Names already in use (renamed cities, or an index
   * that drifted out of sync with the real city list) are skipped so no two
   * cities share a name; once the list is exhausted it falls back to
   * "<Civ> City N" with an unused number.
   */
  getNextCityName(civilizationId, civOverride = null) {
    const civ = civOverride || this.civilizations[civilizationId];
    if (!civ) return 'City';

    const cityNames = Array.isArray(civ.cityNames) ? civ.cityNames : [];
    const usedNames = new Set(
      this.cities
        .filter((c: City) => c.civilizationId === civilizationId)
        .map((c: City) => String(c.name)),
    );

    while (civ.nextCityNameIndex < cityNames.length) {
      const candidate = cityNames[civ.nextCityNameIndex];
      civ.nextCityNameIndex++;
      if (!usedNames.has(String(candidate))) {
        return candidate;
      }
    }

    let fallback = `${civ.name} City ${civ.nextCityNameIndex + 1}`;
    let n = civ.nextCityNameIndex + 1;
    while (usedNames.has(fallback)) {
      n++;
      fallback = `${civ.name} City ${n}`;
    }
    return fallback;
  }

  /**
   * Decide an AI city's first production item. A new capital first builds the
   * cheapest valid land defender, then expands. Subsequent cities build a
   * scout (once) for exploration or a defender.
   */
  private pickInitialAIProduction(civId: number): ProductionItem {
    const scoutCount = this.units.filter(
      (u) => u.civilizationId === civId && u.type === 'scout'
    ).length;
    const cityCount = this.cities.filter((c) => c.civilizationId === civId).length;

    // First two cities always builds a scout first if none exists yet — the scout
    // feeds the intelligence pipeline that drives war-planning, so it is
    // more valuable than an extra warrior in the early game.
    if (scoutCount === 0) {
      return { type: 'unit', itemType: 'scout', name: 'Scout', cost: 15 };
    }

    if (cityCount <= 2) {
      // Already has a scout — build the cheapest valid defender next.
      const civ = this.civilizations[civId];
      const defender = Object.entries(UNIT_PROPS)
        .filter(([unitType, props]) =>
          unitType !== 'scout' &&
          props.type === 'military' &&
          !props.naval &&
          (props.defense || 0) > 0 &&
          (!civ || canBuildUnit(civ, unitType))
        )
        .sort(([, a], [, b]) =>
          a.cost - b.cost || (b.defense || 0) - (a.defense || 0)
        )[0];
      const defenderType = defender?.[0] ?? 'warrior';
      const defenderProps = UNIT_PROPS[defenderType] ?? UNIT_PROPS.warrior;
      return {
        type: 'unit',
        itemType: defenderType,
        name: defenderProps.name,
        cost: defenderProps.cost,
      };
    }
    return { type: 'unit', itemType: 'warrior', name: 'Warrior', cost: 10 };
  }

  /**
   * Found a new city
   */
  foundCity(col: number, row: number, civilizationId: number, customName = null) {
    const civ = this.civilizations[civilizationId];
    if (!civ) return null;

    const cityId = this.nextCityId(civilizationId);
    const cityName = customName || this.getNextCityName(civilizationId);

    const city = {
      id: cityId,
      name: cityName,
      civilizationId: civilizationId,
      col: col,
      row: row,
      population: 1,
      production: 0,
      food: 0,
      gold: 0,
      science: 0,
      foodStored: 0,
      foodRequired: 20, // Food needed for next population
      shields: 0, // Production shields
      currentProduction: { type: 'unit', itemType: 'warrior', name: 'Warrior', cost: 10 }, // Start building a warrior
      productionQueue: [],
      autoProduction: true, // New cities default to Auto Production ON
      buildings: [],
      wonders: [],
      workingTiles: new Set<string>(), // Tiles being worked by citizens
      userAssignedTiles: new Set<string>(), // Player's manual citizen placements
      governor: 'balanced' as const, // Who works the tiles (independent of Auto)
      isCapital: this.cities.filter(c => c.civilizationId === civilizationId).length === 0,
      happiness: {
        happy: 0,
        content: 1,
        unhappy: 0
      },
      // Resource output per turn
      output: {
        food: 0,
        production: 0,
        trade: 0,
        science: 0,
        gold: 0
      }
    };

    this.markCityOwned(civilizationId);
    this.cities.push(city);

    // First city (or a civ that lost its capital) becomes the seat of
    // government with a free Palace. The Palace building marks the capital.
    const civCapital = this.civilizations[civilizationId]?.capital;
    const capitalStillExists = civCapital && this.cities.some(c => c.id === civCapital.id);
    if (city.isCapital || !capitalStillExists) {
      this.governmentManager?.designateCapital(civilizationId, city);
    }

    // Remove settler unit that founded the city
    const settlerIdx = this.units.findIndex(u => 
      u.col === col && u.row === row && u.civilizationId === civilizationId && u.type === 'settler'
    );
    if (settlerIdx !== -1) {
      this.units.splice(settlerIdx, 1);
    }

    console.log(`${civ.name} founded ${cityName} at (${col}, ${row})`);
    return city;
  }
  async createTechnologies() {
    this.technologies = [
      {
        id: 'pottery',
        name: 'Pottery',
        description: 'Allows granary construction',
        cost: 20,
        prerequisites: [],
        available: true,
        researched: false
      },
      {
        id: 'bronze_working',
        name: 'Bronze Working',
        description: 'Enables bronze weapons and tools',
        cost: 30,
        prerequisites: [],
        available: true,
        researched: false
      },
      {
        id: 'alphabet',
        name: 'Alphabet',
        description: 'Enables library construction',
        cost: 40,
        prerequisites: [],
        available: true,
        researched: false
      },
      {
        id: 'iron_working',
        name: 'Iron Working',
        description: 'Enables iron weapons',
        cost: 50,
        prerequisites: ['bronze_working'],
        available: false,
        researched: false
      }
    ];
  }

  /**
   * Convert screen coordinates to hex coordinates
   */
  screenToHex(screenX, screenY) {
    return this.squareGrid.getSquareAtPosition(screenX, screenY);
  }

  /**
   * Check if hex coordinates are valid
   */
  isValidHex(col: number, row: number) {
    return this.squareGrid.isValidSquare(col, row);
  }

  /**
   * Get tile at coordinates
   */
  getTileAt(col: number, row: number) {
    if (!this.squareGrid.isValidSquare(col, row)) return null;
    const index = row * this.map.width + col;
    return this.map.tiles[index] || null;
  }

  private getTerrainKey(tile: { type?: string; terrain?: string } | null | undefined): string {
    return String(tile?.type ?? tile?.terrain ?? '').trim().toLowerCase();
  }

  private isWaterTerrain(tile: { type?: string; terrain?: string } | null | undefined): boolean {
    const terrainKey = this.getTerrainKey(tile);
    return terrainKey === 'ocean' || terrainKey === 'sea' || terrainKey === 'lake';
  }

  /** True for the inland LAKE terrain (fresh water, never passable). */
  private isLakeTerrain(tile: { type?: string; terrain?: string } | null | undefined): boolean {
    return this.getTerrainKey(tile) === TERRAIN_TYPES.LAKE;
  }

  /**
   * True when one of the 8 neighbouring tiles is deep ocean. This is the
   * "water connection" Civ1 requires for naval construction, and the only way
   * a produced ship can leave (and re-enter) its home city.
   */
  tileHasOceanAccess(col: number, row: number): boolean {
    if (!this.squareGrid || !this.squareGrid.isValidSquare(col, row)) return false;
    for (let dc = -1; dc <= 1; dc++) {
      for (let dr = -1; dr <= 1; dr++) {
        if (dc === 0 && dr === 0) continue;
        const tile = this.getTileAt(col + dc, row + dr);
        if (tile && this.getTerrainKey(tile) === 'ocean') return true;
      }
    }
    return false;
  }

  /**
   * True when the tile itself is a river, or one of its 8 neighbours is. Rivers
   * are navigable for ships, so a river gives a city its "water connection"
   * even when the sea is far away.
   */
  tileHasRiverAccess(col: number, row: number): boolean {
    if (!this.squareGrid || !this.squareGrid.isValidSquare(col, row)) return false;
    const tile = this.getTileAt(col, row);
    if (tile && this.getTerrainKey(tile) === TERRAIN_TYPES.RIVER) return true;
    for (let dc = -1; dc <= 1; dc++) {
      for (let dr = -1; dr <= 1; dr++) {
        if (dc === 0 && dr === 0) continue;
        const neighbor = this.getTileAt(col + dc, row + dr);
        if (neighbor && this.getTerrainKey(neighbor) === TERRAIN_TYPES.RIVER) return true;
      }
    }
    return false;
  }

  /** Any water a ship can actually sail on (deep ocean or navigable river). */
  tileHasNavalAccess(col: number, row: number): boolean {
    return this.tileHasOceanAccess(col, row) || this.tileHasRiverAccess(col, row);
  }

  /**
   * Land tiles a naval unit may legitimately occupy: a navigable river, or a
   * city tile with a naval connection (ships are built inside those cities and
   * must be able to sail back home). A lake is NEVER entered (impassable).
   */
  private navalAllowedOnLandTile(col: number, row: number, terrainKey: string): boolean {
    if (terrainKey === TERRAIN_TYPES.RIVER) return true;
    const city = this.getCityAt(col, row);
    return !!city && this.tileHasNavalAccess(col, row);
  }

  /**
   * Whether a tile is passable for land units (used by AI pathfinding).
   * Ocean and other impassable terrain return false.
   */
  isTilePassable(col: number, row: number): boolean {
    if (!this.squareGrid || !this.squareGrid.isValidSquare(col, row)) return false;
    const tile = this.getTileAt(col, row);
    if (!tile) return false;
    const terrainKey = this.getTerrainKey(tile);
    if (this.isWaterTerrain(tile)) return false;
    // A 2+ wide river is impassable to land units (RiverRules).
    if (terrainKey === TERRAIN_TYPES.RIVER && this.isWideRiver(col, row)) return false;
    return TERRAIN_PROPS[terrainKey]?.passable !== false;
  }

  /** Passability callback for terrain-aware pathfinding (land units). */
  getPassabilityFilter(): (col: number, row: number) => boolean {
    return (col: number, row: number) => this.isTilePassable(col, row);
  }

  // ────────────────────────────────────────────────────────────────────
  // Landmass connectivity (used by the AI to detect unreachable targets)
  // ────────────────────────────────────────────────────────────────────

  private landmassIds: Int32Array | null = null;
  private landmassSizes: number[] = [];
  private landmassCacheKey: unknown = null;

  /**
   * Land components separated by OPEN SEA only.
   *
   * The plain landmass ids treat every water body as a barrier, because a land
   * unit really cannot walk across a lake or a wide river. But the NAVAL
   * question is a different one: "do I need a warship fleet?" — and a lake in
   * the middle of a continent, or a river cutting it in two, is answered with
   * NO. A map with a lake and a river on it has two or three "landmasses" by
   * the walking test, and the AI read that as an archipelago: it opened the
   * naval research branch, built a warship fleet for a lake, and paid upkeep
   * for hulls that had nothing to fight.
   *
   * So this flood fill splits the land ONLY by ocean that is connected to the
   * map border — real sea. A lake is a hole in the land, not a shore, and a
   * river is a stripe, not a shore. `getSeaLandmassCount()` and
   * `areSeaConnected()` are what the naval code asks.
   */
  private seaLandmassIds: Int32Array | null = null;
  private seaLandmassSizes: number[] = [];
  private seaLandmassCacheKey: unknown = null;
  /** 1 where the tile is ocean connected to the map border (real sea). */
  private trueSeaMask: Uint8Array | null = null;
  private trueSeaCacheKey: unknown = null;

  /**
   * Which water tiles are REAL sea: ocean that can be reached from the map
   * border. A lake enclosed by land is not sea — you cannot sail an ocean
   * fleet across a pond, and a pond does not make a naval power.
   */
  private computeTrueSeaMask(): Uint8Array {
    if (this.trueSeaMask && this.trueSeaCacheKey === this.map) return this.trueSeaMask;
    const width = this.map?.width ?? 0;
    const height = this.map?.height ?? 0;
    const mask = new Uint8Array(width * height);
    const queue: number[] = [];
    const push = (col: number, row: number): void => {
      if (col < 0 || col >= width || row < 0 || row >= height) return;
      const idx = row * width + col;
      if (mask[idx]) return;
      const tile = this.getTileAt(col, row);
      if (!tile) return;
      const key = this.getTerrainKey(tile);
      if (key !== 'ocean' && key !== 'sea') return;
      mask[idx] = 1;
      queue.push(idx);
    };
    // Seed from every border tile: the sea is what touches the map edge.
    for (let col = 0; col < width; col++) { push(col, 0); push(col, height - 1); }
    for (let row = 0; row < height; row++) { push(0, row); push(width - 1, row); }
    while (queue.length > 0) {
      const idx = queue.pop()!;
      const col = idx % width;
      const row = Math.floor(idx / width);
      for (let dc = -1; dc <= 1; dc++) {
        for (let dr = -1; dr <= 1; dr++) {
          if (dc === 0 && dr === 0) continue;
          push(col + dc, row + dr);
        }
      }
    }
    this.trueSeaMask = mask;
    this.trueSeaCacheKey = this.map;
    return mask;
  }

  /**
   * Connected-component ids of land, split ONLY by real sea (8-directional).
   * Lakes and rivers do not split a landmass here: they are obstacles for
   * walking, not shores for sailing.
   */
  private computeSeaLandmassIds(): Int32Array {
    if (this.seaLandmassIds && this.seaLandmassCacheKey === this.map) return this.seaLandmassIds;
    const width = this.map?.width ?? 0;
    const height = this.map?.height ?? 0;
    const sea = this.computeTrueSeaMask();
    const ids = new Int32Array(width * height).fill(-2);
    const sizes: number[] = [];
    let nextId = 0;
    const queue: number[] = [];

    // The ONLY barrier here is open sea. A lake is a hole in the land, not a
    // shore, and a river is a stripe — neither splits the world for a fleet.
    const seaPassable = (col: number, row: number): boolean => {
      const idx = row * width + col;
      if (sea[idx]) return false;
      const tile = this.getTileAt(col, row);
      if (!tile) return false;
      const key = this.getTerrainKey(tile);
      if (key === TERRAIN_TYPES.LAKE || key === TERRAIN_TYPES.RIVER) return true;
      return TERRAIN_PROPS[key]?.passable !== false;
    };

    for (let start = 0; start < ids.length; start++) {
      if (ids[start] !== -2) continue;
      const startCol = start % width;
      const startRow = Math.floor(start / width);
      if (!seaPassable(startCol, startRow)) continue;

      const groupId = nextId++;
      ids[start] = groupId;
      let size = 0;
      queue.length = 0;
      queue.push(start);
      while (queue.length > 0) {
        const idx = queue.shift()!;
        size++;
        const col = idx % width;
        const row = Math.floor(idx / width);
        for (let dc = -1; dc <= 1; dc++) {
          for (let dr = -1; dr <= 1; dr++) {
            if (dc === 0 && dr === 0) continue;
            const nc = col + dc;
            const nr = row + dr;
            if (nc < 0 || nc >= width || nr < 0 || nr >= height) continue;
            const nIdx = nr * width + nc;
            if (ids[nIdx] !== -2) continue;
            if (!seaPassable(nc, nr)) continue;
            ids[nIdx] = groupId;
            queue.push(nIdx);
          }
        }
      }
      sizes[groupId] = size;
    }

    this.seaLandmassIds = ids;
    this.seaLandmassSizes = sizes;
    this.seaLandmassCacheKey = this.map;
    return ids;
  }

  /**
   * How many landmasses the map has when only REAL SEA separates them.
   *
   * 1 on an ordinary land map — whatever rivers and lakes cut across it. More
   * than one means there is a shore to sail to, which is the only thing that
   * makes a warship fleet worth anything.
   */
  getSeaLandmassCount(): number {
    this.computeSeaLandmassIds();
    return this.seaLandmassSizes.length;
  }

  /** Sea-landmass id of a tile, or -1 for water/out of bounds. */
  getSeaLandmassId(col: number, row: number): number {
    if (!this.map || !this.squareGrid?.isValidSquare(col, row)) return -1;
    const ids = this.computeSeaLandmassIds();
    const id = ids[row * this.map.width + col];
    return id >= 0 ? id : -1;
  }

  /**
   * True when two tiles sit on the same landmass as far as SAILING goes: no
   * real sea between them. A lake or a river between them does not count —
   * they are the same shore.
   */
  areSeaConnected(colA: number, rowA: number, colB: number, rowB: number): boolean {
    const a = this.getSeaLandmassId(colA, rowA);
    const b = this.getSeaLandmassId(colB, rowB);
    return a >= 0 && a === b;
  }

  /**
   * The sea-landmass id of the MAINLAND — the biggest stretch of land the map
   * has. Everything else is an island as far as sailing goes. On a one-
   * continent map this is the continent; on an archipelago it is the largest
   * island, and the rest are colonisable.
   */
  getMainlandSeaLandmassId(): number {
    this.computeSeaLandmassIds();
    let best = -1;
    let bestSize = -1;
    for (let id = 0; id < this.seaLandmassSizes.length; id++) {
      const size = this.seaLandmassSizes[id] ?? 0;
      if (size > bestSize) {
        bestSize = size;
        best = id;
      }
    }
    return best;
  }

  /**
   * BOAT connectivity: land split only by water a ship cannot cross.
   *
   * A ship can sail the ocean and a navigable river, so neither of those
   * splits the world for a BOAT. A LAKE cannot be entered by any vessel (see
   * `navalAllowedOnLandTile`), so a lake splits the boat world as hard as it
   * splits the walking one: no hull in the game can carry a settler across a
   * pond. The empire split by a lake therefore needs no navy at all, while the
   * empire split by a wide river does — a trireme ferries the troops over.
   *
   * This is the middle of the three answers:
   *   - `areLandConnected`  — can a soldier walk there? (no water at all)
   *   - `areBoatConnected`  — can a hull get there? (lakes block)
   *   - `areSeaConnected`   — is there open sea worth a FLEET? (only the sea
   *                           blocks)
   */
  private boatLandmassIds: Int32Array | null = null;
  private boatLandmassCacheKey: unknown = null;

  private computeBoatLandmassIds(): Int32Array {
    if (this.boatLandmassIds && this.boatLandmassCacheKey === this.map) return this.boatLandmassIds;
    const width = this.map?.width ?? 0;
    const height = this.map?.height ?? 0;
    const ids = new Int32Array(width * height).fill(-2);
    const sizes: number[] = [];
    let nextId = 0;
    const queue: number[] = [];

    // A tile is passable for a boat when a vessel can stand on it: land, a
    // navigable river, or open sea. A LAKE is the one water a ship may not
    // enter, so it is the barrier.
    const boatPassable = (col: number, row: number): boolean => {
      const tile = this.getTileAt(col, row);
      if (!tile) return false;
      const key = this.getTerrainKey(tile);
      if (key === TERRAIN_TYPES.LAKE) return false;
      if (key === TERRAIN_TYPES.RIVER) return true;
      if (key === 'ocean' || key === 'sea') return true;
      return TERRAIN_PROPS[key]?.passable !== false;
    };

    for (let start = 0; start < ids.length; start++) {
      if (ids[start] !== -2) continue;
      const startCol = start % width;
      const startRow = Math.floor(start / width);
      if (!boatPassable(startCol, startRow)) continue;

      const groupId = nextId++;
      ids[start] = groupId;
      let size = 0;
      queue.length = 0;
      queue.push(start);
      while (queue.length > 0) {
        const idx = queue.shift()!;
        size++;
        const col = idx % width;
        const row = Math.floor(idx / width);
        for (let dc = -1; dc <= 1; dc++) {
          for (let dr = -1; dr <= 1; dr++) {
            if (dc === 0 && dr === 0) continue;
            const nc = col + dc;
            const nr = row + dr;
            if (nc < 0 || nc >= width || nr < 0 || nr >= height) continue;
            const nIdx = nr * width + nc;
            if (ids[nIdx] !== -2) continue;
            if (!boatPassable(nc, nr)) continue;
            ids[nIdx] = groupId;
            queue.push(nIdx);
          }
        }
      }
      sizes[groupId] = size;
    }

    this.boatLandmassIds = ids;
    this.boatLandmassCacheKey = this.map;
    return ids;
  }

  /** Boat-landmass id of a tile, or -1 when no boat can stand there. */
  getBoatLandmassId(col: number, row: number): number {
    if (!this.map || !this.squareGrid?.isValidSquare(col, row)) return -1;
    const ids = this.computeBoatLandmassIds();
    const id = ids[row * this.map.width + col];
    return id >= 0 ? id : -1;
  }

  /**
   * True when a hull can carry something from one tile to the other: no lake
   * in between. A river or the open sea in between is fine — ships sail both.
   */
  areBoatConnected(colA: number, rowA: number, colB: number, rowB: number): boolean {
    const a = this.getBoatLandmassId(colA, rowA);
    const b = this.getBoatLandmassId(colB, rowB);
    return a >= 0 && a === b;
  }

  /**
   * Connected-component ids of passable land (8-directional). Water, lakes and
   * impassable terrain get -2; distinct continents/islands get distinct ids.
   * A WIDE RIVER (a river tile with a river neighbour, i.e. 2+ tiles across)
   * also counts as a barrier: land units may not cross it (`canCrossRiver`),
   * so two banks of a wide river must be different landmasses. A unit already
   * standing ON a river can still leave it onto the bank.
   * Recomputed lazily whenever the map object changes.
   */
  private computeLandmassIds(): Int32Array {
    if (this.landmassIds && this.landmassCacheKey === this.map) return this.landmassIds;
    const width = this.map?.width ?? 0;
    const height = this.map?.height ?? 0;
    const ids = new Int32Array(width * height).fill(-2);
    const sizes: number[] = [];
    let nextId = 0;
    const queue: number[] = [];

    for (let start = 0; start < ids.length; start++) {
      if (ids[start] !== -2) continue;
      const startCol = start % width;
      const startRow = Math.floor(start / width);
      const startTile = this.getTileAt(startCol, startRow);
      if (!startTile) continue;
      const startKey = this.getTerrainKey(startTile);
      if (this.isWaterTerrain(startTile) || TERRAIN_PROPS[startKey]?.passable === false) continue;
      // A wide river tile is impassable to land units — it never belongs to a
      // land component (RiverRules).
      if (startKey === TERRAIN_TYPES.RIVER && this.isWideRiver(startCol, startRow)) continue;

      const groupId = nextId++;
      ids[start] = groupId;
      let size = 0;
      queue.length = 0;
      queue.push(start);
      while (queue.length > 0) {
        const idx = queue.shift()!;
        size++;
        const col = idx % width;
        const row = Math.floor(idx / width);
        for (let dc = -1; dc <= 1; dc++) {
          for (let dr = -1; dr <= 1; dr++) {
            if (dc === 0 && dr === 0) continue;
            const nc = col + dc;
            const nr = row + dr;
            if (nc < 0 || nc >= width || nr < 0 || nr >= height) continue;
            const nIdx = nr * width + nc;
            if (ids[nIdx] !== -2) continue;
            const tile = this.getTileAt(nc, nr);
            if (!tile) continue;
            const key = this.getTerrainKey(tile);
            if (this.isWaterTerrain(tile) || TERRAIN_PROPS[key]?.passable === false) continue;
            // A wide river tile cannot be entered from ANY direction, so it
            // splits landmasses. A 1-wide river is fordable and connects the
            // banks (RiverRules).
            if (key === TERRAIN_TYPES.RIVER && this.isWideRiver(nc, nr)) continue;
            ids[nIdx] = groupId;
            queue.push(nIdx);
          }
        }
      }
      sizes[groupId] = size;
    }

    this.landmassIds = ids;
    this.landmassSizes = sizes;
    this.landmassCacheKey = this.map;
    return ids;
  }

  /**
   * Small, city-free islands the civ has seen and could colonize: each entry
   * carries a landing tile (to unload a settler onto) and an adjacent ocean
   * tile (for the ferry to wait on), sorted nearest-first to the civ's cities.
   */
  /**
   * Landmasses another civ has a live colony mission pointed at.
   *
   * A colony mission is a claim: a settler is walking to the coast and a hull
   * is being sent for it. Two civs may not both hold that claim, or their
   * settlers land on the same beach and their ferries crowd one anchorage.
   */
  private landmassesClaimedByRivals(civId: number): Set<number> {
    const claimed = new Set<number>();
    for (const civ of this.civilizations ?? []) {
      if (civ.id === civId) continue;
      const turnData = this.getPlayerStorage(civ.id)?.turnData as
        | { colonyMissions?: Array<{ targetLandmassId?: number }>; colonyMission?: { targetLandmassId?: number } }
        | undefined;
      // Parallel missions (plus the legacy single slot): every island a rival
      // is ferrying toward is off-limits, or all ferries converge on one rock.
      for (const m of turnData?.colonyMissions ?? []) {
        if (typeof m?.targetLandmassId === 'number') claimed.add(m.targetLandmassId);
      }
      const legacy = turnData?.colonyMission;
      if (typeof legacy?.targetLandmassId === 'number') claimed.add(legacy.targetLandmassId);
    }
    return claimed;
  }

  getColonizableIslands(
    civId: number,
    maxTiles: number = SMALL_ISLAND_MAX_TILES,
  ): Array<{
    landmassId: number;
    size: number;
    landTile: { col: number; row: number };
    waterTile: { col: number; row: number };
    distance: number;
  }> {
    if (!this.map || !this.squareGrid) return [];
    const ids = this.computeLandmassIds();
    const { width, height } = this.map;
    const ownCities = this.cities.filter((c: City) => c.civilizationId === civId);
const occupiedLandmasses = new Set(
      this.cities.map((c) => this.getLandmassId(c.col, c.row)).filter((id) => id >= 0),
    );
    // An island another civ is already ferrying a settler to is not available.
    // Without this every civ took the same first island — the list is sorted by
    // distance to the civ's OWN city, so on a crowded archipelago three civs
    // claim one rock and all their ferries converge on the same few water tiles
    // around it, block each other there, and go nowhere.
    for (const claimedId of this.landmassesClaimedByRivals(civId)) {
      occupiedLandmasses.add(claimedId);
    }

    const best = new Map<number, {
      landmassId: number;
      size: number;
      landTile: { col: number; row: number };
      waterTile: { col: number; row: number };
      distance: number;
    }>();

    // The MAINLAND: the biggest landmass as far as sailing goes. A patch of
    // land across a wide river is a small "landmass" by the walking test, and
    // the island list used to offer it to the settler planner as an island to
    // colonise — so the AI researched Sailing, built a hull and ferried a
    // settler to the other bank of a river it could have walked around. Only
    // land across REAL SEA is an island.
    const mainlandSeaId = this.getMainlandSeaLandmassId();

    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const id = ids[row * width + col];
        if (id < 0) continue;
        const size = this.landmassSizes[id] ?? 0;
        if (size > maxTiles) continue;
        if (occupiedLandmasses.has(id)) continue;
        if (!this.isExploredByPlayer(civId, col, row)) continue;
        // Real sea only: a candidate that belongs to the mainland's shore is
        // not an island, whatever the walking test says.
        if (this.getSeaLandmassId(col, row) === mainlandSeaId) continue;
        const waterTile = this.findAdjacentOcean(col, row);
        if (!waterTile) continue;
        // Nearest own city, as a plain loop: `Math.min(...cities.map(...))`
        // allocated an array for every land tile of the map on every scan.
        let distance = 0;
        if (ownCities.length > 0) {
          distance = Infinity;
          for (const c of ownCities) {
            const d = this.squareGrid!.squareDistance(c.col, c.row, col, row);
            if (d < distance) distance = d;
          }
        }
        const existing = best.get(id);
        if (!existing || distance < existing.distance) {
          best.set(id, {
            landmassId: id,
            size,
            landTile: { col, row },
            waterTile,
            distance,
          });
        }
      }
    }
    return [...best.values()].sort((a, b) => a.distance - b.distance);
  }

  /** First adjacent deep-ocean tile (a ferry can wait there). */
  findAdjacentOcean(col: number, row: number): { col: number; row: number } | null {
    for (let dc = -1; dc <= 1; dc++) {
      for (let dr = -1; dr <= 1; dr++) {
        if (dc === 0 && dr === 0) continue;
        const tile = this.getTileAt(col + dc, row + dr);
        if (tile && this.getTerrainKey(tile) === 'ocean') {
          return { col: col + dc, row: row + dr };
        }
      }
    }
    return null;
  }

  /** Number of passable land tiles on the landmass at (col,row) (0 if none). */
  getLandmassSize(col: number, row: number): number {
    const id = this.getLandmassId(col, row);
    return id >= 0 ? (this.landmassSizes[id] ?? 0) : 0;
  }

  /**
   * The island/continent situation of a civilization: the landmass its cities
   * sit on, its size, and how many own/enemy cities are there. Returns null
   * when the civ has no city or its cities span several landmasses.
   */
  getIslandSituation(civId: number): {
    landmassId: number;
    size: number;
    ownCities: number;
    enemyCities: number;
    isSmall: boolean;
    isVerySmall: boolean;
    isAlone: boolean;
  } | null {
    const ownCities = this.cities.filter((c: City) => c.civilizationId === civId);
    if (ownCities.length === 0) return null;
    const landmassId = this.getLandmassId(ownCities[0].col, ownCities[0].row);
    if (landmassId < 0) return null;
    // Only report a single-island civ; a civ spread over several landmasses is
    // not "trapped on a small island".
    if (!ownCities.every((c: City) => this.getLandmassId(c.col, c.row) === landmassId)) return null;

    const size = this.getLandmassSize(ownCities[0].col, ownCities[0].row);
    const enemyCities = this.cities.filter(
      (c: City) => c.civilizationId !== civId && this.getLandmassId(c.col, c.row) === landmassId,
    ).length;
    return {
      landmassId,
      size,
      ownCities: ownCities.length,
      enemyCities,
      isSmall: size <= SMALL_ISLAND_MAX_TILES,
      isVerySmall: size <= VERY_SMALL_ISLAND_MAX_TILES,
      isAlone: enemyCities === 0,
    };
  }

  /** Size (in tiles) of the biggest landmass on the map. */
  getLargestLandmassSize(): number {
    this.computeLandmassIds();
    return this.landmassSizes.reduce((max, size) => (size > max ? size : max), 0);
  }

  /**
   * True when (col,row) sits on something smaller than the biggest landmass,
   * i.e. the tile is on an island rather than the main continent.
   */
  isOnIsland(col: number, row: number): boolean {
    const own = this.getLandmassSize(col, row);
    if (own <= 0) return false;
    return own < this.getLargestLandmassSize();
  }

  /**
   * How many separate landmasses the map has (1 = one continent, 0 = open
   * water). The AI uses it to tell a naval world from a land one: with more
   * than one landmass, a civ that cannot walk to the others needs a fleet.
   */
  getLandmassCount(): number {
    this.computeLandmassIds();
    return this.landmassSizes.length;
  }

  /** Landmass component id at a tile, or -1 for water/impassable/out of bounds. */
  getLandmassId(col: number, row: number): number {
    if (!this.map || !this.squareGrid?.isValidSquare(col, row)) return -1;
    const ids = this.computeLandmassIds();
    const id = ids[row * this.map.width + col];
    return id >= 0 ? id : -1;
  }

  /** True when two tiles belong to the same passable landmass. */
  areLandConnected(colA: number, rowA: number, colB: number, rowB: number): boolean {
    const a = this.getLandmassId(colA, rowA);
    const b = this.getLandmassId(colB, rowB);
    return a >= 0 && a === b;
  }

  /** Whether the civ owns at least one city with an adjacent ocean tile. */
  civHasCoastalCity(civId: number): boolean {
    return this.cities.some((c: City) => c.civilizationId === civId && this.tileHasOceanAccess(c.col, c.row));
  }

  /** Whether the civ owns a city with any naval connection (ocean or river). */
  civHasNavalCity(civId: number): boolean {
    return this.cities.some((c: City) => c.civilizationId === civId && this.tileHasNavalAccess(c.col, c.row));
  }

  /**
   * Whether the civ can build any naval unit right now: it must own a city
   * with a water connection (ocean or a navigable river — a boat can sail the
   * river to reach the target) and have the technology for at least one ship.
   */
  civCanBuildShips(civId: number): boolean {
    const civ = this.civilizations?.[civId];
    if (!civ) return false;
    if (!this.civHasNavalCity(civId)) return false;
    const candidates = ['sail', 'trireme', 'caravel', 'frigate', 'ironclad', 'destroyer', 'cruiser', 'battleship', 'ferry'];
    return candidates.some((type) => !!UNIT_PROPS[type] && canBuildUnit(civ, type));
  }

  /**
   * True when a navy is needed: either the civ knows of enemies NONE of which
   * a hull can reach, or its own cities are split by water a hull CAN cross.
   *
   * Two different questions live here, and they used to be answered with one
   * number:
   *
   *  - "do I need a BOAT?" — a wide river cuts the empire in two and a
   *    trireme ferries the troops over; a LAKE cuts it in two and nothing in
   *    the game can cross a lake, so no boat is any use there. The lake
   *    answer is NO, and the old test (any water splits → needs a navy) made
   *    the AI hunt for hulls on a map with a pond in it.
   *  - "do I need a FLEET?" — that is the SEA question, and it is asked
   *    separately by the naval doctrine (`getSeaLandmassCount`).
   */
  civNeedsNavy(civId: number): boolean {
    const storage = this.getPlayerStorage(civId);
    if (!storage) return false;
    const ownCities = this.cities.filter((c: City) => c.civilizationId === civId);
    if (ownCities.length === 0) return false;

    // The empire itself is split — and a HULL can bridge the gap. A wide
    // river qualifies (a trireme sails it); a lake does not (no ship may enter
    // a lake), so a lake-split empire needs no navy at all.
    for (let i = 0; i < ownCities.length; i++) {
      for (let j = i + 1; j < ownCities.length; j++) {
        if (this.areLandConnected(ownCities[i].col, ownCities[i].row, ownCities[j].col, ownCities[j].row)) {
          continue;
        }
        if (this.areBoatConnected(ownCities[i].col, ownCities[i].row, ownCities[j].col, ownCities[j].row)) {
          return true;
        }
      }
    }

    let hasKnownEnemy = false;
    let reachableByLand = false;
    let reachableByHull = false;
    for (const locations of storage.enemyLocations.values()) {
      for (const loc of locations) {
        hasKnownEnemy = true;
        if (ownCities.some((c: City) => this.areLandConnected(c.col, c.row, loc.col, loc.row))) {
          reachableByLand = true;
          break;
        }
        // A hull can reach them (across the sea, across a river) — that is
        // what makes a navy worth building. An enemy shut off by a LAKE is
        // out of reach for every unit in the game, fleet included, so a fleet
        // would not help.
        if (ownCities.some((c: City) => this.areBoatConnected(c.col, c.row, loc.col, loc.row))) {
          reachableByHull = true;
        }
      }
      if (reachableByLand) break;
    }
    if (hasKnownEnemy && !reachableByLand && reachableByHull) return true;

    // A world split by REAL SEA needs a fleet even before an enemy is known.
    // Waiting for contact deadlocks the whole game: a land scout cannot cross
    // the sea, so on an archipelago nobody ever meets anybody, so `hasKnownEnemy`
    // stays false, so no navy is ever built, so nobody ever meets anybody. A
    // 120-round naval game ended with 0 ships and 4 isolated civs.
    //
    // The sea-landmass count is the one that says "archipelago": a map with a
    // lake or a wide river on it is still one shore, and a civ there needs
    // ferries, not a fleet.
    if (this.getSeaLandmassCount() > 1 && this.civHasNavalCity(civId)) {
      return true;
    }

    return false;
  }

  /** Whether a tile is reachable by land from any of the civ's cities. */
  isTileReachableByLandFromCiv(civId: number, col: number, row: number): boolean {
    const ownCities = this.cities.filter((c: City) => c.civilizationId === civId);
    if (ownCities.length === 0) return true;
    return ownCities.some((c: City) => this.areLandConnected(c.col, c.row, col, row));
  }

  /**
   * Get unit at coordinates
   */
  getUnitAt(col: number, row: number) {
    // Defeated units linger in `this.units` until their delayed removal fires
    // (~1.2 s) so the death animation can play. They must NOT be returned as
    // living occupants: the victorious attacker has already moved onto the
    // tile, and a defeated unit would otherwise mask it as a valid target /
    // blocker ("ghost" targeting).
    return this.units.find(
      unit => unit.col === col && unit.row === row && !unit.isDefeated && !unit.embarkedOn,
    ) || null;
  }

  /**
   * Get every living unit stacked on a tile, in engine (creation) order.
   * `getUnitAt` returns only the first one; this is used to cycle the
   * selection through a stack when the player clicks the same tile repeatedly.
   */
  getUnitsAt(col: number, row: number) {
    return this.units.filter(
      unit => unit.col === col && unit.row === row && !unit.isDefeated && !unit.embarkedOn,
    );
  }

  // ────────────────────────────────────────────────────────────────────
  // Ferry transport (a Ferry carries a landing force across water)
  // ────────────────────────────────────────────────────────────────────

  /** How many land units this hull can carry at once. */
  transportCapacityOf(ferry: Unit): number {
    return Math.max(0, UNIT_PROPS[ferry.type]?.transportCapacity ?? 0);
  }

  /**
   * How many aircraft this hull can stow at once.
   *
   * A carrier's air wing is the other half of its job: a hull that carries
   * nothing but its own guns is a floating fortress, not a projection of power.
   */
  aircraftCapacityOf(carrier: Unit): number {
    return Math.max(0, UNIT_PROPS[carrier.type]?.aircraftCapacity ?? 0);
  }

  /**
   * How many passengers this hull's hold can take at once.
   *
   * The HULL defines the hold, not the passenger. A carrier's hold is aircraft
   * and only aircraft; every other hull's hold is whatever `transportCapacity`
   * says. Routing by passenger type instead would measure a submarine's hold as
   * "airframes", which is 0 — and strand every warhead on the dock, because a
   * Nuclear is `type: 'air'` in the unit table yet travels by submarine.
   */
  private holdCapacityFor(hull: Unit): number {
    return this.aircraftCapacityOf(hull) > 0
      ? this.aircraftCapacityOf(hull)
      : this.transportCapacityOf(hull);
  }

  /**
   * The land units aboard `ferry`, oldest boarding first.
   *
   * Folds in the pre-multi-cargo `cargoUnitId` so a save written when a Ferry
   * held exactly one unit still reads its cargo.
   */
  getFerryCargo(ferry: Unit): string[] {
    const ids = Array.isArray(ferry.cargoUnitIds) ? ferry.cargoUnitIds.filter(Boolean) : [];
    const legacy = ferry.cargoUnitId;
    if (legacy && !ids.includes(legacy)) ids.push(legacy);
    return ids;
  }

  /** Whether `unitId` is aboard `ferry`. */
  isAboard(ferry: Unit, unitId: string): boolean {
    return this.getFerryCargo(ferry).includes(unitId);
  }

  /**
   * Whether `unitId` may board `ferryId`: the hull is naval and has room, the
   * passenger is a land unit standing on a tile adjacent to (or sharing) the
   * hull's water tile, and it is not already aboard.
   *
   * Civ1 launch-platform exclusivity: a Nuclear warhead boards ONLY a
   * Submarine, and a Submarine boards ONLY a Nuclear warhead (one slot). A
   * sub that could lift an army would break both the invasion economy and
   * the endgame — the bomb travels by stealth, the army by ferry.
   *
   * Hold exclusivity, the same rule one level up: a Carrier lifts AIRCRAFT and
   * nothing else, a Ferry/Transport lifts TROOPS and nothing else. Without the
   * gate a carrier's hold is measured against troops (so it loads an army) and a
   * transport's against airframes (so it loads a bomber).
   */
  canLoadFerry(ferryId: string, unitId: string): boolean {
    const ferry = this.units.find((u) => u.id === ferryId);
    const unit = this.units.find((u) => u.id === unitId);
    if (!ferry || !unit || ferry.id === unit.id) return false;
    if (ferry.isDefeated || unit.isDefeated) return false;
    if (this.getFerryCargo(ferry).length >= this.holdCapacityFor(ferry)) return false;
    if (unit.embarkedOn) return false;
    if (UNIT_PROPS[ferry.type]?.naval !== true) return false;
    if (UNIT_PROPS[unit.type]?.naval === true) return false; // ships can't board
    const passengerIsNuke = unit.type === UNIT_TYPES.NUCLEAR;
    const hullIsSub = ferry.type === UNIT_TYPES.SUBMARINE;
    // Nuke-on-sub is its own pairing and is decided first: a warhead is
    // `type: 'air'` in the unit table (it flies to its target), but it TRAVELS
    // by stealth, not by carrier. Routing it through the aircraft gate below
    // would strand every warhead on the dock.
    if (passengerIsNuke !== hullIsSub) return false;
    if (!passengerIsNuke) {
      const passengerIsAir = UNIT_PROPS[unit.type]?.type === 'air';
      const hullIsCarrier = this.aircraftCapacityOf(ferry) > 0;
      if (passengerIsAir !== hullIsCarrier) return false;
    }
    if (this.getTerrainKey(this.getTileAt(ferry.col, ferry.row)) !== 'ocean') return false;
    return this.squareGrid.chebyshevDistance(ferry.col, ferry.row, unit.col, unit.row) <= 1;
  }

  /** Board a land unit onto an adjacent/co-located hull that still has room. */
  loadFerry(ferryId: string, unitId: string): boolean {
    if (!this.canLoadFerry(ferryId, unitId)) return false;
    const ferry = this.units.find((u) => u.id === ferryId)!;
    const unit = this.units.find((u) => u.id === unitId)!;
    ferry.cargoUnitIds = this.getFerryCargo(ferry);
    ferry.cargoUnitIds.push(unit.id);
    ferry.cargoUnitId = null; // drop the legacy pointer once the list owns it
    unit.embarkedOn = ferry.id;
    unit.col = ferry.col;
    unit.row = ferry.row;
    unit.movesRemaining = 0;
    unit.hasMovedThisTurn = true;
    if (this.onStateChange) this.onStateChange('UNIT_MOVED', { unit, targetCol: ferry.col, targetRow: ferry.row });
    return true;
  }

  /**
   * Whether the hull's cargo may be put ashore at a land tile. `unitId` picks
   * one specific passenger; omit it to pick the first one still aboard. Our own
   * units already standing there do not block the landing — an amphibious force
   * has to be able to pile onto one beach tile — only enemies and cities do.
   */
  canUnloadFerry(ferryId: string, col: number, row: number, unitId?: string): boolean {
    const ferry = this.units.find((u) => u.id === ferryId);
    if (!ferry) return false;
    const cargoIds = this.getFerryCargo(ferry);
    if (cargoIds.length === 0) return false;
    const id = unitId && cargoIds.includes(unitId) ? unitId : cargoIds[0];
    const unit = this.units.find((u) => u.id === id);
    if (!unit || unit.isDefeated) return false;
    const tile = this.getTileAt(col, row);
    if (!tile) return false;
    if (this.isWaterTerrain(tile) || this.isLakeTerrain(tile)) return false;
    if (TERRAIN_PROPS[this.getTerrainKey(tile)]?.passable === false) return false;
    if (this.squareGrid.chebyshevDistance(ferry.col, ferry.row, col, row) > 1) return false;
    // Unloading straight into a city is only safe on our own side: a landing
    // force that steps onto an ENEMY city tile is inside its walls, where it
    // cannot be ordered to attack the garrison that holds it. A friendly city
    // is the normal place a returning transport puts its cargo down.
    const city = this.getCityAt(col, row);
    const friendly = (civId: number) =>
      civId === unit.civilizationId || this.teamManager.isTeammate(unit.civilizationId, civId);
    if (city && !friendly(city.civilizationId)) return false;
    const occupant = this.getUnitAt(col, row);
    return !occupant || friendly(occupant.civilizationId);
  }

  /** Put one passenger (or the first) ashore on an adjacent free land tile. */
  unloadFerry(ferryId: string, col: number, row: number, unitId?: string): boolean {
    if (!this.canUnloadFerry(ferryId, col, row, unitId)) return false;
    const ferry = this.units.find((u) => u.id === ferryId)!;
    const cargoIds = this.getFerryCargo(ferry);
    const id = unitId && cargoIds.includes(unitId) ? unitId : cargoIds[0];
    const unit = this.units.find((u) => u.id === id)!;
    unit.col = col;
    unit.row = row;
    unit.embarkedOn = null;
    unit.movesRemaining = 0;
    unit.hasMovedThisTurn = true;
    ferry.cargoUnitIds = cargoIds.filter((existing) => existing !== id);
    ferry.cargoUnitId = null;
    if (this.onStateChange) this.onStateChange('UNIT_MOVED', { unit, targetCol: col, targetRow: row });
    return true;
  }

  /**
   * When a transport is destroyed its whole cargo goes down with it (Civ1) — an
   * orphaned embarked unit would be invisible and unable to act.
   */
  private destroyCargoOf(ferry: Unit): void {
    for (const cargoId of this.getFerryCargo(ferry)) {
      const cargo = this.units.find((u) => u.id === cargoId);
      if (!cargo || cargo.isDefeated) continue;
      cargo.isDefeated = true;
      cargo.defeatTimestamp = this.tickClockEnabled ? this.currentTick : Date.now();
      this.onStateChange?.('UNIT_DEFEATED', { unit: cargo });
      this.scheduleCorpseRemoval(() => {
        this.units = this.units.filter((u) => u.id !== cargo.id);
        this.onStateChange?.('UNIT_REMOVED', { unit: cargo });
      });
    }
    ferry.cargoUnitIds = [];
    ferry.cargoUnitId = null;
  }

  // ────────────────────────────────────────────────────────────────────
  // Fisher Boat — automatic fishing route (replaces the old Harbor
  // "food from worked ocean tiles" bonus)
  // ────────────────────────────────────────────────────────────────────

  /** Whether a tile holds the Fish resource (ocean or river). */
  isFishTile(tile: { resource?: string | null } | null | undefined): boolean {
    return String(tile?.resource ?? '').toLowerCase() === 'fish';
  }

  /**
   * The Fisher Boat's home city: its `homeCityId` while it still belongs to
   * the same civ, else the nearest own city (a captured home city must not
   * strand the boat). Null when the civ has no city at all.
   */
  private getFishingHomeCity(unit: Unit): City | null {
    if (unit.homeCityId) {
      const home = this.cities.find(
        (c) => c.id === unit.homeCityId && c.civilizationId === unit.civilizationId,
      );
      if (home) return home;
    }
    let best: City | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const city of this.cities) {
      if (city.civilizationId !== unit.civilizationId) continue;
      const distance = this.squareGrid.chebyshevDistance(unit.col, unit.row, city.col, city.row);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = city;
      }
    }
    return best;
  }

  /** Register the GoTo path that drives a boat to `target` (idempotent). */
  private setFishingPath(unit: Unit, target: { col: number; row: number }): void {
    if (!this.goToManager?.calculatePath) return;
    const existing = this.goToManager.getUnitPath?.(unit.id);
    if (existing && existing.length > 0) {
      const last = existing[existing.length - 1];
      if (last.col === target.col && last.row === target.row) return;
    }
    const result = this.goToManager.calculatePath(
      unit,
      target.col,
      target.row,
      (col, row) => this.getTileAt(col, row),
      this.squareGrid?.width ?? 0,
      this.squareGrid?.height ?? 0,
    );
    if (result.success && result.path.length > 0) {
      this.goToManager.setUnitPath(unit.id, result.path);
    }
  }

  /**
   * Refresh the yields of every city working the given tile — a Fish tile's
   * food depends on whether a Fisher Boat has its net on it, so deploying or
   * clearing a net changes the working city's yields immediately.
   */
  private refreshCitiesWorkingTile(col: number, row: number): void {
    const key = `${col},${row}`;
    for (const city of this.cities) {
      const works = city.workingTiles as unknown;
      const isWorking = works instanceof Set
        ? works.has(key)
        : Array.isArray(works)
          ? works.includes(key)
          : false;
      if (isWorking) {
        this.economicManager?.refreshYieldsFromWorkingTiles?.(city);
      }
    }
  }

  /**
   * Every tile currently worked by a city, keyed `col,row`. A Fisher Boat may
   * not net one: the ground already feeds the city, and the net is meant for
   * grounds no city draws from.
   */
  getWorkedTileKeys(): Set<string> {
    const keys = new Set<string>();
    for (const city of this.cities ?? []) {
      for (const key of city.workingTiles ?? []) keys.add(key);
    }
    return keys;
  }

  /**
   * Every fish ground assigned to an active Fisher Boat (any route stage),
   * keyed `col,row`. Two boats may not fish the same tile.
   */
  getFishingGroundKeys(): Set<string> {
    const keys = new Set<string>();
    for (const u of this.units ?? []) {
      const route = u?.fishingRoute;
      if (!route || u.isDefeated) continue;
      keys.add(`${route.fishingTile.col},${route.fishingTile.row}`);
    }
    return keys;
  }

  /**
   * Whether the boat may deploy its net here (on a fish tile, with moves).
   *
   * Two grounds are off-limits:
   *  - a tile a city works — it already feeds the city, the net belongs on a
   *    free ground;
   *  - a tile another Fisher Boat is already using (the boat is assigned for
   *    the whole route, so an inbound boat still owns its net tile).
   */
  canDeployFishingNet(unitId: string): boolean {
    const unit = this.units.find((u) => u.id === unitId);
    if (!unit || unit.isDefeated) return false;
    if (unit.type !== 'fisher_boat') return false;
    if (unit.fishingRoute) return false;
    if ((unit.movesRemaining ?? 0) <= 0) return false;
    if (!this.isFishTile(this.getTileAt(unit.col, unit.row))) return false;
    if (this.getFishingHomeCity(unit) === null) return false;
    if (this.getWorkedTileKeys().has(`${unit.col},${unit.row}`)) return false;
    if (this.getFishingGroundKeys().has(`${unit.col},${unit.row}`)) return false;
    return true;
  }

  /**
   * Deploy the fishing net on the tile the boat is standing on, starting the
   * repeating outbound → fishing → inbound route. Consumes the boat's moves.
   */
  deployFishingNet(unitId: string): boolean {
    if (!this.canDeployFishingNet(unitId)) return false;
    const unit = this.units.find((u) => u.id === unitId)!;
    const home = this.getFishingHomeCity(unit)!;
    unit.fishingRoute = {
      homeCityId: home.id,
      fishingTile: { col: unit.col, row: unit.row },
      stage: 'fishing',
    };
    unit.fishStored = unit.fishStored ?? 0;
    unit.movesRemaining = 0;
    this.updateUnitTurnsDoneFlag(unit);
    // The ground now pays full fish yields to any city working it.
    this.refreshCitiesWorkingTile(unit.col, unit.row);
    this.onStateChange?.('FISHING_NET_DEPLOYED', {
      unit,
      tile: this.getTileAt(unit.col, unit.row),
      city: home,
    });
    return true;
  }

  /**
   * "Remove Fishing Net" in the UI is a RECALL, not a cancel: the boat
   * immediately sails home to unload its hold and then automatically returns
   * to the same net tile. The route lives until the boat is disbanded.
   */
  recallFishingBoat(unitId: string): boolean {
    const unit = this.units.find((u) => u.id === unitId);
    if (!unit?.fishingRoute || unit.isDefeated) return false;
    const home = this.getFishingHomeCity(unit);
    if (!home) {
      this.clearFishingRoute(unitId);
      return false;
    }
    unit.fishingRoute.homeCityId = home.id;
    unit.fishingRoute.stage = 'inbound';
    this.setFishingPath(unit, { col: home.col, row: home.row });
    this.onStateChange?.('FISHING_RECALLED', { unit, city: home });
    return true;
  }

  /** Drop a boat's fishing route and any carry (home city lost, disband…). */
  clearFishingRoute(unitId: string): void {
    const unit = this.units.find((u) => u.id === unitId);
    if (!unit) return;
    const had = !!unit.fishingRoute;
    unit.fishingRoute = null;
    if (had) {
      this.goToManager?.clearUnitPath?.(unit.id);
      // Without a boat the ground is worth less to the cities working it.
      this.refreshCitiesWorkingTile(unit.col, unit.row);
    }
    unit.fishStored = 0;
  }

  /**
   * Advance a Fisher Boat's automatic route by one turn. Called at the start
   * of the owner's turn (after moves were restored) so the state machine can
   * register the GoTo path the movement phase walks this turn.
   */
  advanceFishing(unitId: string): void {
    const unit = this.units.find((u) => u.id === unitId);
    const route = unit?.fishingRoute;
    if (!unit || !route || unit.isDefeated) return;

    const home = this.getFishingHomeCity(unit);
    if (!home) {
      this.clearFishingRoute(unit.id);
      return;
    }
    route.homeCityId = home.id;

    const atHome = unit.col === home.col && unit.row === home.row;
    const atNet = unit.col === route.fishingTile.col && unit.row === route.fishingTile.row;

    if (route.stage === 'outbound') {
      if (atNet) {
        route.stage = 'fishing';
      } else {
        this.setFishingPath(unit, route.fishingTile);
        return;
      }
    }

    if (route.stage === 'fishing') {
      if (!atNet) {
        // A manual detour took the boat off the net: sail back.
        route.stage = 'outbound';
        this.setFishingPath(unit, route.fishingTile);
        return;
      }
      const before = unit.fishStored ?? 0;
      unit.fishStored = Math.min(FISHER_BOAT_STORAGE, before + 1);
      if (unit.fishStored > before) {
        this.onStateChange?.('FISH_CAUGHT', {
          unit,
          stored: unit.fishStored,
          capacity: FISHER_BOAT_STORAGE,
        });
      }
      if (unit.fishStored >= FISHER_BOAT_STORAGE) {
        route.stage = 'inbound';
      } else {
        // Fishing occupies the boat for the turn.
        unit.movesRemaining = 0;
        this.updateUnitTurnsDoneFlag(unit);
        return;
      }
    }

    if (route.stage === 'inbound') {
      if (atHome) {
        this.deliverFishingCatch(unit, home);
        route.stage = 'outbound';
        this.setFishingPath(unit, route.fishingTile);
      } else {
        this.setFishingPath(unit, { col: home.col, row: home.row });
      }
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // Trade Ship — automatic run between two harbour cities (see
  // establishTradeShipRoute / canEstablishTradeShipRoute)
  // ────────────────────────────────────────────────────────────────────

  /** The Trade Ship's home harbour: its `homeCityId` while it still belongs to
   * the same civ, else the nearest own harbour city (a captured home city must
   * not strand the ship). Null when the civ has no city at all. */
  getTradeShipHomeCity(unit: Unit): City | null {
    if (unit.homeCityId) {
      const byId = this.cities.find(
        (c: City) => c.id === unit.homeCityId && c.civilizationId === unit.civilizationId,
      );
      if (byId) return byId;
    }
    let best: City | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const c of this.cities) {
      if (c.civilizationId !== unit.civilizationId) continue;
      if (!this.isHarborCity(c)) continue;
      const d = this.squareGrid?.chebyshevDistance
        ? this.squareGrid.chebyshevDistance(c.col, c.row, unit.col, unit.row)
        : (Math.abs(c.col - unit.col) + Math.abs(c.row - unit.row));
      if (d < bestDistance) { bestDistance = d; best = c; }
    }
    return best;
  }

  private isHarborCity(city: City): boolean {
    return Array.isArray(city.buildings) && city.buildings.includes('harbor');
  }

  private setTradeShipPath(unit: Unit, target: { col: number; row: number }): void {
    if (!this.goToManager?.calculatePath) return;
    const existing = this.goToManager.getUnitPath?.(unit.id);
    if (existing && existing.length > 0) {
      const last = existing[existing.length - 1];
      if (last.col === target.col && last.row === target.row) return;
    }
    const result = this.goToManager.calculatePath(
      unit,
      target.col,
      target.row,
      (col, row) => this.getTileAt(col, row),
      this.squareGrid?.width ?? 0,
      this.squareGrid?.height ?? 0,
    );
    if (result.success && result.path.length > 0) {
      this.goToManager.setUnitPath(unit.id, result.path);
    }
  }

  canEstablishTradeShipRoute(unitId: string): boolean {
    const unit = this.units.find((u: Unit) => u.id === unitId);
    if (!unit || unit.type !== 'trade_ship') return false;
    const dest = this.getCityAt(unit.col, unit.row);
    if (!dest) return false;
    if (!this.isHarborCity(dest)) return false;
    const home = this.getTradeShipHomeCity(unit);
    if (!home) return false;
    if (!this.isHarborCity(home)) return false;
    return home.id !== dest.id;
  }

  establishTradeShipRoute(unitId: string): { success: boolean; gold?: number; reason?: string } {
    const unit = this.units.find((u: Unit) => u.id === unitId);
    if (!unit) return { success: false, reason: 'unit_not_found' };
    if (unit.type !== 'trade_ship') return { success: false, reason: 'not_trade_ship' };
    const dest = this.getCityAt(unit.col, unit.row);
    if (!dest) return { success: false, reason: 'not_on_city' };
    if (!this.isHarborCity(dest)) return { success: false, reason: 'not_a_harbor' };
    const home = this.getTradeShipHomeCity(unit);
    if (!home) return { success: false, reason: 'no_home_city' };
    if (!this.isHarborCity(home)) return { success: false, reason: 'home_not_harbor' };
    if (home.id === dest.id) return { success: false, reason: 'same_city' };

    unit.tradeShipRoute = { homeCityId: home.id, destCityId: dest.id, stage: 'outbound' };
    unit.movesRemaining = 0;
    this.updateUnitTurnsDoneFlag(unit);
    this.setTradeShipPath(unit, { col: dest.col, row: dest.row });
    console.log(`[TRADE SHIP] Route established: ${home.name} <-> ${dest.name}`);
    if (this.onStateChange) {
      this.onStateChange('TRADE_SHIP_ROUTE_ESTABLISHED', { ship: unit, homeCity: home, destCity: dest });
    }
    this.checkAndEndTurnIfNoMoves('trade-ship-route-established');
    return { success: true };
  }

  /**
   * Auto-establish a trade route for a trade ship that has no route yet.
   *
   * The route is "from a city with a harbour to a city with another harbour":
   * the candidates are every other harbour city the civ can trade with — its
   * own remaining harbours, plus foreign harbours of civs it has made contact
   * with (own and foreign both pay; foreign pays the 150% bonus and prices the
   * partner civ through X). The destination openes the route that pays the
   * most on its first leg, scored by the same tradeShipFormula the arrival
   * uses, so a build-it-and-it-runs Trade Ship starts a profitable run without
   * player input. Returns false while no routeable partner exists.
   */
  autoEstablishTradeShipRoute(unitId: string): boolean {
    const unit = this.units.find((u: Unit) => u.id === unitId);
    if (!unit || unit.type !== 'trade_ship') return false;
    if (unit.tradeShipRoute) return false;

    const home = this.getTradeShipHomeCity(unit);
    if (!home || !this.isHarborCity(home)) return false;

    const candidates = (this.cities ?? []).filter(
      (c: City) =>
        c.id !== home.id
        && this.isHarborCity(c)
        && (c.civilizationId === unit.civilizationId
          || this.diplomacyManager?.hasContacted?.(unit.civilizationId, c.civilizationId)),
    );
    if (candidates.length === 0) return false;

    // Score each candidate by what its first leg pays once the ship HAS
    // ARRIVED at it — so the distance bracket measures the home↔candidate
    // distance, not the ship's current position (which sits at home while the
    // route is being opened and would floor every D to 1). Richest leg wins;
    // a distance tie-break keeps equal-value pairs short.
    const grid = this.squareGrid;
    const scored = candidates
      .map((candidate: City) => ({
        city: candidate,
        value: this.tradeShipFormula(
          unit.civilizationId, home, candidate, candidate.col, candidate.row,
        ),
        distance: grid ? grid.squareDistance(candidate.col, candidate.row, unit.col, unit.row) : Infinity,
      }))
      .sort((a, b) => b.value - a.value || a.distance - b.distance);
    const dest = scored[0].city;

    unit.tradeShipRoute = { homeCityId: home.id, destCityId: dest.id, stage: 'outbound' };
    unit.movesRemaining = 0;
    this.updateUnitTurnsDoneFlag(unit);
    this.setTradeShipPath(unit, { col: dest.col, row: dest.row });

    console.log(`[TRADE SHIP] Auto-route established: ${home.name} <-> ${dest.name}`);
    if (this.onStateChange) {
      this.onStateChange('TRADE_SHIP_ROUTE_ESTABLISHED', {
        ship: unit,
        homeCity: home,
        destCity: dest,
      });
    }
    this.checkAndEndTurnIfNoMoves('trade-ship-auto-route-established');
    return true;
  }

  advanceTradeShip(unitId: string): void {
    const unit = this.units.find((u: Unit) => u.id === unitId);
    const route = unit?.tradeShipRoute;
    if (!unit || !route || unit.isDefeated) return;

    const home = this.cities.find((c: City) => c.id === route.homeCityId);
    const dest = this.cities.find((c: City) => c.id === route.destCityId);
    if (!home || !dest || home.civilizationId !== unit.civilizationId) {
      this.clearTradeShipRoute(unit.id);
      return;
    }

    const atHome = unit.col === home.col && unit.row === home.row;
    const atDest = unit.col === dest.col && unit.row === dest.row;

    if (route.stage === 'outbound') {
      if (atDest) {
        this.payTradeShipArrival(unit, dest, home);
        route.stage = 'inbound';
        this.setTradeShipPath(unit, { col: home.col, row: home.row });
      } else {
        this.setTradeShipPath(unit, { col: dest.col, row: dest.row });
      }
    } else {
      if (atHome) {
        this.payTradeShipArrival(unit, home, dest);
        route.stage = 'outbound';
        this.setTradeShipPath(unit, { col: dest.col, row: dest.row });
      } else {
        this.setTradeShipPath(unit, { col: home.col, row: home.row });
      }
    }
  }

  private payTradeShipArrival(unit: Unit, arrivedCity: City, otherCity: City): void {
    const total = this.tradeShipFormula(unit.civilizationId, otherCity, arrivedCity, unit.col, unit.row);
    if (total <= 0) return;
    const ownerCiv = this.civilizations?.[unit.civilizationId];
    if (ownerCiv?.resources) {
      ownerCiv.resources.gold = (ownerCiv.resources.gold ?? 0) + Math.floor(total * 0.8);
    }
    const destCiv = this.civilizations?.[arrivedCity.civilizationId];
    if (destCiv?.resources) {
      destCiv.resources.gold = (destCiv.resources.gold ?? 0) + (total - Math.floor(total * 0.8));
    }
    if (this.onStateChange) {
      this.onStateChange('TRADE_SHIP_ARRIVAL', {
        ship: unit,
        city: arrivedCity,
        otherCity,
        goldTotal: total,
        ownerShare: Math.floor(total * 0.8),
        destShare: total - Math.floor(total * 0.8),
      });
    }
  }

  clearTradeShipRoute(unitId: string): void {
    const unit = this.units.find((u: Unit) => u.id === unitId);
    if (!unit) return;
    const had = !!unit.tradeShipRoute;
    unit.tradeShipRoute = null;
    if (had) {
      this.goToManager?.clearUnitPath?.(unit.id);
    }
  }

  /**
   * The trade-leg payout exactly as the TODO formula spells it out:
   * [(1+F*X)*(5*(P-10)) + 100 + Cap] + (Minimum([T*50%], [D*70%])) * 20% / 100
   *
   * F is 1.5 on a foreign route (either endpoint belongs to another civ), 0
   * domestic. X prices the partner civ: 2 while at war (smuggling pays), 1.2
   * for a friend (an alliance or a treaty — a peace agreement alone is only
   * NOT-war), 1 otherwise. P is the population of the city the leg pays into,
   * T the population of the city the route is with, D the distance to it.
   * Cap adds 25 when one of the two cities is a (capital-connected) capital.
   * Every [ ] expression rounds down: the population/distance brackets floor
   * before the min, and the product floors after the ×20/100 scale.
   */
  tradeShipFormula(
    ownerCivId: number,
    otherCity: City,
    arrivedCity: City,
    shipCol: number,
    shipRow: number,
  ): number {
    let X = 1.0;
    for (const target of [arrivedCity.civilizationId, otherCity.civilizationId]) {
      if (target === ownerCivId) continue;
      const status = this.diplomacyManager?.getRelation?.(ownerCivId, target)?.status;
      if (status === 'war'
        || (this.diplomacyManager?.getEnemies?.(ownerCivId)?.includes?.(target) ?? false)) {
        X = 2.0; break;
      }
      if (status === 'alliance'
        || this.diplomacyManager?.hasTreaty?.(ownerCivId, target, 'trade_agreement')
        || this.diplomacyManager?.hasTreaty?.(ownerCivId, target, 'open_borders')
        || this.diplomacyManager?.hasTreaty?.(ownerCivId, target, 'mutual_defense')) {
        X = Math.max(X, 1.2);
      }
    }
    const isForeign = arrivedCity.civilizationId !== ownerCivId
      || otherCity.civilizationId !== ownerCivId;
    const F = isForeign ? 1.5 : 0;
    const P = Math.max(1, arrivedCity?.population ?? 1);
    const T = Math.max(1, otherCity?.population ?? 1);
    const D = Math.max(1, this.squareGrid?.squareDistance
      ? this.squareGrid.squareDistance(otherCity.col, otherCity.row, shipCol, shipRow)
      : this.squareGrid?.chebyshevDistance
        ? this.squareGrid.chebyshevDistance(otherCity.col, otherCity.row, shipCol, shipRow)
        : (Math.abs(otherCity.col - shipCol) + Math.abs(otherCity.row - shipRow)));
    const Cap = (arrivedCity?.isCapital || otherCity?.isCapital) ? 25 : 0;
    const a = (1 + F * X) * (5 * (P - 10)) + 100 + Cap;
    // "[T*50%]"/"[D*70%]" round down before the min picks the weaker bracket.
    const b = Math.min(Math.floor(T * 0.5), Math.floor(D * 0.7));
    // The final "*20%/100": the raw line value is scaled by twenty units per
    // hundred before the leg floors to coin.
    return Math.max(1, Math.floor((a * b * 20) / 100));
  }

  /**
   * What the enemy earns for sinking this Trade Ship: the same formula with
   * the target city REPLACED BY THE SHIP — D is the distance to the ship and
   * P is the population of the city the ship came from — priced at the
   * foreign/enemy maximum (F 150%, X 2). The sinker takes 100% of this where
   * the run itself pays the 80/20 split, so robbing a loaded run pays like a
   * whole foreign leg.
   */
  computeTradeShipPrizeValue(sunk: Unit): number {
    const homeId = sunk.tradeShipRoute?.homeCityId ?? sunk.homeCityId ?? '';
    const homeCity = (homeId ? this.cities.find((c: City) => c.id === homeId) : null) as City | null;
    const targetPop = Math.max(1, homeCity?.population ?? 1);
    const D = Math.max(1, this.squareGrid?.chebyshevDistance
      ? this.squareGrid.chebyshevDistance(homeCity?.col ?? sunk.col, homeCity?.row ?? sunk.row, sunk.col, sunk.row)
      : (Math.abs((homeCity?.col ?? sunk.col) - sunk.col) + Math.abs((homeCity?.row ?? sunk.row) - sunk.row)));
    const X = 2.0;
    const F = 1.5;
    const P = targetPop;
    const T = targetPop;
    const Cap = homeCity?.isCapital ? 25 : 0;
    const a = (1 + F * X) * (5 * (P - 10)) + 100 + Cap;
    const b = Math.min(Math.floor(T * 0.5), Math.floor(D * 0.7));
    // Same "×20%/100" scale as the arrival formula — the prize is exactly the
    // leg the ship was carrying, 100% to the sinker.
    return Math.max(1, Math.floor((a * b * 20) / 100));
  }

  /** Get city at coordinates
   */

  /**
   * Unload the hold into the home city's food box. `foodPerFish` grows with
   * the distance between city and net tile (see `fisherFoodPerFish`); a catch
   * that does not fully fit leaves the city with a one-round +2 food bonus
   * applied at its next growth step.
   */
  private deliverFishingCatch(unit: Unit, city: City): void {
    const stored = unit.fishStored ?? 0;
    if (stored <= 0) return;
    const route = unit.fishingRoute;
    const distance = route
      ? this.squareGrid.chebyshevDistance(
          city.col,
          city.row,
          route.fishingTile.col,
          route.fishingTile.row,
        )
      : 0;
    const foodPerFish = fisherFoodPerFish(distance);
    const delivered = stored * foodPerFish;
    const threshold = city.foodNeeded ?? ((city.population ?? 1) + 1) * 10;
    const current = city.foodStored ?? 0;
    const space = Math.max(0, threshold - current);
    const added = Math.min(space, delivered);
    city.foodStored = current + added;
    if (added < delivered) {
      city.fishingOverflowBonus = 2;
    }
    unit.fishStored = 0;
    this.onStateChange?.('FISH_DELIVERED', {
      unit,
      city,
      food: delivered,
      stored: added,
      foodPerFish,
      overflow: added < delivered,
    });
  }

  /**
   * Get city at coordinates
   */
  /**
   * Whether a civilization is at war with anyone.
   *
   * The single source of truth for "at war". Previously six call sites read
   * `civ.warWith`, a field that only the dead legacy Civilization class ever
   * wrote — live civs are plain objects, so every one of those reads was
   * `undefined > 0` → false. The AI therefore never mobilised, wartime queues
   * were never reconsidered, military research was never boosted and the
   * score's peace-years bonus never reset. Read the diplomacy manager instead.
   */
  isCivAtWar(civilizationId: number): boolean {
    const enemies = this.diplomacyManager?.getEnemies?.(civilizationId);
    if (Array.isArray(enemies)) return enemies.length > 0;
    // Fallback for a bare engine without a diplomacy manager.
    const warWith = this.civilizations?.[civilizationId]?.warWith as Set<number> | undefined;
    return (warWith?.size ?? 0) > 0;
  }

  getCityAt(col: number, row: number) {
    return this.cities.find(city => city.col === col && city.row === row) || null;
  }

  /**
   * Whether a tile lies in a city's 20-tile Civ1 workable radius (the 5x5
   * diamond minus the center tile and the four extreme corners).
   */
  isTileInCityRadius(city: City, col: number, row: number): boolean {
    const dc = Math.abs(col - city.col);
    const dr = Math.abs(row - city.row);
    if (dc === 0 && dr === 0) return false;   // center tile
    if (dc > 2 || dr > 2) return false;       // outside the 5x5 diamond
    if (dc === 2 && dr === 2) return false;   // extreme corners are not workable
    return true;
  }

  /**
   * Manually move a citizen inside the city's workable radius ("pick up &
   * drop"). The target must be an IDLE tile: `workingTiles` is a set of tiles,
   * and the citizen count is derived from the population, so a tile that is
   * already worked cannot take a second citizen (and "swapping" two worked
   * tiles would not change the set at all). Both tiles end up user-assigned, so
   * neither the auto-assign nor the city governor moves them. Yields are
   * refreshed immediately. Returns true on success.
   */
  reassignCitizen(
    cityId: string,
    fromCol: number,
    fromRow: number,
    toCol: number,
    toRow: number,
  ): boolean {
    const city = this.cities.find((c: City) => c.id === cityId);
    if (!city) return false;

    const centerKey = `${city.col},${city.row}`;
    const fromKey = `${fromCol},${fromRow}`;
    const toKey = `${toCol},${toRow}`;
    if (fromKey === centerKey || toKey === centerKey) return false;
    if (fromKey === toKey) return false;
    if (!this.isTileInCityRadius(city, toCol, toRow)) return false;
    if (!this.squareGrid?.isValidSquare?.(toCol, toRow)) return false;

    const workingTiles = city.workingTiles ?? (city.workingTiles = new Set<string>());
    if (!workingTiles.has(fromKey)) return false; // must pick up a worked tile
    if (workingTiles.has(toKey)) return false;    // target must be an IDLE tile
    // Fisher rule: a netted ground is the boat's, not the city's.
    if (this.getFishingGroundKeys().has(toKey)) return false;

    const tile = this.getTileAt(toCol, toRow);
    if (!tile) return false;

    // Move the citizen: free the origin, work the target.
    workingTiles.delete(fromKey);
    workingTiles.add(toKey);

    // Protect the target from auto-assign; drop the origin's protection if it
    // had been manually assigned.
    const userAssigned = city.userAssignedTiles ?? (city.userAssignedTiles = new Set<string>());
    userAssigned.delete(fromKey);
    userAssigned.add(toKey);

    // Refresh yields from the chosen layout for the rest of this turn.
    this.economicManager?.refreshYieldsFromWorkingTiles?.(city);

    // Persist the updated city to the store so the UI + map re-render.
    if (this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    return true;
  }

  // ── City governor ─────────────────────────────────────────────────────

  /**
   * Choose how a city is governed. The new mode is stored immediately (so it
   * survives a save) but the layout is NOT reshuffled here: the city is marked
   * dirty and the re-layout happens when the city screen closes, so the map
   * never changes under the player's eyes.
   */
  setCityGovernor(cityId: string, mode: CityGovernorMode): boolean {
    const city = this.cities.find((c) => c.id === cityId);
    if (!city) return false;
    city.governor = mode;
    city.governorDirty = true;
    if (this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    return true;
  }

  /**
   * Run the city governor for this city right now (idempotent). Called when
   * the city screen closes with a pending mode change, and by the starvation
   * modal's "Release & rebalance" action.
   */
  applyCityGovernor(cityId: string): boolean {
    const city = this.cities.find((c) => c.id === cityId);
    if (!city) return false;
    const civ = this.civilizations?.[city.civilizationId];
    if (!civ) return false;
    if (civ.id === BARBARIAN_CIV_ID) return false;
    this.aiCityManager?.manageCity(city, civ);
    if (this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    if (this.storeActions?.updateUnits) {
      this.storeActions.updateUnits(this.getAllUnits());
    }
    return true;
  }

  /**
   * Drop the player's manual citizen allocations so the governor owns the
   * whole layout again, then re-apply it immediately.
   */
  releaseManualAllocations(cityId: string): boolean {
    const city = this.cities.find((c) => c.id === cityId);
    if (!city) return false;
    city.userAssignedTiles = new Set<string>();
    return this.applyCityGovernor(cityId);
  }

  // ── Specialists ──────────────────────────────────────────────────────

  /**
   * Convert a tile citizen into a specialist. The citizen is removed from
   * the worst-yield worked tile (preserving manually-assigned tiles) and
   * added to the city's specialists list.
   *
   * @returns true on success.
   */
  promoteCitizenToSpecialist(cityId: string, specialistType: SpecialistType): boolean {
    const city = this.cities.find((c: City) => c.id === cityId);
    if (!city) return false;

    const workingTiles = city.workingTiles;
    if (!workingTiles || workingTiles.size === 0) return false;

    // Don't convert more citizens than the city has.
    const specCount = (city.specialists ?? []).length;
    if (specCount >= (city.population ?? 1)) return false;

    // Find the worst-yield worked tile to free (skip the city center and
    // player-assigned tiles to preserve intentional placements).
    const centerKey = `${city.col},${city.row}`;
    const userAssigned = city.userAssignedTiles ?? new Set<string>();
    let worstKey: string | null = null;
    let worstYield = Infinity;
    for (const key of workingTiles) {
      if (key === centerKey) continue;
      if (userAssigned.has(key)) continue;
      const sep = key.indexOf(',');
      const col = Number(key.slice(0, sep));
      const row = Number(key.slice(sep + 1));
      const tile = this.getTileAt(col, row);
      if (!tile) continue;
      const y = this.economicManager?.cityTileYields(tile);
      if (!y) continue;
      const total = y.food + y.production + y.trade;
      if (total < worstYield) {
        worstYield = total;
        worstKey = key;
      }
    }

    if (!worstKey) return false;

    workingTiles.delete(worstKey);
    userAssigned.delete(worstKey);

    if (!city.specialists) city.specialists = [];
    city.specialists.push(specialistType);

    this.economicManager?.refreshYieldsFromWorkingTiles?.(city);
    if (this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    return true;
  }

  /**
   * Demote a specialist back to a tile worker. The specialist is removed
   * from the list and the freed citizen is placed on the best unworked
   * tile in the city's radius. Existing tile assignments are NOT changed.
   *
   * @returns true on success.
   */
  demoteSpecialistToWorker(cityId: string, specialistIndex: number): boolean {
    const city = this.cities.find((c: City) => c.id === cityId);
    if (!city) return false;
    const specs = city.specialists;
    if (!specs || specialistIndex < 0 || specialistIndex >= specs.length) return false;

    specs.splice(specialistIndex, 1);

    // Find the best unworked tile in the city's radius and assign the
    // freed citizen there. Do NOT reshuffle existing assignments.
    const centerKey = `${city.col},${city.row}`;
    const userAssigned = city.userAssignedTiles ?? new Set<string>();
    let bestKey: string | null = null;
    let bestYield = -Infinity;
    for (let r = city.row - 2; r <= city.row + 2; r++) {
      for (let c = city.col - 2; c <= city.col + 2; c++) {
        const key = `${c},${r}`;
        if (key === centerKey) continue;
        if (city.workingTiles.has(key)) continue;
        // Fisher rule: a netted ground is the boat's, not the city's.
        if (this.getFishingGroundKeys().has(key)) continue;
        if (userAssigned.has(key)) continue;
        const tile = this.getTileAt(c, r);
        if (!tile) continue;
        const y = this.economicManager?.cityTileYields(tile);
        if (!y) continue;
        const total = y.food + y.production + y.trade;
        if (total > bestYield) {
          bestYield = total;
          bestKey = key;
        }
      }
    }
    if (bestKey) {
      city.workingTiles.add(bestKey);
    }

    this.economicManager?.refreshYieldsFromWorkingTiles?.(city);
    if (this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    return true;
  }

  /**
   * Lock or unlock specialist management for a city. When locked, the AI
   * governor will not change specialist assignments.
   */
  setCityLockSpecialists(cityId: string, locked: boolean): boolean {
    const city = this.cities.find((c: City) => c.id === cityId);
    if (!city) return false;
    city.lockSpecialists = locked;
    if (this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    return true;
  }

  /**
   * Convenience: remove a citizen from a worked tile and make them a
   * specialist of the given type. Called from the city UI "Make Specialist"
   * button.
   *
   * @returns true on success.
   */
  removeCitizenFromTile(cityId: string, col: number, row: number, specialistType: SpecialistType = 'entertainer'): boolean {
    const city = this.cities.find((c: City) => c.id === cityId);
    if (!city) return false;
    const centerKey = `${city.col},${city.row}`;
    const key = `${col},${row}`;
    if (key === centerKey) return false;

    const workingTiles = city.workingTiles;
    if (!workingTiles || !workingTiles.has(key)) return false;

    workingTiles.delete(key);
    (city.userAssignedTiles ?? new Set<string>()).delete(key);

    if (!city.specialists) city.specialists = [];
    city.specialists.push(specialistType);

    this.economicManager?.refreshYieldsFromWorkingTiles?.(city);
    if (this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    return true;
  }

  /**
   * Convert the citizen working a SPECIFIC tile into a specialist of the given
   * type. This is the side-panel path: the player picks the tile, so the tile
   * must not be the free centre, must be worked right now, and the resulting
   * citizen count must stay inside the city's population — a citizen is
   * moved, never created or destroyed (`workingTiles + specialists === pop`,
   * see `types/game.ts`).
   *
   * A `null` type means "no opinion" and falls back to the entertainer, which
   * is what an unemployable citizen becomes anyway (see the idle-citizen
   * conversion in `EconomicManager.assignWorkers`). Every caller that has no
   * better information lands on the same default.
   *
   * @returns true on success.
   */
  convertTileCitizenToSpecialist(
    cityId: string,
    col: number,
    row: number,
    specialistType: SpecialistType | null = null,
  ): boolean {
    const city = this.cities.find((c: City) => c.id === cityId);
    if (!city) return false;

    const type: SpecialistType = specialistType ?? 'entertainer';
    // One citizen moves: never promote past the population, or the invariant
    // breaks and the citizen is effectively lost.
    const population = city.population ?? 1;
    if ((city.specialists?.length ?? 0) >= population) return false;

    const ok = this.removeCitizenFromTile(cityId, col, row, type);
    if (ok && this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    return ok;
  }

  /**
   * Assign a citizen to work a specific tile. The tile must be a legal work
   * target (real city radius, not a rival's land, not the centre, not already
   * worked) and there must be an unemployed citizen to put on it.
   *
   * @returns true on success.
   */
  assignCitizenToTile(cityId: string, col: number, row: number): boolean {
    const city = this.cities.find((c: City) => c.id === cityId);
    if (!city) return false;

    const key = `${col},${row}`;
    // The centre is worked for free and is never a drop target.
    if (key === `${city.col},${city.row}`) return false;

    // A city that has never grown has no workingTiles set yet.
    if (!city.workingTiles) city.workingTiles = new Set<string>([`${city.col},${city.row}`]);
    const workingTiles = city.workingTiles;
    if (workingTiles.has(key)) return false;
    // Fisher rule: a netted ground is the boat's, not the city's.
    if (this.getFishingGroundKeys().has(key)) return false;

    // The centre must be in the set for the free-centre maths to hold.
    const centerKey = `${city.col},${city.row}`;
    if (!workingTiles.has(centerKey)) workingTiles.add(centerKey);

    // Is there an unemployed citizen to place?
    const pop = city.population ?? 1;
    const specs = (city.specialists ?? []).length;
    const freeCitizens = pop - (workingTiles.size - 1) - specs;
    if (freeCitizens <= 0) return false;

    // Ask the economy which tiles are legal — it knows the real Civ1 radius
    // (which drops the four far corners) and whose land a tile is on.
    if (this.economicManager?.canWorkTile) {
      if (!this.economicManager.canWorkTile(city, col, row)) return false;
    } else {
      const dist = Math.max(Math.abs(col - city.col), Math.abs(row - city.row));
      if (dist > 2) return false;
    }

    workingTiles.add(key);
    // Write the Set back onto the city — `city.userAssignedTiles ?? new Set()`
    // would add to a throwaway Set and silently lose the "manual" mark.
    if (!city.userAssignedTiles) city.userAssignedTiles = new Set<string>();
    city.userAssignedTiles.add(key);

    this.economicManager?.refreshYieldsFromWorkingTiles?.(city);
    if (this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    return true;
  }

  /**
   * Remove a citizen from a worked tile. The citizen becomes "unemployed"
   * (not a specialist). The tile must not be the center tile.
   *
   * @returns true on success.
   */
  unassignCitizenFromTile(cityId: string, col: number, row: number): boolean {
    const city = this.cities.find((c: City) => c.id === cityId);
    if (!city) return false;

    const centerKey = `${city.col},${city.row}`;
    const key = `${col},${row}`;
    if (key === centerKey) return false;

    const workingTiles = city.workingTiles;
    if (!workingTiles || !workingTiles.has(key)) return false;

    workingTiles.delete(key);
    if (city.userAssignedTiles) city.userAssignedTiles.delete(key);

    this.economicManager?.refreshYieldsFromWorkingTiles?.(city);
    if (this.storeActions?.updateCities) {
      this.storeActions.updateCities([...this.cities]);
    }
    return true;
  }

  /**
   * The tiles a citizen of this city could be put on right now — drives the
   * "Available Tiles" list in the city screen.
   */
  getWorkableTiles(cityId: string): Array<{ col: number; row: number; key: string }> {
    const city = this.cities.find((c: City) => c.id === cityId);
    if (!city) return [];
    return this.economicManager?.getWorkableTiles?.(city) ?? [];
  }

  /**
   * Whether a Caravan is on a valid city tile and can establish a trade route.
   * Requires: a caravan unit, standing on a city, with a home city that differs
   * from the destination.
   */
  canEstablishTradeRoute(unitId: string): boolean {
    const unit = this.units.find((u: Unit) => u.id === unitId);
    if (!unit || unit.type !== 'caravan') return false;
    const dest = this.getCityAt(unit.col, unit.row);
    if (!dest) return false;
    const home = this.getCaravanHomeCity(unit);
    if (!home) return false;
    return home.id !== dest.id;
  }

  /**
   * Resolve the home city of a Caravan for trade-route math. Prefers the
   * caravan's `homeCityId` (set when the city produced it); a "NONE"-home
   * caravan (e.g. a hut mercenary) falls back to its nearest friendly city.
   */
  getCaravanHomeCity(caravan: Unit): City | null {
    if (caravan.homeCityId) {
      const byId = this.cities.find((c: City) => c.id === caravan.homeCityId);
      if (byId) return byId;
    }
    let nearest: City | null = null;
    let best = Infinity;
    for (const c of this.cities) {
      if (c.civilizationId !== caravan.civilizationId) continue;
      const d = this.squareGrid?.squareDistance
        ? this.squareGrid.squareDistance(c.col, c.row, caravan.col, caravan.row)
        : Infinity;
      if (d < best) {
        best = d;
        nearest = c;
      }
    }
    return nearest;
  }

  /**
   * Civ1 trade route: a Caravan standing on a city tile delivers. The caravan
   * is consumed and the civ receives a lump sum of Gold AND Science scaled by
   * population and distance (foreign ×2, intercontinental ×2), and both cities
   * get a permanent per-turn trade route (max 3, weakest replaced).
   */
  establishTradeRoute(unitId: string): { success: boolean; gold?: number; science?: number; reason?: string } {
    const unit = this.units.find((u: Unit) => u.id === unitId);
    if (!unit) return { success: false, reason: 'unit_not_found' };
    if (unit.type !== 'caravan') return { success: false, reason: 'not_caravan' };
    const dest = this.getCityAt(unit.col, unit.row);
    if (!dest) return { success: false, reason: 'not_on_city' };
    const home = this.getCaravanHomeCity(unit);
    if (!home) return { success: false, reason: 'no_home_city' };
    if (home.id === dest.id) return { success: false, reason: 'same_city' };

    const distance = this.squareGrid?.squareDistance
      ? Math.max(1, this.squareGrid.squareDistance(home.col, home.row, dest.col, dest.row))
      : 1;
    const base = (home.population || 1) + (dest.population || 1);
    const foreign = dest.civilizationId !== unit.civilizationId;
    const intercontinental = this.pathCrossesWater(home.col, home.row, dest.col, dest.row);
    let multiplier = 1;
    if (foreign) multiplier *= 2;
    if (intercontinental) multiplier *= 2;
    // The payout has to repay the 50-shield caravan AND its walk, or the whole
    // system is strictly worse than building a warrior: at the old numbers two
    // size-3 cities 8 tiles apart paid 14 gold for a unit that costs 50 shields
    // and 20 turns of walking, so the AI (correctly) never built one. Distance
    // now dominates the calculation, which is what a trade route IS: a longer
    // haul is worth more.
    const payout = Math.max(1, Math.round(base * TRADE_ROUTE_DISTANCE_WEIGHT * distance * multiplier));
    const routeTrade = Math.max(1, Math.round(base / TRADE_ROUTE_POP_DIVISOR));

    // Lump-sum Gold + Science to the delivering civ.
    const civ = this.civilizations?.[unit.civilizationId];
    if (civ?.resources) {
      civ.resources.gold = (civ.resources.gold ?? 0) + payout;
      civ.resources.science = (civ.resources.science ?? 0) + payout;
    }

    this.addTradeRoute(home, {
      cityId: dest.id,
      cityName: dest.name,
      civilizationId: dest.civilizationId,
      trade: routeTrade,
      distance,
      round: this.roundManager?.getRoundNumber?.() ?? 0,
    });
    this.addTradeRoute(dest, {
      cityId: home.id,
      cityName: home.name,
      civilizationId: home.civilizationId,
      trade: routeTrade,
      distance,
      round: this.roundManager?.getRoundNumber?.() ?? 0,
    });

    // The caravan is consumed by the delivery.
    this.units = this.units.filter((u: Unit) => u.id !== unitId);
    this.unitTurnQueue?.removeUnit(unitId);

    console.log(`[TRADE] Caravan delivered: ${home.name} → ${dest.name} (+${payout} gold/science, ${distance} tiles, foreign:${foreign}, water:${intercontinental})`);
    if (this.onStateChange) {
      this.onStateChange('TRADE_ROUTE_ESTABLISHED', {
        caravan: unit,
        homeCity: home,
        destCity: dest,
        gold: payout,
        science: payout,
        foreign,
        intercontinental,
        distance,
      });
    }
    this.checkAndEndTurnIfNoMoves('trade-route-established');
    return { success: true, gold: payout, science: payout };
  }

  /**
   * How many trade routes this city may keep: `MAX_TRADE_ROUTES`, plus the
   * slot a nomad settlement standing beside it buys
   * (`NOMAD_TRADE_ROUTE_SLOT_BONUS`) — their stakes in your fields are
   * worth a fourth road. The bonus comes and goes with the settlement, so
   * a city that loses its camp keeps the routes it already has (the array
   * simply starts evicting the oldest again).
   */
  maxTradeRoutesFor(city: City): number {
    const settled = this.economicManager?.hasNomadSettlementNear?.(city) === true;
    return MAX_TRADE_ROUTES + (settled ? NOMAD_TRADE_ROUTE_SLOT_BONUS : 0);
  }

  /**
   * A travelling bazaar delivers to a city. The nomads bank the route income
   * in their own chest, but the destination also books the road — a trade
   * route is between two markets, and the player should see the yield (and
   * the nomad partner) in their own city screen, not just a toast.
   */
  registerNomadRoute(city: City, trade: number, distance: number, round: number): void {
    this.addTradeRoute(city, {
      cityId: `nomads-${NOMAD_CIV_ID}`,
      cityName: 'The Nomads',
      civilizationId: NOMAD_CIV_ID,
      trade,
      distance,
      round,
    });
  }

  /**
   * Add a trade route to a city, capping at MAX_TRADE_ROUTES.
   *
   * When the city is full, the **oldest** route is replaced — Civ1's rule, and
   * the one the CaravanCoordinator plans against: a new route to a better
   * partner is worth the walk precisely because it evicts the stalest one. The
   * age is the route's `round` (falls back to array order, so a save from
   * before routes carried a round still behaves: index 0 is the oldest).
   */
  private addTradeRoute(city: City, route: TradeRoute): void {
    if (!Array.isArray(city.tradeRoutes)) city.tradeRoutes = [];
    const existing = city.tradeRoutes;
    if (existing.length < this.maxTradeRoutesFor(city)) {
      existing.push(route);
      return;
    }
    // Oldest first: lowest round, and only then the earliest pushed.
    let oldestIdx = 0;
    for (let i = 1; i < existing.length; i++) {
      const roundA = existing[oldestIdx].round ?? 0;
      const roundB = existing[i].round ?? 0;
      if (roundB < roundA) oldestIdx = i;
    }
    // A same-city duplicate is always an upgrade of itself, never a new slot.
    if (existing.some((r) => r.cityId === route.cityId)) {
      const idx = existing.findIndex((r) => r.cityId === route.cityId);
      if (route.trade > (existing[idx].trade ?? 0)) existing[idx] = route;
      return;
    }
    existing[oldestIdx] = route;
  }

  /**
   * Rough Civ1 intercontinental check: whether the straight line between the
   * two cities crosses DEEP water (they are on different landmasses). Inland
   * lakes are fresh water and must not turn a same-continent trade route into
   * an "intercontinental" one.
   */
  private pathCrossesWater(fromCol: number, fromRow: number, toCol: number, toRow: number): boolean {
    const dx = Math.abs(toCol - fromCol);
    const dy = Math.abs(toRow - fromRow);
    const sx = fromCol < toCol ? 1 : -1;
    const sy = fromRow < toRow ? 1 : -1;
    let err = dx - dy;
    let x = fromCol;
    let y = fromRow;
    for (let guard = 0; guard < 2000; guard++) {
      const tile = this.getTileAt(x, y);
      const key = this.getTerrainKey(tile);
      if (key === 'ocean' || key === 'sea') return true;
      if (x === toCol && y === toRow) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x += sx; }
      if (e2 < dx) { err += dx; y += sy; }
    }
    return false;
  }

  /**
   * Get all units
   */
  getAllUnits() {
    // Prefer units managed by the map/unitManager when available
    const unitMap = this.map as (MapData & { getAllUnits?: () => Unit[] }) | null;
    try {
      if (unitMap && typeof unitMap.getAllUnits === 'function') {
        return unitMap.getAllUnits();
      }
    } catch (e) {
      // fall back
      console.warn('[GameEngine] getAllUnits fallback triggered due to error:', e);
    }
    return [...this.units];
  }

  /**
   * Get all cities
   */
  getAllCities() {
    // Prefer cities managed by the map/cityManager when available
    const cityMap = this.map as (MapData & { getCities?: () => City[]; getAllCities?: () => City[] }) | null;
    try {
      if (cityMap && typeof cityMap.getCities === 'function') {
        return cityMap.getCities();
      }
      if (cityMap && typeof cityMap.getAllCities === 'function') {
        return cityMap.getAllCities();
      }
    } catch (e) {
      console.warn('[GameEngine] getAllCities fallback triggered due to error:', e);
    }
    return [...this.cities];
  }

  /** Civ1 zone of control: enemy military units make adjacent destination
   * squares unsafe for civilian settlers. */
  private settlerDestinationInEnemyZoC(unit: Unit, col: number, row: number): boolean {
    if (unit.type !== 'settler') return false;
    return this.units.some((enemy) => {
      if (enemy.civilizationId === unit.civilizationId || enemy.isDefeated) return false;
      // A locked teammate's army does not project hostile zone of control.
      if (this.teamManager.isTeammate(unit.civilizationId, enemy.civilizationId)) return false;
      const enemyAttack = enemy.attack ?? UNIT_PROPS[enemy.type]?.attack ?? 0;
      if (enemyAttack <= 0) return false;
      return this.squareGrid?.squareDistance(col, row, enemy.col, enemy.row) === 1;
    });
  }

  /**
   * Whether the river at (col,row) is too wide for land units to enter.
   * Delegates to the centralized `RiverRules` (only 1-tile-wide river
   * sections are fordable; the rule is shared by movement, pathfinding, the
   * AI and connectivity).
   */
  private isWideRiver(col: number, row: number): boolean {
    return isWideRiverTile(col, row, (c, r) => this.getTileAt(c, r));
  }

  private getMoveCost(tile: MapTile | null): number {
    if (!tile) return 1;
    const t = tile as MapTile & { road?: boolean; railroad?: boolean; hasRoad?: boolean };
    if (t.railroad || t.improvement === IMPROVEMENT_TYPES.RAILROAD) {
      return IMPROVEMENT_PROPERTIES[IMPROVEMENT_TYPES.RAILROAD]?.movementCost ?? 0;
    }
    if (t.road || t.hasRoad || t.improvement === IMPROVEMENT_TYPES.ROAD) {
      return IMPROVEMENT_PROPERTIES[IMPROVEMENT_TYPES.ROAD]?.movementCost ?? 1 / 3;
    }
    return Math.max(1, TERRAIN_PROPS[this.getTerrainKey(tile)]?.movement || 1);
  }

  /**
   * Civ1 "Minimum 1 Move" rule: a unit that has performed no action yet this
   * turn (moves_current == moves_max) may always enter ONE adjacent tile, even
   * when that tile's movement cost exceeds its remaining movement points.
   * Such a move consumes all remaining movement points. Once the unit has
   * moved (or taken any action), the exception no longer applies and the
   * standard `moves_current >= cost` check governs.
   */
  canUnitAffordMove(unit: Unit, moveCost: number): boolean {
    const movesCurrent = unit.movesRemaining || 0;
    if (movesCurrent <= 0) return false;
    if (movesCurrent >= moveCost) return true;

    // Civ1 exception: a fresh unit (no action taken, full movement intact)
    // may always make its first move, even into heavy terrain.
    const movesMax = typeof unit.maxMoves === 'number' ? unit.maxMoves : movesCurrent;
    const isFresh = unit.hasMovedThisTurn !== true && movesCurrent >= movesMax;
    return isFresh;
  }

  /**
   * Check if a unit can move to a specific position
   */
  canUnitMoveTo(unitId: string, targetCol: number, targetRow: number) {
    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.log(`[canUnitMoveTo] Invalid unitId: ${unitId}`);
      return false;
    }
    // A unit aboard a ferry cannot act — it moves with the ship (unload it
    // first).
    if (unit.embarkedOn) {
      return false;
    }
    // A unit killed in combat is already out of the game (it only lingers for
    // the death animation) — it must not be moved, ordered or counted.
    if (unit.isDefeated === true) {
      console.log(`[canUnitMoveTo] Unit ${unitId} is defeated.`);
      return false;
    }
    if (!this.squareGrid.isValidSquare(targetCol, targetRow)) {
      console.log(`[canUnitMoveTo] Invalid target square: (${targetCol}, ${targetRow})`);
      return false;
    }

    // Check if unit has moves remaining
    if ((unit.movesRemaining || 0) <= 0) {
      console.log(`[canUnitMoveTo] Unit ${unitId} has no moves remaining.`);
      return false;
    }

    // Check if target tile is passable
    const targetTile = this.getTileAt(targetCol, targetRow);
    if (!targetTile) {
      console.log(`[canUnitMoveTo] Target tile does not exist at (${targetCol}, ${targetRow}).`);
      return false;
    }

    const targetTerrain = this.getTerrainKey(targetTile);
    const isTargetWater = this.isWaterTerrain(targetTile);
    const isUnitNaval = !!(UNIT_PROPS[unit.type]?.naval || unit.isNaval || (unit as { naval?: boolean }).naval);
    // Air units fly over everything: water, lakes, wide rivers and impassable
    // ground are GROUND problems. Without this a Nuclear could never cross an
    // ocean to its target and a Bomber could never reach another continent,
    // even though the rules text has always said they may.
    const isUnitAir = UNIT_PROPS[unit.type]?.type === 'air';

    if (unit.type === 'settler' && isTargetWater) {
      return false;
    }
    if (isTargetWater && !isUnitNaval && !isUnitAir) {
      console.log(`[canUnitMoveTo] Target tile at (${targetCol}, ${targetRow}) is water and not passable for land unit ${unit.type}.`);
      return false;
    }
    if (!isUnitAir && this.isLakeTerrain(targetTile)) {
      console.log(`[canUnitMoveTo] Target tile at (${targetCol}, ${targetRow}) is a lake — never passable.`);
      return false;
    }
    if (!isTargetWater && isUnitNaval && !this.navalAllowedOnLandTile(targetCol, targetRow, targetTerrain)) {
      console.log(`[canUnitMoveTo] Naval unit ${unit.type} cannot enter land tile at (${targetCol}, ${targetRow}).`);
      return false;
    }
    // Ocean is "passable: false" because it is a barrier for LAND units;
    // ships may always enter it (land-on-water was rejected above).
    if (TERRAIN_PROPS[targetTerrain]?.passable === false && !isUnitNaval && !isUnitAir) {
      console.log(`[canUnitMoveTo] Target tile at (${targetCol}, ${targetRow}) is not passable.`);
      return false;
    }

    // River rule (RiverRules): land units may only enter 1-tile-wide river
    // sections. A 2+ wide river tile is a barrier from every direction.
    if (!isUnitNaval && !isUnitAir && this.isWideRiver(targetCol, targetRow)) {
      console.log(`[canUnitMoveTo] Wide river at (${targetCol}, ${targetRow}) — crossing blocked.`);
      return false;
    }

    // Caravans may always enter a city tile (to establish a trade route),
    // even when a garrison defends it — they deliver, they don't fight.
    if (unit.type === 'caravan' && this.getCityAt(targetCol, targetRow)) {
      return true;
    }

    // Check if there's another unit at target (combat or stacking rules).
    // `getUnitAt` returns the FIRST unit on a tile, so when the attacker shares
    // its tile with an enemy the attacker itself may come back first and the
    // tile would be treated as "allied". For the same-tile case scan explicitly
    // for a stacked enemy so a same-tile attack is allowed. Locked teammates
    // count as friendly, never as an enemy to attack.
    const isFriendlyCiv = (civId: number) =>
      civId === unit.civilizationId || this.teamManager.isTeammate(unit.civilizationId, civId);
    const targetUnit = this.getUnitAt(targetCol, targetRow);
    if (targetCol === unit.col && targetRow === unit.row) {
      const stackedEnemy = this.units.find(u => u.col === targetCol && u.row === targetRow
        && u.id !== unit.id && !isFriendlyCiv(u.civilizationId) && !u.isDefeated);
      if (stackedEnemy) {
        if (unit.type === 'settler') {
          return false;
        }
        console.log(`[canUnitMoveTo] Enemy stacked on same tile — allowing attack.`);
        return true;
      }
      // No enemy on our own tile — a unit cannot "move" onto itself.
      return false;
    }
    if (targetUnit && !isFriendlyCiv(targetUnit.civilizationId)) {
      if (unit.type === 'settler') {
        // Attack 0 settlers cannot enter an enemy unit's square; this is the
        // fatal ZoC/combat outcome represented as a blocked civilian move.
        return false;
      }
      console.log(`[canUnitMoveTo] Target occupied by enemy unit. Allowing attack.`);
      return true;
    }

    if (this.settlerDestinationInEnemyZoC(unit, targetCol, targetRow)) {
      return false;
    }
    // Civ1 stacking: friendly units may share a tile. Armies gather in a city
    // and columns march through the same tile — without this, any attack whose
    // route ran through a friendly unit was impossible. The move cost check
    // below still applies.
    if (targetUnit && isFriendlyCiv(targetUnit.civilizationId)) {
      debugLog(`[canUnitMoveTo] Target holds a friendly unit — stacking allowed.`);
    }

    // Calculate move cost (terrain, discounted by road/railroad — Civ1)
    const distance = this.squareGrid.chebyshevDistance(unit.col, unit.row, targetCol, targetRow);
    const moveCost = this.getMoveCost(targetTile);

    // Civ1: a fresh unit may always enter one adjacent tile (Minimum 1 Move),
    // even when the cost exceeds its remaining movement points.
    const hasEnoughMoves = this.canUnitAffordMove(unit, moveCost);
    if (!hasEnoughMoves) {
      console.log(`[canUnitMoveTo] Insufficient moves for unit ${unitId}. Distance: ${distance}, MoveCost: ${moveCost}, MovesRemaining: ${unit.movesRemaining}`);
    }
    return hasEnoughMoves;
  }

  /**
   * Checks if a unit can move to a specific tile without actually moving it.
   * Returns true if the move is valid and possible, false otherwise.
   */
  canMoveUnit(id: string, targetCol: number, targetRow: number): boolean {
    const unit = this.units.find((u) => u.id === id);
    if (!unit) return false;
    if (unit.isDefeated === true) return false;

    if (!this.squareGrid.isValidSquare(targetCol, targetRow)) return false;

    // Check if unit has moves remaining
    if ((unit.movesRemaining || 0) <= 0) return false;

    // Check if target tile exists and is passable
    const targetTile = this.getTileAt(targetCol, targetRow);
    if (!targetTile) return false;

    const targetTerrain = this.getTerrainKey(targetTile);
    const isTargetWater = this.isWaterTerrain(targetTile);
    const isUnitNaval = !!(UNIT_PROPS[unit.type]?.naval || unit.isNaval || (unit as { naval?: boolean }).naval);

    if (unit.type === 'settler' && isTargetWater) return false;
    if (isTargetWater && !isUnitNaval) return false;
    if (this.isLakeTerrain(targetTile)) return false;
    if (!isTargetWater && isUnitNaval && !this.navalAllowedOnLandTile(targetCol, targetRow, targetTerrain)) return false;
    // Ocean is "passable: false" in the terrain table because it is a barrier
    // for LAND units — ships may always enter it (the water/naval checks above
    // already rejected land units on water).
    if (TERRAIN_PROPS[targetTerrain]?.passable === false && !isUnitNaval) return false;
    // River rule (RiverRules): land units may only enter 1-wide river sections.
    if (!isUnitNaval && this.isWideRiver(targetCol, targetRow)) return false;

    // Check if the unit can afford the terrain cost
    const moveCost = this.getMoveCost(targetTile);
    if (!this.canUnitAffordMove(unit, moveCost)) {
      return false;
    }

    // Enemy unit on the tile → valid combat move. A friendly unit does NOT
    // block: Civ1 allows stacking, and the move cost was already validated.
    const isFriendlyCiv = (civId: number) =>
      civId === unit.civilizationId || this.teamManager.isTeammate(unit.civilizationId, civId);
    const targetUnit = this.getUnitAt(targetCol, targetRow);
    if (targetUnit && !isFriendlyCiv(targetUnit.civilizationId)) {
      return true; // valid combat move
    }

    // Check for enemy city (valid attack target)
    const targetCity = this.getCityAt(targetCol, targetRow);
    if (targetCity && !isFriendlyCiv(targetCity.civilizationId)) {
      // Caravans can enter to deliver, Scouts can attempt rush, military can attack
      return true;
    }

    return true;
  }

  /** Let the settled nomads intercept a city assault when their odds allow it. */
  private interceptCityAssaultWithNomads(
    unitId: string,
    attacker: Unit,
    city: City,
  ): { success: boolean; reason: string; combat: true } | null {
    if (!this.nomadManager.defendCityAgainst(city, attacker)) return null;

    if (this.diplomacyManager) {
      const dipStatus = this.diplomacyManager.getStatus(attacker.civilizationId, city.civilizationId);
      if (dipStatus !== 'war') {
        this.diplomacyManager.declareWar(attacker.civilizationId, city.civilizationId);
      }
    }
    attacker.movesRemaining = 0;
    attacker.hasMovedThisTurn = true;
    this.updateUnitTurnsDoneFlag(attacker);
    this.unitTurnQueue?.checkUnitStatus(unitId);
    if (this.activePlayer === attacker.civilizationId) {
      this.checkAndEndTurnIfNoMoves('nomad-city-defense');
    }
    return {
      success: attacker.isDefeated !== true,
      reason: 'nomad_intercepted_city_attack',
      combat: true,
    };
  }

  /**
   * Move unit to new position
   */
  moveUnit(unitId: string, targetCol: number, targetRow: number) {
    // A unit killed in combat lingers in `this.units` until its delayed removal
    // fires so the death animation can play. It is already gone as far as the
    // game is concerned: it must not move, fight or be ordered anything.
    const existingUnit = this.units.find((u) => u.id === unitId);
    if (existingUnit?.isDefeated === true) {
      return { success: false, reason: 'unit_defeated' };
    }

    // First check if the move is possible
    if (!this.canUnitMoveTo(unitId, targetCol, targetRow)) {
      return { success: false, reason: 'cannot_move' };
    }

    const unit = this.units.find(u => u.id === unitId);
    if (!unit) return { success: false, reason: 'unit_not_found' };
    if (!this.squareGrid.isValidSquare(targetCol, targetRow)) return { success: false, reason: 'invalid_target' };

    // Check if unit has moves remaining
    if ((unit.movesRemaining || 0) <= 0) return { success: false, reason: 'no_moves_left' };

    // Check if target tile is passable
    const targetTile = this.getTileAt(targetCol, targetRow);
    if (!targetTile) return { success: false, reason: 'invalid_target' };

    const targetTerrain = this.getTerrainKey(targetTile);
    const isTargetWater = this.isWaterTerrain(targetTile);
    const isUnitNaval = !!(UNIT_PROPS[unit.type]?.naval || unit.isNaval || (unit as { naval?: boolean }).naval);

    if (unit.type === 'settler' && isTargetWater) {
      return { success: false, reason: 'settler_cannot_enter_ocean' };
    }
    if (isTargetWater && !isUnitNaval) {
      return { success: false, reason: 'terrain_impassable' };
    }
    if (this.isLakeTerrain(targetTile)) {
      return { success: false, reason: 'terrain_impassable' };
    }
    if (!isTargetWater && isUnitNaval && !this.navalAllowedOnLandTile(targetCol, targetRow, targetTerrain)) {
      return { success: false, reason: 'terrain_impassable' };
    }
    if (TERRAIN_PROPS[targetTerrain]?.passable === false && !isUnitNaval) {
      return { success: false, reason: 'terrain_impassable' };
    }

    // Check if there's another unit at target (combat or stacking rules).
    // `getUnitAt` returns the first unit on a tile — when the attacker shares
    // its tile with an enemy, scan explicitly for the stacked enemy so a
    // same-tile attack triggers combat (getUnitAt could return the attacker).
    const isFriendlyCiv = (civId: number) =>
      civId === unit.civilizationId || this.teamManager.isTeammate(unit.civilizationId, civId);
    let targetUnit = this.getUnitAt(targetCol, targetRow);
    if (targetCol === unit.col && targetRow === unit.row) {
      const stackedEnemy = this.units.find(u => u.col === targetCol && u.row === targetRow
        && u.id !== unit.id && !isFriendlyCiv(u.civilizationId) && !u.isDefeated);
      if (stackedEnemy) targetUnit = stackedEnemy;
    }

    // A Caravan entering a city tile delivers instead of fighting its garrison.
    if (unit.type === 'caravan' && this.getCityAt(targetCol, targetRow)) {
      targetUnit = null;
    }
    if (targetUnit && !isFriendlyCiv(targetUnit.civilizationId)) {
      // A nuclear weapon is FIRED, not marched: moving one onto hostile ground
      // detonates it over everything there instead of resolving a 1v1 round
      // that its 0 defense would lose.
      if (unit.type === UNIT_TYPES.NUCLEAR) {
        const struck = this.detonateNuclear(unitId, targetCol, targetRow);
        if (this.unitTurnQueue) this.unitTurnQueue.checkUnitStatus(unitId);
        if (this.activePlayer === unit.civilizationId) {
          this.checkAndEndTurnIfNoMoves('nuclear-strike');
        }
        return {
          success: struck,
          reason: struck ? 'nuclear_strike' : 'nuclear_no_target',
          combat: true,
        };
      }
      const cityAtTarget = this.getCityAt(targetCol, targetRow);
      const civilianAttackers = new Set(['settler', 'worker', 'diplomat', 'caravan']);
      if (cityAtTarget && !isFriendlyCiv(cityAtTarget.civilizationId) && !civilianAttackers.has(unit.type)) {
        const intercepted = this.interceptCityAssaultWithNomads(unitId, unit, cityAtTarget);
        if (intercepted) return intercepted;
      }
      // Combat. combatUnit auto-declares war at its start, so we must NOT gate
      // on 'not_at_war' here — that pre-check made UI attacks impossible while
      // the civilizations were still at peace.
      const combatResult = this.combatUnit(unit, targetUnit);

      // The attacker is done after combat (moves spent, possibly destroyed).
      // Drop it from the turn queue so the queue can empty and auto-end-turn
      // can trigger. combatUnit ran its own auto-end check while the attacker
      // was still queued, so re-check once the queue is cleaned — guarded to
      // the same player's turn in case combat already ended it.
      if (this.unitTurnQueue) {
        this.unitTurnQueue.checkUnitStatus(unitId);
      }
      if (this.activePlayer === unit.civilizationId) {
        this.checkAndEndTurnIfNoMoves('combat-unit-done');
      }

      // combatUnit returns boolean success currently; normalize. `combat: true`
      // marks a fight for the GoTo executors, which must end the automated
      // order instead of auto-attacking again next turn.
      const success = !!combatResult;
      return { success, reason: success ? 'combat_victory' : 'combat_defeat', combat: true };
    }
    
    // Check if there's an enemy city at target. Caravans are EXCLUDED — they
    // may enter an enemy city to establish a trade route (they deliver and are
    // consumed); they never attack or capture.
    const targetCity = this.getCityAt(targetCol, targetRow);
    if (targetCity && !isFriendlyCiv(targetCity.civilizationId) && unit.type !== 'caravan') {
      // A nuclear weapon fired at a city detonates over it instead of
      // assaulting it like a unit that has to walk in through the gates.
      if (unit.type === UNIT_TYPES.NUCLEAR) {
        const struck = this.detonateNuclear(unitId, targetCol, targetRow);
        if (this.unitTurnQueue) this.unitTurnQueue.checkUnitStatus(unitId);
        if (this.activePlayer === unit.civilizationId) {
          this.checkAndEndTurnIfNoMoves('nuclear-strike');
        }
        return {
          success: struck,
          reason: struck ? 'nuclear_strike' : 'nuclear_no_target',
          combat: true,
        };
      }
      // Civilian units (settlers, workers, diplomats, caravans) cannot
      // attack or capture cities. Block the move — otherwise a wandering
      // settler rolls a 50/50 capture against a size-1 city (resolveCityCombat
      // treated attack 0 as strength 1 via `attack || 1`) and can wipe out an
      // opponent's capital in the ancient era.
      //
      // EXCEPTION — Scouts may attempt a "rush" on an undefended city:
      // 30% chance to slip in and capture it.  If the rush fails, the move
      // is rejected and the scout stays put.
      const isScout = unit.type === 'scout';
      const civilianTypes = new Set(['settler', 'worker', 'caravan', 'diplomat']);
      // Caravans are allowed to enter enemy cities to establish trade routes
      // (they never capture — they deliver and are consumed).
      if (civilianTypes.has(unit.type) && unit.type !== 'caravan') {
        console.log(`[moveUnit] Civilian ${unit.type} cannot attack enemy city — blocked`);
        return { success: false, reason: 'civilian_cannot_attack_city' };
      }

      // Scout rush check: only works if the city has NO defending units.
      if (isScout) {
        // A settled nomad guard gets the same chance to intercept a scout
        // before the undefended-city rush can bypass the normal assault path.
        const intercepted = this.interceptCityAssaultWithNomads(unitId, unit, targetCity);
        if (intercepted) return intercepted;

        const cityDefenders = this.units.filter(
          (u: Unit) => u.civilizationId === targetCity.civilizationId
            && u.col === targetCity.col
            && u.row === targetCity.row
            && u.isDefeated !== true
            && u.id !== unit.id,
        );
        if (cityDefenders.length > 0) {
          console.log(`[moveUnit] Scout rush blocked — city ${targetCity.name} is defended (${cityDefenders.length} unit(s))`);
          return { success: false, reason: 'city_defended' };
        }

        // 30% chance to capture an undefended city
        if (this.rng() < 0.30) {
          console.log(`[SCOUT RUSH] Scout ${unit.id} rushes ${targetCity.name} — success!`);

          // Declare war first
          if (this.diplomacyManager) {
            const dipStatus = this.diplomacyManager.getStatus(unit.civilizationId, targetCity.civilizationId);
            if (dipStatus !== 'war') {
              this.diplomacyManager.declareWar(unit.civilizationId, targetCity.civilizationId);
            }
          }

          const oldCiv = targetCity.civilizationId;

          // If city has pop ≤ 1 it's razed rather than captured.
          if ((targetCity.population || 1) <= 1) {
            this.destroyGarrisonOnCapture(targetCity, oldCiv);
            this.cities = this.cities.filter(c => c.id !== targetCity.id);
            this.markCityLost(oldCiv, unit.civilizationId);
            console.log(`[SCOUT RUSH] City ${targetCity.name} destroyed by scout rush`);
            if (targetCity.isCapital === true) {
              this.governmentManager?.ensureCapital(oldCiv);
            }
            if (this.onStateChange) {
              this.onStateChange('CITY_DESTROYED', { city: targetCity, attacker: unit });
            }
          } else {
            // Capture the city
            targetCity.population -= 1;
            this.economicManager?.fitCityToPopulation(targetCity);
            targetCity.civilizationId = unit.civilizationId;
            targetCity.buildings = targetCity.buildings ?? [];
            this.markCityLost(oldCiv, unit.civilizationId);
            if (unit.civilizationId === BARBARIAN_CIV_ID) {
              // A barbarian-held city is auto-managed (military units only) and
              // the barbarians become a faction the moment they hold it.
              targetCity.autoProduction = true;
              this.ensureBarbarianCivilization();
            }
            this.destroyBuildingsOnCapture(targetCity);
            this.plunderCityGold(oldCiv, unit.civilizationId);
            this.destroyGarrisonOnCapture(targetCity, oldCiv);
            targetCity.currentProduction = null;
            if (Array.isArray(targetCity.buildQueue)) targetCity.buildQueue.length = 0;
            targetCity.productionStored = 0;
            targetCity.productionProgress = 0;
            targetCity.capturedTurns = 5;
            if (targetCity.isCapital === true) {
              targetCity.isCapital = false;
              targetCity.buildings = stripPalaceBuildings(targetCity.buildings) as string[];
              this.governmentManager?.ensureCapital(oldCiv);
            }
            console.log(`[SCOUT RUSH] City ${targetCity.name} captured by civ ${unit.civilizationId} (pop ${targetCity.population})`);
          }

          // Spend the scout's moves
          unit.movesRemaining = 0;
          unit.hasMovedThisTurn = true;

          if (this.unitTurnQueue) {
            this.unitTurnQueue.removeUnit(unitId);
          }
          if (this.activePlayer === unit.civilizationId) {
            this.checkAndEndTurnIfNoMoves('scout-rush-captured');
          }
          if (this.onStateChange) {
            this.onStateChange('CITY_CAPTURED', {
              city: targetCity,
              capturedBy: unit.civilizationId,
              originalCiv: oldCiv,
            });
          }
          return { success: true, reason: 'scout_rush_captured', combat: true };
        }

        // Rush failed — scout cannot enter defended or contested cities
        console.log(`[SCOUT RUSH] Scout ${unit.id} rush failed on ${targetCity.name} (30% miss)`);
        return { success: false, reason: 'scout_rush_failed' };
      }

      // Attacking an enemy city declares war (mirrors combatUnit behavior).
      if (this.diplomacyManager) {
        const dipStatus = this.diplomacyManager.getStatus(unit.civilizationId, targetCity.civilizationId);
        if (dipStatus !== 'war') {
          this.diplomacyManager.declareWar(unit.civilizationId, targetCity.civilizationId);
        }
      }
      // City combat (native engine logic — the legacy Unit.attackCity API
      // is incompatible with engine plain-object units). The owner has to be
      // read BEFORE the call: resolveCityCombat flips `civilizationId` over
      // to the attacker, and the capture event needs the former owner's
      // colour for its flag.
      // A settled nomad guard may intercept the attacker before the city
      // fight. It only engages when AttackOdds says the counterattack is
      // favorable, and the city assault pauses for that combat round.
      const intercepted = this.interceptCityAssaultWithNomads(unitId, unit, targetCity);
      if (intercepted) return intercepted;

      const ownerCivId = targetCity.civilizationId;
      const outcome = this.resolveCityCombat(unit, targetCity);
      const result = outcome.result;

      // Drop the spent/destroyed attacker from the turn queue so the queue can
      // empty and auto-end-turn can trigger after attacking a city.
      if (this.unitTurnQueue) {
        if (result === 'captured' || result === 'city_destroyed') {
          this.unitTurnQueue.removeUnit(unitId); // attacker consumed
        } else {
          this.unitTurnQueue.checkUnitStatus(unitId); // attacker spent (moves 0)
        }
      }
      if (this.activePlayer === unit.civilizationId) {
        this.checkAndEndTurnIfNoMoves('city-combat-done');
      }

      if (result === 'captured') {
        // In this clone the attacker survives city capture.
        // Set moves to 0 so the unit is spent for this turn.
        unit.movesRemaining = 0;
        unit.hasMovedThisTurn = true;
        if (this.onStateChange) {
          // Civ I spoils of war: the libraries of a surviving city are
          // plundered for one technology the conqueror did not know.
          const spoils = this.plunderTechOnCapture(unit.civilizationId, ownerCivId);
          this.onStateChange('CITY_CAPTURED', {
            city: targetCity,
            capturedBy: unit.civilizationId,
            originalCiv: ownerCivId,
            techId: spoils?.techId,
            techName: spoils?.techName,
          });
        }
        return { success: true, reason: 'city_captured', combat: true };
      }
      if (result === 'hit') {
        if (this.onStateChange) {
          this.onStateChange('CITY_ATTACKED', {
            city: targetCity,
            attacker: unit,
            result: { cityHit: true },
            attackerDamage: outcome.attackerDamage,
            defenderDamage: outcome.defenderDamage,
          });
        }
        return { success: true, reason: 'city_damaged', combat: true };
      }
      // Attacker survived (or city was destroyed by attacker — treat as captured)
      if (result === 'city_destroyed') {
        // Unit survives — just spend its moves for this turn.
        unit.movesRemaining = 0;
        unit.hasMovedThisTurn = true;
        if (this.onStateChange) {
          // No spoils here: a razed city has no libraries left to plunder.
          this.onStateChange('CITY_CAPTURED', {
            city: targetCity,
            capturedBy: unit.civilizationId,
            originalCiv: ownerCivId,
          });
        }
        return { success: true, reason: 'city_captured', combat: true };
      }
      // Failed assault: the attacker took counter-damage. Emit the event even
      // though the city was not hit, so the player sees the fight and its
      // damage popup instead of a silent no-op.
      if (this.onStateChange) {
        this.onStateChange('CITY_ATTACKED', {
          city: targetCity,
          attacker: unit,
          result: { cityHit: false },
          attackerDamage: outcome.attackerDamage,
          defenderDamage: 0,
        });
      }
      return { success: false, reason: 'attack_failed', combat: true };
    }

    // Move the unit — Civ1 terrain cost, discounted by road (1/3) / railroad (~free).
    const moveCost = this.getMoveCost(targetTile);

    // Civ1 "Minimum 1 Move": a fresh unit may always make its first move even
    // into heavy terrain (cost > moves); that move consumes all its points.
    if (this.canUnitAffordMove(unit, moveCost)) {
      const fromCol = unit.col;
      const fromRow = unit.row;

      // A settler that walks away abandons any in-progress improvement work
      // (Civ1: construction requires the settler to stay on the tile).
      if (unit.workTarget) {
        console.log(`[GameEngine] Unit ${unit.id} abandoned ${unit.workTarget} work by moving`);
        unit.workTarget = null;
        unit.workTurns = 0;
      }

      unit.col = targetCol;
      unit.row = targetRow;
      // Moving breaks fortification and wakes the unit (Civ1): a sleeping unit
      // that the player orders somewhere has acted, so it must not stay
      // flagged asleep (it would be skipped again next turn).
      unit.isFortified = false;
      unit.isSleeping = false;
      // Standard case: subtract the tile cost. Civ1 exception case: the tile
      // cost more than we had left, so the (forced) move spends everything.
      unit.movesRemaining = (unit.movesRemaining || 0) >= moveCost
        ? (unit.movesRemaining || 0) - moveCost
        : 0;
      // The unit has now executed a move this turn — the Minimum-1-Move
      // exception no longer applies to subsequent moves.
      unit.hasMovedThisTurn = true;

      // Ferry transport: every passenger travels with the ship (its tile is
      // always the ferry's tile while embarked).
      for (const cargoId of this.getFerryCargo(unit)) {
        const passenger = this.units.find((u) => u.id === cargoId);
        if (passenger) {
          passenger.col = unit.col;
          passenger.row = unit.row;
        }
      }

      // Civ1 village (goody hut) resolution — a military unit entering the
      // tile claims the village and rolls an outcome.
      this.resolveVillage(unit, targetTile);

      // Civ1 trade route: a Caravan that reaches a city tile delivers now
      // (consumes the caravan, pays gold + science, opens a permanent route).
      if (unit.type === 'caravan' && this.canEstablishTradeRoute(unit.id)) {
        this.establishTradeRoute(unit.id);
      }

      // Trade Ship: arriving at a (different) harbour city opens the
      // repeating run between it and the ship's home harbour — the ship
      // itself is not consumed.
      if (unit.type === 'trade_ship' && this.canEstablishTradeShipRoute(unit.id)) {
        this.establishTradeShipRoute(unit.id);
      }

      // Update turn done status
      this.updateUnitTurnsDoneFlag(unit);

      // Log movement
      debugLog(`[MOVEMENT] ${unit.type} (${unit.id}) moved from (${fromCol},${fromRow}) to (${targetCol},${targetRow}), moveCost: ${moveCost}, moves remaining: ${unit.movesRemaining}`);

      // Reveal area around the unit immediately after moving so automated moves explore
      try {
        // Determine sight range (unit may define it, otherwise check UNIT_PROPS, default to 1)
        let sightRange = 1; // Default to 1 tile radius
        if (typeof unit.sightRange === 'number') sightRange = unit.sightRange;
        else if (UNIT_PROPS && UNIT_PROPS[String(unit.type).toLowerCase()] && typeof UNIT_PROPS[String(unit.type).toLowerCase()].sightRange === 'number') {
          sightRange = UNIT_PROPS[String(unit.type).toLowerCase()].sightRange;
        }
        // Silk Road: the owner's units see one tile further.
        sightRange += this.wonderEffects?.visionBonus(unit.civilizationId) ?? 0;

        // Ensure sight range is valid (non-negative)
        if (sightRange < 0) sightRange = 0;

        if (this.revealArea) {
          // A unit's sight lights ITS OWNER's fog — never the active
          // player's. The default viewer (`activePlayer`) is whoever's turn
          // happens to run the move, and the round hook runs BEFORE the turn
          // flips: a nomad rider or a travelling bazaar stepping across the
          // map would otherwise paint the HUMAN's explored set with ground
          // nobody on their side ever walked (the reported "fog is gray where
          // I have never been").
          this.revealArea(unit.col, unit.row, sightRange, unit.civilizationId);
        }
      } catch (e) {
        // Non-fatal: continue movement even if reveal fails
        console.warn('[GameEngine] revealArea after move failed', e);
      }

      // Trigger state update
      if (this.onStateChange) {
        this.onStateChange('UNIT_MOVED', { unit, targetCol, targetRow });
      }

      // Check unit status in the turn queue (may advance to next unit)
      if (this.unitTurnQueue) {
        this.unitTurnQueue.checkUnitStatus(unitId);
      }

      // Check if turn should end automatically
      this.checkAndEndTurnIfNoMoves('unit-moved');

      return { success: true };
    }

    return { success: false, reason: 'insufficient_moves' };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Civ1 villages (goody huts)
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Scatter Civ1 villages (goody huts) across the map after civilizations have
   * been created. Villages never spawn on water, mountains, special-resource
   * tiles (oasis, gold, …), or within 2 tiles of a starting settler; at most
   * one village per tile.
   */
  private placeVillages(): void {
    if (!this.map || !this.map.tiles) return;
    const { width, height, tiles } = this.map;

    // Keep villages away from starting settler placements (2-tile radius).
    const protectedTiles = new Set<string>();
    for (const unit of this.units) {
      if (unit.type !== 'settler') continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const c = unit.col + dc;
          const r = unit.row + dr;
          if (c >= 0 && c < width && r >= 0 && r < height) protectedTiles.add(`${c},${r}`);
        }
      }
    }

    const target = Math.max(1, Math.floor((width * height) / 150));
    let placed = 0;
    let attempts = 0;
    while (placed < target && attempts < target * 40) {
      attempts++;
      const tile = tiles[Math.floor(this.rng() * tiles.length)];
      if (!tile || tile.village) continue;
      const type = String(tile.type ?? tile.terrain);
      if (type === Constants.TERRAIN.OCEAN || type === Constants.TERRAIN.MOUNTAINS || type === TERRAIN_TYPES.RIVER) continue;
      if (tile.resource) continue; // Civ1: never override special resource tiles (oasis, gold, …)
      if (protectedTiles.has(`${tile.col},${tile.row}`)) continue;
      tile.village = true;
      placed++;
    }
    console.log(`[VILLAGE] Placed ${placed} villages on ${width}x${height} map`);
  }

  /**
   * Remember that a civilization owns a city — the gate for the village
   * comeback roll (see `Civilization.hadCity`). Called wherever a city is
   * founded, captured or flipped, so the flag survives every way an empire
   * can be built back up.
   */
  markCityOwned(civId: number): void {
    const civ = this.civilizations[civId];
    if (civ) civ.hadCity = true;
  }

  /**
   * Resolve a village (goody hut) when a LAND unit enters its tile.
   *  - Any land unit triggers and consumes the hut: military, settler,
   *    worker, caravan, diplomat, even barbarians (Civ1 "any land unit").
   *  - Air units fly over untouched (they are not land units).
   *  - The outcome is rolled from the Civ1 pool (equal weight):
   *    Advanced Tribe, Scroll of Ancient Wisdom, Valuable Metals, Friendly
   *    Mercenaries, or Barbarian Ambush. Invalid rolls (city adjacency for
   *    Advanced Tribe, no researchable tech for Scroll) are re-rolled.
   *  - A village never turns into a city for a NON-settler unit: only a
   *    settler's hut can roll the Advanced Tribe (new settlement) outcome.
   *  - Civ1 "NONE" hack: when a SETTLER triggers the hut and rolls a new
   *    unit, the reward is a Settler with a NONE home city.
   */
  private resolveVillage(unit: Unit, tile: MapTile | null): void {
    if (!tile?.village) return;
    const props = UNIT_PROPS[String(unit.type)];
    const isAir = props?.type === 'air';

    // Civ1: only land units trigger a village — air units pass over untouched.
    if (isAir) return;

    // The hut is consumed — and disappears from the map — the instant it is
    // triggered. The result message still pops for the human player, but the
    // village graphic is already gone.
    tile.village = false;

    // A civilization that has lost EVERY city gets the hut's comeback roll
    // first: what it needs most — a city to rule, or a settler to found one —
    // before the ordinary Civ1 pool sees the rest of the chances. The gate is
    // `hadCity`: a civ that never owned one (the opening turn) still rolls the
    // ordinary pool, and barbarians/nomads own no cities at all.
    const civ = this.civilizations[unit.civilizationId];
    if (civ?.hadCity === true
      && !this.cities.some((city) => city.civilizationId === unit.civilizationId)) {
      const comeback = this.rng();
      if (comeback < VILLAGE_CITYLESS_SETTLER_CHANCE) {
        const unitName = UNIT_PROPS['settler']?.name ?? 'settler';
        this.createUnit(unit.civilizationId, 'settler', unit.col, unit.row);
        this.emitVillageResult(unit, {
          outcome: VILLAGE_OUTCOME.FRIENDLY_MERCENARIES,
          unitType: 'settler',
          unitName,
        });
        return;
      }
      if (comeback < VILLAGE_CITYLESS_SETTLER_CHANCE + VILLAGE_CITYLESS_CITY_CHANCE
        && this.canPlaceCityAt(unit.col, unit.row, unit.civilizationId)) {
        const city = this.foundTribeCity(unit);
        if (city) {
          this.emitVillageResult(unit, {
            outcome: VILLAGE_OUTCOME.ADVANCED_TRIBE,
            cityName: city.name,
          });
          return;
        }
      }
      // Missed the roll, or the tile cannot hold a city: the ordinary pool
      // decides the remaining chances below.
    }

    for (let attempt = 0; attempt < 10; attempt++) {
      const outcome = VILLAGE_OUTCOMES[Math.floor(this.rng() * VILLAGE_OUTCOMES.length)];
      switch (outcome) {
        case VILLAGE_OUTCOME.ADVANCED_TRIBE: {
          // Only a SETTLER's hut can become a new city — a military or other
          // non-settler unit finding a village never founds a city, so re-roll
          // it into one of the other outcomes.
          if (String(unit.type) !== 'settler') continue;
          // Re-roll when on or adjacent to an existing city, or when the tile
          // would break the founding rule — a hut must not become the way an
          // AI sneaks a city into its own city's radius.
          if (this.isTileAdjacentToCity(unit.col, unit.row)) continue;
          if (!this.canPlaceCityAt(unit.col, unit.row, unit.civilizationId)) continue;
          const city = this.foundTribeCity(unit);
          this.emitVillageResult(unit, { outcome, cityName: city?.name });
          return;
        }
        case VILLAGE_OUTCOME.SCROLL_OF_ANCIENT_WISDOM: {
          const techId = this.pickFreeTech(unit.civilizationId);
          if (!techId) continue; // re-roll when no tech is available
          const techName = this.technologies.find((t) => t.id === techId)?.name ?? techId;
          this.grantTech(unit.civilizationId, techId);
          this.emitVillageResult(unit, { outcome, techId, techName });
          return;
        }
        case VILLAGE_OUTCOME.VALUABLE_METALS: {
          const goldAmount = this.rollVillageGold();
          this.addGoldToCiv(unit.civilizationId, goldAmount);
          this.emitVillageResult(unit, { outcome, goldAmount });
          return;
        }
        case VILLAGE_OUTCOME.FRIENDLY_MERCENARIES: {
          // Civ1 "NONE" hack: a settler that triggers a hut and rolls a new
          // unit is rewarded with a Settler that has a NONE home city (and
          // costs 0 food/shield maintenance).
          const isSettlerTrigger = String(unit.type) === 'settler';
          const unitType = isSettlerTrigger
            ? 'settler'
            : this.pickStrongestBuildableUnit(unit.civilizationId);
          const unitName = UNIT_PROPS[unitType]?.name ?? unitType;
          this.createUnit(unit.civilizationId, unitType, unit.col, unit.row);
          this.emitVillageResult(unit, { outcome, unitType, unitName });
          return;
        }
        case VILLAGE_OUTCOME.BARBARIANS: {
          const barbarianCount = this.spawnBarbarians(unit);
          this.emitVillageResult(unit, { outcome, barbarianCount });
          return;
        }
        default:
          continue;
      }
    }

    // Re-roll budget exhausted — grant gold as a safe fallback.
    const goldAmount = this.rollVillageGold();
    this.addGoldToCiv(unit.civilizationId, goldAmount);
    this.emitVillageResult(unit, { outcome: 'valuable_metals', goldAmount });
  }

  /** Roll a Civ1 Valuable Metals payout: 25, 50, or 100 gold. */
  private rollVillageGold(): number {
    return VILLAGE_GOLD_AMOUNTS[Math.floor(this.rng() * VILLAGE_GOLD_AMOUNTS.length)] ?? 50;
  }

  /** Whether the tile at (col,row) is on or adjacent to an existing city. */
  private isTileAdjacentToCity(col: number, row: number): boolean {
    return this.cities.some(
      (city) => !!this.squareGrid && this.squareGrid.squareDistance(col, row, city.col, city.row) <= 1,
    );
  }

  /**
   * Create a city from an Advanced Tribe village: 1 population plus a random
   * free building (Barracks, Granary, Temple, or nothing).
   */
  private foundTribeCity(unit: Unit): City | null {
    const civId = unit.civilizationId;
    const civ = this.civilizations[civId];
    if (!civ) return null;
    const cityName = this.getNextCityName(civId);
    const building = VILLAGE_FREE_BUILDINGS[Math.floor(this.rng() * VILLAGE_FREE_BUILDINGS.length)];
    const city: City = {
      id: this.nextCityId(civId),
      name: cityName,
      civilizationId: civId,
      col: unit.col,
      row: unit.row,
      population: 1,
      production: 0,
      food: 0,
      gold: 0,
      science: 0,
      isCapital: this.cities.filter((c) => c.civilizationId === civId).length === 0,
      buildings: building ? [building] : [],
      yields: { food: 2, production: 1, trade: 0 },
      foodStored: 0,
      foodNeeded: 20,
      productionStored: 0,
      productionProgress: 0,
      currentProduction: civ.isHuman
        ? { type: 'unit', itemType: 'warrior', name: 'Warrior', cost: 10 }
        : this.pickInitialAIProduction(civId),
      buildQueue: [],
      autoProduction: true, // New cities default to Auto Production ON
    };
    this.markCityOwned(civId);
    this.cities.push(city);

    if (city.isCapital) {
      this.governmentManager?.designateCapital(civId, city);
    }
    if (this.autoProduction && city.autoProduction) {
      this.autoProduction.ensureProductionQueue(city.id);
    }
    if (this.onStateChange) {
      this.onStateChange('CITY_FOUNDED', { city, source: 'village' });
    }
    return city;
  }

  /**
   * Random tech the civ can research right now (prerequisites met, not yet
   * owned) — no prerequisite skipping. Null when nothing is available.
   */
  /** A random technology the civ could research right now, or null. */
  public pickFreeTech(civId: number): string | null {
    const civ = this.civilizations[civId];
    if (!civ) return null;
    const available = AIResearch.getAvailableTechnologies(civ);
    if (available.length === 0) return null;
    return available[Math.floor(this.rng() * available.length)];
  }

  /** Add a researched tech to a civ (free from a village or the nomads) and refresh the tree. */
  public grantTech(civId: number, techId: string): void {
    const civ = this.civilizations[civId];
    if (!civ) return;
    if (Array.isArray(civ.technologies) && !civ.technologies.includes(techId)) {
      civ.technologies.push(techId);
    }
    this.updateTechnologyAvailability();
    console.log(`[VILLAGE] Civ ${civId} granted free tech: ${techId}`);
  }

  /** Add gold to a civilization's treasury. */
  private addGoldToCiv(civId: number, amount: number): void {
    const civ = this.civilizations[civId];
    if (!civ) return;
    civ.resources = civ.resources ?? { food: 0, production: 0, trade: 0, science: 0, gold: 0 };
    civ.resources.gold = (civ.resources.gold ?? 0) + amount;
    console.log(`[VILLAGE] Civ ${civId} received ${amount} gold (total ${civ.resources.gold})`);
  }

  /**
   * Strongest military unit type the civ can currently build (highest attack,
   * tie-broken by defense). Air units and civilians are excluded.
   */
  private pickStrongestBuildableUnit(civId: number): string {
    const civ = this.civilizations[civId];
    const civTechs = new Set(civ && Array.isArray(civ.technologies) ? civ.technologies : []);
    const civilians = new Set(['settler', 'worker', 'caravan', 'diplomat', 'ferry']);
    let best: { type: string; attack: number; defense: number } | null = null;
    for (const [type, props] of Object.entries(UNIT_PROPS)) {
      if (!props) continue;
      if (props.type === 'air') continue;
      if (civilians.has(type)) continue;
      if ((props.attack || 0) <= 0) continue;
      const requires = (props as { requires?: string | null }).requires;
      if (requires && !civTechs.has(requires)) continue;
      const attack = props.attack || 0;
      const defense = props.defense || 0;
      if (!best || attack > best.attack || (attack === best.attack && defense > best.defense)) {
        best = { type, attack, defense };
      }
    }
    return best ? best.type : 'warrior';
  }

  /**
   * Spawn a Civ1 Barbarian Ambush: 1–3 barbarians (Warrior or Legion, equal
   * chance) on random adjacent land tiles, hostile to everyone. Each barbarian
   * that spawns adjacent to the triggering unit attacks it immediately (same
   * turn) — unless the trigger is itself a barbarian (the horde does not turn
   * on its own). Returns the number of barbarians spawned.
   */
  private spawnBarbarians(triggerUnit: Unit): number {
    const neighbors = this.squareGrid
      ? this.squareGrid.getNeighbors(triggerUnit.col, triggerUnit.row)
      : [];
    const spots: Array<{ col: number; row: number }> = [];
    for (const n of neighbors) {
      const tile = this.getTileAt(n.col, n.row);
      if (!tile) continue;
      const type = String(tile.type ?? tile.terrain);
      if (type === Constants.TERRAIN.OCEAN || type === Constants.TERRAIN.MOUNTAINS) continue;
      if (this.getUnitAt(n.col, n.row)) continue;
      if (this.getCityAt(n.col, n.row)) continue;
      spots.push({ col: n.col, row: n.row });
    }
    // Shuffle and pick 2–4 (or as many as are free).
    for (let i = spots.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [spots[i], spots[j]] = [spots[j], spots[i]];
    }
    const count = Math.min(
      VILLAGE_BARBARIAN_MIN + Math.floor(this.rng() * (VILLAGE_BARBARIAN_MAX - VILLAGE_BARBARIAN_MIN + 1)),
      spots.length,
    );
    for (let i = 0; i < count; i++) {
      const type = VILLAGE_BARBARIAN_TYPES[Math.floor(this.rng() * VILLAGE_BARBARIAN_TYPES.length)];
      this.createUnit(BARBARIAN_CIV_ID, type, spots[i].col, spots[i].row);
    }

    // Barbarians act immediately: attack the triggering unit while it is still
    // on the village tile (they spawn adjacent to it). A barbarian trigger is
    // exempt — the horde never turns on its own kind.
    if (triggerUnit.civilizationId === BARBARIAN_CIV_ID) return count;
    const target = this.units.find((u) => u.id === triggerUnit.id);
    if (target) {
      const barbarians = this.units.filter((u) => u.civilizationId === BARBARIAN_CIV_ID);
      for (const barbarian of barbarians) {
        if ((target as { isDefeated?: boolean }).isDefeated) break; // triggering unit fell
        const dist = this.squareGrid
          ? this.squareGrid.squareDistance(barbarian.col, barbarian.row, target.col, target.row)
          : Infinity;
        if (dist === 1) {
          this.combatUnit(barbarian, target);
        }
      }
    }
    return count;
  }

  /** Emit a village encounter for the UI (human-only modal shown downstream). */
  private emitVillageResult(unit: Unit, result: Omit<VillageResult, 'civId' | 'col' | 'row'>): void {
    if (this.onStateChange) {
      this.onStateChange('VILLAGE_RESULT', {
        ...result,
        civId: unit.civilizationId,
        col: unit.col,
        row: unit.row,
      });
    }
  }

  /**
   * DEV/TEST ONLY — pose opposing pairs of units on the map, ready to fight.
   *
   * Launched by the `?combatlab` dev-mode URL and driven by the Playwright
   * `e2e/combat.spec.ts` spec, so a battle can be exercised without playing
   * through the setup wizard. Each scenario spawns one attacker (civ 0) and
   * one defender (civ 1) on adjacent, terrain-neutral land tiles:
   *
   *   1. scout   vs riflemen  — a weak attacker must NOT overrun (wound only)
   *   2. legion  vs warrior   — a stronger attacker overruns decisively
   *   3. cavalry vs archer    — another decisive overrun
   *
   * Units are identified by ids prefixed `lab_<index>_<attacker|defender>`.
   * Returns the number of scenarios placed.
   */
  setupCombatScenario(): number {
    const attackerCiv = this.civilizations[0]?.id ?? 0;
    const defenderCiv = this.civilizations[1]?.id ?? attackerCiv;

    const scenarios: Array<{ attacker: string; defender: string }> = [
      { attacker: 'scout', defender: 'riflemen' },
      { attacker: 'legion', defender: 'warrior' },
      { attacker: 'cavalry', defender: 'archer' },
    ];

    const pairs = this.findCombatLabPairs(scenarios.length);
    scenarios.forEach((scenario, index) => {
      const pair = pairs[index];
      if (!pair) return;
      this.spawnCombatLabUnit(attackerCiv, scenario.attacker, `lab_${index}_attacker`, pair.from);
      this.spawnCombatLabUnit(defenderCiv, scenario.defender, `lab_${index}_defender`, pair.to);
    });

    console.log(`[COMBAT-LAB] Placed ${pairs.length}/${scenarios.length} combat scenarios`);
    return pairs.length;
  }

  /**
   * Find adjacent pairs of free, terrain-neutral land tiles for the combat lab.
   * Terrain with a defense multiplier above 1 is skipped so the prepared fights
   * behave independently of where the map generator placed them.
   */
  private findCombatLabPairs(count: number): Array<{
    from: { col: number; row: number };
    to: { col: number; row: number };
  }> {
    const pairs: Array<{ from: { col: number; row: number }; to: { col: number; row: number } }> = [];
    if (!this.map || !this.squareGrid) return pairs;

    for (let row = 1; row < this.map.height - 1 && pairs.length < count; row++) {
      for (let col = 1; col < this.map.width - 1 && pairs.length < count; col++) {
        if (!this.isCombatLabTileFree(col, row)) continue;
        for (const neighbour of this.squareGrid.getNeighbors(col, row)) {
          if (!this.isCombatLabTileFree(neighbour.col, neighbour.row)) continue;
          pairs.push({ from: { col, row }, to: { col: neighbour.col, row: neighbour.row } });
          break;
        }
      }
    }
    return pairs;
  }

  /** A tile the combat lab may use: free, passable land with no defense bonus. */
  private isCombatLabTileFree(col: number, row: number): boolean {
    const tile = this.getTileAt(col, row);
    if (!tile) return false;
    if (this.isWaterTerrain(tile)) return false;
    const terrain = this.getTerrainKey(tile);
    if (TERRAIN_PROPS[terrain]?.passable === false) return false;
    if ((TERRAIN_PROPS[terrain]?.defense ?? 1) > 1) return false;
    if (this.getUnitAt(col, row) || this.getCityAt(col, row)) return false;
    // Include defeated units (getUnitAt skips them) so ghosts are not reused.
    if (this.units.some((u) => u.col === col && u.row === row)) return false;
    return true;
  }

  /** Spawn a fully-statted combat-lab unit (real UNIT_PROPS values). */
  private spawnCombatLabUnit(
    civilizationId: number,
    type: string,
    id: string,
    pos: { col: number; row: number },
  ): void {
    const props = UNIT_PROPS[type];
    if (!props) return;
    const unit: Unit = {
      id,
      type,
      civilizationId,
      col: pos.col,
      row: pos.row,
      health: 100,
      hitPoints: props.hitPoints ?? 2,
      maxHitPoints: props.hitPoints ?? 2,
      movesRemaining: props.movement || 1,
      maxMoves: props.movement || 1,
      hasMovedThisTurn: false,
      ...createRookieRankState(),
      attack: props.attack || 0,
      defense: props.defense || 1,
      maintenance: 0,
      name: props.name || type,
      icon: props.icon || '⚔️',
      orders: null,
      homeCityId: null,
      isFortified: false,
      isSleeping: false,
      isSkipped: false,
      areTurnsDone: false,
    };
    this.units.push(unit);
  }

  /**
   * Detonate a nuclear weapon over (targetCol, targetRow).
   *
   * A nuke is NOT a combat round: it is a one-shot area weapon. Everything
   * FOREIGN inside the blast dies, every foreign city in it is halved and
   * stripped of its walls, and the warhead is consumed. Own units are spared,
   * so the weapon can be dropped on a city a besieging army stands next to
   * without friendly fire making it a liability.
   *
   * Returns true only when a warhead was actually spent, so callers (the AI's
   * per-unit loop, `moveUnit`) can tell a strike from a rejected order.
   */
  /**
   * Whether an SDI Defense covers a tile: any city with SDI within
   * `SDI_COVERAGE_RADIUS` tiles of it. Public for the AI, which must not
   * waste a 160-shield warhead on a shielded target.
   *
   * Conservative by design: interception itself is probabilistic (70% per
   * engagement) and budgeted, but the AI treats coverage as a hard no — a
   * warhead aimed at a shield is a warhead probably lost.
   */
  isCoveredBySDI(targetCol: number, targetRow: number, firerId?: number): boolean {
    const grid = this.squareGrid;
    if (!grid) return false;
    // The battery is the declared `missileDefense` effect (SDI Defense), not
    // its building id: any future interceptor counts the same way. A firer's
    // own team's batteries are not a threat to its warhead.
    return this.cities.some(
      (c) => cityBuildingEffects(c).missileDefense
        && (firerId === undefined || !this.teamManager.isTeammate(firerId, c.civilizationId))
        && grid.chebyshevDistance(c.col, c.row, targetCol, targetRow) <= SDI_COVERAGE_RADIUS,
    );
  }

  /**
   * Every foreign SDI battery whose umbrella the missile's flight crosses —
   * over the target or anywhere along its path — nearest the launch point
   * first. A warhead aimed past a shielded city dies on the way in, not just
   * one aimed at it: each city needs its own SDI because umbrellas, not the
   * target, do the killing.
   */
  private sdiBatteriesAlongPath(
    firerId: number,
    launchCol: number,
    launchRow: number,
    targetCol: number,
    targetRow: number,
  ): City[] {
    const grid = this.squareGrid;
    if (!grid) return [];
    const dx = targetCol - launchCol;
    const dy = targetRow - launchRow;
    const length = Math.max(1, Math.hypot(dx, dy));
    // Sample the flight every half tile so the test matches the umbrella
    // exactly (chebyshev, like `isCoveredBySDI`) instead of approximating it.
    const steps = Math.ceil(length * 2);
    const batteries: Array<{ city: City; along: number }> = [];
    for (const city of this.cities ?? []) {
      if (city.civilizationId === firerId) continue;
      // A locked teammate's battery is on our side of the war.
      if (this.teamManager.isTeammate(firerId, city.civilizationId)) continue;
      if (!cityBuildingEffects(city).missileDefense) continue;
      let closest = Number.POSITIVE_INFINITY;
      let closestT = 0;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const col = launchCol + dx * t;
        const row = launchRow + dy * t;
        const dist = grid.chebyshevDistance(city.col, city.row, col, row);
        if (dist < closest) {
          closest = dist;
          closestT = t;
        }
      }
      if (closest <= SDI_COVERAGE_RADIUS) batteries.push({ city, along: closestT });
    }
    batteries.sort((a, b) => a.along - b.along);
    return batteries.map((b) => b.city);
  }

  /**
   * Try to kill an incoming warhead before it lands.
   *
   * Each battery along the flight gets one engagement if it has budget left
   * this round (`SDI_ENGAGEMENTS_PER_ROUND` per battery), at
   * `SDI_INTERCEPT_CHANCE` each. Seeded per (warhead, battery, round), so the
   * same raid resolves identically. Returns the battery that made the kill,
   * or null when the missile gets through — whether by dodging every laser
   * or by arriving after the budget ran dry (saturation).
   */
  private trySdiIntercept(
    unit: Unit,
    launchCol: number,
    launchRow: number,
    targetCol: number,
    targetRow: number,
  ): City | null {
    const round = this.roundManager?.getRoundNumber?.() ?? 0;
    for (const city of this.sdiBatteriesAlongPath(
      unit.civilizationId, launchCol, launchRow, targetCol, targetRow,
    )) {
      const key = `${city.id}:${round}`;
      if ((this.sdiEngagements.get(key) ?? 0) >= SDI_ENGAGEMENTS_PER_ROUND) continue;
      this.sdiEngagements.set(key, (this.sdiEngagements.get(key) ?? 0) + 1);
      const roll = seededNoise([unit.id, city.id, round]) * 50 + 50;
      if (roll < SDI_INTERCEPT_CHANCE * 100) return city;
    }
    return null;
  }

  detonateNuclear(unitId: string, targetCol: number, targetRow: number): boolean {
    const unit = this.units.find((u) => u.id === unitId);
    if (!unit || unit.isDefeated === true) return false;
    if (unit.type !== UNIT_TYPES.NUCLEAR) return false;
    const grid = this.squareGrid;
    if (!grid?.isValidSquare(targetCol, targetRow)) return false;

    // Launch position: a warhead aboard a submarine fires FROM the hull
    // (Civ1 sneak strike from sea) — anything else fires from its own tile.
    // Embarked passengers get no moves at turn start, so the moves gate only
    // applies to unembarked warheads; the sub already paid the sailing.
    let launchCol = unit.col;
    let launchRow = unit.row;
    if (unit.embarkedOn) {
      const hull = this.units.find((u) => u.id === unit.embarkedOn && !u.isDefeated);
      if (!hull || hull.type !== UNIT_TYPES.SUBMARINE || hull.civilizationId !== unit.civilizationId) return false;
      launchCol = hull.col;
      launchRow = hull.row;
    } else if ((unit.movesRemaining ?? 0) <= 0) {
      return false;
    }

    // Civ1 range: a warhead flies 16 tiles from its launch point. Without this
    // gate every nuke was map-wide and submarines were pointless; with it the
    // sneak-sub-to-the-coast tactic is the only way to hit overseas targets.
    const nukeRange = UNIT_PROPS[UNIT_TYPES.NUCLEAR]?.movement ?? 16;
    if (grid.chebyshevDistance(launchCol, launchRow, targetCol, targetRow) > nukeRange) return false;

    const inBlast = (col: number, row: number) =>
      grid.chebyshevDistance(col, row, targetCol, targetRow) <= NUCLEAR_BLAST_RADIUS;

    // Something foreign has to be under the blast: an enemy unit or an enemy
    // city. Nuking empty ground would spend the only warhead the civ owns.
    const isFriendly = (civId: number) =>
      civId === unit.civilizationId || this.teamManager.isTeammate(unit.civilizationId, civId);
    const targetCity = this.cities.find(
      (c) => !isFriendly(c.civilizationId) && inBlast(c.col, c.row),
    );
    const targetUnit = this.units.find(
      (u) => !u.isDefeated && !isFriendly(u.civilizationId) && inBlast(u.col, u.row),
    );
    if (!targetCity && !targetUnit) return false;

    const targetCivId = (targetCity ?? targetUnit)!.civilizationId;
    // Cannot nuke a locked teammate, even if a blast would also catch an
    // enemy next to them: the warhead is aimed at the ally, not the enemy.
    if (this.teamManager.isTeammate(unit.civilizationId, targetCivId)) return false;

    // SDI hard refusal: a warhead aimed at anything covered by an umbrella
    // is spent on contact (see `trySdiIntercept`), so the engine refuses to
    // launch at all — no declaration, no consumption — and leaves the warhead
    // in inventory. The AI already vetoes these via `scoreNuclearTarget(...,
    // sdiCovered)`; this is the engine's own last line on the same rule.
    if (this.isCoveredBySDI(targetCol, targetRow, unit.civilizationId)) return false;

    // Firing is an act of war, exactly like walking into the enemy — so the
    // declaration (and its log/toast) happens on the launch, even on a
    // surprise first strike, and even when the missile never arrives.
    if (this.diplomacyManager && unit.civilizationId >= 0 && targetCivId >= 0) {
      const status = this.diplomacyManager.getStatus(unit.civilizationId, targetCivId);
      if (status !== 'war') {
        this.diplomacyManager.declareWar(unit.civilizationId, targetCivId);
        this.onStateChange?.('WAR_DECLARED', {
          aggressorId: unit.civilizationId,
          targetId: targetCivId,
        });
      }
    }

    // SDI Defense: foreign batteries whose umbrella the flight crosses — over
    // the target or anywhere along its path — engage the warhead at 70% each
    // until their per-round budget runs dry. A killed warhead is SPENT: the
    // missile dies mid-air, so probing a shield costs the warhead.
    const interceptor = this.trySdiIntercept(unit, launchCol, launchRow, targetCol, targetRow);
    if (interceptor) {
      this.units = this.units.filter((u) => u.id !== unit.id);
      this.unitTurnQueue?.removeUnit(unit.id);
      this.onStateChange?.('UNIT_REMOVED', { unit });
      this.log(
        'nuclear',
        `🛡️ SDI intercept over ${interceptor.name}: ${this.civilizations?.[unit.civilizationId]?.name ?? unit.civilizationId}'s warhead destroyed mid-air`,
        {
          civilizationId: unit.civilizationId,
          action: 'nuclear_intercepted',
          col: targetCol,
          row: targetRow,
          interceptorCivId: interceptor.civilizationId,
          cityId: interceptor.id,
        },
      );
      this.onStateChange?.('NUCLEAR_INTERCEPTED', {
        fromCivId: unit.civilizationId,
        interceptorCivId: interceptor.civilizationId,
        cityId: interceptor.id,
        cityName: interceptor.name,
        col: targetCol,
        row: targetRow,
      });
      this.checkAndEndTurnIfNoMoves('nuclear-intercepted');
      return true;
    }

    // 1. Everything foreign inside the blast dies. Embarked troops share their
    //    hull's tile, so a loaded ferry and its cargo go down together.
    const killed = this.units.filter(
      (u) =>
        u.id !== unit.id &&
        !u.isDefeated &&
        u.civilizationId !== unit.civilizationId &&
        !this.teamManager.isTeammate(unit.civilizationId, u.civilizationId) &&
        inBlast(u.col, u.row),
    );

    // 2. Cities in the blast lose half their population and their walls. A
    //    city driven to zero is razed outright.
    const razed: City[] = [];
    const damaged: Array<{ city: City; before: number; after: number }> = [];
    for (const city of this.cities) {
      if (city.civilizationId === unit.civilizationId) continue;
      if (this.teamManager.isTeammate(unit.civilizationId, city.civilizationId)) continue;
      if (!inBlast(city.col, city.row)) continue;
      const before = Math.max(1, city.population ?? 1);
      city.buildings = stripDefensiveBuildings(city.buildings) as string[];
      const after = Math.floor(before / 2);
      if (after <= 0) {
        razed.push(city);
        continue;
      }
      city.population = after;
      this.economicManager?.fitCityToPopulation(city);
      damaged.push({ city, before, after });
    }

    // 3a. Nuclear pollution: the targeted tile and surrounding land tiles fill
    //     with pollution until a Settler cleans them up.
    for (let dc = -NUCLEAR_BLAST_RADIUS; dc <= NUCLEAR_BLAST_RADIUS; dc++) {
      for (let dr = -NUCLEAR_BLAST_RADIUS; dr <= NUCLEAR_BLAST_RADIUS; dr++) {
        const c = targetCol + dc;
        const r = targetRow + dr;
        if (grid.chebyshevDistance(c, r, targetCol, targetRow) <= NUCLEAR_BLAST_RADIUS) {
          const t = this.getTileAt(c, r);
          if (t && t.type !== Constants.TERRAIN.OCEAN && t.type !== Constants.TERRAIN.LAKE) {
            t.improvement = IMPROVEMENT_TYPES.POLLUTION;
          }
        }
      }
    }

    // 3. Apply: announce, then kill, then raze.
    this.onStateChange?.('NUCLEAR_STRIKE', {
      fromCivId: unit.civilizationId,
      col: targetCol,
      row: targetRow,
      radius: NUCLEAR_BLAST_RADIUS,
      destroyedUnitIds: killed.map((u) => u.id),
      razedCityIds: razed.map((c) => c.id),
      damagedCities: damaged.map((d) => ({ cityId: d.city.id, before: d.before, after: d.after })),
    });

    for (const dead of killed) {
      this.unitTurnQueue?.removeUnit?.(dead.id);
      if (dead.cargoUnitIds?.length) this.destroyCargoOf(dead);
      this.onStateChange?.('UNIT_DEFEATED', { unit: dead });
    }
    if (killed.length > 0) {
      this.units = this.units.filter((u) => !killed.includes(u));
    }

    for (const city of razed) {
      const oldCiv = city.civilizationId;
      const wasCapital = city.isCapital === true;
      this.destroyGarrisonOnCapture(city, oldCiv);
      this.cities = this.cities.filter((c) => c.id !== city.id);
      this.markCityLost(oldCiv, unit.civilizationId);
      if (wasCapital) this.governmentManager?.ensureCapital(oldCiv);
      this.onStateChange?.('CITY_DESTROYED', { city, attacker: unit });
    }

    this.log('nuclear', `☢ Nuclear strike on ${targetCol},${targetRow} by ${this.civilizations?.[unit.civilizationId]?.name ?? unit.civilizationId}`, {
      civilizationId: unit.civilizationId,
      action: 'nuclear_strike',
      col: targetCol,
      row: targetRow,
      unitsKilled: killed.length,
      citiesRazed: razed.length,
      citiesDamaged: damaged.length,
    });

    // 4. The warhead is spent.
    this.units = this.units.filter((u) => u.id !== unit.id);
    this.unitTurnQueue?.removeUnit(unit.id);
    this.onStateChange?.('UNIT_REMOVED', { unit });
    this.checkAndEndTurnIfNoMoves('nuclear-strike');
    return true;
  }

  /**
   * Combat between units
   */
  /**
   * Splash damage after a successful attack: every other exposed unit stacked
   * on the defender's tile takes 25% of the primary hit (min 1 HP).
   *
   * Complete immunities (no splash at all): a city or nomad camp on the tile,
   * or a fortress improvement. Per-unit immunity: fortified units hold their
   * nerve (and their cover). Embarked cargo is never on the tile to begin
   * with (`getUnitsAt` excludes it), so boats shield their passengers
   * automatically. Splash kills run the same defeat pipeline as direct kills
   * (lingering corpse, delayed removal, scout hook) but award no experience.
   */
  private applySplashDamage(
    attacker: Unit,
    defender: Unit,
    primaryDamage: number,
  ): Array<{ unit: Unit; damage: number; destroyed: boolean }> {
    const splashed: Array<{ unit: Unit; damage: number; destroyed: boolean }> = [];
    if (primaryDamage <= 0) return splashed;
    const tile = this.getTileAt(defender.col, defender.row);
    if (
      this.getCityAt(defender.col, defender.row)
      || tile?.nomadTent
      || tile?.nomadSettlement
    ) return splashed;
    if (String((tile as { improvement?: unknown } | null)?.improvement ?? '').toLowerCase() === 'fortress') {
      return splashed;
    }
    for (const other of this.getUnitsAt(defender.col, defender.row)) {
      if (other.id === attacker.id || other.id === defender.id) continue;
      if (other.isDefeated) continue;
      // No friendly fire: the attacker's own mates on a shared tile (same-tile
      // engagements) are never splashed — area fire punishes the enemy's
      // clustering, not ours. Locked teammates count as ours.
      if (other.civilizationId === attacker.civilizationId) continue;
      if (this.teamManager.isTeammate(attacker.civilizationId, other.civilizationId)) continue;
      if (other.isFortified === true) continue; // entrenched: immune
      const damage = CombatSystem.splashDamage(primaryDamage);
      other.health = Math.max(0, (other.health ?? 100) - damage);
      other.battleDamageTaken = (other.battleDamageTaken ?? 0) + damage;
      const destroyed = (other.health ?? 0) <= 0;
      if (destroyed) {
        other.isDefeated = true;
        other.defeatTimestamp = this.tickClockEnabled ? this.currentTick : Date.now();
        this.destroyCargoOf(other);
        if (this.onStateChange) {
          this.onStateChange('UNIT_DEFEATED', { unit: other });
        }
        const otherId = other.id;
        const otherType = other.type;
        this.scheduleCorpseRemoval(() => {
          this.units = this.units.filter(u => u.id !== otherId);
          this.onStateChange?.('UNIT_REMOVED', { unit: other });
          if (otherType === 'scout') {
            this.onScoutDeath(other);
          }
        });
      }
      splashed.push({ unit: other, damage, destroyed });
    }
    if (splashed.length > 0) {
      console.log(`[COMBAT] Splash damage: ${splashed.length} stacked unit(s) take ${splashed[0].damage} HP each beside ${defender.type}`);
      if (this.onStateChange) {
        this.onStateChange('COMBAT_SPLASH', {
          attacker,
          defender,
          primaryDamage,
          splashed: splashed.map(s => ({ unitId: s.unit.id, damage: s.damage, destroyed: s.destroyed })),
        });
      }
    }
    return splashed;
  }

  combatUnit(attacker: Unit, defender: Unit) {
    // A unit already killed in combat (it lingers only for the death animation)
    // cannot start or take part in a new fight.
    if (attacker?.isDefeated === true || defender?.isDefeated === true) {
      return false;
    }

    // Locked teammates can never fight. This is the last line of defence: the
    // move/attack code, the AI and the UI all filter teammate targets, but a
    // stray order must not start a civil war inside an alliance.
    if (this.teamManager.isTeammate(attacker.civilizationId, defender.civilizationId)) {
      return false;
    }

    // A rider who is struck remembers WHO did it and WHERE it stood. The
    // tribe's answer is then a GROUP defending its own camp — and a soldier
    // firing from inside its own city makes that city the target — instead
    // of the old anonymous "somebody hit us, raid the nearest town" reflex.
    if (defender.civilizationId === NOMAD_CIV_ID && attacker.civilizationId >= 0) {
      this.nomadManager?.onCampUnitAttacked(defender, attacker);
    }

    // Attacking means the unit acts: a sleeping unit wakes (Civ1) and a
    // fortified unit loses its entrenchment, so neither flag can outlive the
    // action and silently skip the unit again next turn.
    if (attacker) {
      if (attacker.isSleeping === true) attacker.isSleeping = false;
      if (attacker.isFortified === true) attacker.isFortified = false;
    }

    // Auto-declare war if not already at war. Barbarian units (phantom civ id
    // < 0) never participate in diplomacy — combat with them is always hostile
    // and must not create phantom war relations or UI events.
    if (this.diplomacyManager && attacker.civilizationId !== defender.civilizationId
        && attacker.civilizationId >= 0 && defender.civilizationId >= 0) {
      const status = this.diplomacyManager.getStatus(attacker.civilizationId, defender.civilizationId);
      if (status !== 'war') {
        this.diplomacyManager.declareWar(attacker.civilizationId, defender.civilizationId);
        if (this.onStateChange) {
          this.onStateChange('WAR_DECLARED', {
            aggressorId: attacker.civilizationId,
            targetId: defender.civilizationId,
          });
        }
      }

      // Alliance cascade: allies of the defender also declare war on the attacker
      const defenderAllies = this.diplomacyManager.getAllies(defender.civilizationId);
      for (const allyId of defenderAllies) {
        if (allyId === attacker.civilizationId) continue;
        if (!this.diplomacyManager.isAtWar(allyId, attacker.civilizationId)) {
          this.diplomacyManager.declareWar(allyId, attacker.civilizationId);
          const allyCiv = this.civilizations[allyId];
          if (this.onStateChange) {
            this.onStateChange('WAR_DECLARED', {
              aggressorId: allyId,
              targetId: attacker.civilizationId,
            });
            this.onStateChange('DIPLOMACY_EVENT', {
              message: `${allyCiv?.name ?? 'An ally'} honors their alliance and declares war!`,
            });
          }
        }
      }
    }

    // One shared formula: the central CombatSystem computes strengths, the
    // roll, the overrun rule and exactly how much damage each side takes.
    const defenderTile = this.getTileAt(defender.col, defender.row);
    const outcome = CombatSystem.resolveUnitRound(attacker, defender, {
      random: this.rng,
      defenderTile: defenderTile as {
        type?: string;
        terrain?: string;
        improvement?: string | null;
        nomadTent?: boolean;
        nomadSettlement?: boolean;
      } | null,
      defenderTerrainKey: defenderTile ? this.getTerrainKey(defenderTile) : undefined,
      // Nomad stakes are fortified ground like a city: units there receive
      // the same +50% defensive strength even if they are not individually
      // marked as fortified.
      defenderInCity:
        this.getCityAt(defender.col, defender.row) !== null
        || defenderTile?.nomadTent === true
        || defenderTile?.nomadSettlement === true,
    });

    if (outcome.attackerWins) {
      const damage = outcome.defenderDamage;
      defender.health = Math.max(0, (defender.health ?? 100) - damage);
      defender.battleDamageTaken = (defender.battleDamageTaken ?? 0) + damage;
      // Stacked mates on open ground eat 25% each (cities, nomad camps,
      // fortresses, fortified units and embarked cargo are immune).
      this.applySplashDamage(attacker, defender, damage);

      if (outcome.defenderDestroyed) {
        // Defender killed — the attacker survives but remains in its ORIGINAL
        // tile (it never auto-advances onto the defender's square).
        const fromCol = attacker.col;
        const fromRow = attacker.row;

        attacker.movesRemaining = 0;
        attacker.hasMovedThisTurn = true;

        this.updateUnitTurnsDoneFlag(attacker);

        console.log(`[COMBAT] ${attacker.type} killed ${defender.type} (${damage} dmg) and remains at (${attacker.col},${attacker.row})`);

        defender.isDefeated = true;
        defender.defeatTimestamp = this.tickClockEnabled ? this.currentTick : Date.now();
        this.destroyCargoOf(defender);

        // Sinking a Trade Ship awards the sinker the full prize value of
        // its run (the 80/20 split no longer applies — the sinker takes 100%).
        if (
          defender.type === 'trade_ship'
          && UNIT_PROPS[attacker.type]?.naval === true
          && attacker.civilizationId !== defender.civilizationId
        ) {
          const prize = this.computeTradeShipPrizeValue(defender);
          const sinkerCiv = this.civilizations?.[attacker.civilizationId];
          if (sinkerCiv?.resources) {
            sinkerCiv.resources.gold = (sinkerCiv.resources.gold ?? 0) + prize;
          }
          this.clearTradeShipRoute(defender.id);
          this.onStateChange?.('TRADE_SHIP_SUNK', { ship: defender, sinker: attacker, gold: prize });
        }
        
        if (this.onStateChange) {
          this.onStateChange('UNIT_DEFEATED', { unit: defender });
        }
        this.scheduleCorpseRemoval(() => {
          this.units = this.units.filter(u => u.id !== defender.id);
          this.onStateChange?.('UNIT_REMOVED', { unit: defender });
          if (defender.type === 'scout') {
            this.onScoutDeath(defender);
          }
        });

        // Victors learn from killing: a round win plus a destruction bonus.
        // Awarded BEFORE the COMBAT_VICTORY event so the UI sync already
        // carries the promoted rank (and any flourish starts with the cloud).
        this.awardUnitCombatExperience(attacker, COMBAT_XP.ROUND_WON + COMBAT_XP.UNIT_DESTROYED);

        if (this.onStateChange) {
          this.onStateChange('COMBAT_VICTORY', {
            attacker,
            defender,
            attackerFromCol: fromCol,
            attackerFromRow: fromRow,
            attackerSurvived: true,
            defenderSurvived: false,
            damage,
            attackerDamage: outcome.attackerDamage,
            defenderDamage: damage,
            canOverrun: outcome.canOverrun,
          });
        }

        // Civ1: when the LAST defender inside a city falls, the city is captured
        const cityHere = this.getCityAt(defender.col, defender.row);
        if (cityHere
          && cityHere.civilizationId !== attacker.civilizationId
          && !this.teamManager.isTeammate(attacker.civilizationId, cityHere.civilizationId)) {
          const originalCiv = cityHere.civilizationId;
          const stillDefended = this.units.some(
            (u: Unit) => u.civilizationId === originalCiv
              && u.col === cityHere.col && u.row === cityHere.row
              && u.isDefeated !== true
              && u.id !== defender.id,
          );
          if (!stillDefended) {
            // The garrison is dead, so the city gets no counter-strike: an
            // attacker that just WON a fight must not be killed by the city
            // moments later (that made the winner vanish right after the
            // "victory"). It only tries to take the (now undefended) city.
            const capture = this.resolveCityCombat(attacker, cityHere, { counterDamage: false });
            if (capture.result === 'captured' || capture.result === 'city_destroyed') {
              attacker.movesRemaining = 0;
              attacker.hasMovedThisTurn = true;
              this.updateUnitTurnsDoneFlag(attacker);
              if (capture.result === 'captured' && this.onStateChange) {
                // Civ I spoils of war — the capture screen announces them.
                const spoils = this.plunderTechOnCapture(attacker.civilizationId, originalCiv);
                this.onStateChange('CITY_CAPTURED', {
                  city: cityHere,
                  capturedBy: attacker.civilizationId,
                  originalCiv,
                  techId: spoils?.techId,
                  techName: spoils?.techName,
                });
              }
              return true;
            }
            // The city held out (walls / population roll). Surface it so the
            // player knows the city is still theirs — no damage, no death.
            if (this.onStateChange) {
              this.onStateChange('CITY_ATTACKED', {
                city: cityHere,
                attacker,
                result: { cityHit: false },
                attackerDamage: 0,
                defenderDamage: 0,
              });
            }
          }
        }

        this.checkAndEndTurnIfNoMoves('combat-win');
        return true;
      }

      // Non-lethal round: the weaker attacker wounded the defender but could
      // not take its tile. It spends its move and holds position.
      attacker.movesRemaining = 0;
      attacker.hasMovedThisTurn = true;
      this.updateUnitTurnsDoneFlag(attacker);

      console.log(`[COMBAT] ${attacker.type} wounded ${defender.type} (${damage} dmg, ${defender.health} hp left)`);

      // Ledger + splash already applied once above for both lethal and
      // non-lethal attacker wins — no second increment here (that doubled
      // the city-heal cap to 30% and splashed twice).

      // A non-lethal winning round still counts as combat experience.
      this.awardUnitCombatExperience(attacker, COMBAT_XP.ROUND_WON);

      if (this.onStateChange) {
        this.onStateChange('COMBAT_HIT', {
          attacker,
          defender,
          attackerFromCol: attacker.col,
          attackerFromRow: attacker.row,
          attackerSurvived: true,
          defenderSurvived: true,
          damage,
          attackerDamage: outcome.attackerDamage,
          defenderDamage: damage,
          canOverrun: outcome.canOverrun,
        });
      }

      this.checkAndEndTurnIfNoMoves('combat-hit');
      return false;
    } else {
      // Defender wins - attacker is damaged (and destroyed at ≤ 0 health)
      attacker.health = Math.max(0, (attacker.health ?? 100) - outcome.attackerDamage);
      attacker.battleDamageTaken = (attacker.battleDamageTaken ?? 0) + outcome.attackerDamage;
      attacker.movesRemaining = 0;
      attacker.hasMovedThisTurn = true;

      // Update turn done status for attacker
      this.updateUnitTurnsDoneFlag(attacker);
      
      if (attacker.health <= 0) {
        // Mark attacker as defeated and delay removal (5 seconds to show black X)
        attacker.isDefeated = true;
        attacker.defeatTimestamp = this.tickClockEnabled ? this.currentTick : Date.now();
        this.destroyCargoOf(attacker);

        if (attacker.type === 'trade_ship'
            && UNIT_PROPS[defender.type]?.naval === true
            && attacker.civilizationId !== defender.civilizationId) {
          const prize = this.computeTradeShipPrizeValue(attacker);
          const sinkerCiv = this.civilizations?.[defender.civilizationId];
          if (sinkerCiv?.resources) {
            sinkerCiv.resources.gold = (sinkerCiv.resources.gold ?? 0) + prize;
          }
          this.clearTradeShipRoute(attacker.id);
          this.onStateChange?.('TRADE_SHIP_SUNK', { ship: attacker, sinker: defender, gold: prize });
        }

        if (this.onStateChange) {
          this.onStateChange('UNIT_DEFEATED', { unit: attacker });
        }
        this.scheduleCorpseRemoval(() => {
          this.units = this.units.filter(u => u.id !== attacker.id);

          // Sync the store so the defeated unit actually disappears.
          this.onStateChange?.('UNIT_REMOVED', { unit: attacker });

          // Phase 3.2: If a scout died, reassign zones
          if (attacker.type === 'scout') {
            this.onScoutDeath(attacker);
          }
        });
      }

      // Holding the line teaches too: a defender that repels an attack earns
      // the same round-win experience as a victorious attacker.
      this.awardUnitCombatExperience(defender, COMBAT_XP.ROUND_WON);

      if (this.onStateChange) {
        this.onStateChange('COMBAT_DEFEAT', {
          attacker,
          defender,
          attackerFromCol: attacker.col,
          attackerFromRow: attacker.row,
          attackerSurvived: attacker.health > 0,
          defenderSurvived: true,
          damage: outcome.attackerDamage,
          attackerDamage: outcome.attackerDamage,
          defenderDamage: outcome.defenderDamage,
          canOverrun: outcome.canOverrun,
        });
      }

      // Check if turn should end automatically
      this.checkAndEndTurnIfNoMoves('combat-defeat');
      
      return false;
    }
  }

  /**
   * Award combat experience to a unit and, on a rank-up, announce
   * `UNIT_PROMOTED`. The single entry point for the veterancy ladder — every
   * combat branch (unit round, garrison kill, city capture) funnels through
   * here so promotions can never drift from the XP thresholds.
   */
  private awardUnitCombatExperience(unit: Unit, amount: number): void {
    const award = awardCombatExperience(unit, amount);
    if (!award.promoted) return;
    console.log(`[RANK] ${unit.type} promoted to rank ${award.rankAfter} (${award.experience} xp)`);
    if (this.onStateChange) {
      this.onStateChange('UNIT_PROMOTED', {
        unit,
        previousRank: award.rankBefore,
        rank: award.rankAfter,
        experience: award.experience,
      });
    }
  }

  /**
    * Resolve one attack round against an enemy city through the central
    * CombatSystem. Garrison units die one by one; the city itself only falls
    * when the garrison is empty and the attacker wins the population-vs-attack roll.
   *
   * `options.counterDamage === false` suppresses the city counter-strike. It is
   * used for the follow-up assault that happens in the SAME action in which the
   * last garrison unit died: the attacker already won that fight and must not
   * be punished (or killed) by the city a moment later.
   */
  private resolveCityCombat(
    attacker: Unit,
    city: City,
    options: { counterDamage?: boolean } = {},
  ): CityAssaultOutcome {
    // Remember the assault: the AI uses this as its "ongoing attacks on the
    // city" signal and keeps its settlers off this city's fields while the
    // fight is still running.
    city.lastAttackedRound = this.roundManager?.getRoundNumber?.() ?? 0;

    // Find the garrison: living military units standing on the city tile.
    // Units inside a city die one by one — the garrison is fought
    // unit-by-unit, not all at once. The city only falls when the garrison
    // is empty AND the attacker wins the population-vs-attack roll.
    const garrison = this.units.filter(
      (u: Unit) => u.civilizationId === city.civilizationId
        && u.col === city.col && u.row === city.row
        && !u.isDefeated
        && u.id !== attacker.id,
    );

    // City defense: base = population. City walls multiply the total defense
    // by 1.5 (Civ1-flavoured here) — air units and siege artillery ignore the
    // walls entirely, which is what makes the catapult/cannon the answer to a
    // walled city.
    const round = CombatSystem.resolveCityRound(attacker, city, {
      random: this.rng,
      ignoresWalls: CombatSystem.ignoresCityWalls(attacker),
    });

    // Spend the attacker's remaining movement either way.
    attacker.movesRemaining = 0;
    attacker.hasMovedThisTurn = true;
    this.updateUnitTurnsDoneFlag(attacker);

    if (round.attackerWins) {
      // No Stack death rule: city units die one by one ──
      // If the garrison has defenders, only ONE dies per combat round.
      // The attacker does not enter the city until the garrison is empty.
      if (garrison.length > 0) {
        const defender = garrison[0]; // Kill the first garrison unit
        const defenderDamage = Math.max(0, defender.health ?? 100);
        defender.health = 0;
        defender.battleDamageTaken = (defender.battleDamageTaken ?? 0) + defenderDamage;
        defender.isDefeated = true;
        defender.defeatTimestamp = this.tickClockEnabled ? this.currentTick : Date.now();
        this.destroyCargoOf(defender);
        if (this.onStateChange) {
          this.onStateChange('UNIT_DEFEATED', { unit: defender });
        }
        this.scheduleCorpseRemoval(() => {
          this.units = this.units.filter(u => u.id !== defender.id);
          this.onStateChange?.('UNIT_REMOVED', { unit: defender });
          if (defender.type === 'scout') this.onScoutDeath(defender);
        });
        console.log(`[COMBAT] ${attacker.type} defeated garrison ${defender.type} in ${city.name} (${garrison.length - 1} defenders remain)`);
        // Breaking a garrison counts as a round win plus a kill.
        this.awardUnitCombatExperience(attacker, COMBAT_XP.ROUND_WON + COMBAT_XP.UNIT_DESTROYED);
        return {
          result: 'hit',
          attackerDamage: 0,
          attackerDestroyed: false,
          killedDefender: defender,
          defenderDamage,
          cityHit: true,
        };
      }

      // No garrison left — the city falls.
      const oldCiv = city.civilizationId;
      if ((city.population || 1) <= 1) {
        // City is razed rather than captured — every unit garrisoned on its
        // tile dies with it.
        const wasCapital = city.isCapital === true;
        this.destroyGarrisonOnCapture(city, oldCiv);
        this.cities = this.cities.filter(c => c.id !== city.id);
        this.markCityLost(oldCiv, attacker.civilizationId);
        console.log(`[COMBAT] City ${city.name} (civ ${oldCiv}) destroyed by ${attacker.type}`);
        if (wasCapital) {
          // Capital lost — the civ re-establishes a seat of government.
          this.governmentManager?.ensureCapital(oldCiv);
        }
        // Razing a city to the ground still teaches the attacker.
        this.awardUnitCombatExperience(attacker, COMBAT_XP.CITY_CAPTURED);
        if (this.onStateChange) {
          this.onStateChange('CITY_DESTROYED', { city, attacker });
        }
        return { result: 'city_destroyed', attackerDamage: 0, attackerDestroyed: false, defenderDamage: 0, cityHit: true };
      }

      // Population drop and capture. A lost citizen frees a tile, so the city
      // must not keep working it (free food).
      city.population -= 1;
      this.economicManager?.fitCityToPopulation(city);
      city.civilizationId = attacker.civilizationId;
      city.buildings = city.buildings ?? [];
      // A city taken by the tribe is a nomad asset like a bought one: it must
      // join their tribute ledger, or it sits there as a frozen, unpaid prize.
      if (attacker.civilizationId === NOMAD_CIV_ID) {
        this.nomadManager.onNomadsTookCity(city);
      }
      this.markCityLost(oldCiv, attacker.civilizationId);

      // A barbarian-captured city is auto-managed and produces military units
      // only (see AutoProduction). Barbarians become a real faction in the
      // game the moment they hold a city.
      if (attacker.civilizationId === BARBARIAN_CIV_ID) {
        city.barbarianScoutBuilt = false;
        city.autoProduction = true;
        this.ensureBarbarianCivilization();
        // Nomads and barbarians are friends: the tribe strikes camp and
        // moves in beside the new city (and opens a trade route with it).
        this.nomadManager.onBarbariansTookCity(city);
      }

      // --- Civ1 capture aftermath ---
      // 1. Improvements are destroyed: city walls NEVER survive a capture, and
      //    one more random building is lost per point of population lost.
      this.destroyBuildingsOnCapture(city);
      // 2. The attacker plunders a share of the defender's treasury.
      this.plunderCityGold(oldCiv, attacker.civilizationId);
      // 3. The entire garrison on the tile is wiped out.
      this.destroyGarrisonOnCapture(city, oldCiv);
      // 4. Production is reset.
      city.currentProduction = null;
      if (Array.isArray(city.buildQueue)) city.buildQueue.length = 0;
      city.productionStored = 0;
      city.productionProgress = 0;
      // 5. Captured citizens are resentful — the city trends toward disorder
      //    for a few turns until garrisoned/managed.
      city.capturedTurns = 5;

      // A captured capital loses its Palace — the original civ must establish
      // a new seat of government (the new owner's capital is elsewhere).
      if (city.isCapital === true) {
        city.isCapital = false;
        city.buildings = stripPalaceBuildings(city.buildings) as string[];
        this.governmentManager?.ensureCapital(oldCiv);
      }
      console.log(`[COMBAT] City ${city.name} captured by civ ${attacker.civilizationId} (pop ${city.population})`);
      // Taking a city is the biggest single experience prize on the ladder.
      this.awardUnitCombatExperience(attacker, COMBAT_XP.CITY_CAPTURED);
      return { result: 'captured', attackerDamage: 0, attackerDestroyed: false, defenderDamage: 0, cityHit: true };
    }

    // Attacker defeated — damage or destroy it. A failed ground assault may
    // still cost the city a citizen UNLESS it has walls (Civ1: walls shield
    // the population from conventional ground attacks). Suppressed when the
    // caller already resolved a fight for this attacker this action.
    const counterDamage = options.counterDamage !== false;
    if (counterDamage) {
      attacker.health = Math.max(0, (attacker.health ?? 100) - round.attackerDamage);
      attacker.battleDamageTaken = (attacker.battleDamageTaken ?? 0) + round.attackerDamage;
    }
    const attackerDestroyed = counterDamage && attacker.health <= 0;
    if (attackerDestroyed) {
      attacker.isDefeated = true;
      attacker.defeatTimestamp = this.tickClockEnabled ? this.currentTick : Date.now();
      this.destroyCargoOf(attacker);
      if (this.onStateChange) {
        this.onStateChange('UNIT_DEFEATED', { unit: attacker });
      }
      this.scheduleCorpseRemoval(() => {
        this.units = this.units.filter(u => u.id !== attacker.id);
        this.onStateChange?.('UNIT_REMOVED', { unit: attacker });
      });
      console.log(`[COMBAT] ${attacker.type} destroyed attacking city ${city.name}`);
    }
    if (!round.cityHasWalls && (city.population || 1) > 1 && this.rng() < 0.5) {
      city.population -= 1;
      this.economicManager?.fitCityToPopulation(city);
      console.log(`[COMBAT] City ${city.name} lost a citizen to a failed attack (no city walls)`);
    }
    return {
      result: 'defended',
      // No counter-strike → no damage to report either.
      attackerDamage: counterDamage ? round.attackerDamage : 0,
      attackerDestroyed,
      defenderDamage: 0,
      cityHit: false,
    };
  }

  /**
   * Improvements destroyed when a city falls: every defensive structure ALWAYS
   * perishes, plus one random non-palace, non-wonder building (capture costs
   * exactly one population point the same way). Wonders and the palace
   * survive. "Defensive" is read from the declared `defense` effect, so the
   * rule follows the building data rather than the `city_walls` id.
   */
  private destroyBuildingsOnCapture(city: City): void {
    const buildings = Array.isArray(city.buildings) ? city.buildings : [];
    // Wonders (and the palace) survive a capture — check the canonical wonder
    // table rather than the legacy `city.wonders` array, which was never
    // populated and let a wonder be randomly destroyed on capture.
    const wonders = new Set(Object.keys(WONDER_PROPERTIES));

    const defensives = buildings.filter((b) => isDefensiveBuilding(b));
    const candidates = buildings.filter((b) => {
      const id = storedBuildingId(b);
      if (!id) return false;
      return !wonders.has(id) && !isPalaceBuilding(b) && !isDefensiveBuilding(b);
    });

    const lost = [...defensives];
    if (candidates.length > 0) {
      lost.push(candidates[Math.floor(this.rng() * candidates.length)]);
    }
    if (lost.length === 0) return;

    const lostSet = new Set(lost);
    city.buildings = buildings.filter((b) => !lostSet.has(b));
    console.log(
      `[COMBAT] Capture destroyed improvements in ${city.name}: ${lost.map((b) => storedBuildingId(b)).join(', ')}`,
    );
  }

  /**
   * Record that `oldCivId` just lost a city to `attackerCivId`. The AI reads
   * this to retaliate: a recent loss boosts its aggression and makes it prefer
   * the capturer's cities as targets.
   */
  private markCityLost(oldCivId: number, attackerCivId: number): void {
    // The taker now owns ground (a capture, not a raze): remember it for the
    // village comeback roll. A razed city leaves the attacker with nothing,
    // so nothing is marked.
    if (this.cities.some((city) => city.civilizationId === attackerCivId)) {
      this.markCityOwned(attackerCivId);
    }
    const storage = this.playerStorage.get(oldCivId);
    if (storage) {
      storage.turnData.lastCityLostRound = this.currentTurn;
      storage.turnData.lastCityLostTo = attackerCivId;
    }
    this.applyLastCityRule(oldCivId, attackerCivId);
  }

  /**
   * Civ I — "no city, no people". Called for EVERY city a civilization loses
   * (captured, razed or nuked; all of them funnel through `markCityLost`).
   *
   * When that city was the civilization's last one and it still fields at
   * least one unit that is NOT a settler, its remaining units are destroyed
   * and the civilization is finished: a people without a city that still
   * carries spears is a raider band, not a nation. A civilization left with
   * nothing but settlers is spared — they can walk to open ground and found
   * a new city, so their story is not over.
   *
   * The rule runs against the CURRENT city list, so it must be called after
   * the losing civilization no longer owns the city (ownership switched, or
   * the city was removed). It never touches the attacker, and never runs for
   * a civilization that still holds ground elsewhere.
   *
   * Emits `CIVILIZATION_ELIMINATED` — the UI turns it into a toast.
   */
  private applyLastCityRule(oldCivId: number, attackerCivId: number): void {
    // Still owns a city somewhere else → the nation survives, nothing to do.
    if (this.cities.some((city: City) => city.civilizationId === oldCivId)) return;

    const living = this.units.filter(
      (u: Unit) => u.civilizationId === oldCivId && u.isDefeated !== true,
    );
    if (living.length === 0) return; // nothing left standing anyway

    // A people that is ONLY settlers may re-found — they are spared.
    const onlySettlers = living.every((u: Unit) => u.type === 'settler');
    if (onlySettlers) {
      console.log(`[COMBAT] Civ ${oldCivId} lost its last city but keeps ${living.length} settler(s) — still alive`);
      return;
    }

    const removedIds = new Set<string>();
    for (const u of living) {
      u.isDefeated = true;
      u.defeatTimestamp = this.tickClockEnabled ? this.currentTick : Date.now();
      this.destroyCargoOf(u);
      this.unitTurnQueue?.removeUnit?.(u.id);
      removedIds.add(u.id);
      this.onStateChange?.('UNIT_DEFEATED', { unit: u });
    }
    if (removedIds.size > 0) {
      this.units = this.units.filter((u: Unit) => !removedIds.has(u.id));
      // One sync is enough: the handler re-reads the engine's unit list.
      this.onStateChange?.('UNIT_REMOVED', { unit: living[0] });
    }

    const civ = this.civilizations?.[oldCivId];
    if (civ) civ.isAlive = false;

    this.onStateChange?.('CIVILIZATION_ELIMINATED', {
      civilizationId: oldCivId,
      attackerCivId,
      unitsDestroyed: removedIds.size,
    });
    console.log(`[COMBAT] Civ ${oldCivId} ELIMINATED — last city lost with ${removedIds.size} non-settler unit(s) in the field`);
  }

  /**
   * Plunder a share of the defender's treasury — the amount scales with the
   * civilization's treasury (Civ1), capped so a single city can't break the
   * game.
   */
  private plunderCityGold(oldCivId: number, newCivId: number): void {
    const oldCiv = this.civilizations?.[oldCivId];
    const newCiv = this.civilizations?.[newCivId];
    if (!oldCiv?.resources || !newCiv?.resources) return;
    const treasury = oldCiv.resources.gold ?? 0;
    if (treasury <= 0) return;
    const plunder = Math.min(Math.floor(treasury * 0.2), 100);
    oldCiv.resources.gold = treasury - plunder;
    newCiv.resources.gold = (newCiv.resources.gold ?? 0) + plunder;
    console.log(`[COMBAT] Plundered ${plunder} gold from civ ${oldCivId} to civ ${newCivId}`);
  }

  /**
   * Every unit of the old owner standing on the captured city's tile is
   * destroyed (Civ1: the garrison is wiped out when the city falls). Already
   * defeated units (e.g. the last defender killed in unit combat moments ago)
   * are left to their own removal to avoid double-removal/double-events.
   */
  private destroyGarrisonOnCapture(city: City, oldCivId: number): void {
    const killed = this.units.filter(
      (u: Unit) => u.civilizationId === oldCivId
        && u.col === city.col && u.row === city.row
        && u.isDefeated !== true,
    );
    for (const u of killed) {
      this.unitTurnQueue?.removeUnit?.(u.id);
      this.onStateChange?.('UNIT_DEFEATED', { unit: u });
      console.log(`[COMBAT] Garrison ${u.type} destroyed in captured city ${city.name}`);
    }
    if (killed.length > 0) {
      this.units = this.units.filter((u: Unit) => !killed.includes(u));
    }
  }

  /**
   * Whether a NEW city may be founded at (col, row) by `civilizationId`.
   *
   * ABSOLUTE RULE: an AI civ never founds a city inside the radius of one of
   * its OWN cities. A city works a 5×5 area, so `MIN_CITY_CENTER_DISTANCE`
   * (Chebyshev 5) is exactly the spacing that stops two of our own cities
   * competing for the same tiles — anything closer wastes the settler. The
   * check runs against every city (own and foreign), so the own-city half is
   * implied, and it does NOT read the `isAI` flag: a civ that is not the
   * human player obeys it whatever else it is marked as, so the rule cannot
   * be lost by a missing flag.
   *
   * The human player is exempt, exactly as before — founding next door to
   * your own city is the player's choice to make.
   */
  canPlaceCityAt(col: number, row: number, civilizationId: number): boolean {
    const civ = this.civilizations?.[civilizationId];
    const civIsAI = civ ? civ.isHuman !== true : true;
    if (!civIsAI) return true;
    for (const city of this.cities) {
      if (Math.max(Math.abs(col - city.col), Math.abs(row - city.row)) < MIN_CITY_CENTER_DISTANCE) {
        return false;
      }
    }
    return true;
  }

  /**
   * Found a city with settler
   */
  foundCityWithSettler(settlerId: string) {
    const settler = this.units.find(u => u.id === settlerId);
    if (!settler || settler.type !== 'settler') return false;

    // Check if location is valid for city
    const tile = this.getTileAt(settler.col, settler.row);
    if (!tile || tile.type === Constants.TERRAIN.OCEAN) return false;

    // Civ1 tile overwrite: founding a city on a tile that still holds an
    // unvisited village consumes the village and evaluates the random roll
    // BEFORE the city is initialized — you can still hit a barbarian ambush
    // or get free gold/tech at the moment of founding. (A settler that walked
    // onto the hut already triggered it on entry, so this guard only fires in
    // edge cases such as a settler placed on a village tile.)
    if (tile.village) {
      this.resolveVillage(settler, tile);
      // The roll can spawn a barbarian ambush that kills the settler — if it
      // fell, abort founding (the settler is gone).
      if (!this.units.some((u) => u.id === settlerId)) return false;
    }

    // Civ1 uses the same build command to join an existing friendly city.
    const cityAtLocation = this.getCityAt(settler.col, settler.row);
    if (cityAtLocation) {
      if (cityAtLocation.civilizationId !== settler.civilizationId || cityAtLocation.population >= 10) {
        return false;
      }
      cityAtLocation.population += 1;
      cityAtLocation.foodNeeded = Math.max(20, cityAtLocation.population * 20);
      if (typeof cityAtLocation.hitPoints === 'number') {
        cityAtLocation.hitPoints = Math.min(cityAtLocation.population, cityAtLocation.hitPoints + 1);
      }
      settler.movesRemaining = 0;
      settler.hasMovedThisTurn = true;
      this.units = this.units.filter(u => u.id !== settlerId);
      this.unitTurnQueue?.removeUnit(settlerId);
      this.onStateChange?.('CITY_JOINED', { city: cityAtLocation, settler });
      this.checkAndEndTurnIfNoMoves('settler-joined-city');
      return true;
    }

    // Civ1 minimum city spacing (MIN_CITY_CENTER_DISTANCE) — see
    // `canPlaceCityAt`, which owns the rule.
    if (!this.canPlaceCityAt(settler.col, settler.row, settler.civilizationId)) {
      return false;
    }

    // Generate city name — sequential from the civ's city-name list (Civ1),
    // e.g. Berlin → Hamburg → Munich instead of "Germans City N".
    const civId = settler.civilizationId;
    const civ = this.civilizations[civId];
    const cityName = this.getNextCityName(civId);

    // Create new city
    const city = {
      id: this.nextCityId(civId),
      name: cityName,
      civilizationId: civId,
      col: settler.col,
      row: settler.row,
      population: 1,
      production: 0,
      food: 0,
      gold: 0,
      science: 0,
      isCapital: this.cities.filter(c => c.civilizationId === civId).length === 0,
      buildings: [],
      yields: { food: 2, production: 1, trade: 0 },
      foodStored: 0,
      foodNeeded: 20,
      productionStored: 0,
      productionProgress: 0, // Initialize production display
      currentProduction: civ.isHuman
        ? { type: 'unit', itemType: 'warrior', name: 'Warrior', cost: 10 }
        : this.pickInitialAIProduction(civId), // AI: scout for first city, defender otherwise
      buildQueue: [], // Empty: the Warrior is already the current production, never also queue it
      autoProduction: true // New cities default to Auto Production ON
    };

    this.markCityOwned(civId);
    this.cities.push(city);

    // First city (or a civ that lost its capital) becomes the seat of
    // government with a free Palace.
    const civCapitalRef = civ.capital;
    const capitalExists = civCapitalRef && this.cities.some(c => c.id === civCapitalRef.id);
    if (city.isCapital || !capitalExists) {
      this.governmentManager?.designateCapital(civId, city);
    }

    // Auto-production: line up follow-ups so the queue isn't empty right away.
    if (this.autoProduction && city.autoProduction) {
      this.autoProduction.ensureProductionQueue(city.id);
    }
    
    // Consume the settler's movement (founding a city costs one turn)
    settler.movesRemaining = 0;
    settler.hasMovedThisTurn = true;
    
    // Remove settler
    // NOT CHANGE THIS TO === THAN SETTLER NOT DISAPPEARS
    this.units = this.units.filter(u => u.id !== settlerId);

    // The settler is gone — remove it from the turn queue too, otherwise the
    // queue is never empty and auto-end-turn can never trigger.
    this.unitTurnQueue?.removeUnit(settlerId);

    // Log settler removal (effectively a movement off the map)
    console.log(`[SETTLER REMOVAL] ${settler.type} (${settlerId}) founded city "${cityName}" at (${settler.col},${settler.row}) and was removed from the map`);
    
    if (this.onStateChange) {
      this.onStateChange('CITY_FOUNDED', { city, settler });
    }

    // Check if turn should end automatically after founding city
    this.checkAndEndTurnIfNoMoves('city-founded');

    return true;
  }

  /**
   * Whether a settler could found a city on the tile it is standing on (land
   * tile, not too close to an existing city). Read-only — mirrors the checks
   * of `foundCityWithSettler`.
   */
  canFoundCity(settlerId: string): boolean {
    const settler = this.units.find((u) => u.id === settlerId);
    if (!settler || settler.type !== 'settler') return false;

    const tile = this.getTileAt(settler.col, settler.row);
    if (!tile || tile.type === Constants.TERRAIN.OCEAN) return false;

    // Minimum city spacing — the same absolute rule `foundCityWithSettler`
    // enforces, exposed so the context menu can grey out an illegal founding.
    if (!this.canPlaceCityAt(settler.col, settler.row, settler.civilizationId)) return false;

    return true;
  }

  /** Whether the settler can use Build to add one citizen to its friendly city. */
  canJoinCity(settlerId: string): boolean {
    const settler = this.units.find((u) => u.id === settlerId);
    if (!settler || settler.type !== 'settler') return false;
    const city = this.getCityAt(settler.col, settler.row);
    return !!city && city.civilizationId === settler.civilizationId && city.population < 10;
  }

  /**
   * Cities the player still has something to decide about: a manually managed
   * (Auto Production OFF) city with nothing in production but at least one item
   * it could build. Auto-end turn defers while any exist, so shipping a turn
   * with an idle city is never silent.
   */
  getCitiesAwaitingProduction(civilizationId: number): City[] {
    if (!this.productionManager) return [];
    return this.cities.filter((city: City) => {
      if (city.civilizationId !== civilizationId) return false;
      if (city.autoProduction === true) return false;
      if (city.currentProduction) return false;
      if (Array.isArray(city.buildQueue) && city.buildQueue.length > 0) return false;
      return this.productionManager.cityHasBuildableItems(city.id);
    });
  }

  /**
   * Check if current player has any units with moves remaining, and end turn if not
   * Only considers ACTIVE units (not sleeping or fortified) for auto-end turn
   */
  checkAndEndTurnIfNoMoves(reason = 'unknown') {
    const checkSeq = ++this.autoEndCheckCounter;
    debugLog(`[TURN] ▶ checkAndEndTurnIfNoMoves #${checkSeq} (trigger: ${reason}, activePlayer: ${this.activePlayer})`);
    
    // Don't auto-end the turn while the game is paused — the player paused
    // because they want the action to stop, not to skip ahead.
    if (this.isPaused) {
      debugLog('[TURN] ⏸️ Skipping auto-end check - game is paused');
      return;
    }
    
    // Don't trigger auto-end while GoTo paths are being processed
    if (this.roundManager?.isProcessingGoTo?.()) {
      debugLog('[TURN] ⏸️ Skipping auto-end check - GoTo paths still being processed');
      return;
    }
    
    // Don't trigger auto-end while an AI turn is being processed — the AI's own
    // completion (runAIUnitMovementPhase) advances the phases. Auto-ending here
    // would start the NEXT player's turn mid-AI-turn, leaving a stale AI turn
    // running on the wrong player that freezes all unit movement.
    if (this.roundManager?.isAITurnInProgress?.()) {
      debugLog('[TURN] ⏸️ Skipping auto-end check - AI turn in progress');
      return;
    }
    
    const currentCiv = this.civilizations[this.activePlayer];
    if (!currentCiv) {
      console.warn('[TURN] No civilization found for active player', this.activePlayer);
      return;
    }

    const playerUnits = this.units.filter(u => u.civilizationId === this.activePlayer);
    
    // Only count ACTIVE units that still have actions available. A unit is
    // considered done (and therefore does not block auto-end) when it has no
    // moves left, is sleeping, is fortified, was explicitly skipped, or has
    // already been flagged as turn-done.
    const activeUnitsWithMoves = playerUnits.filter(u => 
      (u.movesRemaining || 0) > 0 && 
      !u.isSleeping && 
      !u.isFortified && 
      !u.isSkipped && 
      !u.areTurnsDone
    );
    
    // Count inactive units (sleeping or fortified)
    const inactiveUnits = playerUnits.filter(u => u.isSleeping || u.isFortified);
    
    // Check if queue is empty (more reliable than counting units)
    const queueEmpty = this.unitTurnQueue ? this.unitTurnQueue.isQueueEmpty(this.activePlayer) : true;
    const queueLength = this.unitTurnQueue ? this.unitTurnQueue.getQueueLength(this.activePlayer) : 0;
    
    console.log(`[TURN] Player ${this.activePlayer} (${currentCiv.isHuman ? 'human' : 'AI'}): ${playerUnits.length} total units, ${activeUnitsWithMoves.length} active with moves, ${inactiveUnits.length} inactive (sleeping/fortified), queue: ${queueLength} units`);
    
    if (activeUnitsWithMoves.length > 0) {
      console.log('[TURN] Active units with moves:', activeUnitsWithMoves.map(u => ({
        id: u.id,
        type: u.type,
        pos: `(${u.col},${u.row})`,
        moves: u.movesRemaining
      })));
    }

    const hasActiveUnitsWithMoves = activeUnitsWithMoves.length > 0 || !queueEmpty;

    // A human player still has "stuff to build" when any MANUALLY-managed city
    // (Auto Production OFF) has a non-empty production queue — extra items the
    // player queued by hand, which they may want to review before ending the
    // turn. Cities with Auto Production ON are excluded: their queue is
    // auto-filled and there is nothing for the player to review, so an
    // auto-filled queue must NOT block auto-end-turn.
    const hasCitiesWithProductionQueued = this.cities.some(
      (c: City) => c.civilizationId === this.activePlayer
        && c.autoProduction !== true
        && Array.isArray(c.buildQueue)
        && c.buildQueue.length > 0
    );

    // Second "stuff to build" case: a city with NOTHING in production that could
    // still build something. Ending the turn would silently waste its shields.
    const citiesAwaitingProduction = currentCiv.isHuman
      ? this.getCitiesAwaitingProduction(this.activePlayer)
      : [];
    const hasCitiesWithBuildableItems = citiesAwaitingProduction.length > 0;

    // For human players, check if auto turn ending should trigger
    if (currentCiv.isHuman) {
      // Only auto-end if NO active units have moves left AND queue is empty.
      // Sleeping/fortified/skipped units don't prevent auto-end. A player with
      // zero units (e.g. their last settler just founded a city) also auto-ends
      // — there is nothing left to do this turn — UNLESS a city still has
      // production queued or an idle city could still build something.
      if (!hasActiveUnitsWithMoves) {
        if (hasCitiesWithProductionQueued || hasCitiesWithBuildableItems) {
          console.log('[TURN] ⏸️ Human player still has cities awaiting production, not ending turn');
          if (hasCitiesWithBuildableItems && this.onStateChange) {
            this.onStateChange('CITY_PRODUCTION_IDLE', {
              civilizationId: this.activePlayer,
              cityIds: citiesAwaitingProduction.map((c: City) => c.id),
              cityNames: citiesAwaitingProduction.map((c: City) => c.name),
            });
          }
        } else {
          console.log('[TURN] All active human units have no moves and queue is empty - checking auto end turn setting');
          // Transparency: log which units the auto-end is skipping and remember
          // the summary for the post-end recap notification.
          const skipped = playerUnits
            .filter(u => (u.movesRemaining || 0) <= 0 || u.isSleeping || u.isFortified || u.isSkipped || u.areTurnsDone)
            .map(u => `${u.type}${u.isSleeping ? '(sleep)' : u.isFortified ? '(fort)' : u.isSkipped ? '(skip)' : ''}`);
          this.lastAutoEndSummary = skipped.length
            ? `${skipped.length} unit${skipped.length === 1 ? '' : 's'} skipped: ${skipped.join(', ')}`
            : 'No units with remaining actions';
          console.log(`[TURN] Auto-end summary — skipping turn, units skipped: ${skipped.length ? skipped.join(', ') : 'none'}`);
          if (this.onStateChange) {
            this.onStateChange('CHECK_AUTO_END_TURN', { civilizationId: this.activePlayer });
          }
        }
      } else if (hasActiveUnitsWithMoves) {
        console.log('[TURN] ⏸️ Human player still has active units with moves or queue not empty, not ending turn');
        
        // If queue has units, select the next one
        if (!queueEmpty && this.unitTurnQueue) {
          const currentQueueUnit = this.unitTurnQueue.getCurrentUnit(this.activePlayer);
          if (currentQueueUnit) {
            this.selectAndFocusUnit(currentQueueUnit);
          }
        }
      }
    } else {
      // For AI players: auto-end turn when queue is empty
      if (queueEmpty && !hasActiveUnitsWithMoves) {
        console.log('[TURN] 🤖 AI player queue is empty and no active units with moves - auto-ending turn');
        // Trigger AI turn end
        if (this.roundManager && typeof this.roundManager.nextPhase === 'function') {
          this.roundManager.nextPhase();
        }
      } else {
        console.log('[TURN] ⏸️ AI player still has active units with moves or queue not empty, continuing');
      }
    }
  }

  /**
   * Process end of turn for human player.
   * This properly advances through all remaining phases (CITY_PRODUCTION, RESEARCH, END)
   * before moving to the next player's turn.
   */
  processTurn(): Promise<void> {
    console.log('[GameEngine] processTurn: Ending human turn via TurnManager.endHumanTurn()');

    if (this.isGameOver) {
      console.log('[GameEngine] processTurn: Ignored because the game has concluded');
      return Promise.resolve();
    }

    if (this.isPaused) {
      console.log('[GameEngine] processTurn: Ignored because the game is paused');
      return Promise.resolve();
    }
    
    // Delegate to TurnManager.endHumanTurn() which properly advances through all phases
    if (this.roundManager && typeof this.roundManager.endHumanTurn === 'function') {
      return this.roundManager.endHumanTurn();
    } else {
      console.error('[GameEngine] processTurn: TurnManager not available or endHumanTurn method missing');
      return Promise.resolve();
    }
  }

  /**
   * Calculate civilization's science output (rate-based via EconomicManager).
   */
  calculateCivScience(civId) {
    return this.economicManager?.civScience(civId) ?? 0;
  }

  /**
   * Calculate civilization's gold output (rate-based via EconomicManager).
   */
  calculateCivGold(civId) {
    return this.economicManager?.civGold(civId) ?? 0;
  }

  /**
   * COMMAND LAYER — the only entry point the UI may use to change state.
   *
   * Authorises the acting seat (whose turn it is, and does the seat own the
   * subject) and then delegates to the ordinary engine methods below. Rule
   * legality (terrain, moves, tech gates, …) stays in those methods — this
   * layer never re-implements a game rule, it only decides WHO may act.
   *
   * Direct calls to `moveUnit`, `setRates`, `foundCityWithSettler`, … bypass
   * that check and are therefore reserved for engine-internal code, the AI and
   * the headless test harness, all of which are already trusted.
   */
  submit(command: Command, context: CommandContext): CommandResult {
    // Turn gate: the seat must be the one playing, in the round it thinks it is.
    if (context.actorId !== this.activePlayer || context.turn !== this.currentTurn) {
      return { ok: false, reason: 'NOT_YOUR_TURN' };
    }

    const ownedUnit = (unitId: string): { unit: Unit } | { rejection: CommandRejection } => {
      const unit = this.units.find((u) => u.id === unitId);
      if (!unit) return { rejection: { ok: false, reason: 'UNIT_NOT_FOUND' } };
      if (unit.civilizationId !== context.actorId) {
        return { rejection: { ok: false, reason: 'NOT_YOUR_UNIT' } };
      }
      return { unit };
    };
    const ownedCity = (cityId: string): { city: City } | { rejection: CommandRejection } => {
      const city = this.cities.find((c) => c.id === cityId);
      if (!city) return { rejection: { ok: false, reason: 'CITY_NOT_FOUND' } };
      if (city.civilizationId !== context.actorId) {
        return { rejection: { ok: false, reason: 'NOT_YOUR_CITY' } };
      }
      return { city };
    };
    const simple = (name: SimpleCommandName, applied: boolean, reason?: string): CommandResult => ({
      ok: true, command: name, applied, reason,
    });
    const unitOrder = (name: SimpleCommandName, unitId: string, apply: (unit: Unit) => boolean): CommandResult => {
      const found = ownedUnit(unitId);
      if ('rejection' in found) return found.rejection;
      return simple(name, apply(found.unit));
    };

    switch (command.type) {
      case 'MOVE_UNIT': {
        const unit = this.units.find((u) => u.id === command.unitId);
        if (!unit) return { ok: false, reason: 'UNIT_NOT_FOUND' };
        if (unit.civilizationId !== context.actorId) return { ok: false, reason: 'NOT_YOUR_UNIT' };
        const move = this.moveUnit(command.unitId, command.col, command.row);
        return { ok: true, command: 'MOVE_UNIT', move };
      }

      case 'SET_RATES': {
        if (!this.civilizations[context.actorId]) return { ok: false, reason: 'CIV_NOT_FOUND' };
        this.setRates(context.actorId, command.tax, command.science, command.luxury);
        return { ok: true, command: 'SET_RATES' };
      }

      case 'SET_CITY_PRODUCTION': {
        const city = this.cities.find((c) => c.id === command.cityId);
        if (!city) return { ok: false, reason: 'CITY_NOT_FOUND' };
        if (city.civilizationId !== context.actorId) return { ok: false, reason: 'NOT_YOUR_CITY' };
        const production = this.setCityProduction(command.cityId, command.item, command.queue ?? true);
        return { ok: true, command: 'SET_CITY_PRODUCTION', production };
      }

      case 'FOUND_CITY': {
        const settler = this.units.find((u) => u.id === command.settlerId);
        if (!settler) return { ok: false, reason: 'UNIT_NOT_FOUND' };
        if (settler.civilizationId !== context.actorId) return { ok: false, reason: 'NOT_YOUR_UNIT' };
        const founded = this.foundCityWithSettler(command.settlerId);
        return { ok: true, command: 'FOUND_CITY', founded };
      }

      case 'TEAM_COORDINATE_ATTACK': {
        if (!this.civilizations[context.actorId]) return { ok: false, reason: 'CIV_NOT_FOUND' };
        const accepted = this.teamCoordinator.pinPrimaryTarget(context.actorId, command.col, command.row);
        if (!accepted) {
          return { ok: false, reason: 'ILLEGAL', details: 'TARGET_NOT_ENEMY_CITY_OF_TEAM' };
        }
        return { ok: true, command: 'TEAM_COORDINATE_ATTACK' };
      }

      case 'TEAM_DEFEND_CITY': {
        if (!this.civilizations[context.actorId]) return { ok: false, reason: 'CIV_NOT_FOUND' };
        const city = this.cities.find((c) => c.id === command.cityId);
        if (!city) return { ok: false, reason: 'CITY_NOT_FOUND' };
        if (city.civilizationId !== context.actorId) return { ok: false, reason: 'NOT_YOUR_CITY' };
        const accepted = this.teamCoordinator.requestDefense(context.actorId, command.cityId);
        if (!accepted) {
          return { ok: false, reason: 'ILLEGAL', details: 'NO_TEAM_TO_CALL' };
        }
        return { ok: true, command: 'TEAM_DEFEND_CITY' };
      }

      // ── Unit orders ──────────────────────────────────────────────────
      case 'FORTIFY_UNIT':
        return unitOrder('FORTIFY_UNIT', command.unitId, () => this.unitFortify(command.unitId));
      case 'UNFORTIFY_UNIT':
        return unitOrder('UNFORTIFY_UNIT', command.unitId, () => this.unfortifyUnit(command.unitId));
      case 'SLEEP_UNIT':
        return unitOrder('SLEEP_UNIT', command.unitId, () => this.unitSleep(command.unitId));
      case 'WAKE_UNIT':
        return unitOrder('WAKE_UNIT', command.unitId, () => this.unitWake(command.unitId));
      case 'SKIP_UNIT':
        return unitOrder('SKIP_UNIT', command.unitId, () => this.skipUnit(command.unitId));
      case 'DISBAND_UNIT':
        return unitOrder('DISBAND_UNIT', command.unitId, () => this.disbandUnit(command.unitId));
      case 'BUILD_IMPROVEMENT':
        return unitOrder(
          'BUILD_IMPROVEMENT', command.unitId,
          () => this.buildImprovement(command.unitId, command.improvement),
        );
      case 'DEPLOY_FISHING_NET':
        return unitOrder('DEPLOY_FISHING_NET', command.unitId, () => this.deployFishingNet(command.unitId));
      case 'RECALL_FISHING_BOAT':
        return unitOrder('RECALL_FISHING_BOAT', command.unitId, () => this.recallFishingBoat(command.unitId));
      case 'CLEAR_TRADE_ROUTE':
        return unitOrder('CLEAR_TRADE_ROUTE', command.unitId, () => {
          this.clearTradeShipRoute(command.unitId);
          return true;
        });
      case 'ESTABLISH_TRADE_ROUTE': {
        const found = ownedUnit(command.unitId);
        if ('rejection' in found) return found.rejection;
        const result = this.establishTradeShipRoute(command.unitId);
        return { ok: true, command: 'ESTABLISH_TRADE_ROUTE', result };
      }
      case 'EXECUTE_DIPLOMAT_ACTION': {
        const found = ownedUnit(command.unitId);
        if ('rejection' in found) return found.rejection;
        if (command.targetCivId === context.actorId) {
          return { ok: false, reason: 'ILLEGAL', details: 'CANNOT_TARGET_OWN_CIV' };
        }
        const result = this.executeDiplomatAction(command.unitId, command.action, command.targetCivId);
        return { ok: true, command: 'EXECUTE_DIPLOMAT_ACTION', result };
      }

      // ── City / empire orders ─────────────────────────────────────────
      case 'SET_RESEARCH': {
        if (command.civId !== context.actorId) return { ok: false, reason: 'NOT_YOUR_TURN' };
        if (!this.civilizations[context.actorId]) return { ok: false, reason: 'CIV_NOT_FOUND' };
        return simple(
          'SET_RESEARCH',
          this.setResearch(command.civId, command.techId, command.savedProgress ?? 0),
        );
      }
      case 'PROMOTE_SPECIALIST': {
        const found = ownedCity(command.cityId);
        if ('rejection' in found) return found.rejection;
        return simple(
          'PROMOTE_SPECIALIST',
          this.promoteCitizenToSpecialist(command.cityId, command.specialistType as never),
        );
      }
      case 'DEMOTE_SPECIALIST': {
        const found = ownedCity(command.cityId);
        if ('rejection' in found) return found.rejection;
        return simple(
          'DEMOTE_SPECIALIST',
          this.demoteSpecialistToWorker(command.cityId, command.specialistIndex),
        );
      }
      case 'CONVERT_TILE_SPECIALIST': {
        const found = ownedCity(command.cityId);
        if ('rejection' in found) return found.rejection;
        return simple(
          'CONVERT_TILE_SPECIALIST',
          this.convertTileCitizenToSpecialist(
            command.cityId, command.col, command.row, command.specialistType as never,
          ),
        );
      }

      // ── Production queue ─────────────────────────────────────────────
      case 'PURCHASE_PRODUCTION':
      case 'REMOVE_QUEUE_ITEM':
      case 'MOVE_QUEUE_ITEM':
      case 'PROMOTE_QUEUE_ITEM':
      case 'MOVE_CURRENT_PRODUCTION_DOWN': {
        const found = ownedCity(command.cityId);
        if ('rejection' in found) return found.rejection;
        let production;
        switch (command.type) {
          case 'PURCHASE_PRODUCTION':
            production = this.purchaseCityProduction(command.cityId, command.item);
            break;
          case 'REMOVE_QUEUE_ITEM':
            production = this.removeCityQueueItem(command.cityId, command.index);
            break;
          case 'MOVE_QUEUE_ITEM':
            production = this.moveCityQueueItem(command.cityId, command.fromIndex, command.toIndex);
            break;
          case 'PROMOTE_QUEUE_ITEM':
            production = this.promoteQueuedItemToCurrent(command.cityId, command.index);
            break;
          case 'MOVE_CURRENT_PRODUCTION_DOWN':
            production = this.moveCurrentProductionDown(command.cityId);
            break;
        }
        return { ok: true, command: command.type, production };
      }

      default:
        return { ok: false, reason: 'UNKNOWN_COMMAND' };
    }
  }

  /**
   * Set the Tax/Science/Luxury rates for a civilization (sum always 100).
   */
  setRates(civId, tax, science, luxury) {
    this.economicManager?.setRates(civId, tax, science, luxury);
  }

  /**
   * Switch a civilization's government and re-apply rate caps/anarchy rules.
   */
  setGovernment(civId, government) {
    this.economicManager?.setGovernment(civId, government);
  }

  /**
   * Begin a revolution (anarchy for ANARCHY_TURNS) toward a new government.
   */
  startRevolution(civId, government) {
    return this.governmentManager?.startRevolution(civId, government) ?? false;
  }

  /**
   * Governments currently unlocked by a civ's researched technologies.
   */
  getAvailableGovernments(civ) {
    return this.governmentManager?.getAvailableGovernments(civ) ?? ['despotism'];
  }

  /**
   * Make a city the seat of government (moves the Palace, updates flags).
   */
  designateCapital(civId, city) {
    this.governmentManager?.designateCapital(civId, city);
  }

  /**
   * Ensure the civ has a capital (replaces one lost to capture/destruction).
   */
  ensureCapital(civId) {
    this.governmentManager?.ensureCapital(civId);
  }

  /**
   * Update technology availability based on prerequisites
   */
  updateTechnologyAvailability() {
    // Collect the union of all civilizations' researched techs so availability
    // unlocks correctly regardless of whose turn it is (the tree is shared
    // across civs and AI turns rotate).
    const researched = new Set<string>();
    for (const civ of this.civilizations) {
      for (const techId of civ.technologies ?? []) {
        researched.add(String(techId));
      }
    }

    this.technologies.forEach(tech => {
      // Mark techs any civ has completed as researched on the shared tree so
      // the UI (tech tree colors, research path, completion modal) stays in
      // sync when research finishes during a turn.
      if (researched.has(String(tech.id))) {
        tech.researched = true;
      }
      if (!tech.researched && !tech.available) {
        const prereqs = tech.prerequisites ?? [];
        const hasPrereqs = prereqs.length === 0 || prereqs.every(prereq => researched.has(prereq));
        if (hasPrereqs) {
          tech.available = true;
        }
      }
      // Space race gate: the Moonshot only becomes researchable once ANY
      // space station exists (ISS, Tiangong or Mir — mutually exclusive —
      // each carries the "enables spaceship" effect; this game has no
      // spaceship parts, so the Moonshot is the space race).
      if (tech.id === 'moonshot' && !this.wonderEffects?.spaceshipEnabled()) {
        tech.available = false;
      }
    });
  }

  /**
   * Set current research for civilization. `savedProgress` lets the UI restore
   * a tech's previously-saved progress when switching research (default 0).
   *
   * Each civilization researches independently (Civ1): the shared tree's
   * `researched` flag is the union across ALL civs and only drives UI
   * coloring — it must NOT gate what THIS civ can research. Otherwise a tech
   * the other civ discovered first would be silently rejected here while the
   * AI re-selected it every turn (research freeze).
   *
   * THE research lock lives HERE: while the opening rounds run
   * (`isResearchUnlocked() === false`) nothing may start researching, no
   * matter who calls — UI click, AI or auto-select. Callers get `false` back
   * when the selection was refused, so they can tell the player why.
   */
  setResearch(civId, techId, savedProgress = 0): boolean {
    const civ = this.civilizations[civId];
    const tech = this.technologies.find(t => t.id === techId);

    if (civ && tech && this.isResearchUnlocked()) {
      // Gate on THIS civ's own techs + prerequisites only.
      const civTechs = Array.isArray(civ.technologies) ? civ.technologies : [];
      const hasTech = (id: string): boolean => civTechs.includes(String(id));
      const prereqs = tech.prerequisites ?? [];
      const prereqsMet = prereqs.length === 0 || prereqs.every(hasTech);
      // Space race gate (mirrors the availability pass above): no station
      // anywhere — no Moonshot, even by direct selection.
      if (techId === 'moonshot' && !this.wonderEffects?.spaceshipEnabled()) {
        return false;
      }
      // Don't allow researching a tech the civ already owns.
      if (prereqsMet && !hasTech(techId)) {
        civ.currentResearch = tech;
        // Beakers earned before research was possible (the opening rounds) are
        // spent first, so the early turns are not thrown away.
        civ.researchProgress = (savedProgress || 0) + (civ.bankedScience ?? 0);
        civ.bankedScience = 0;
        return true;
      }
    }
    return false;
  }

  /**
   * Technologies this civ could start right now: not yet researched by the
   * civ itself and all prerequisites already researched by it. (Own techs
   * only — the shared tree flags are union-based, see `setResearch`.)
   */
  availableResearchFor(civId: number) {
    const civ = this.civilizations?.[civId];
    if (!civ) return [];
    const owned = new Set<string>((civ.technologies ?? []).map(String));
    const stationUp = this.wonderEffects?.spaceshipEnabled() ?? false;
    return (this.technologies ?? []).filter((tech) => {
      if (owned.has(String(tech.id))) return false;
      // Space race gate: Moonshot needs a station (ISS/Tiangong/Mir).
      if (String(tech.id) === 'moonshot' && !stationUp) return false;
      const prereqs = tech.prerequisites ?? [];
      return prereqs.length === 0 || prereqs.every((p) => owned.has(String(p)));
    });
  }

  /** Whether the civ still has any technology it could research. */
  hasResearchableTech(civId: number): boolean {
    return this.availableResearchFor(civId).length > 0;
  }

  /**
   * Whether research may start yet. The opening rounds deliberately run with
   * no research target: the human player is neither prompted nor auto-assigned
   * a technology until the first `RESEARCH_UNLOCK_ROUND` rounds are over (the
   * science produced during them is banked/saved for later, not wasted).
   */
  isResearchUnlocked(): boolean {
    const round = this.roundManager?.getRoundNumber?.();
    if (typeof round === 'number') return round >= RESEARCH_UNLOCK_ROUND;
    // Fallback for lightweight engines without a round manager.
    return (this.currentTurn ?? 1) - 1 >= RESEARCH_UNLOCK_ROUND;
  }

  /**
   * Pick a RANDOM available technology for the civ and start researching it.
   * Used as the fallback when a human turn ends without a research selection
   * (the auto-end gate only prompts — this guarantees research never sits
   * idle and the turn's science is not wasted). Refuses during the opening
   * rounds (see `setResearch`) and once research is already running.
   * Returns the tech id, or null when nothing is left to research / the civ
   * already has a research selected.
   */
  autoSelectResearch(civId: number, savedProgress = 0): string | null {
    const civ = this.civilizations?.[civId];
    if (!civ || civ.currentResearch) return null;
    if (!this.isResearchUnlocked()) return null;
    const candidates = this.availableResearchFor(civId);
    if (candidates.length === 0) return null;
    const pick = candidates[Math.floor(this.rng() * candidates.length)];
    this.setResearch(civId, pick.id, savedProgress);
    console.log(`[GameEngine] Auto-selected research ${pick.name} for ${civ.name} (no technology was chosen)`);
    if (this.onStateChange) {
      this.onStateChange('RESEARCH_AUTO_SELECTED', { civilizationId: civId, techId: pick.id, tech: pick });
    }
    return pick.id;
  }

  /**
   * Start a new game
   */
  async newGame() {
    console.log('Starting new game...');
    
    // Reset all state
    this.units = [];
    this.cities = [];
    this.civilizations = [];
    this.technologies = [];
    this.currentTurn = 1;
    this.activePlayer = 0;
    this.isGameOver = false;
    this.victoryManager.reset();
    
    // Reset fog of war and player storage
    this.playerStorage.clear();
    this.unitLedger.clear();
    this.countedDefeats.clear();
    if (this.storeActions?.resetFogOfWar) {
      this.storeActions.resetFogOfWar();
    }

    // Reset subsystem state
    this.scoutMemory.clear();
    this.scoutMemory.setCurrentRound(0);
    this.diplomacyManager.reset();
    this.teamManager.reset();
    this.teamCoordinator.reset();
    this.nomadManager.reset();
    this.aiManager.reset();
    this.autoProduction?.reset?.();
    this.aiEconomicManager?.reset();
    this.barbarianManager?.reset?.();
    this.roundManager?.reset?.();
    this.unitTurnQueue.reset();
    this.goToManager.reset();
    this.clearTickDeadlines();
    this.sdiEngagements.clear();
    this.lastAutoEndSummary = null;
    this.autoEndCheckCounter = 0;
    this.commandSeqs.clear();
    this.idCounters.clear();
    this.unitIdCounters.clear();
    this.cityIdCounters.clear();
    this.isPaused = false;
    
    // Regenerate world
    await this.generateWorld();
    await this.createCivilizations();
    await this.createTechnologies();

    // Relations must be rebuilt for the new civs. Without this the manager kept
    // the previous game's (cleared) state and every status silently read as
    // 'peace'.
    this.diplomacyManager.initialize(this.civilizations.map((c: Civilization) => c.id));
    
    if (this.storeActions) {
      this.storeActions.updateMap(this.map);
      this.storeActions.updateUnits(this.units);
      this.storeActions.updateCities(this.cities);
      this.storeActions.updateCivilizations(this.civilizations);
      this.storeActions.updateTechnologies(this.technologies);
    }

    // Initialize fog of war visibility
    this.updateVisibility();
  }

  async restartCurrentGame(): Promise<void> {
    console.log('[GameEngine] Restarting current game with identical settings');
    const actions = this.storeActions;
    actions?.clearGameResult();
    actions?.updateGameState({
      isLoading: true,
      gamePhase: 'loading',
      winner: null
    });

    this.isGameOver = false;
    this.isPaused = false;
    this.victoryManager.reset();
    
    // Reset fog of war before reinitializing
    this.playerStorage.clear();
    this.unitLedger.clear();
    this.countedDefeats.clear();
    if (actions?.resetFogOfWar) {
      actions.resetFogOfWar();
    }

    // Reset all game state arrays
    this.units = [];
    this.cities = [];
    this.civilizations = [];
    this.technologies = [];
    this.currentTurn = 1;
    this.activePlayer = 0;

    // Reset subsystem state
    this.scoutMemory.clear();
    this.scoutMemory.setCurrentRound(0);
    this.diplomacyManager.reset();
    this.autoProduction?.reset?.();
    this.barbarianManager?.reset?.();
    this.roundManager?.reset?.();

    await this.initialize({ ...this.gameSettings });

    actions?.updateGameState({
      isLoading: false,
      gamePhase: 'playing',
      mapGenerated: true,
      winner: null,
      currentTurn: this.currentTurn,
      currentYear: this.currentYear
    });
  }

  shutdownToMenu(): void {
    console.log('[GameEngine] Shutting down current game and returning to menu');
    this.isGameOver = true;
    this.isInitialized = false;
    this.units = [];
    this.cities = [];
    this.civilizations = [];
    this.technologies = [];
    this.map = null;
    this.playerStorage.clear();
    this.unitLedger.clear();
    this.countedDefeats.clear();
    this.storeActions?.clearGameResult();
  }

  /**
   * Skip a unit's turn - sets movement to 0
   */
  skipUnit(unitId: string): boolean {
    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.warn(`[GameEngine] Skip: Unit ${unitId} not found`);
      return false;
    }

    const success = UnitActionManager.skipUnit(unit);

    if (success) {
      // The unit acted this turn — Minimum-1-Move no longer applies.
      unit.hasMovedThisTurn = true;

      // Mark unit as done in the queue and advance to next unit
      if (this.unitTurnQueue) {
        this.unitTurnQueue.unitDone(unit.civilizationId, unitId);
      }

      // Check if this was the last unit with moves, and end turn if so
      this.checkAndEndTurnIfNoMoves('unit-skipped');

      if (this.onStateChange) {
        this.onStateChange('UNIT_SKIPPED', { unit });
      }
    }

    return success;
  }

  /**
   * Make the current unit wait - move it to the end of the queue.
   * The unit keeps its turn later in this round.
   */
  waitUnit(unitId?: string): boolean {
    const civId = this.activePlayer;
    if (!this.unitTurnQueue) {
      console.warn('[GameEngine] waitUnit: No unit turn queue available');
      return false;
    }

    // Get the unit to wait (current queue unit or specified)
    const targetUnitId = unitId || this.unitTurnQueue.getCurrentUnitId(civId);
    if (!targetUnitId) {
      console.warn('[GameEngine] waitUnit: No unit to wait');
      return false;
    }

    const unit = this.units.find(u => u.id === targetUnitId);
    if (!unit) {
      console.warn(`[GameEngine] waitUnit: Unit ${targetUnitId} not found`);
      return false;
    }

    console.log(`[GameEngine] Unit ${targetUnitId} (${unit.type}) is waiting`);
    
    // Move unit to end of queue and advance to next unit
    const nextUnit = this.unitTurnQueue.waitUnit(civId);
    
    if (this.onStateChange) {
      this.onStateChange('UNIT_WAITING', { unit });
    }

    // Auto-select the next unit for human players
    const civ = this.civilizations[civId];
    if (civ?.isHuman && nextUnit) {
      this.selectAndFocusUnit(nextUnit);
    }

    return true;
  }

  /**
   * Advance to the next unit in the queue (for human players).
   * Called when manually cycling through units.
   */
  nextQueueUnit(): Unit | null {
    const civId = this.activePlayer;
    if (!this.unitTurnQueue) {
      return null;
    }

    const currentUnit = this.unitTurnQueue.getCurrentUnit(civId);
    if (currentUnit && (currentUnit.movesRemaining || 0) > 0) {
      // Current unit still has moves, use wait to move to next
      this.waitUnit(currentUnit.id);
    }

    return this.unitTurnQueue.getCurrentUnit(civId);
  }

  /**
   * Get the current unit in the turn queue for the active player.
   */
  getCurrentQueueUnit(): Unit | null {
    if (!this.unitTurnQueue) return null;
    return this.unitTurnQueue.getCurrentUnit(this.activePlayer);
  }

  /**
   * Get the current unit ID in the turn queue for the active player.
   */
  getCurrentQueueUnitId(): string | null {
    if (!this.unitTurnQueue) return null;
    return this.unitTurnQueue.getCurrentUnitId(this.activePlayer);
  }

  /**
   * Check if the unit queue is empty for the active player.
   */
  isQueueEmpty(): boolean {
    if (!this.unitTurnQueue) return true;
    return this.unitTurnQueue.isQueueEmpty(this.activePlayer);
  }

  /**
   * Get the number of units remaining in the queue.
   */
  getQueueLength(): number {
    if (!this.unitTurnQueue) return 0;
    return this.unitTurnQueue.getQueueLength(this.activePlayer);
  }

  /**
   * Select and focus on a unit (for queue transitions).
   */
  selectAndFocusUnit(unit: Unit): void {
    if (!unit) return;
    
    console.log(`[GameEngine] Selecting and focusing on unit ${unit.id} (${unit.type}) at (${unit.col}, ${unit.row})`);
    
    // Update store to select the unit
    if (this.storeActions) {
      this.storeActions.selectUnit(unit.id);
    }
    
    // Emit event for camera focus
    if (this.onStateChange) {
      this.onStateChange('FOCUS_UNIT', { unit });
    }
  }

  /**
   * Put a unit to sleep
   */
  unitSleep(unitId: string): boolean {
    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.warn(`[GameEngine] Sleep: Unit ${unitId} not found`);
      return false;
    }

    UnitActionManager.sleepUnit(unit);

    // The unit acted this turn — Minimum-1-Move no longer applies.
    unit.hasMovedThisTurn = true;

    // Update turn done status
    this.updateUnitTurnsDoneFlag(unit);

    // Remove sleeping unit from turn queue and check if turn should auto-end
    if (this.unitTurnQueue) {
      this.unitTurnQueue.checkUnitStatus(unitId);
    }
    this.checkAndEndTurnIfNoMoves('unit-slept');

    if (this.onStateChange) {
      this.onStateChange('UNIT_SLEPT', { unit });
    }

    return true;
  }

  /**
   * Wake up a sleeping unit
   */
  unitWake(unitId: string): boolean {
    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.warn(`[GameEngine] Wake: Unit ${unitId} not found`);
      return false;
    }

    UnitActionManager.wakeUnit(unit);

    // A sleeping unit keeps its movement points, but if it is woken after the
    // turn reset it may have none left — hand them back so the wake-up is
    // actually actionable. The turn-done flag is ALWAYS re-evaluated: a woken
    // unit that still has movement must become this turn's actor again
    // (otherwise it kept the sleeping "turns done" mark and was never queued).
    if (!unit.isDefeated && !unit.embarkedOn && (unit.movesRemaining || 0) <= 0) {
      const unitProps = GameEngine.UNIT_PROPS?.[unit.type];
      const wakeNavalBonus = unitProps?.naval ? this.wonderEffects?.navalMoveBonus(unit.civilizationId) ?? 0 : 0;
      unit.movesRemaining = (unitProps?.movement || 1) + wakeNavalBonus;
      if (unitProps?.naval) unit.maxMoves = (unitProps?.movement || 1) + wakeNavalBonus;
      unit.hasMovedThisTurn = false;
    }
    this.updateUnitTurnsDoneFlag(unit);

    if (this.onStateChange) {
      this.onStateChange('UNIT_WOKE', { unit });
    }

    return true;
  }

  /**
   * Unfortify a unit (wake from fortified state)
   */
  unfortifyUnit(unitId: string): boolean {
    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.warn(`[GameEngine] Unfortify: Unit ${unitId} not found`);
      return false;
    }

    unit.isFortified = false;
    // Unfortifying is a request to ACT with the unit, so give it its movement
    // back — a fortified unit is reset to 0 moves at the start of the turn and
    // would otherwise be unable to move even after being woken.
    if (!unit.isDefeated && !unit.embarkedOn && (unit.movesRemaining || 0) <= 0) {
      const unitProps = GameEngine.UNIT_PROPS?.[unit.type];
      const wakeNavalBonus = unitProps?.naval ? this.wonderEffects?.navalMoveBonus(unit.civilizationId) ?? 0 : 0;
      unit.movesRemaining = (unitProps?.movement || 1) + wakeNavalBonus;
      if (unitProps?.naval) unit.maxMoves = (unitProps?.movement || 1) + wakeNavalBonus;
      unit.hasMovedThisTurn = false;
    }
    this.updateUnitTurnsDoneFlag(unit);

    if (this.onStateChange) {
      this.onStateChange('UNIT_UNFORTIFIED', { unit });
    }

    return true;
  }

  /**
   * Fortify a unit
   */
  unitFortify(unitId: string): boolean {
    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.warn(`[GameEngine] Fortify: Unit ${unitId} not found`);
      return false;
    }

    UnitActionManager.fortifyUnit(unit);

    // The unit acted this turn — Minimum-1-Move no longer applies.
    unit.hasMovedThisTurn = true;

    // Update turn done status
    this.updateUnitTurnsDoneFlag(unit);

    // Remove fortified unit from turn queue and check if turn should auto-end
    if (this.unitTurnQueue) {
      this.unitTurnQueue.checkUnitStatus(unitId);
    }
    this.checkAndEndTurnIfNoMoves('unit-fortified');

    if (this.onStateChange) {
      this.onStateChange('UNIT_FORTIFIED', { unit });
    }

    return true;
  }

  // ─── Diplomat unit actions ──────────────────────────────────────────

  /**
   * Everything this diplomat can act on right now, each with the complete set
   * of abilities it has there.
   *
   * A diplomat can stand between two courts — a city on one side and a unit on
   * another — and the player is entitled to choose which one to open with, so
   * every adjacent foreign city and unit is reported rather than the first one
   * found. The abilities come from `DiplomatAbilities`, which is the same rule
   * set `executeDiplomatAction` validates against.
   */
  getDiplomatTargets(diplomatId: string): DiplomatTarget[] {
    const diplomat = this.units.find(u => u.id === diplomatId);
    if (!diplomat || diplomat.type !== 'diplomat') return [];
    if ((diplomat.movesRemaining || 0) <= 0) return [];

    const dm = this.diplomacyManager;
    const ourId = diplomat.civilizationId;
    const targets: DiplomatTarget[] = [];
    // Barbarians are not a court: no treasury to bribe, no secrets to steal, no
    // opinion of us to weigh a treaty against. Left in the list they would be
    // the juiciest-looking target on the board — an unfounded embassy scores
    // highest of anything a diplomat can do — and an AI diplomat would spend
    // every turn founding one with a village.
    const negotiable = (civId: number) =>
      civId !== BARBARIAN_CIV_ID && !this.teamManager.isTeammate(ourId, civId);

    for (const n of this.squareGrid!.getNeighbors(diplomat.col, diplomat.row)) {
      const city = this.getCityAt(n.col, n.row);
      if (city && city.civilizationId !== ourId && negotiable(city.civilizationId)) {
        targets.push(this.describeDiplomatTarget(dm, ourId, 'city', city.civilizationId, {
          cityId: city.id,
          cityName: city.name,
        }));
        continue;
      }

      const unit = this.getUnitAt(n.col, n.row);
      if (unit && unit.civilizationId !== ourId && negotiable(unit.civilizationId) && !unit.isDefeated) {
        targets.push(this.describeDiplomatTarget(dm, ourId, 'unit', unit.civilizationId, {
          unitId: unit.id,
          unitType: unit.type,
        }));
      }
    }

    return targets;
  }

  /** Build one `DiplomatTarget`: the facts the ability rules read, resolved. */
  private describeDiplomatTarget(
    dm: DiplomacyManager,
    ourId: number,
    kind: 'city' | 'unit',
    targetCivId: number,
    detail: { cityId?: string; cityName?: string; unitId?: string; unitType?: string },
  ): DiplomatTarget {
    const status = dm.getStatus(ourId, targetCivId);
    // An embargo names a third party, so the other civs are what make the
    // proposal meaningful — anyone we have met and who is not one of the two.
    const embargoCandidates = this.civilizations
      .filter(c => c.id !== ourId
        && c.id !== targetCivId
        && c.isAlive !== false
        && !this.teamManager.isTeammate(ourId, c.id)
        && dm.hasContacted(ourId, c.id))
      .map(c => c.id);
    // A call to arms names OUR enemy — and only one this court has met.
    const jointWarCandidates = dm.getEnemies(ourId)
      .filter(enemyId => enemyId !== targetCivId && dm.hasContacted(targetCivId, enemyId));
    const tradeOptions = dm.getTechTradeOptions(ourId, targetCivId);
    const actions = diplomatActionsFor({
      kind,
      status,
      hasEmbassy: dm.hasEmbassy(ourId, targetCivId),
      activeTreaties: dm.getActiveTreaties(ourId, targetCivId),
      canTradeTechs: dm.canTradeTechs(ourId, targetCivId).ok,
      // Knowledge is only handed over face to face: both diplomats have to
      // be standing together for a technology to change hands at all.
      hasDiplomatContact: dm.hasDiplomatContact(ourId, targetCivId),
      // The supply and demand sides of a knowledge deal: what we could sell
      // them or give them, and what we would have to pay for.
      techsWeCanOffer: tradeOptions.weHaveTheyLack.length,
      techsWeWant: tradeOptions.theyHaveWeLack.length,
      embargoCandidates,
      jointWarCandidates,
      isTeammate: this.teamManager.isTeammate(ourId, targetCivId),
    });
    return { targetCivId, kind, status, actions, ...detail };
  }

  /**
   * The diplomat's single best contact, for callers that just want "the court
   * next door": the first adjacent foreign city or unit, or null when the
   * diplomat is standing nowhere useful.
   */
  getDiplomatActions(diplomatId: string): { targetCivId: number; actions: DiplomatAction[] } | null {
    const [first] = this.getDiplomatTargets(diplomatId);
    return first ? { targetCivId: first.targetCivId, actions: first.actions } : null;
  }

  /**
   * Resolve the target an action was aimed at: the adjacent city or unit of
   * `targetCivId`, narrowed by `options` when the diplomat stands next to more
   * than one of them. Null when there is nothing of that civ to act on.
   */
  private findDiplomatTarget(
    diplomat: Unit,
    targetCivId: number,
    options?: DiplomatActionOptions,
  ): DiplomatTarget | null {
    const all = this.getDiplomatTargets(diplomat.id);
    const ofCiv = all.filter(t => t.targetCivId === targetCivId);
    if (ofCiv.length === 0) return null;
    if (options?.cityId) {
      const city = ofCiv.find(t => t.kind === 'city' && t.cityId === options.cityId);
      if (city) return city;
    }
    if (options?.unitId) {
      const unit = ofCiv.find(t => t.kind === 'unit' && t.unitId === options.unitId);
      if (unit) return unit;
    }
    // A city before a unit: the city is where a diplomat has something to say,
    // a unit is only a body to bribe or a soldier to parley with.
    return ofCiv.find(t => t.kind === 'city') ?? ofCiv[0];
  }

  /** The adjacent city of `civId` the action resolved against, if it is one. */
  private adjacentEnemyCity(diplomat: Unit, civId: number, cityId?: string): City | null {
    const neighbors = this.squareGrid!.getNeighbors(diplomat.col, diplomat.row);
    for (const n of neighbors) {
      const city = this.getCityAt(n.col, n.row);
      if (city && city.civilizationId === civId && (!cityId || city.id === cityId)) return city;
    }
    return null;
  }

  /**
   * Execute a diplomat action. Consumes the diplomat's move.
   *
   * The action is checked against the very same ability list the player's menu
   * is drawn from (`getDiplomatTargets`), so the three ways in — menu, AI and a
   * direct call — cannot disagree about what a diplomat may do here. That is
   * what stopped the menu offering "Establish Embassy" in a war zone where the
   * engine had no intention of running it.
   */
  executeDiplomatAction(
    diplomatId: string,
    action: string,
    targetCivId: number,
    options?: DiplomatActionOptions,
  ): DiplomatActionResult {
    const diplomat = this.units.find(u => u.id === diplomatId);
    if (!diplomat || diplomat.type !== 'diplomat') return { success: false, reason: 'Not a diplomat' };
    if ((diplomat.movesRemaining || 0) <= 0) return { success: false, reason: 'No moves remaining' };
    // Locked teammates are not valid diplomat targets at all: the menu never
    // offers them, and a direct/AI call must not be able to bypass that.
    if (this.teamManager.isTeammate(diplomat.civilizationId, targetCivId)) {
      return { success: false, reason: 'Locked allies cannot be targeted by a diplomat' };
    }

    const target = this.findDiplomatTarget(diplomat, targetCivId, options);
    if (!target) {
      return { success: false, reason: this.noAdjacentTargetReason(diplomat, targetCivId) };
    }
    if (!target.actions.includes(action as DiplomatAction)) {
      // The ability exists, just not here — a war zone has no embassy to found,
      // a city has no unit to bribe, a signed treaty is not offered again.
      return {
        success: false,
        target,
        reason: `${action.replace(/_/g, ' ')} is not possible here`,
      };
    }

    /** Spend the diplomat's turn and let the turn machinery know. */
    const spend = (why: string) => {
      diplomat.movesRemaining = 0;
      if (this.unitTurnQueue) this.unitTurnQueue.checkUnitStatus(diplomatId);
      if (this.activePlayer === diplomat.civilizationId) this.checkAndEndTurnIfNoMoves(why);
    };

    let result: unknown;

    switch (action as DiplomatAction) {
      case 'gather_intelligence':
        result = this.diplomacyManager.gatherIntelligence(diplomat.civilizationId, targetCivId);
        spend('diplomat-gather-intelligence');
        return { success: true, type: 'intelligence', report: result, target };

      case 'propose_peace':
      case 'propose_ceasefire':
      case 'propose_alliance':
      case 'demand_tribute':
      case 'offer_open_borders':
      case 'propose_trade_agreement':
      case 'propose_mutual_defense':
      case 'propose_non_aggression':
      case 'propose_embargo':
      case 'propose_joint_war': {
        // Every term has a default here, so a bare call still reaches the
        // responder as a complete proposal: a demand is worth something, a
        // trade deal pays something, an embargo a concrete third party. The
        // player who wants different terms says so — the negotiation screen is
        // open on the other side of this call.
        const proposal: DiplomacyProposal = {
          fromCivId: diplomat.civilizationId,
          toCivId: targetCivId,
          action: action as DiplomatAction,
          goldAmount: action === 'demand_tribute'
            ? options?.goldAmount ?? DEFAULT_TRIBUTE_DEMAND
            : action === 'propose_trade_agreement'
              ? options?.goldAmount ?? DEFAULT_TRADE_GOLD_PER_TURN
              : undefined,
          embargoTargetId: options?.embargoTargetId
            ?? (action === 'propose_joint_war'
              // A call to arms defaults to OUR first live enemy — the war the
              // ally is being asked to join is the one we are actually in.
              ? this.diplomacyManager.getEnemies(diplomat.civilizationId)[0]
              : this.pickEmbargoTarget(diplomat.civilizationId, targetCivId)),
        };
        result = this.diplomacyManager.processProposal(proposal);
        spend('diplomat-proposal');
        return { success: true, type: 'proposal', response: result, target };
      }

      case 'gift_gold':
      case 'offer_gift':
      case 'request_gold': {
        // Money offered or asked for. The amount is the player's to name; the
        // other court decides whether to accept it.
        const proposal: DiplomacyProposal = {
          fromCivId: diplomat.civilizationId,
          toCivId: targetCivId,
          action: action as DiplomatAction,
          goldAmount: options?.goldAmount ?? DEFAULT_TRIBUTE_DEMAND,
        };
        result = this.diplomacyManager.processProposal(proposal);
        spend('diplomat-gold');
        return { success: true, type: 'proposal', response: result, target };
      }

      case 'call_for_help': {
        // Ask the ally to take up arms against the enemy we are fighting.
        const proposal: DiplomacyProposal = {
          fromCivId: diplomat.civilizationId,
          toCivId: targetCivId,
          action: 'call_for_help',
          embargoTargetId: options?.embargoTargetId
            ?? this.diplomacyManager.getEnemies(diplomat.civilizationId)[0],
        };
        result = this.diplomacyManager.processProposal(proposal);
        spend('diplomat-call-for-help');
        return { success: true, type: 'proposal', response: result, target };
      }

      case 'offer_tech_exchange': {
        const swap = this.pickTechOfferTerm(diplomat.civilizationId, targetCivId);
        const proposal: DiplomacyProposal = {
          fromCivId: diplomat.civilizationId,
          toCivId: targetCivId,
          action: 'offer_tech_exchange',
          techOffered: options?.techOffered ?? swap.techOffered,
          techRequested: options?.techRequested ?? swap.techRequested,
        };
        result = this.diplomacyManager.processProposal(proposal);
        spend('diplomat-proposal');
        return { success: true, type: 'proposal', response: result, target };
      }

      case 'offer_tech_for_gold': {
        // Knowledge for money: the terms say whether this diplomat is selling a
        // secret or buying one, and the gold is the price either way.
        const terms = this.diplomacyManager.pickTechForGoldTerm(diplomat.civilizationId, targetCivId);
        const proposal: DiplomacyProposal = {
          fromCivId: diplomat.civilizationId,
          toCivId: targetCivId,
          action: 'offer_tech_for_gold',
          goldAmount: options?.goldAmount ?? terms.goldAmount,
          techOffered: options?.techOffered ?? terms.techOffered,
          techRequested: options?.techRequested ?? terms.techRequested,
        };
        result = this.diplomacyManager.processProposal(proposal);
        spend('diplomat-proposal');
        return { success: true, type: 'proposal', response: result, target };
      }

      case 'gift_technology': {
        // A gift of knowledge — no money changes hands, and the receiver's
        // opinion of the giver improves enormously.
        const terms = this.diplomacyManager.pickTechGiftTerm(diplomat.civilizationId, targetCivId);
        const proposal: DiplomacyProposal = {
          fromCivId: diplomat.civilizationId,
          toCivId: targetCivId,
          action: 'gift_technology',
          techOffered: options?.techOffered ?? terms.techOffered,
        };
        result = this.diplomacyManager.processProposal(proposal);
        spend('diplomat-proposal');
        return { success: true, type: 'proposal', response: result, target };
      }

      // ── Espionage: everything below happens INSIDE a foreign city ──

      case 'establish_embassy': {
        result = this.diplomacyManager.establishEmbassy(diplomat.civilizationId, targetCivId);
        spend('diplomat-embassy');
        return { success: true, type: 'espionage', espionage: result, target };
      }

      case 'investigate_city': {
        const city = this.adjacentEnemyCity(diplomat, targetCivId, target.cityId);
        if (!city) return { success: false, reason: 'No adjacent city to investigate', target };
        result = this.diplomacyManager.investigateCity(diplomat.civilizationId, city);
        spend('diplomat-investigate');
        return { success: true, type: 'espionage', espionage: result, target };
      }

      case 'industrial_sabotage': {
        const city = this.adjacentEnemyCity(diplomat, targetCivId, target.cityId);
        if (!city) return { success: false, reason: 'No adjacent city to sabotage', target };
        const espionage = this.diplomacyManager.industrialSabotage(diplomat.civilizationId, city);
        // A caught agent does not walk home: the diplomat is lost on the spot
        // (and its civ is now at war — see DiplomacyManager.blowCover).
        if (espionage.coverBlown) this.units = this.units.filter(u => u.id !== diplomatId);
        else spend('diplomat-sabotage');
        if (this.unitTurnQueue) this.unitTurnQueue.checkUnitStatus(diplomatId);
        if (this.activePlayer === diplomat.civilizationId) this.checkAndEndTurnIfNoMoves('diplomat-sabotage');
        return { success: true, type: 'espionage', espionage, target };
      }

      case 'steal_technology': {
        const espionage = this.diplomacyManager.stealTechnology(diplomat.civilizationId, targetCivId);
        // The secrets travel with the agent, so the grant happens only when the
        // theft itself succeeded — a caught spy takes nothing home.
        if (espionage.success && espionage.techId) {
          this.grantTech(diplomat.civilizationId, espionage.techId);
        }
        // Civ I: a stolen secret is discovered, always. The diplomat's career
        // ends either way.
        if (espionage.coverBlown) this.units = this.units.filter(u => u.id !== diplomatId);
        else spend('diplomat-steal-tech');
        if (this.unitTurnQueue) this.unitTurnQueue.checkUnitStatus(diplomatId);
        if (this.activePlayer === diplomat.civilizationId) this.checkAndEndTurnIfNoMoves('diplomat-steal-tech');
        return { success: true, type: 'espionage', espionage, target };
      }

      case 'incite_revolt': {
        // Covert: the agent works inside the adjacent city. The purse is
        // handed over up front; a caught agent's career ends on the spot.
        const city = this.adjacentEnemyCity(diplomat, targetCivId, target.cityId);
        if (!city) return { success: false, reason: 'No adjacent city to incite', target };
        const espionage = this.diplomacyManager.inciteRevolt(diplomat.civilizationId, city);
        if (espionage.coverBlown) this.units = this.units.filter(u => u.id !== diplomatId);
        else spend('diplomat-incite');
        if (this.unitTurnQueue) this.unitTurnQueue.checkUnitStatus(diplomatId);
        if (this.activePlayer === diplomat.civilizationId) this.checkAndEndTurnIfNoMoves('diplomat-incite');
        return { success: true, type: 'espionage', espionage, target };
      }

      case 'bribe_unit': {
        const targetUnit = target.unitId ? this.units.find(u => u.id === target.unitId) : null;
        if (!targetUnit) return { success: false, reason: 'No adjacent unit to bribe', target };
        result = this.diplomacyManager.bribeUnit(diplomat.civilizationId, targetUnit.id);
        spend('diplomat-bribe');
        // The diplomat walks home empty-handed either way — there is nothing
        // left to say once the money has been counted out.
        this.units = this.units.filter(u => u.id !== diplomatId);
        if (this.unitTurnQueue) this.unitTurnQueue.checkUnitStatus(diplomatId);
        if (this.activePlayer === diplomat.civilizationId) this.checkAndEndTurnIfNoMoves('diplomat-bribe');
        return { success: true, type: 'bribe', response: result, target };
      }

      default:
        return { success: false, reason: 'Unknown action', target };
    }
  }

  /**
   * A concrete Exchange of Knowledge for `civA`/`civB`, or empty when there is
   * nothing to swap.
   *
   * `pickTechSwap` asks whether the swap leaves the PROPOSER better off, which
   * is the right question for an AI and the wrong one for a player: a human who
   * asks for knowledge is entitled to propose a deal the evaluator dislikes and
   * decide for themselves. So when the evaluator declines, the terms still have
   * to be filled in — the plainest possible swap, their most advanced secret
   * against our cheapest one. The negotiation screen opens on the other side of
   * this call, where the player can name different terms or refuse outright.
   */
  private pickTechOfferTerm(civA: number, civB: number): { techOffered?: string; techRequested?: string } {
    const swap = this.diplomacyManager.pickTechSwap(civA, civB);
    if (swap) return swap;

    const opts = this.diplomacyManager.getTechTradeOptions(civA, civB);
    if (opts.weHaveTheyLack.length === 0 || opts.theyHaveWeLack.length === 0) return {};
    const cost = (id: string): number =>
      TECHNOLOGIES_DATA.find((t) => t.id === id)?.cost ?? 0;
    // Their best for our cheapest — a bare proposal, not a recommended one.
    const techRequested = opts.theyHaveWeLack.reduce(
      (best, id) => (cost(id) > cost(best) ? id : best),
      opts.theyHaveWeLack[0],
    );
    const techOffered = opts.weHaveTheyLack.reduce(
      (best, id) => (cost(id) < cost(best) ? id : best),
      opts.weHaveTheyLack[0],
    );
    return { techOffered, techRequested };
  }

  /**
   * The third party a joint embargo would name: a shared enemy if there is one
   * (an embargo is only worth agreeing on when you both hate someone), and
   * otherwise the weakest other civ either of us has met.
   */
  private pickEmbargoTarget(civA: number, civB: number): number | undefined {
    const dm = this.diplomacyManager;
    const third = this.civilizations.filter(
      c => c.id !== civA && c.id !== civB && c.isAlive !== false && dm.hasContacted(civA, c.id),
    );
    if (third.length === 0) return undefined;
    const theirEnemies = new Set(dm.getEnemies(civB));
    const shared = third.filter(c => theirEnemies.has(c.id));
    const pool = shared.length > 0 ? shared : third;
    // Weakest first: a blockade is worth most against someone you could not
    // have beaten yourself.
    return pool.reduce((weakest, c) =>
      (c.resources?.gold ?? 0) < (weakest.resources?.gold ?? 0) ? c : weakest,
    ).id;
  }

  /** Why a diplomat has nothing to say to `targetCivId`, in the player's terms. */
  private noAdjacentTargetReason(diplomat: Unit, targetCivId: number): string {
    const touchingAnything = this.squareGrid!
      .getNeighbors(diplomat.col, diplomat.row)
      .some(n => {
        const city = this.getCityAt(n.col, n.row);
        const unit = this.getUnitAt(n.col, n.row);
        return (city && city.civilizationId !== diplomat.civilizationId)
          || (unit && unit.civilizationId !== diplomat.civilizationId);
      });
    return touchingAnything
      ? `Nothing to act on: civ ${targetCivId} is not next door (or is barbarian)`
      : 'No adjacent foreign city or unit';
  }

  /**
   * Civ I spoils of war: the conqueror's scientists plunder the fallen city's
   * libraries and walk away with ONE random technology the former owner knew
   * and the conqueror did not. Returns null when there was nothing left to
   * learn. Reused by the capture screen for its "…discover the secrets of X!"
   * line, so the UI never has to re-derive the pick.
   */
  plunderTechOnCapture(capturerCivId: number, ownerCivId: number): { techId: string; techName: string } | null {
    const options = this.diplomacyManager.getTechTradeOptions(capturerCivId, ownerCivId).theyHaveWeLack;
    if (options.length === 0) return null;
    const techId = options[Math.floor(this.rng() * options.length)];
    this.grantTech(capturerCivId, techId);
    const techName = TECHNOLOGIES_DATA.find((t) => t.id === techId)?.name ?? techId;
    return { techId, techName };
  }

  // ─── Unit ledger (statistics) ────────────────────────────────────────

  /**
   * Record that one of a civ's units was destroyed.
   *
   * Counted by unit id, so the several combat paths that can emit
   * `UNIT_DEFEATED` for the same death — and the delayed removal that follows
   * it — cannot tally it twice. Returns whether this was a new death, so a
   * caller can tell a duplicate from a first sight.
   */
  recordUnitDefeated(unit: { id?: string; civilizationId?: number }): boolean {
    const civId = unit?.civilizationId;
    const id = unit?.id;
    if (civId === undefined || civId < 0) return false;
    if (id !== undefined) {
      if (this.countedDefeats.has(id)) return false;
      this.countedDefeats.add(id);
    }
    const entry = this.ledgerFor(civId);
    entry.lost += 1;
    return true;
  }

  /** Record that one of a civ's units was disbanded rather than killed. */
  recordUnitDisbanded(unit: { id?: string; civilizationId?: number }): void {
    const civId = unit?.civilizationId;
    if (civId === undefined || civId < 0) return;
    if (unit.id !== undefined) this.countedDefeats.add(unit.id);
    this.ledgerFor(civId).disbanded += 1;
  }

  /** The tallies for one civ, zeroed when nothing has happened yet. */
  getUnitLedger(civId: number): { lost: number; disbanded: number } {
    return { ...this.ledgerFor(civId) };
  }

  /** Serialise the ledgers (for save/load), keyed as plain object. */
  exportUnitLedger(): Record<string, { lost: number; disbanded: number }> {
    const out: Record<string, { lost: number; disbanded: number }> = {};
    for (const [civId, entry] of this.unitLedger) out[String(civId)] = { ...entry };
    return out;
  }

  restoreUnitLedger(data: Record<string, { lost?: number; disbanded?: number }> | undefined): void {
    this.unitLedger.clear();
    this.countedDefeats.clear();
    if (!data) return;
    for (const [key, value] of Object.entries(data)) {
      const civId = Number(key);
      if (!Number.isFinite(civId)) continue;
      this.unitLedger.set(civId, {
        lost: Math.max(0, value?.lost ?? 0),
        disbanded: Math.max(0, value?.disbanded ?? 0),
      });
    }
    // A loaded game has already lost units before the save was taken; without
    // these ids the first reload would re-count every death on the board.
    for (const unit of this.units ?? []) {
      if (unit.isDefeated) this.countedDefeats.add(unit.id);
    }
  }

  private ledgerFor(civId: number): { lost: number; disbanded: number } {
    let entry = this.unitLedger.get(civId);
    if (!entry) {
      entry = { lost: 0, disbanded: 0 };
      this.unitLedger.set(civId, entry);
    }
    return entry;
  }

  /**
   * Start (or continue) building an improvement on the tile the settler stands
   * on. Civ I: construction takes a fixed number of worker-turns depending on
   * the improvement and the terrain; the settler stays on the tile and works
   * until the timer expires. Each call performs ONE turn of work and consumes
   * the settler's movement — the remaining turns are advanced by
   * `advanceUnitWork` at the start of each subsequent turn.
   */
  buildImprovement(unitId: string, improvementType: string): boolean {
    const type = GameEngine.canonicalImprovementType(improvementType);
    console.log(`[GameEngine] buildImprovement called: unitId=${unitId}, type=${type}`);

    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.warn(`[GameEngine] Build: Unit ${unitId} not found`);
      return false;
    }

    // Feasibility (terrain construction-time table, tech prerequisites, river
    // bridge, irrigation water adjacency, upgrade prerequisite, existing
    // improvement). Read-only — mirrors canBuildImprovement.
    if (!this.canBuildImprovement(unitId, type)) {
      console.warn(`[GameEngine] Build: ${type} not feasible at (${unit.col},${unit.row})`);
      return false;
    }

    // Movement gating: the settler needs at least some movement to work the
    // turn (a working settler that already spent its turn cannot work again).
    const canPerform = UnitActionManager.canPerformAction(unit, 'build_improvement', 1);
    if (!canPerform) {
      console.warn(`[GameEngine] Build: Unit ${unit.id} cannot start work (no moves / fortified)`);
      return false;
    }

    const tile = this.getTileAt(unit.col, unit.row)!;
    const terrain = tile.terrain || tile.type || '';
    const requiredTurns = this.improvementBuildTurns(type, terrain);

    // Start work if not already working on this exact improvement; a settler
    // that is already working just spends another turn on the site. The turn
    // spent NOW is the first of the required worker-turns, so the remaining
    // count starts at requiredTurns - 1 (advanceUnitWork decrements the rest).
    if (unit.workTarget !== type) {
      unit.workTarget = type;
      unit.workTurns = requiredTurns - 1;
      console.log(`[GameEngine] Unit ${unit.id} starts ${type} on ${terrain} (${requiredTurns} worker-turns)`);
    } else {
      console.log(`[GameEngine] Unit ${unit.id} continues ${type} (${unit.workTurns} worker-turns left)`);
    }

    // The settler spends this turn working and cannot move.
    unit.movesRemaining = 0;
    unit.hasMovedThisTurn = true;
    this.updateUnitTurnsDoneFlag(unit);

    if (this.onStateChange) {
      this.onStateChange('IMPROVEMENT_WORK_STARTED', {
        unit, tile, improvementType: type, turns: unit.workTurns,
      });
    }

    if (this.unitTurnQueue) {
      this.unitTurnQueue.checkUnitStatus(unitId);
    }
    this.checkAndEndTurnIfNoMoves('improvement-work-started');
    return true;
  }

  /**
   * Map action-facing improvement ids to the canonical constant keys. The UI
   * and keyboard send 'mine' (singular) while TileImprovementConstants uses
   * 'mines'. Canonicalizing keeps terrain restrictions and stored ids correct.
   */
  private static canonicalImprovementType(type: string): string {
    return type === 'mine' ? IMPROVEMENT_TYPES.MINES : type;
  }

  /**
   * Whether a unit could currently build an improvement on the tile it is
   * standing on (terrain construction-time table, tech prerequisites, river
   * bridge, irrigation water adjacency, upgrade prerequisite, existing
   * improvement). Read-only — mirrors the feasibility checks of
   * `buildImprovement` without consuming movement. Movement is checked
   * separately via `hasMovesForImprovement`.
   */
  canBuildImprovement(unitId: string, improvementType: string): boolean {
    const type = GameEngine.canonicalImprovementType(improvementType);
    const unit = this.units.find((u) => u.id === unitId);
    if (!unit || unit.type !== 'settler') return false;

    const tile = this.getTileAt(unit.col, unit.row);
    if (!tile) return false;

    const props = IMPROVEMENT_PROPERTIES[type];
    if (!props) return false;

    const terrain = tile.terrain || tile.type || '';

    // Civ1 construction-time table defines which terrains each improvement can
    // be built on (a missing per-terrain entry means "not buildable there").
    if (props.turnsByTerrain) {
      if (props.turnsByTerrain[terrain] === undefined) return false;
    } else if (props.terrainRestrictions && !props.terrainRestrictions.includes(terrain)) {
      return false;
    }

    // Tech prerequisites (railroad, fortress, bridge-building on rivers).
    if (props.requiredTech && !this.hasResearched(unit.civilizationId, props.requiredTech)) return false;
    if (props.riverBridgeRequired && terrain === TERRAIN_TYPES.RIVER) {
      if (!this.hasResearched(unit.civilizationId, BRIDGE_BUILDING_TECH)) return false;
    }

    // Civ1: irrigation requires fresh water (river/lake) or an already
    // irrigated tile orthogonally adjacent.
    if (type === IMPROVEMENT_TYPES.IRRIGATION) {
      if (!this.hasFreshWaterAdjacency(unit.col, unit.row)) return false;
    }

    // Terrain transformations (e.g. irrigate jungle -> grassland) are allowed
    // regardless of an existing road/railroad on the tile. Plain builds are
    // blocked by an existing improvement unless there is an upgrade path.
    const transformsTerrain = !!props.convertsToByTerrain && terrain in props.convertsToByTerrain;
    if (!transformsTerrain) {
      const requiredBase = (IMPROVEMENT_REQUIREMENTS as Record<string, string>)[type];
      if (requiredBase) {
        if (tile.improvement !== requiredBase) return false;
      } else if (tile.improvement) {
        return false;
      }
    }

    return true;
  }

  /**
   * Civ1 worker-turns required to build an improvement on a terrain type
   * (from the per-terrain construction-time table). Accepts both 'mine' and
   * 'mines' (the canonical constant key).
   */
  improvementBuildTurns(type: string, terrain: string): number {
    const canonical = GameEngine.canonicalImprovementType(type);
    const props = IMPROVEMENT_PROPERTIES[canonical];
    const perTerrain = props?.turnsByTerrain?.[terrain];
    if (perTerrain !== undefined) return perTerrain;
    return props?.turns || 1;
  }

  /**
   * Irrigation supply rule.
   *
   * Civ 1 only irrigated a tile touching fresh water, which left whole cities
   * short of farmland whenever the river ran past a corner of the map. A tile
   * may now be irrigated when fresh water (a river or lake) is within
   * {@link IRRIGATION_WATER_REACH} orthogonal steps, i.e. a canal can be dug
   * out to it. An already-irrigated tile counts as a supply point too, so a
   * canal may be extended from an existing one.
   *
   * Ocean is neither a supply nor a step: salt water does not irrigate and a
   * worker cannot dig through it.
   */
  private hasFreshWaterAdjacency(col: number, row: number): boolean {
    const grid = this.squareGrid;
    if (!grid) return false;

    const directions = [
      { col: 0, row: -1 },
      { col: 1, row: 0 },
      { col: 0, row: 1 },
      { col: -1, row: 0 },
    ];

    const seen = new Set<string>([`${col},${row}`]);
    let frontier = [{ col, row }];

    for (let depth = 0; depth <= GameEngine.IRRIGATION_WATER_REACH; depth++) {
      const next: Array<{ col: number; row: number }> = [];
      for (const node of frontier) {
        // The tile being irrigated is never its own supply point.
        if (depth > 0) {
          const tile = this.getTileAt(node.col, node.row);
          if (tile) {
            const terrain = tile.terrain || tile.type || '';
            if (terrain === TERRAIN_TYPES.RIVER || terrain === TERRAIN_TYPES.LAKE) return true;
            if (tile.improvement === IMPROVEMENT_TYPES.IRRIGATION) return true;
          }
        }
        if (depth === GameEngine.IRRIGATION_WATER_REACH) continue;
        for (const dir of directions) {
          const nc = node.col + dir.col;
          const nr = node.row + dir.row;
          if (!grid.isValidSquare(nc, nr)) continue;
          const key = `${nc},${nr}`;
          if (seen.has(key)) continue;
          const ahead = this.getTileAt(nc, nr);
          if (!ahead) continue;
          const aheadTerrain = ahead.terrain || ahead.type || '';
          if (aheadTerrain === TERRAIN_TYPES.OCEAN || aheadTerrain === 'sea') continue;
          seen.add(key);
          next.push({ col: nc, row: nr });
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }
    return false;
  }

  /**
   * Whether irrigation could be built on this tile at all — fresh water within
   * {@link IRRIGATION_WATER_REACH}. Exposed so the AI can ask the build rule
   * itself instead of guessing and then being refused by `canBuildImprovement`.
   */
  canSupplyIrrigation(col: number, row: number): boolean {
    return this.hasFreshWaterAdjacency(col, row);
  }

  /**
   * Advance a settler's in-progress improvement by one worker-turn (called at
   * the start of the player's turn). Returns true when the improvement
   * completed this turn.
   */
  advanceUnitWork(unitId: string): boolean {
    const unit = this.units.find((u) => u.id === unitId);
    if (!unit || !unit.workTarget) return false;

    unit.workTurns = (unit.workTurns ?? 1) - 1;
    if (unit.workTurns <= 0) {
      this.completeImprovement(unit);
      return true;
    }

    // Still under construction — the settler stays on the site all turn.
    unit.movesRemaining = 0;
    this.updateUnitTurnsDoneFlag(unit);
    return false;
  }

  /**
   * Apply the finished improvement: terrain transformation (Civ1) or a plain
   * improvement placement. Clears the settler's work state.
   */
  private completeImprovement(unit: Unit): void {
    const type = unit.workTarget;
    const tile = this.getTileAt(unit.col, unit.row);
    unit.workTarget = null;
    unit.workTurns = 0;
    if (!tile) return;

    const props = IMPROVEMENT_PROPERTIES[type];
    const terrain = tile.terrain || tile.type || '';
    const convertedTo = props?.convertsToByTerrain?.[terrain];
    if (convertedTo) {
      this.convertTile(tile, convertedTo);
      console.log(`[GameEngine] Completed ${type} on ${terrain} -> ${convertedTo} at (${unit.col},${unit.row})`);
    } else {
      tile.improvement = type;
      console.log(`[GameEngine] Completed ${type} at (${unit.col},${unit.row})`);
    }

    if (this.onStateChange) {
      this.onStateChange('IMPROVEMENT_BUILT', { unit, tile, improvementType: type });
    }
  }

  /**
   * Whether a civilization has researched a technology. Falls back to the
   * shared tree's union flag when the civ has no tech list.
   */
  private hasResearched(civId: number, techId: string): boolean {
    const civ = this.civilizations?.find((c) => c.id === civId);
    if (civ && Array.isArray((civ as { technologies?: string[] }).technologies)) {
      return (civ as { technologies: string[] }).technologies.includes(techId);
    }
    const tech = this.technologies?.find((t) => t.id === techId);
    return !!tech?.researched;
  }

  /**
   * Transform a tile to a new terrain type, reassigning its special resource
   * per the Civ1 rule (the new terrain carries its own resource; grassland and
   * river have none). Road/railroad infrastructure is kept; other improvements
   * are removed (they cannot exist on the new terrain).
   */
  private convertTile(
    tile: { type?: string; terrain?: string; resource?: string | null; improvement?: string | null },
    toTerrain: string | undefined
  ): void {
    if (!toTerrain) return;
    const improvement = tile.improvement;
    tile.type = toTerrain;
    tile.terrain = toTerrain;
    tile.resource = TERRAIN_RESOURCES[toTerrain] ?? null;
    if (improvement && improvement !== IMPROVEMENT_TYPES.ROAD && improvement !== IMPROVEMENT_TYPES.RAILROAD) {
      tile.improvement = null;
    }
    // Terrain type changes can change landmass connectivity (a river/lake
    // conversion), so the cached graph must be rebuilt.
    this.invalidateLandmassCache();
  }

  /**
   * Drop the cached landmass graph. Call after ANY terrain-type mutation
   * (improvements, scripted/test map edits) so `areLandConnected` and the
   * island-size helpers never serve stale geography.
   */
  invalidateLandmassCache(): void {
    this.landmassIds = null;
    this.landmassSizes = [];
    this.landmassCacheKey = null;
  }

  /**
   * Whether the unit can start/continue improvement work right now — it just
   * needs SOME movement (one worker-turn) and must not be fortified. Civ I:
   * construction spans multiple turns; each turn consumes the settler's move.
   */
  hasMovesForImprovement(unitId: string, _improvementType: string): boolean {
    const unit = this.units.find((u) => u.id === unitId);
    if (!unit) return false;
    return UnitActionManager.canPerformAction(unit, 'build_improvement', 1);
  }

  /**
   * Clean pollution from the tile the unit is standing on
   */
  cleanPollution(unitId: string): boolean {
    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.warn(`[GameEngine] cleanPollution: Unit ${unitId} not found`);
      return false;
    }
    if (unit.type !== 'settler') return false;

    const canPerform = UnitActionManager.canPerformAction(unit, 'clean_pollution', 2);
    if (!canPerform) {
      return false;
    }

    const tile = this.getTileAt(unit.col, unit.row);
    if (!tile) {
      return false;
    }

    if (tile.improvement !== 'pollution') {
      console.warn(`[GameEngine] cleanPollution: No pollution at (${unit.col},${unit.row})`);
      return false;
    }

    tile.improvement = null;
    unit.movesRemaining = (unit.movesRemaining || 0) - 2;
    this.updateUnitTurnsDoneFlag(unit);

    console.log(`[GameEngine] Unit ${unit.id} cleaned pollution at (${unit.col},${unit.row})`);

    if (this.onStateChange) {
      this.onStateChange('POLLUTION_CLEANED', { unit, tile });
    }

    // Remove the worker from the turn queue if it spent all its moves, so the
    // queue can empty and auto-end-turn can trigger after cleaning.
    if (this.unitTurnQueue) {
      this.unitTurnQueue.checkUnitStatus(unitId);
    }

    this.checkAndEndTurnIfNoMoves('pollution-cleaned');
    return true;
  }

  /**
   * Attach a unit to another unit (deletes the attaching unit)
   */
  attachUnit(unitId: string, targetUnitId: string): boolean {
    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.warn(`[GameEngine] Attach: Unit ${unitId} not found`);
      return false;
    }

    const targetUnit = this.units.find(u => u.id === targetUnitId);
    if (!targetUnit) {
      console.warn(`[GameEngine] Attach: Target unit ${targetUnitId} not found`);
      return false;
    }

    if (unit.civilizationId !== targetUnit.civilizationId) {
      console.warn(`[GameEngine] Attach: Cannot attach to enemy unit`);
      return false;
    }

    if (unit.id === targetUnit.id) {
      console.warn(`[GameEngine] Attach: Cannot attach to self`);
      return false;
    }

    // Move the unit to the target's position and delete it
    unit.col = targetUnit.col;
    unit.row = targetUnit.row;
    this.units = this.units.filter(u => u.id !== unitId);

    // The attached unit is gone — remove it from the turn queue so the queue
    // can empty and auto-end-turn can trigger.
    this.unitTurnQueue?.removeUnit(unitId);
    
    // Phase 3.2: If a scout was disbanded, reassign zones
    if (unit.type === 'scout') {
      this.onScoutDeath(unit);
    }

    console.log(`[ATTACH] Unit ${unit.type} (${unitId}) attached to ${targetUnit.type} (${targetUnitId}) at (${targetUnit.col},${targetUnit.row}) and was deleted`);

    if (this.onStateChange) {
      this.onStateChange('UNIT_ATTACHED', { unit, targetUnit });
    }

    // Check if turn should end automatically
    this.checkAndEndTurnIfNoMoves('unit-attached');

    return true;
  }

  /**
   * Disband (permanently remove) a unit from the game
   */
  disbandUnit(unitId: string): boolean {
    const unit = this.units.find(u => u.id === unitId);
    if (!unit) {
      console.warn(`[GameEngine] disbandUnit: Unit ${unitId} not found`);
      return false;
    }

    // Only allow disbanding own units
    if (unit.civilizationId !== this.activePlayer) {
      console.warn(`[GameEngine] disbandUnit: Cannot disband enemy unit`);
      return false;
    }

    console.log(`[GameEngine] Disbanding unit ${unit.type} (${unitId}) at (${unit.col},${unit.row})`);

    // Remove from unit turn queue
    if (this.unitTurnQueue) {
      this.unitTurnQueue.unitDone(unit.civilizationId, unitId);
    }

    // Remove from units array
    this.units = this.units.filter(u => u.id !== unitId);

    // Handle scout death for AI zone reassignment
    if (unit.type === 'scout') {
      this.onScoutDeath(unit);
    }

    if (this.onStateChange) {
      this.onStateChange('UNIT_DISBANDED', { unit });
    }

    this.checkAndEndTurnIfNoMoves('unit-disbanded');
    return true;
  }

  /**
   * Rush production in a city by spending gold
   */
  rushCityProduction(cityId: string): boolean {
    const city = this.cities.find(c => c.id === cityId);
    if (!city) {
      console.warn('[GameEngine] rushCityProduction: City not found or not owned');
      return false;
    }

    // The city pays for its own rush. Reading the civ from `activePlayer` made
    // this unreachable for anyone but the human: the AI's own production pass
    // calls it to spend its treasury, and every call returned false, so AI gold
    // could never buy the shields it was saving for.
    const civ = this.civilizations[city.civilizationId];
    if (!civ) {
      console.warn('[GameEngine] rushCityProduction: No civ owns that city');
      return false;
    }

    if (!city.currentProduction) {
      console.warn('[GameEngine] rushCityProduction: No production in progress');
      return false;
    }

    const totalCost = city.currentProduction.cost || 0;
    const stored = city.productionStored || city.productionProgress || 0;
    const remaining = Math.max(0, totalCost - stored);
    // The one shield→gold rate, shared with `purchaseCityProduction` and the UI.
    const goldCost = remaining * PURCHASE_GOLD_PER_SHIELD;

    if (goldCost <= 0) {
      console.log('[GameEngine] rushCityProduction: Production already complete');
      return false;
    }

    const civResources = civ.resources || { gold: 0 };
    if ((civResources.gold || 0) < goldCost) {
      console.warn(`[GameEngine] rushCityProduction: Not enough gold (need ${goldCost}, have ${civResources.gold})`);
      return false;
    }

    // Deduct gold
    civResources.gold = (civResources.gold || 0) - goldCost;

    // Complete production
    city.productionStored = totalCost;
    if (city.productionProgress !== undefined) {
      city.productionProgress = totalCost;
    }

    console.log(`[GameEngine] Rushed production in ${city.name}: spent ${goldCost} gold`);

    if (this.onStateChange) {
      this.onStateChange('PRODUCTION_RUSHED', { city, goldCost });
    }

    return true;
  }

  /**
   * Sell a building from a city. Only one building can be sold per city per
   * turn. Wonders and the palace cannot be sold. Refund is 50% of the
   * building cost.
   */
  sellBuilding(cityId: string, buildingType: string, options?: { force?: boolean }): { success: boolean; refund?: number; reason?: string } {
    // Whose sale is this? The city's OWNER — not `activePlayer`.
    //
    // This used to resolve the civ from `activePlayer` and then refuse any city
    // that did not belong to it, so an AI civ could only ever liquidate a
    // building while it happened to be the active player: never in a human game,
    // and one civ at a time in an AI game. The refund was credited to
    // `activePlayer` too, so even a sale that got past the checks would have paid
    // the wrong civilisation. The visible symptom was an AI empire sitting on
    // zero gold with a dozen buildings per city — its entire maintenance bill
    // unpaid and no way to raise a penny — because every attempted sale came
    // back "City not found or not owned" and the audit silently did nothing.
    const city = this.cities.find(c => c.id === cityId);
    if (!city) return { success: false, reason: 'City not found' };

    const civ = this.civilizations[city.civilizationId];
    if (!civ) return { success: false, reason: 'No civ owns that city' };

    // `force` is the AI's own path: it may liquidate its own city's buildings
    // without being the active player. Without it, a sale is a player action and
    // stays restricted to the human's own active city.
    if (!options?.force) {
      if (!civ.isHuman) return { success: false, reason: 'Not a human player' };
      if (city.civilizationId !== this.activePlayer) {
        return { success: false, reason: 'City not found or not owned' };
      }
    }

    if (city.soldBuildingThisTurn) {
      return { success: false, reason: 'Already sold a building this turn' };
    }

    // Cannot sell wonders
    if (WONDER_PROPERTIES[buildingType]) {
      return { success: false, reason: 'Cannot sell a Wonder' };
    }

    const buildings = city.buildings ?? [];
    const idx = buildings.indexOf(buildingType);
    if (idx === -1) {
      return { success: false, reason: 'Building not found in city' };
    }

    // Remove the building
    buildings.splice(idx, 1);
    city.buildings = buildings;

    // Selling the Palace reassigns the capital
    if (isPalaceBuilding(buildingType)) {
      this.governmentManager?.ensureCapital(city.civilizationId);
    }

    // Calculate refund (50% of cost)
    const buildingProps = BUILDING_PROPERTIES[buildingType];
    const cost = buildingProps?.cost ?? 0;
    const refund = Math.floor(cost / 2);

    // Add gold to the player
    const civResources = civ.resources || { gold: 0 };
    civResources.gold = (civResources.gold || 0) + refund;

    // Mark that a building was sold this turn
    city.soldBuildingThisTurn = true;

    console.log(`[GameEngine] Sold ${buildingType} in ${city.name} for ${refund} gold`);

    if (this.onStateChange) {
      this.onStateChange('BUILDING_SOLD', { cityId, buildingType, refund });
    }

    return { success: true, refund };
  }

  /**
   * Cycle through units stacked on the same tile as the given unit
   */
  cycleUnitsInTile(unitId: string): string | null {
    const selectedUnit = this.units.find(u => u.id === unitId);
    if (!selectedUnit) return null;

    // Find all own units on the same tile
    const stackedUnits = this.units.filter(
      u => u.col === selectedUnit.col && u.row === selectedUnit.row
        && u.civilizationId === selectedUnit.civilizationId
    );

    if (stackedUnits.length <= 1) return null;

    // Find current index and pick next
    const currentIdx = stackedUnits.findIndex(u => u.id === unitId);
    const nextIdx = (currentIdx + 1) % stackedUnits.length;
    const nextUnit = stackedUnits[nextIdx];

    this.selectAndFocusUnit(nextUnit);
    console.log(`[GameEngine] Cycled to unit ${nextUnit.type} (${nextUnit.id})`);
    return nextUnit.id;
  }

  /**
   * Select a city by its index (0-based) among the current player's cities
   */
  selectCityByIndex(index: number): boolean {
    const playerCities = this.cities.filter(c => c.civilizationId === this.activePlayer);
    if (index < 0 || index >= playerCities.length) {
      return false;
    }

    const city = playerCities[index];
    if (this.storeActions) {
      this.storeActions.selectCity(city.id, 'user');
      this.storeActions.showDialog('city-details');
    }
    console.log(`[GameEngine] Selected city ${city.name} (index ${index})`);
    return true;
  }

  /**
   * Return the save game data as a JSON string (without side-effects).
   * Returns null if serialization fails.
   */
  /**
   * Serialize the entire game state to a JSON string.
   * Includes map, units, cities, civs, tech, diplomacy, scout memory,
   * player storage, and unit GoTo paths for full game restoration.
   */
  getSaveJSON(): string | null {
    this.lastSaveError = null;
    if (!this.isInitialized || !this.map) {
      this.lastSaveError = 'game is not initialized';
      return null;
    }
    try {
      // Serialize playerStorage (per-player visibility, explored, AI state)
      const playerStorageSerialized: Record<number, unknown> = {};
      for (const [civId, storage] of this.playerStorage.entries()) {
        playerStorageSerialized[civId] = {
          civilizationId: storage.civilizationId,
          visibility: Array.from(storage.visibility),
          explored: Array.from(storage.explored),
          lastKnownUnits: Array.from(storage.lastKnownUnits.entries()),
          lastKnownCities: Array.from(storage.lastKnownCities.entries()),
          enemyLocations: Array.from(storage.enemyLocations.entries()),
          scoutZones: storage.scoutZones.map(z => ({ ...z })),
          turnData: JSON.parse(JSON.stringify(storage.turnData))
        };
      }

      // Serialize scout memory discoveries
      const scoutDiscoveries: Record<number, unknown[]> = {};
      if (this.scoutMemory) {
        const allCivIds = this.civilizations.map(c => c.id);
        for (const civId of allCivIds) {
          const discoveries = this.scoutMemory.getDiscoveries(civId);
          if (discoveries.length > 0) {
            scoutDiscoveries[civId] = discoveries.map(d => ({ ...d }));
          }
        }
      }

      // Serialize diplomacy state
      const diplomacyRelations: Record<string, unknown>[] = [];
      const diplomacyEvents: Record<string, unknown>[] = [];
      const diplomacyContact: string[] = [];
      // Which pairs have an embassy — the gate on the negotiation screen, so
      // it survives a save/load like every other diplomatic fact.
      const diplomacyEmbassies: string[] = [];
      if (this.diplomacyManager) {
        const rels = this.diplomacyManager.getAllRelations();
        for (const rel of rels) {
          diplomacyRelations.push({
            civA: rel.civA,
            civB: rel.civB,
            status: rel.status,
            since: rel.since,
            peaceSignedAt: rel.peaceSignedAt,
            // Both directed ledgers travel with the save, so a loaded game
            // resumes with exactly the opinions it had — no "everyone is
            // neutral again" reset.
            opinionAtoB: { ...rel.opinionAtoB, reasons: [...rel.opinionAtoB.reasons] },
            opinionBtoA: { ...rel.opinionBtoA, reasons: [...rel.opinionBtoA.reasons] },
            activeTreaties: [...rel.activeTreaties],
            treatySince: { ...rel.treatySince },
            tradeGoldPerTurn: rel.tradeGoldPerTurn,
          });
        }
        const events = this.diplomacyManager.getEventLog();
        for (const evt of events) {
          diplomacyEvents.push({
            type: evt.type,
            fromCivId: evt.fromCivId,
            toCivId: evt.toCivId,
            details: evt.details,
            goldAmount: evt.goldAmount,
          });
        }
        diplomacyContact.push(...this.diplomacyManager.exportContactedPairs());
        diplomacyEmbassies.push(...this.diplomacyManager.exportEmbassyPairs());
      }

      // Serialize unit GoTo paths from roundManager
      const unitPaths: Record<string, Array<{ col: number; row: number }>> = {};
      if (this.roundManager) {
        const allPaths = this.roundManager.getAllUnitPaths();
        for (const [unitId, path] of allPaths.entries()) {
          if (path.length > 0) {
            unitPaths[unitId] = path.map(p => ({ col: p.col, row: p.row }));
          }
        }
      }

      // Human fog-of-war: the UI renders fog from the STORE's map arrays, which
      // are not part of the engine map. Persist them (derived from the human's
      // player storage, map-width stride) so loading restores the explored
      // overlay instead of a fully dark or stale map.
      // Hotseat: the fog overlay belongs to the seat currently playing, not
      // always the first human. During an AI turn it falls back to the first
      // human observer.
      const humanIds = Array.isArray(this.gameSettings?.humanPlayerIds)
        ? this.gameSettings.humanPlayerIds
        : [];
      const activeHuman = humanIds.includes(this.activePlayer)
        ? this.civilizations.find((c) => c.id === this.activePlayer)
        : undefined;
      const humanCiv = activeHuman
        ?? this.civilizations.find((c) => c.isHuman)
        ?? this.civilizations[0];
      const humanStorage = humanCiv ? this.playerStorage.get(humanCiv.id) : undefined;
      const saveMapWidth = this.map?.width ?? Constants.MAP_WIDTH;
      const saveMapHeight = this.map?.height ?? Constants.MAP_HEIGHT;
      const humanVisibility: boolean[] = [];
      const humanExplored: boolean[] = [];
      if (humanStorage) {
        for (let row = 0; row < saveMapHeight; row++) {
          for (let col = 0; col < saveMapWidth; col++) {
            const idx = row * saveMapWidth + col;
            humanVisibility.push(humanStorage.visibility[idx] === true);
            humanExplored.push(humanStorage.explored[idx] === true);
          }
        }
      }

      const saveData = {
        // v6: every simulation-affecting system round-trips. v1–v5 remain
        // loadable and receive the documented defaults for the new blocks.
        version: CURRENT_SAVE_VERSION,
        timestamp: Date.now(),
        gameSettings: this.gameSettings,
        // Dev mode changes visibility for the engine, not just the renderer,
        // so it is game state and must travel with the save.
        devMode: this.devMode,
        // Resume the exact RNG streams after load: same save + same commands
        // must replay identically, including combat and disaster rolls.
        rngState: this._rng.getState?.() ?? null,
        disasterRngState: this.disasterManager.getRngState(),
        commandSeqs: Object.fromEntries(this.commandSeqs),
        currentTurn: this.currentTurn,
        currentYear: this.currentYear,
        activePlayer: this.activePlayer,
        phase: this.roundManager?.getPhase?.() ?? null,
        humanCivId: humanCiv?.id ?? null,
        humanVisibility,
        humanExplored,
        roundNumber: this.roundManager ? this.roundManager.getRoundNumber() : 0,
        // `visibility`/`revealed` are derived from `humanVisibility` /
        // `humanExplored` and the player storage. Keeping a second copy in
        // the map made load→save non-idempotent; load reconstructs them.
        map: this.map
          ? { ...this.map, visibility: undefined, revealed: undefined }
          : null,
        // Sets serialise as `{}` in JSON. Every Set-bearing field is written
        // as an array here and rehydrated in `loadGame`.
        units: this.units.map(u => ({
          ...u,
          _blockedSettlementTargets: [...(u._blockedSettlementTargets ?? [])],
          _blockedScoutTargets: [...(u._blockedScoutTargets ?? [])],
        })),
        // `workingTiles` / `userAssignedTiles` are Sets, which JSON serialises
        // as `{}` — store them as plain arrays so a reload keeps the citizen
        // layout and the player's manual allocations.
        cities: this.cities.map(c => ({
          ...c,
          workingTiles: [...(c.workingTiles ?? [])],
          userAssignedTiles: [...(c.userAssignedTiles ?? [])],
          supportedUnitIds: [...(c.supportedUnitIds ?? [])],
        })),
        // `capital` is a live object reference. Storing the whole city again
        // produced a detached duplicate after load, so only the id travels and
        // the reference is relinked once `cities` is restored.
        civilizations: this.civilizations.map(c => ({
          ...c,
          warWith: [...(c.warWith ?? [])],
          capitalId: c.capital?.id ?? null,
          capital: null,
        })),
        technologies: this.technologies,
        // Full state restoration
        playerStorage: playerStorageSerialized,
        scoutDiscoveries,
        diplomacyRelations,
        diplomacyEvents,
        diplomacyContact,
        diplomacyEmbassies,
        warExhaustion: this.diplomacyManager?.exportWarExhaustion?.() ?? [],
        proposalSequence: this.diplomacyManager?.getProposalSequence?.() ?? 0,
        unitLedger: this.exportUnitLedger(),
        unitPaths,
        scoutMemoryRound: this.scoutMemory ? this.scoutMemory.getCurrentRound() : 0,
        idCounters: this.exportIdCounters(),
        victory: {
          isGameOver: this.isGameOver,
          result: this.victoryManager?.getResult?.() ?? null,
        },
        ai: this.aiManager?.exportState?.() ?? null,
        autoProduction: this.autoProduction?.exportState?.() ?? null,
        aiEconomic: this.aiEconomicManager?.exportState?.() ?? null,
        teamCoordinator: this.teamCoordinator?.exportState?.() ?? null,
        nomads: this.nomadManager?.exportState?.() ?? null,
        // The simulation clock is deliberately absent: its deadlines are
        // closures and cannot be serialized. Load resets the clock to 0.
      };
      return JSON.stringify(saveData);
    } catch (e) {
      this.lastSaveError = e instanceof Error ? e.message : String(e);
      console.error('[GameEngine] getSaveJSON failed:', e);
      return null;
    }
  }

  /**
   * Save game state to localStorage and trigger GAME_SAVED event.
   */
  saveGame(slot: string = 'civ1_savegame'): boolean {
    try {
      const json = this.getSaveJSON();
      if (!json) {
        this.lastSaveError = this.lastSaveError ?? 'serialization failed';
        return false;
      }
      this.saveStore.set(slot, json);
      this.lastSaveError = null;
      console.log(`[GameEngine] Game saved (${(json.length / 1024).toFixed(1)} KB) to ${slot}`);

      if (this.onStateChange) {
        this.onStateChange('GAME_SAVED', { turn: this.currentTurn });
      }

      return true;
    } catch (e) {
      this.lastSaveError = e instanceof Error ? e.message : String(e);
      console.error('[GameEngine] Save failed:', e);
      return false;
    }
  }

  /**
   * Load game state from the save store.
   *
   * `slot` selects which stored campaign to restore. The manual save slot is
   * the default (and the historical behaviour); the War Council's "Continue
   * Campaign" passes `civ1_autosave` so resuming never overwrites the manual
   * slot.
   */
  async loadGame(slot: string = 'civ1_savegame'): Promise<boolean> {
    return this.loadGameJSONInternal(this.saveStore.get(slot), `slot "${slot}"`);
  }

  /**
   * Load a save blob that did not come from the store (an imported file).
   * Validation happens before anything is written to the campaign library, so
   * a file the engine rejects never becomes a stored campaign.
   */
  async loadGameJSON(json: string): Promise<boolean> {
    return this.loadGameJSONInternal(json, 'imported save');
  }

  private async loadGameJSONInternal(json: string | null, source: string): Promise<boolean> {
    this.lastLoadError = null;
    if (!json) {
      this.lastLoadError = `no save in ${source}`;
      console.warn(`[GameEngine] No save game found in ${source}`);
      return false;
    }

    // ── Validate BEFORE touching the running game ──
    // A versioned but malformed blob must be rejected without wiping the game
    // the player is currently in. The envelope check covers the fields the
    // loader dereferences unconditionally; the structure check covers the
    // engine's own invariants (unique ids, a map that matches its size).
    const validation = validateSaveJSON(json);
    if (!validation.ok) {
      const failure = validation as { reason: string; detail: string };
      this.lastLoadError = `${failure.reason}: ${failure.detail}`;
      console.warn('[GameEngine] Refusing save:', this.lastLoadError);
      return false;
    }
    const save = validation.data as unknown as SaveFileData;
    const structuralError = this.validateSaveStructure(save);
    if (structuralError) {
      this.lastLoadError = `invalid-field: ${structuralError}`;
      console.warn('[GameEngine] Refusing save:', this.lastLoadError);
      return false;
    }

    // ── Quiesce the previous session ──
    // A load can race an AI turn or a GoTo walk. Bump the generation first:
    // every in-flight async path captures it and returns on change. Pause so
    // no new work starts, then give the old work a bounded window to unwind.
    const myEpoch = this.bumpLoadEpoch();
    this.isPaused = true;
    this.clearTickDeadlines();
    const idle = await this.roundManager.waitForIdle();
    if (this.getLoadEpoch() !== myEpoch) {
      this.lastLoadError = 'superseded by a newer load';
      return false;
    }
    if (!idle) {
      console.warn('[GameEngine] A previous AI turn did not quiesce in time; its load-epoch guard stops it mutating the loaded game');
    }

    try {
      // ── Full reset (same set as newGame/restart, plus every new manager) ──
      this.resetForLoad();

      // ── Scalars, settings and deterministic streams ──
      this.gameSettings = save.gameSettings;
      // v6 writes the flag at the top level; a v5 setup blob may still carry
      // it inside gameSettings, so accept that as a migration fallback.
      this.devMode = save.devMode === true
        || (save.gameSettings as unknown as { devMode?: unknown }).devMode === true;
      if (typeof save.rngState === 'number') {
        // A fresh engine's default stream delegates to Math.random and has no
        // state: install a real PRNG first, then restore the saved position.
        this.seedRng(finiteNumber(this.gameSettings?.rngSeed, save.rngState));
        this._rng.setState?.(save.rngState);
      } else if (typeof this.gameSettings?.rngSeed === 'number') {
        this.seedRng(this.gameSettings.rngSeed);
      }
      if (typeof save.disasterRngState === 'number') {
        this.disasterManager.setRngState(save.disasterRngState);
      }
      this.restoreCommandSeqs(save.commandSeqs);
      this.currentTurn = finiteNumber(save.currentTurn, 1);
      this.currentYear = finiteNumber(save.currentYear, -4000);
      this.activePlayer = finiteNumber(save.activePlayer, 0);

      // ── World ──
      this.map = save.map;
      this.squareGrid = new SquareGrid(this.map.width, this.map.height);

      const strings = (value: unknown): string[] =>
        Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

      const savedUnits = save.units as unknown as Unit[];
      this.units = [];
      for (const raw of savedUnits) {
        const source = raw as unknown as Record<string, unknown>;
        const unit = { ...(raw as Unit) };
        // v1/v2 stored a hull's single passenger in `cargoUnitId`. Fold it into
        // `cargoUnitIds` so a loaded Ferry reads its cargo through
        // `getFerryCargo()` instead of appearing empty.
        if (unit.cargoUnitId && !Array.isArray(unit.cargoUnitIds)) {
          unit.cargoUnitIds = [unit.cargoUnitId];
          unit.cargoUnitId = null;
        } else if ('cargoUnitId' in unit) {
          unit.cargoUnitId = null;
        }
        normalizeUnitRankFields(unit);
        // Sets serialise as `{}`; a saved array is the only valid form. Old
        // saves (and hand-edited ones) simply start with no blocked targets.
        unit._blockedSettlementTargets = new Set<string>(strings(source._blockedSettlementTargets));
        unit._blockedScoutTargets = new Set<string>(strings(source._blockedScoutTargets));
        // Defeated units are only waiting for an animation timer that cannot
        // be serialized. Restoring one would leave a corpse on the board
        // forever, so drop it now, before references are resolved.
        if (unit.isDefeated) continue;
        this.units.push(unit);
      }

      this.cities = (save.cities as unknown as City[]).map((raw) => {
        const source = raw as unknown as Record<string, unknown>;
        const city = { ...(raw as City) };
        city.workingTiles = new Set<string>(strings(source.workingTiles));
        city.userAssignedTiles = new Set<string>(strings(source.userAssignedTiles));
        city.supportedUnitIds = new Set<string>(strings(source.supportedUnitIds));
        return city;
      });

      const savedCapitalIds = new Map<number, string>();
      this.civilizations = (save.civilizations as unknown as Civilization[]).map((raw) => {
        const source = raw as unknown as Record<string, unknown>;
        const civ = { ...(raw as Civilization) };
        civ.warWith = new Set<number>();
        const rawCapital = source.capital as { id?: unknown } | null | undefined;
        const capitalId = typeof source.capitalId === 'string'
          ? source.capitalId
          : rawCapital && typeof rawCapital.id === 'string'
            ? rawCapital.id
            : null;
        if (capitalId) savedCapitalIds.set(civ.id, capitalId);
        // The live reference is relinked below, once `cities` exists.
        civ.capital = null;
        return civ;
      });
      this.technologies = save.technologies as unknown as Technology[];

      if (!this.civilizations.some((civ) => civ.id === this.activePlayer)) {
        this.activePlayer = this.civilizations[0]?.id ?? 0;
      }

      const cityById = new Map(this.cities.map((city) => [city.id, city]));
      for (const civ of this.civilizations) {
        const savedCapitalId = savedCapitalIds.get(civ.id);
        const capital = savedCapitalId ? cityById.get(savedCapitalId) ?? null : null;
        civ.capital = capital && capital.civilizationId === civ.id ? capital : null;
        // A city flagged as the capital is the next-best reference if the id
        // was missing. Only a capital the save NAMED but whose city did not
        // survive is repaired through `ensureCapital`; a civ that legitimately
        // had no capital must stay without one, or every load would invent a
        // Palace that was never built.
        if (!civ.capital) {
          civ.capital = this.cities.find((city) => city.civilizationId === civ.id && city.isCapital) ?? null;
        }
        if (!civ.capital && savedCapitalId !== undefined) {
          this.governmentManager.ensureCapital(civ.id);
        }
      }

      const liveUnitIds = new Set(this.units.map((unit) => unit.id));
      const cityIds = new Set(this.cities.map((city) => city.id));
      for (const unit of this.units) {
        // References to corpses / consumed ferries / razed cities cannot be
        // actioned anymore. Drop them rather than leave a dangling id that a
        // future unit could inherit.
        if (Array.isArray(unit.cargoUnitIds)) {
          unit.cargoUnitIds = unit.cargoUnitIds.filter((id) => liveUnitIds.has(id));
        }
        if (unit.embarkedOn && !liveUnitIds.has(unit.embarkedOn)) unit.embarkedOn = null;
        if (unit._aiGuardId && !liveUnitIds.has(unit._aiGuardId)) unit._aiGuardId = null;
        if (unit._aiGuardFor && !liveUnitIds.has(unit._aiGuardFor)) unit._aiGuardFor = null;
        if (unit.fishingRoute && !cityIds.has(unit.fishingRoute.homeCityId)) unit.fishingRoute = null;
        if (
          unit.tradeShipRoute &&
          (!cityIds.has(unit.tradeShipRoute.homeCityId) || !cityIds.has(unit.tradeShipRoute.destCityId))
        ) {
          unit.tradeShipRoute = null;
        }
      }

      // ── Teams ──
      // Fixed alliances are derived from gameSettings, never trusted from the
      // denormalised `civ.teamId`. A v4 save has neither field, so this simply
      // disables the mode and leaves the game as a free-for-all.
      this.teamManager.configure(this.gameSettings, this.civilizations.length);
      this.teamManager.applyToCivilizations();

      // ── Diplomacy ──
      this.diplomacyManager.initialize(this.civilizations.map((civ) => civ.id));
      if (save.version >= 2 && Array.isArray(save.diplomacyRelations)) {
        this.diplomacyManager.restoreRelations(save.diplomacyRelations);
      }
      // v3 and earlier had no opinion ledger. Their `reputationModifier` and
      // broken-treaty counters are the closest equivalent of goodwill, so
      // migrate them rather than starting every pair from zero.
      if (save.version < 4 && Array.isArray(save.diplomacyRelations)) {
        for (const raw of save.diplomacyRelations) {
          const rel = raw as unknown as {
            civA: number;
            civB: number;
            reputationModifier?: number;
            treatiesBrokenByA?: number;
            treatiesBrokenByB?: number;
            status?: string;
          };
          const restored = this.diplomacyManager.getRelation(rel.civA, rel.civB);
          if (!restored) continue;
          const legacy = rel.reputationModifier ?? 0;
          const brokenTotal = (rel.treatiesBrokenByA ?? 0) + (rel.treatiesBrokenByB ?? 0);
          const migrated = Math.max(-100, Math.min(100, legacy - brokenTotal * 15));
          restored.opinionAtoB.goodwill = migrated;
          restored.opinionBtoA.goodwill = migrated;
          restored.opinionAtoB.grievance = Math.min(100, brokenTotal * 15);
          restored.opinionBtoA.grievance = Math.min(100, brokenTotal * 15);
          if (rel.status === 'war') {
            restored.opinionAtoB.goodwill -= 30;
            restored.opinionBtoA.goodwill -= 30;
          } else if (rel.status === 'alliance') {
            restored.opinionAtoB.goodwill += 20;
            restored.opinionBtoA.goodwill += 20;
          }
        }
      }
      if (save.version >= 2 && Array.isArray(save.diplomacyEvents)) {
        this.diplomacyManager.restoreEventLog(save.diplomacyEvents);
      }
      // Who has met whom. Saves predating this field treat every known pair as
      // met, so loading an old game does not blank the diplomacy screen.
      if (Array.isArray(save.diplomacyContact)) {
        this.diplomacyManager.restoreContactedPairs(save.diplomacyContact);
      } else {
        this.diplomacyManager.markAllContactsMet();
      }
      // Embassies are a save v4+ fact; older saves simply have none.
      if (Array.isArray(save.diplomacyEmbassies)) {
        this.diplomacyManager.restoreEmbassyPairs(save.diplomacyEmbassies);
      }
      // v6 adds war wear and the proposal counter. Both are real simulation
      // state (peace appetite, proposal ids), not caches.
      this.diplomacyManager.restoreWarExhaustion(save.warExhaustion);
      this.diplomacyManager.restoreProposalSequence(save.proposalSequence);
      // Locked teams run last: they override any stale war/peace state in an
      // older or hand-edited save.
      this.diplomacyManager.applyTeamInvariants();
      this.rebuildWarWithFromDiplomacy();

      // ── Victory / end state ──
      const savedResult = save.victory?.result ?? null;
      this.victoryManager.restoreResult(savedResult);
      this.isGameOver = save.victory?.isGameOver === true || savedResult !== null;
      this.victoryManager.syncStoreActions(this.storeActions);

      // ── Unit-loss tallies ──
      if (save.unitLedger && typeof save.unitLedger === 'object') {
        this.restoreUnitLedger(save.unitLedger);
      } else {
        this.restoreUnitLedger(undefined);
      }

      // ── Player storage (per-player visibility, explored maps, AI state) ──
      for (const civ of this.civilizations) this.initializePlayerStorage(civ.id);
      this.resizePlayerStorageForMap();
      if (save.version >= 2 && save.playerStorage) {
        for (const [civIdStr, stored] of Object.entries(save.playerStorage)) {
          const civId = Number(civIdStr);
          if (!Number.isFinite(civId) || !stored || typeof stored !== 'object') continue;
          this.initializePlayerStorage(civId);
          const current = this.playerStorage.get(civId);
          if (!current) continue;
          const size = this.fogArraySize();
          if (Array.isArray(stored.visibility)) {
            const limit = Math.min(size, stored.visibility.length);
            for (let i = 0; i < limit; i++) current.visibility[i] = stored.visibility[i] === true;
          }
          if (Array.isArray(stored.explored)) {
            const limit = Math.min(size, stored.explored.length);
            for (let i = 0; i < limit; i++) current.explored[i] = stored.explored[i] === true;
          }
          current.lastKnownUnits = new Map();
          if (Array.isArray(stored.lastKnownUnits)) {
            for (const [key, value] of stored.lastKnownUnits) {
              if (typeof key === 'string' && value) current.lastKnownUnits.set(key, value);
            }
          }
          current.lastKnownCities = new Map();
          if (Array.isArray(stored.lastKnownCities)) {
            for (const [key, value] of stored.lastKnownCities) {
              if (typeof key === 'string' && value) current.lastKnownCities.set(key, value);
            }
          }
          current.enemyLocations = new Map();
          if (Array.isArray(stored.enemyLocations)) {
            for (const [key, value] of stored.enemyLocations) {
              if (typeof key === 'number' && Array.isArray(value)) current.enemyLocations.set(key, value);
            }
          }
          current.scoutZones = Array.isArray(stored.scoutZones)
            ? stored.scoutZones
                .filter((zone) => !!zone && typeof zone === 'object')
                .map((zone) => ({ ...zone }))
            : [];
          current.turnData = stored.turnData
            ? JSON.parse(JSON.stringify(stored.turnData)) as Record<string, unknown>
            : {};
        }
      }

      // Locked teams share sight: re-union every teammate's fog after the save
      // is restored. New saves already carry shared vision; this makes an
      // older (or hand-edited) save share too — and it is idempotent.
      this.shareTeamVision();

      // ── Scout memory ──
      if (save.version >= 2 && save.scoutDiscoveries) {
        if (typeof save.scoutMemoryRound === 'number') {
          this.scoutMemory.setCurrentRound(save.scoutMemoryRound);
        }
        this.scoutMemory.restoreDiscoveries(save.scoutDiscoveries as Record<number, unknown[]>);
      }

      // ── Unit GoTo paths ──
      // Restore through the GoToManager (it mirrors into the TurnManager).
      // A path for a unit that is not on the loaded board is dropped: the id
      // could otherwise attach to a future unit that reuses it.
      if (save.version >= 2 && save.unitPaths && this.roundManager) {
        for (const [unitId, path] of Object.entries(save.unitPaths)) {
          if (!liveUnitIds.has(unitId) || !Array.isArray(path)) continue;
          const typedPath = path
            .filter((step) => !!step && typeof step.col === 'number' && typeof step.row === 'number')
            .map((step) => ({ col: step.col, row: step.row }));
          if (typedPath.length > 0) {
            if (this.goToManager) this.goToManager.setUnitPath(unitId, typedPath);
            else this.roundManager.setUnitPath(unitId, typedPath);
          }
        }
      }

      // ── Turn state ──
      const savedPhase = typeof save.phase === 'string' &&
        (Object.values(TurnPhase) as string[]).includes(save.phase)
        ? (save.phase as TurnPhase)
        : null;
      this.roundManager.restoreState({
        roundNumber: finiteNumber(save.roundNumber, this.currentTurn),
        currentPlayer: this.activePlayer,
        currentPhase: savedPhase,
      });

      // ── Unit turn queue ──
      // The queue is transient (rebuilt from live units), but the old ids must
      // go before the new queue is built.
      this.unitTurnQueue.reset();
      this.unitTurnQueue.initializeQueue(this.activePlayer);

      // ── Team coordinator, AI memories and production state ──
      this.teamCoordinator.restoreState(save.teamCoordinator);
      this.teamCoordinator.pruneRestoredReferences(liveUnitIds, cityIds);
      this.aiManager.restoreState(save.ai);
      this.aiManager.pruneRestoredReferences(this.units);
      this.autoProduction.restoreState(save.autoProduction);
      this.aiEconomicManager?.restoreState(save.aiEconomic);

      // ── Nomads ──
      // v6 keeps the whole tribe. Older saves have no tribe block and keep the
      // documented behaviour: the map's tent flags and riders are removed.
      if (save.version >= 6 && save.nomads) {
        this.nomadManager.restoreState(save.nomads);
      } else {
        this.nomadManager.reset();
      }

      // ── Id counters ──
      // After the final unit/city roster is known, so the live-id floor is
      // correct even for a save that predates the counters.
      this.restoreIdCounters(save.idCounters);

      // ── Human fog-of-war ──
      // The store renders fog from the engine map's arrays, not from
      // playerStorage. Prefer the saved overlay when its size matches the
      // map; otherwise rebuild it with the map's real stride.
      const humanCiv = this.civilizations.find((civ) => civ.isHuman);
      const humanCivId = typeof save.humanCivId === 'number'
        ? save.humanCivId
        : humanCiv?.id ?? this.civilizations[0]?.id ?? null;
      const humanStorage = humanCivId != null ? this.playerStorage.get(humanCivId) : undefined;
      const mapWidth = this.map.width;
      const mapHeight = this.map.height;
      const mapSize = mapWidth * mapHeight;
      if (
        Array.isArray(save.humanVisibility) &&
        Array.isArray(save.humanExplored) &&
        save.humanVisibility.length === mapSize &&
        save.humanExplored.length === mapSize
      ) {
        this.map.visibility = save.humanVisibility.map(Boolean);
        this.map.revealed = save.humanExplored.map(Boolean);
      } else if (humanStorage) {
        const visibility: boolean[] = [];
        const revealed: boolean[] = [];
        for (let row = 0; row < mapHeight; row++) {
          for (let col = 0; col < mapWidth; col++) {
            const idx = row * mapWidth + col;
            visibility.push(humanStorage.visibility[idx] === true);
            revealed.push(humanStorage.explored[idx] === true);
          }
        }
        this.map.visibility = visibility;
        this.map.revealed = revealed;
      } else {
        this.map.visibility = new Array(mapSize).fill(false);
        this.map.revealed = new Array(mapSize).fill(false);
      }

      // ── Finalize ──
      this.isInitialized = true;
      // A finished game stays finished and frozen. A running game always
      // resumes unpaused — the pause menu is a UI state, not game state.
      this.isPaused = this.isGameOver;

      // ── Sync restored state to the Zustand store ──
      if (this.storeActions) {
        if (savedResult) this.storeActions.setGameResult?.(savedResult);
        else this.storeActions.clearGameResult?.();
        this.storeActions.updateMap?.(this.map);
        this.storeActions.updateUnits?.([...this.units]);
        this.storeActions.updateCities?.([...this.cities]);
        this.storeActions.updateCivilizations?.([...this.civilizations]);
        this.storeActions.updateTechnologies?.(this.technologies);
        this.storeActions.updateSettings?.({ devMode: this.devMode });
        const humanPlayerIds = Array.isArray(this.gameSettings.humanPlayerIds)
          ? this.gameSettings.humanPlayerIds.filter((id): id is number => typeof id === 'number')
          : humanCiv ? [humanCiv.id] : [0];
        // In hotseat, the fog view follows the human whose turn it is; during
        // an AI turn it stays on the saved human observer.
        const viewPlayer = humanPlayerIds.includes(this.activePlayer)
          ? this.activePlayer
          : humanCivId ?? this.activePlayer;
        this.storeActions.updateGameState?.({
          currentTurn: this.currentTurn,
          currentYear: this.currentYear,
          activePlayer: this.activePlayer,
          humanPlayerIds,
          viewPlayer,
          isLoading: false,
          isGameStarted: true,
          mapGenerated: true,
          gamePhase: this.isGameOver ? 'completed' : 'playing',
          selectedHex: null,
          selectedUnit: null,
          activeUnit: null,
          selectedCity: null,
          gameResult: savedResult,
          winner: savedResult?.outcome === 'victory' ? savedResult.civName : null,
        });
        this.storeActions.setGamePaused?.(this.isPaused);
        this.storeActions.updateVisibility?.();
      }

      console.log(`[GameEngine] Game loaded — Turn ${this.currentTurn}, Year ${this.currentYear}, version ${save.version}`);

      if (this.onStateChange) {
        this.onStateChange('GAME_LOADED', {
          turn: this.currentTurn,
          gameOver: this.isGameOver,
        });
      }

      return true;
    } catch (e) {
      this.lastLoadError = e instanceof Error ? e.message : String(e);
      console.error('[GameEngine] Load failed:', e);
      // Never leave a half-loaded engine. The previous game is gone either way
      // (the load had already reset it), so report an empty, uninitialized
      // engine rather than a mixture of both worlds.
      this.resetForLoad();
      if (this.storeActions) {
        this.storeActions.clearGameResult?.();
        this.storeActions.updateUnits?.([]);
        this.storeActions.updateCities?.([]);
        this.storeActions.updateCivilizations?.([]);
        this.storeActions.updateTechnologies?.([]);
        this.storeActions.updateGameState?.({
          isLoading: false,
          gamePhase: 'menu',
          gameResult: null,
          winner: null,
        });
        this.storeActions.setGamePaused?.(true);
      }
      return false;
    }
  }

  /**
   * Clear every piece of per-game state before a load. This mirrors
   * `newGame`/`restartCurrentGame` plus the managers that used to leak across
   * a load (AI memories, production caches, team directives, nomads, tick
   * deadlines, id counters).
   */
  private resetForLoad(): void {
    this.isGameOver = true;
    this.isInitialized = false;
    this.isPaused = true;
    this.map = null;
    this.units = [];
    this.cities = [];
    this.civilizations = [];
    this.technologies = [];
    this.squareGrid = null;

    this.playerStorage.clear();
    this.unitLedger.clear();
    this.countedDefeats.clear();
    this.scoutMemory.clear();
    this.scoutMemory.setCurrentRound(0);
    this.diplomacyManager.reset();
    this.teamManager.reset();
    this.teamCoordinator.reset();
    this.victoryManager.reset();
    this.victoryManager.syncStoreActions(this.storeActions);
    this.aiManager.reset();
    this.autoProduction.reset();
    this.aiEconomicManager?.reset();
    this.barbarianManager.reset();
    this.nomadManager.reset();
    this.roundManager.reset();
    this.unitTurnQueue.reset();
    this.goToManager.reset();

    this.clearTickDeadlines();
    this.sdiEngagements.clear();
    this.lastAutoEndSummary = null;
    this.autoEndCheckCounter = 0;
    this.commandSeqs.clear();
    this.idCounters.clear();
    this.unitIdCounters.clear();
    this.cityIdCounters.clear();
  }

  /** Rebuild the `warWith` fallback sets from the authoritative diplomacy table. */
  private rebuildWarWithFromDiplomacy(): void {
    for (const civ of this.civilizations) civ.warWith = new Set<number>();
    for (const rel of this.diplomacyManager.getAllRelations()) {
      if (rel.status !== 'war') continue;
      const a = this.civilizations.find((civ) => civ.id === rel.civA);
      const b = this.civilizations.find((civ) => civ.id === rel.civB);
      if (a) a.warWith?.add(rel.civB);
      if (b) b.warWith?.add(rel.civA);
    }
  }

  /**
   * Engine-level invariants that the shared envelope cannot know: unique
   * entity ids, a map whose tile count matches its dimensions, and at least
   * one civilization.
   */
  private validateSaveStructure(save: SaveFileData): string | null {
    if (!this.isMapShapeValid(save.map)) return 'map dimensions/tile count';
    if (save.civilizations.length === 0) return 'no civilizations';

    const unitIds = new Set<string>();
    for (const raw of save.units) {
      const id = (raw as { id?: unknown }).id;
      if (typeof id !== 'string' || id.length === 0) return 'unit without an id';
      if (unitIds.has(id)) return `duplicate unit id "${id}"`;
      unitIds.add(id);
    }

    const cityIds = new Set<string>();
    for (const raw of save.cities) {
      const id = (raw as { id?: unknown }).id;
      if (typeof id !== 'string' || id.length === 0) return 'city without an id';
      if (cityIds.has(id)) return `duplicate city id "${id}"`;
      cityIds.add(id);
    }

    const civIds = new Set<number>();
    for (const raw of save.civilizations) {
      const id = (raw as { id?: unknown }).id;
      if (typeof id !== 'number' || !Number.isFinite(id)) return 'civilization without an id';
      if (civIds.has(id)) return `duplicate civilization id "${id}"`;
      civIds.add(id);
    }
    return null;
  }

  private isMapShapeValid(map: MapData): boolean {
    return Boolean(
      map &&
      Number.isInteger(map.width) &&
      Number.isInteger(map.height) &&
      map.width > 0 &&
      map.height > 0 &&
      Array.isArray(map.tiles) &&
      map.tiles.length === map.width * map.height,
    );
  }

}
