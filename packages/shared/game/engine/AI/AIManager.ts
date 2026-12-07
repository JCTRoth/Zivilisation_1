/**
 * AIManager - Manages AI behavior for civilizations
 * 
 * Coordinates all AI subsystems: strategy selection, technology research,
 * army coordination, building production, and unit targeting.
 */

import { AIUtility, scanAreaForEnemies, findInterceptPosition, findPatrolWaypoint, type ThreatAlert } from './AIUtility';
import { decideAiAttack, type AiAttackDecision } from './AttackOdds';
import { EnemySearcher } from '../EnemySearcher';
import { ABSOLUTE_MIN_GOLD, CITY_RADIUS, UNIT_MAINTENANCE } from '../EconomicManager';
import { bribeUnitCost } from '../DiplomacyManager';
import { UNIT_PROPS, TERRAIN_PROPS, IMPROVEMENT_PROPERTIES, IMPROVEMENT_TYPES, BUILDING_PROPERTIES } from '../../../utils/Constants';
import {
  BARBARIAN_CIV_ID,
  AI_VILLAGE_ENEMY_CITY_OVERRIDE_RADIUS,
  calculateVillageTakeChance,
  villageDecisionRoll,
  villageEarlyGameFactor,
} from '../../../data/VillageConstants';
import { EARLY_TECH_EXCHANGE_MAX_ROUND, isAutoScenario, SMALL_ISLAND_MAX_TILES } from '../../../data/GameConstants';
import { NOMAD_CIV_ID } from '../../../data/NomadConstants';
import { TECHNOLOGIES_DATA } from '../../../data/TechnologyData';
import { caravanRelevanceForCiv } from './CaravanEconomics';
import { planCaravansForCiv, type CaravanCoordinatorWorld } from './CaravanCoordinator';
import { CaravanGovernor, type CaravanGovernorState } from './CaravanGovernor';
import { SettlementEvaluator, MIN_CITY_CENTER_DISTANCE } from '../SettlementEvaluator';
import { Pathfinding } from '../Pathfinding';
import { AIStrategySelector } from './AIStrategySelector';
import { AICoordinator } from './AICoordinator';
import { AIResearch } from './AIResearch';
import { computeAggression, planBulkAttack, BULK_ATTACK_STRENGTH_RATIO, type KnownTarget, type AggressionAssessment } from './AIAggression';
import {
  airReachOf,
  type AirDoctrineVerdict
} from './AirDoctrine';
import {
  chooseFinalWarTarget,
  shouldDeclareFinalWar,
  type FinalWarCandidate,
  type FinalWarReach,
  type FinalWarRecord,
} from './AIFinalWar';
import { bestFishingGround, fishingRelevanceForCiv } from '../FisherEconomics';
import { analyzeCityBuildings, rememberBuildingSale } from './BuildingAnalyzer';
import { isSellableForBudget } from './BuildingEconomics';
import {
  planCityInfrastructure,
  INFRASTRUCTURE_POP_THRESHOLD,
  type InfrastructureDemand,
  type InfrastructureTile,
} from './InfrastructurePlanner';
import type {
  BudgetAggression,
  BuildingFundingCandidate,
  BuildingFundingPlan,
  FundingDemand,
} from './AICoordinator';

import {
  createDefaultAIState,
  resolveAICivStrategy,
  canBuildUnit,
  type AIState,
  type AggressionState,
  type ArmyGroup,
  type StrategyProfile,
} from './AITypes';
import {
  classifyNavalTarget,
  classifyWarshipRole,
  FISHING_RAID_WINDOW,
  isFishingRaiderHull,
  isSealiftHull,
  isWarshipHull,
  scanFishingRaidClusters,
  scoreColonyIsland,
  scoreGuardTile,
  scoreLandingSite,
  scoreNavalTarget,
  type FishingBoatSighting,
  type NavalEscortSighting,
  type NavalTargetClass,
} from './NavalDoctrine';
import { NavalPatrolMemory, type NavalPatrolMemoryState } from './NavalPatrolMemory';
import {
  scoreNuclearTarget,
} from './NuclearDoctrine';
import {
  scoreStackTarget,
} from './AITactics';
import {
  selectStrategyBranch,
  type StrategyBranch,
} from './AIStrategyBranches';
import {
  assessCityThreat,
  calculateDangerThreshold,
  collectCityThreatSamples,
  computeCityGarrisonStrength,
  scoreEnemyTarget,
  type CityThreatAssessment
} from './AIStrategy';
import {
  ESPIONAGE_DIPLOMAT_ACTIONS,
  type DiplomatAction,
  type DiplomatActionOptions,
  type DiplomatTarget,
} from '../DiplomacyTypes';
import { chooseAction, scoreCandidates } from '../diplomacy/AIDiplomacyPolicy';
import { chooseEspionageAction, type EspionageContext } from '../diplomacy/EspionagePolicy';
import { wouldProposeExchange } from '../diplomacy/TechTradeEvaluator';
import type { Unit, City, Civilization, AiWarPlan } from '../../../types/game';
import GameEngine, { NUCLEAR_BLAST_RADIUS, type PlayerTurnStorage, type MapTile } from '../GameEngine';
import { getShuffledAdjacentTiles } from '../MovementHelper';

import { debugLog } from '../../../utils/DevLog';

// How much better (in settlement-score points) the best location must be for a
// settler to keep walking instead of founding at its current tile. Prevents
// settlers from chasing the 10x10 window maximum forever — as the settler
// moves, the window re-centers and the "best" spot keeps moving ahead.
const SETTLE_SCORE_THRESHOLD = 12;

/**
 * Unit types that never pay a trade visit. Everything else — a warrior, a
 * scout, a phalanx — may walk up to a foreign city and come home with its
 * libraries, because Civ I never made knowledge the property of one unit
 * class.
 *
 * The exclusions are units whose turn already has a job that is not
 * conversation: diplomats have their own menu, settlers are founding, workers
 * are improving, caravans are delivering (and the CaravanGovernor has already
 * committed them), and a warhead is a weapon rather than an envoy.
 */
const NON_VISITING_UNIT_TYPES: ReadonlySet<string> = new Set([
  'diplomat',
  'settler',
  'worker',
  'caravan',
  'nuclear',
]);
// If the best settlement location is farther than this Chebyshev distance,
// found at the current tile instead of walking across the map.
const MAX_SETTLE_WALK_DISTANCE = 4;

/**
 * Late-game infrastructure mode.
 *
 * Above this city count the expansionist profiles stop treating "found another
 * city" as the default answer. A settler first works the fields of its own
 * cities — roads and irrigation are permanent, and a 7th city costs food
 * upkeep and shields before it pays anything back — and only goes looking for
 * a new site once the land it already owns is in good shape.
 */
const LATE_INFRA_CITY_THRESHOLD = 6;

/**
 * Profiles that switch to {@link LATE_INFRA_CITY_THRESHOLD} infrastructure
 * mode. The turtle and the wonder/science civs already under-expand and must
 * not be slowed down further; this is aimed at the two profiles that found
 * their way to a lot of cities and then kept sprawling.
 */
const LATE_INFRA_PROFILES: ReadonlySet<StrategyProfile> = new Set<StrategyProfile>([
  'early_expansion',
  'military_expansion',
]);

/**
 * A settler stops working a city once this fraction of that city's workable
 * area carries an improvement, and moves on. Full coverage is unreachable
 * (mountains, tundra and ocean tiles never take an improvement), so "every
 * tile improved" would park the settler forever.
 */
const CITY_AREA_IMPROVED_TARGET = 0.5;
/**
 * A MATURE city's area counts as built out at 3/4 improved (and every
 * irrigable and roadable tile gone). Lower than that and the city is still
 * paying for its citizens out of raw tiles: no roads means no trade, no trade
 * means no luxury, and no luxury means civil unrest at a size the empire
 * cannot afford.
 */
const CITY_AREA_BUILT_UP_TARGET = 0.75;

/**
 * A city is "mature" from size 6 on (the same threshold the infrastructure
 * planner uses for "fields are worth improving"). From that size the AI sends
 * its settlers to irrigate and pave the tiles around the city instead of
 * looking for somewhere else to found.
 */
const MATURE_CITY_POPULATION = INFRASTRUCTURE_POP_THRESHOLD;

/**
 * An enemy unit THIS close counts as a direct threat to the city: two tiles is
 * the city's own workable radius, so anything further out is not standing in
 * the fields and must not stop the works programme.
 */
const DIRECT_THREAT_RADIUS = 2;

/**
 * Rounds after the last assault during which the city counts as "under
 * ongoing attack" — the settler stays away for the whole siege, not just the
 * turn the catapult hit.
 */
const ONGOING_ATTACK_WINDOW = 6;

/**
 * How far outside a city's workable area irrigation may START when the city is
 * short of food. Fresh water only spreads one tile at a time, so a city whose
 * whole area is already irrigated can still gain food — but only by chaining a
 * ditch outward and then back onto its own fields. Three fields out is enough
 * to reach the next river; much more and the settler is decorating wilderness.
 */
const OUTSIDE_IRRIGATION_FIELDS = 3;

/**
 * How much better a site must score before a settler that has just finished
 * working its cities will walk to found it, instead of founding where it
 * stands. Stricter than {@link SETTLE_SCORE_THRESHOLD}: after a city's fields
 * are paved and watered, the bar for a NEW city is correspondingly higher.
 */
const LATE_SETTLE_SCORE_THRESHOLD = 20;

/** Terrains that accept an improvement at all (road / irrigation / mine). */
const IRRIGABLE_TERRAINS = ['grassland', 'plains', 'desert', 'forest', 'jungle', 'swamp'];
const MINABLE_TERRAINS = ['hills', 'mountains'];
/** Orthogonal offsets — irrigation spreads sideways and along a river, not diagonally. */
const ORTHOGONAL: ReadonlyArray<readonly [number, number]> = [[0, -1], [1, 0], [0, 1], [-1, 0]];

/**
 * How a thin treasury over a real-sized empire is handled.
 *
 * A civ is "starved" when it holds less than {@link LIQUIDATION_BUDGET_GOLD}
 * spendable gold AND owns more than {@link LIQUIDATION_CITY_THRESHOLD} cities.
 * Both halves matter: a young civ with 5 gold is a civ that simply has not grown
 * yet, and stripping it achieves nothing, while a 6-city empire holding 40 gold
 * cannot pay its own building upkeep for the month. Those liquidate hard —
 * {@link LIQUIDATION_RESERVE_TURNS} turns of upkeep as a buffer rather than the
 * one turn an at-war civ raises, because the problem is structural (an upkeep
 * bill that recurs) rather than a single bill to settle.
 */
const LIQUIDATION_BUDGET_GOLD = 50;
const LIQUIDATION_CITY_THRESHOLD = 4;
const LIQUIDATION_RESERVE_TURNS = 3;

const OSCILLATION_WINDOW = 6;
const OSCILLATION_THRESHOLD = 3;

/**
 * A committed bulk-attack plan is kept (without re-planning/resetting unit
 * assignments) for at most this many rounds, so an assault actually reaches
 * its target instead of being wiped mid-march.
 */
const OFFENSIVE_PLAN_MAX_AGE_ROUNDS = 20;

/** How long a lost city keeps the AI in "retaliate" mode. */
const RETALIATION_WINDOW_ROUNDS = 15;

/**
 * An AI colony mission: ferry a settler to a small, city-free island and found
 * a city there. Stages:
 *   gather → the settler walks to the coast and the ferry comes alongside;
 *   sail   → the settler is aboard and the ferry crosses to the island.
 * The mission lives in the civ's player storage so it survives across turns.
 */
interface ColonyMission {
  settlerId: string;
  ferryId: string | null;
  targetLandmassId: number;
  landTile: { col: number; row: number };
  waterTile: { col: number; row: number };
  stage: 'gather' | 'sail';
}

/**
 * A naval invasion: a landing force ferried to an enemy city on a landmass we
 * cannot walk to.
 *
 * A Ferry carries `transportCapacity` land units, so a mission is a whole
 * landing force and one hull, not a single spear: the AI repeats it to land an
 * army, exactly as a human would. The stages mirror the colony mission:
 *   gather → the troops walk to a coastal tile on their own landmass.
 *   sail   → the ferry is alongside, they board, and it crosses.
 *   siege  → the force is ashore and marches on the target city.
 *
 * Without this an AI-vs-AI game whose strait splits the civs is an unwinnable
 * stalemate: neither side can reach the other, so they trade declarations and
 * upkeep forever (a 465-round run: 17 wars, 3 attacks).
 */
interface InvasionMission {
  /** The landing force, in boarding order. */
  troopIds: string[];
  /** Units already put ashore, marching on the city. */
  landedIds: string[];
  ferryId: string | null;
  targetCityId: string;
  targetLandmassId: number;
  landTile: { col: number; row: number };
  waterTile: { col: number; row: number };
  rendezvous: { col: number; row: number };
  stage: 'gather' | 'sail' | 'siege';
}

/**
 * A nuclear delivery mission: a warhead the launch point cannot reach is
 * carried by submarine to within 16 tiles of its target and fired from the
 * hull (Civ1 sneak strike). Stages mirror the colony mission:
 *   gather → the warhead waits at a coastal city, the sub sails alongside;
 *   sail   → the warhead is aboard and the sub closes to launch waters.
 * Warheads already within range fire directly from the unit loop and need no
 * mission; one delivery runs at a time, the rest of the arsenal fires direct.
 */
interface NukeMission {
  nukeId: string;
  subId: string | null;
  targetCol: number;
  targetRow: number;
  targetCityId?: string;
  stage: 'gather' | 'sail';
}

/**
 * Civ-wide facts a sea-invasion reachability test needs. `null` stands for
 * "this civ cannot mount a sea invasion at all". Built once and passed down so
 * a loop over many remembered enemy positions does not re-filter the civ's
 * cities and re-check its buildable tech for every entry.
 */
interface SeaInvasionContext {
  /** Landmass the civ would sail from. */
  homeLandmass: number;
}

/** Turns a hull may fail to close on its destination before it re-targets. */
const NAVAL_STALL_TURNS = 2;

/** How far a re-targeted hull must put itself from the objective it gave up. */
const NAVAL_RETARGET_MIN_DISTANCE = 12;
/**
 * How many of the top-scoring targets get a real path check.
 *
 * Not all of them: the point is to reject targets behind a coastline, not to
 * prove the best one is the best one. Four is enough for "the obvious target is
 * unreachable, try the next", and keeps the cost of hunting at a handful of
 * short A* runs per hull per turn instead of one per candidate.
 */
const NAVAL_REACHABILITY_CANDIDATES = 4;

/**
 * How long (rounds) a sea-mission target stays blocked after a hull gave up on
 * it as unreachable, and when a changed fleet state retries it sooner.
 *
 * The stall detector (`retargetStalledHull`) answers "this hull cannot close on
 * the island right now" — the old planner reset it the very next round and
 * planned the same mission again, so a two-civ frozen-sea game accumulated
 * 522 useless "Colony mission / Colony abandoned" pairs (and 496 invasion
 * plans against 3 landings) while every hull sat in "already at target".
 * A target therefore goes quiet for `SEA_MISSION_COOLDOWN_ROUNDS` rounds —
 * unless something that decides reachability actually CHANGED (more idle
 * transports, more troops, a sailing-tech jump). Roughly two lulls ≈ the time
 * a new transport takes to build; a stuck civ stops churning and starts
 * building.
 */
const SEA_MISSION_COOLDOWN_ROUNDS = 40;

/** State snapshot recorded with every sea-mission failure. */
export interface SeaMissionFailure {
  /** Round the hull gave up on the target. */
  round: number;
  /** Idle transports the civ had at that moment. */
  ferries: number;
  /** Combat troops that could be part of a landing force at that moment. */
  troops: number;
  /** Whether the civ knew the sailing tech at that moment. */
  sailing: boolean;
  /** How often this exact target has been given up on in a row. */
  failures: number;
}

/**
 * Units every city keeps, whatever else the civ wants to do.
 *
 * One is the floor that makes a city defensible at all, and it is also the
 * cheapest unit of happiness in the game: a garrisoned unit is content the city
 * does not have to buy with a temple. Cities used to hold units only by accident
 * — a soldier with nothing else to do would fortify next to one — so an empire
 * could end the game with undefended cities purely because every unit had been
 * drafted into an army.
 */
const MIN_GARRISON_PER_CITY = 1;

/**
 * The floor while an offensive is under way.
 *
 * Attacking means cities are unguarded for the duration of the march, and the
 * whole point of the minimum is that it survives the campaign. Two is still a
 * rounding error against an army, and it is what stops a civ from stripping its
 * cities bare the moment it wins a war.
 */
const MIN_GARRISON_WHILE_ATTACKING = 2;

/** How close a city must be to count as an army's base (rally or garrison). */
const ARMY_BASE_RADIUS = 3;

/**
 * Turns a settler keeps its blocked settlement targets before they are forgiven.
 *
 * Blocking is a response to one unreachable site, not a verdict on the map.
 */
const BLOCKED_TARGET_PATIENCE = 10;

/**
 * Turns a settler keeps chasing one settlement target before the lock is
 * dropped and the search is allowed to choose somewhere else.
 */
const LOCKED_TARGET_PATIENCE = 8;

/** Our own units a single enemy city tolerates before the blockade is a waste. */
const BLOCKADE_UNITS_PER_CITY = 2;

/** An enemy city worth starving has to actually depend on its fields. */
const BLOCKADE_MIN_FOOD = 2;

/**
 * Plain-JSON snapshot of the engine-level AI memories. These live outside
 * `playerStorage.turnData` (which already carries the per-civ `AIState`), so
 * without this the caravan/naval/settler memories leaked across a load.
 */
export interface AIManagerState {
  caravanGovernor: CaravanGovernorState;
  navalMemories: Array<[number, NavalPatrolMemoryState]>;
  navalReachCache: { round: number; entries: Array<[string, boolean]> };
  caravanAssignments: Array<[string, { targetCol: number; targetRow: number }]>;
  caravanSurplus: string[];
  caravanCoordinatorRound: Array<[number, number]>;
  researchChosenByAI: Array<[number, string]>;
  caravanProducerCities: Array<[number, string[]]>;
  recentTradeVisit: Array<[number, number]>;
}

export class AIManager {
  private gameEngine: GameEngine;
  /**
   * Owns every Caravan's career: sticky delivery missions, risk-aware
   * routing (take risks, but look for a safer alternate route when the
   * direct one runs past many enemies), retargeting only when a target is
   * truly lost, ONE scout caravan per civ, per-city caravan caps and the
   * last-resort disband. See `CaravanGovernor` for the full ladder.
   */
  private caravanGovernor = new CaravanGovernor();

  /**
   * Per-civ naval memory (roadmap item 3, `doc/AI_MEMORY.adoc`).
   *
   * Keyed by civ id on purpose: swept water, enemy contacts and kill zones are
   * all statements about what THIS civ has seen, so a shared instance would let
   * one civilization's scouting contaminate another's fleet. Created lazily —
   * a land-map game never allocates one.
   */
  private navalMemories = new Map<number, NavalPatrolMemory>();

  /**
   * "Can this hull sail to that tile?" answers, valid for one turn.
   *
   * Reachability only changes when the map changes, which is once a turn at
   * most, so re-asking for the same (hull, tile) pair within a turn is pure
   * waste. Keyed on turn number and cleared on change, so it can never grow.
   */
  private navalReachCache: {
    round: number;
    entries: Map<string, boolean>;
  } = { round: -1, entries: new Map() };

  /** The naval memory for a civ, created on first use. */
  navalMemoryFor(civId: number): NavalPatrolMemory {
    let memory = this.navalMemories.get(civId);
    if (!memory) {
      memory = new NavalPatrolMemory();
      this.navalMemories.set(civId, memory);
    }
    return memory;
  }

  /**
   * Turn boundary for the fleet: advance the memory clock and reconcile the
   * hulls that are still afloat.
   *
   * Cheap on a land map and free of side effects: the civ simply has no naval
   * memory instance yet, so this returns without allocating one.
   */
  private syncNavalMemory(civId: number): void {
    const memory = this.navalMemories.get(civId);
    if (!memory) return;
    const round = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const hulls = this.gameEngine.units.filter(
      (u: Unit) => u.civilizationId === civId && !u.isDefeated && this.isNavalUnitType(String(u.type ?? '')),
    );
    memory.recordTurn(round);
    // A sunken raider must not keep a fishing bay reserved forever.
    memory.pruneFishingRaidStations(hulls.map((u) => u.id), round);
    const lost = memory.reconcileHulls(hulls, round);
    for (const unitId of lost) {
      const civ = this.gameEngine.civilizations[civId];
      this.gameEngine.log?.('ai', `Hull lost — ${civ?.name ?? `civ ${civId}`} remembers the water`, {
        civilizationId: civId, action: 'naval_loss', unitId, unitType: 'naval',
      });
    }
  }

  /**
   * The civ-level layer above the governor: how many caravans this civ needs,
   * which cities build them, and where each one delivers (de-duplicated across
   * the civ's caravans). Recomputed once per civ per round; the per-unit branch
   * reads `caravanAssignments` / `caravanSurplus`.
   */
  private caravanAssignments = new Map<string, { targetCol: number; targetRow: number }>();
  private caravanSurplus = new Set<string>();
  private caravanCoordinatorRound = new Map<number, number>();
  /**
   * The tech each civ is researching *because this AI chose it*. Used to tell
   * the AI's own pick apart from one the engine's legacy `Civilization.
   * selectNextResearch` staked out — see Phase 2 in `runAITurn`.
   */
  private researchChosenByAI = new Map<number, string>();
  /** Which cities wanted a caravan last round (for production). */
  private caravanProducerCities = new Map<number, string[]>();

  /**
   * Round each counterpart was last offered a trade visit, so a unit standing
   * beside the same wall all game does not ask every single turn. Saved in v6
   * with the rest of the AI memory: a missed round would only mean the next
   * visit comes one turn later, but restoring it keeps pacing stable.
   */
  private recentTradeVisit = new Map<number, number>();

  constructor(gameEngine: GameEngine) {
    this.gameEngine = gameEngine;
  }

  // ── Save / load ─────────────────────────────────────────────────────────

  /** Plain-JSON snapshot of every engine-level AI memory. */
  exportState(): AIManagerState {
    return {
      caravanGovernor: this.caravanGovernor.exportState(),
      navalMemories: [...this.navalMemories.entries()].map(
        ([civId, memory]) => [civId, memory.exportState()],
      ),
      navalReachCache: {
        round: this.navalReachCache.round,
        entries: [...this.navalReachCache.entries.entries()],
      },
      caravanAssignments: [...this.caravanAssignments.entries()].map(
        ([unitId, target]) => [unitId, { ...target }],
      ),
      caravanSurplus: [...this.caravanSurplus],
      caravanCoordinatorRound: [...this.caravanCoordinatorRound.entries()],
      researchChosenByAI: [...this.researchChosenByAI.entries()],
      caravanProducerCities: [...this.caravanProducerCities.entries()].map(
        ([civId, cityIds]) => [civId, [...cityIds]],
      ),
      recentTradeVisit: [...this.recentTradeVisit.entries()],
    };
  }

  /**
   * Restore a snapshot taken by {@link exportState}. The form is defensive:
   * saves written before v6 have no `ai` block at all and simply start empty.
   */
  restoreState(state: AIManagerState | null | undefined): void {
    this.reset();
    if (!state || typeof state !== 'object') return;

    this.caravanGovernor.restoreState(state.caravanGovernor);

    if (Array.isArray(state.navalMemories)) {
      for (const entry of state.navalMemories) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [civId, snapshot] = entry;
        if (typeof civId !== 'number') continue;
        const memory = new NavalPatrolMemory();
        memory.restoreState(snapshot);
        this.navalMemories.set(civId, memory);
      }
    }

    const cache = state.navalReachCache;
    if (cache && typeof cache === 'object') {
      if (typeof cache.round === 'number') this.navalReachCache.round = cache.round;
      if (Array.isArray(cache.entries)) {
        for (const entry of cache.entries) {
          if (!Array.isArray(entry) || entry.length !== 2) continue;
          const [key, value] = entry;
          if (typeof key === 'string' && typeof value === 'boolean') {
            this.navalReachCache.entries.set(key, value);
          }
        }
      }
    }

    if (Array.isArray(state.caravanAssignments)) {
      for (const entry of state.caravanAssignments) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [unitId, target] = entry;
        if (typeof unitId !== 'string' || !target || typeof target !== 'object') continue;
        this.caravanAssignments.set(unitId, {
          targetCol: target.targetCol,
          targetRow: target.targetRow,
        });
      }
    }
    if (Array.isArray(state.caravanSurplus)) {
      this.caravanSurplus = new Set(
        state.caravanSurplus.filter((unitId): unitId is string => typeof unitId === 'string'),
      );
    }
    if (Array.isArray(state.caravanCoordinatorRound)) {
      for (const entry of state.caravanCoordinatorRound) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [civId, round] = entry;
        if (typeof civId === 'number' && typeof round === 'number') {
          this.caravanCoordinatorRound.set(civId, round);
        }
      }
    }
    if (Array.isArray(state.researchChosenByAI)) {
      for (const entry of state.researchChosenByAI) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [civId, techId] = entry;
        if (typeof civId === 'number' && typeof techId === 'string') {
          this.researchChosenByAI.set(civId, techId);
        }
      }
    }
    if (Array.isArray(state.caravanProducerCities)) {
      for (const entry of state.caravanProducerCities) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [civId, cityIds] = entry;
        if (typeof civId !== 'number' || !Array.isArray(cityIds)) continue;
        this.caravanProducerCities.set(
          civId,
          cityIds.filter((cityId): cityId is string => typeof cityId === 'string'),
        );
      }
    }
    if (Array.isArray(state.recentTradeVisit)) {
      for (const entry of state.recentTradeVisit) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [civId, round] = entry;
        if (typeof civId === 'number' && typeof round === 'number') {
          this.recentTradeVisit.set(civId, round);
        }
      }
    }
  }

  /** Drop every memory (new game / failed load). */
  reset(): void {
    this.caravanGovernor.reset();
    this.navalMemories.clear();
    this.navalReachCache = { round: -1, entries: new Map() };
    this.caravanAssignments.clear();
    this.caravanSurplus = new Set();
    this.caravanCoordinatorRound.clear();
    this.researchChosenByAI.clear();
    this.caravanProducerCities.clear();
    this.recentTradeVisit.clear();
  }

  /**
   * Drop memories that point at units which no longer exist. A mission for a
   * unit id that is not on the loaded board would otherwise attach itself to a
   * future unit that happens to reuse the id (the pre-v6 scheme did reuse ids,
   * and hand-edited saves still can).
   */
  pruneRestoredReferences(units: Unit[]): void {
    this.caravanGovernor.pruneMissing(units);
    const live = new Set(units.map((unit) => unit.id));
    for (const unitId of [...this.caravanAssignments.keys()]) {
      if (!live.has(unitId)) this.caravanAssignments.delete(unitId);
    }
    for (const unitId of [...this.caravanSurplus]) {
      if (!live.has(unitId)) this.caravanSurplus.delete(unitId);
    }
  }

  /**
   * Run the per-civ caravan plan once per round.
   *
   * Pure bookkeeping: the coordinator reads the world and writes only into this
   * manager's own maps. The unit loop then asks for its assignment and hands it
   * to the governor as a mission, so the sticky/risk-aware routing still owns
   * the walking.
   */
  private coordinateCaravans(civId: number, round: number): void {
    if (this.caravanCoordinatorRound.get(civId) === round) return;
    this.caravanCoordinatorRound.set(civId, round);

    // Commit the targets the live governor missions already hold, so a mission
    // in progress is not re-planned and re-targeted under its own caravan. The
    // governor stores coordinates; the coordinator speaks city ids.
    const cityAt = (col: number, row: number): City | undefined =>
      this.gameEngine.cities.find((c) => c.col === col && c.row === row);
    const committed = new Set<string>();
    for (const unit of this.gameEngine.units) {
      if (unit.type !== 'caravan' || unit.isDefeated || unit.civilizationId !== civId) continue;
      const mission = this.caravanGovernor.getMission(unit.id);
      const delivering = mission?.phase === 'outbound' || mission?.phase === 'delivering';
      if (!delivering) continue;
      const city = cityAt(mission.targetCol, mission.targetRow);
      if (city) committed.add(city.id);
    }

    // The coordinator's world is NOT the engine: the engine delegates diplomacy
    // to `diplomacyManager`, and it does not expose `isAtWar` / `hasContacted`
    // itself. Casting the engine straight in used to throw a TypeError inside
    // every AI turn — which the turn's own catch swallowed, so the whole turn
    // (movement, attacks, everything) silently stopped. An adapter is explicit
    // about which two questions the planner may ask.
    const diplomacy = this.gameEngine.diplomacyManager;
    const land = this.gameEngine.areLandConnected;
    const world: CaravanCoordinatorWorld = {
      cities: this.gameEngine.cities,
      units: this.gameEngine.units,
      isAtWar: (a, b) => (typeof diplomacy?.isAtWar === 'function' ? !!diplomacy.isAtWar(a, b) : false),
      hasContacted: (a, b) =>
        typeof diplomacy?.hasContacted === 'function' ? !!diplomacy.hasContacted(a, b) : false,
      // A caravan walks: a destination across water is not a destination.
      areLandConnected: typeof land === 'function'
        ? (a, b, c, d) => land.call(this.gameEngine, a, b, c, d)
        : undefined,
    };

    const plan = planCaravansForCiv(world, civId, committed);
    this.caravanAssignments.clear();
    for (const a of plan.assignments) {
      this.caravanAssignments.set(a.unitId, { targetCol: a.targetCol, targetRow: a.targetRow });
    }
    this.caravanSurplus = new Set(plan.surplus);
    this.caravanProducerCities.set(civId, plan.producers.map((p) => p.cityId));
  }

  /** Cities that should build a caravan this round (coordinator's answer). */
  citiesWantingCaravans(civId: number): string[] {
    return this.caravanProducerCities.get(civId) ?? [];
  }

  /**
   * Record a successful caravan delivery into the CaravanGovernor's memory.
   * Called when a caravan consumes itself on a city tile (GameEngine emits
   * `TRADE_ROUTE_ESTABLISHED`). `homeCityId`/`destCityId` are the route's two
   * ends; `transitTurns` is the mission's outbound-turn count (0 if unknown).
   */
  recordCaravanDelivery(
    homeCityId: string,
    destCityId: string,
    destCivId: number,
    gold: number,
    science: number,
    transitTurns: number,
  ): void {
    try {
      this.caravanGovernor.getMemory().recordDelivery({
        homeCityId,
        destCityId,
        destCivId,
        gold,
        science,
        transitTurns: Math.max(1, transitTurns || 1),
      });
    } catch {
      // Memory is advisory — never let a bookkeeping slip stall the turn.
    }
  }

  /**
   * Record a failed caravan mission (stall/timeout/Blacklist). Best-effort.
   */
  recordCaravanFailure(
    homeCityId: string,
    destCityId: string,
    destCivId: number,
    reason: 'target_gone' | 'target_ineligible' | 'no_route_patience' | 'no_target' | 'transit_deadline' | 'surplus_over_cap' | 'blocked' | 'unknown',
    transitTurns?: number,
  ): void {
    try {
      this.caravanGovernor.getMemory().recordFailure(
        homeCityId, destCityId, destCivId, reason, transitTurns,
      );
    } catch {
      // no-op
    }
  }

  /** Read-only view of caravan route (partner) memory. */
  getCaravanRouteStats() {
    return this.caravanGovernor.getMemory();
  }

  /** Transit turns accumulated so far by a caravan's mission (for memory). */
  getCaravanMissionTransitTurns(unitId: string): number {
    return this.caravanGovernor.getMission(unitId)?.transitTurns ?? 0;
  }

  /**
   * Check if any sleeping/fortified human units have enemies in their line
   * of sight. If so, wake them and center the screen on the danger.
   * Returns true if an enemy was found (caller should pause AI turn).
   */
  private checkSleepingUnitsForEnemies(): boolean {
    const humanCivId = this.gameEngine.civilizations.findIndex(c => c.isHuman);
    if (humanCivId < 0) return false;

    const sleepingUnits = this.gameEngine.units.filter(
      (u: Unit) => u.civilizationId === humanCivId && (u.isSleeping || u.isFortified) && !u.isDefeated,
    );
    if (sleepingUnits.length === 0) return false;

    const enemyUnits = this.gameEngine.units.filter(
      (u: Unit) => u.civilizationId !== humanCivId && !u.isDefeated,
    );
    if (enemyUnits.length === 0) return false;

    for (const sleeping of sleepingUnits) {
      // Check 2-tile radius for enemies (typical line of sight)
      const sightRange = 2;
      for (const enemy of enemyUnits) {
        const dist = Math.abs(sleeping.col - enemy.col) + Math.abs(sleeping.row - enemy.row);
        if (dist <= sightRange) {
          debugLog(`[AI] Sleeping unit ${sleeping.id} (${sleeping.type}) woke — enemy ${enemy.id} (${enemy.type}) at (${enemy.col},${enemy.row})`);
          this.gameEngine.log('ai', `Sleeping unit woke — enemy spotted`, {
            unitId: sleeping.id, unitType: sleeping.type,
            enemyId: enemy.id, enemyType: enemy.type,
            action: 'sleep_wake',
          });

          // Wake the unit
          if (sleeping.isSleeping) {
            this.gameEngine.unitWake(sleeping.id);
          }
          if (sleeping.isFortified) {
            this.gameEngine.unfortifyUnit(sleeping.id);
          }

          // Center screen on the danger
          const store = this.gameEngine.storeActions;
          if (store?.focusCameraOnTile) {
            store.focusCameraOnTile(enemy.col, enemy.row);
          }

          // Notify the player
          this.gameEngine.runtime.notify('warning', `Enemy ${enemy.type} spotted near your ${sleeping.type}!`);

          return true;
        }
      }
    }
    return false;
  }

  /**
   * The civilization's current military objective — its "forge of war".
   *
   * This reads the same offensive plan and army groups the AI itself marches
   * with, so the dev overlay reflects its real orders. A civ with no active
   * target still returns its aggression posture, so "defending" is distinct
   * from "no data".
   */
  getWarPlan(civilizationId: number): AiWarPlan {
    const storage = this.gameEngine.getPlayerStorage?.(civilizationId);
    const plan = storage?.turnData?.offensivePlan as AIState['offensivePlan'] | null | undefined;
    const aiState = storage?.turnData?.aiState as AIState | undefined;
    const aggression = aiState?.aggression ?? null;
    const units: Unit[] = this.gameEngine.units ?? [];

    // A defensive civ may still be moving an army group toward a known enemy.
    // That is a real military order, even though it is not an offensive plan
    // (and must not be used to make the civ declare war). Use the first live,
    // still-hostile group as the overlay fallback so AI-vs-AI shows what its
    // selected side is actually doing.
    const armyGroup = plan?.target
      ? null
      : aiState?.armyGroups?.find((group) => {
          const hasLiveUnits = group.unitIds.some((unitId) =>
            units.some(
              (unit: Unit) =>
                unit.id === unitId &&
                unit.civilizationId === civilizationId &&
                !unit.isDefeated,
            ),
          );
          if (!hasLiveUnits) return false;
          const city = this.gameEngine.getCityAt?.(
            group.targetLocation.col,
            group.targetLocation.row,
          );
          const unit = this.gameEngine.getUnitAt?.(
            group.targetLocation.col,
            group.targetLocation.row,
          );
          return (
            (!!city && city.civilizationId !== civilizationId) ||
            (!!unit && unit.civilizationId !== civilizationId && !unit.isDefeated)
          );
        }) ?? null;

    let target: AiWarPlan['target'] = null;
    if (plan?.target) {
      const city =
        plan.targetType === 'city'
          ? this.gameEngine.getCityAt?.(plan.target.col, plan.target.row) ?? null
          : null;
      target = {
        col: plan.target.col,
        row: plan.target.row,
        kind: plan.targetType,
        name: city?.name ?? null,
        civId: plan.targetCivId ?? city?.civilizationId ?? null,
      };
    } else if (armyGroup) {
      const { col, row } = armyGroup.targetLocation;
      const city = this.gameEngine.getCityAt?.(col, row) ?? null;
      const unit = this.gameEngine.getUnitAt?.(col, row) ?? null;
      target = {
        col,
        row,
        kind: city ? 'city' : 'unit',
        name: city?.name ?? null,
        civId: city?.civilizationId ?? unit?.civilizationId ?? null,
      };
    }
    const armyGroupUnitIds = armyGroup?.unitIds.filter((unitId) =>
      units.some(
        (unit: Unit) =>
          unit.id === unitId &&
          unit.civilizationId === civilizationId &&
          !unit.isDefeated,
      ),
    ) ?? [];

    return {
      civilizationId,
      round:
        plan?.roundPrepared ??
        armyGroup?.formedRound ??
        this.gameEngine.roundManager?.getRoundNumber?.() ??
        0,
      source: plan?.target ? 'offensive' : armyGroup ? 'army_group' : undefined,
      groupStatus: armyGroup?.status,
      target,
      requiredUnits: plan?.requiredUnits ?? armyGroupUnitIds.length,
      assignedUnitIds: [
        ...(plan?.assignedUnitIds ?? armyGroupUnitIds),
      ],
      targetDefense: plan?.targetDefense ?? 0,
      reachableBy: plan?.reachableBy ?? 'land',
      posture: aggression?.posture ?? 'defensive',
      aggression: aggression?.score ?? 0,
    };
  }

  /**
   * Process AI turn for a civilization
   */
  async processAITurn(civilizationId: number) {
    const civ = this.gameEngine.civilizations[civilizationId];
    if (!civ) {
      console.warn(`[AI] processAITurn: Civilization ${civilizationId} not found`);
      return;
    }
    if (civ.isHuman) {
      debugLog(`[AI] processAITurn: Skipping civilization ${civilizationId} - is human player`);
      return;
    }
    // Don't run AI while the game is paused
    if (this.gameEngine.isPaused) {
      console.warn(`[AI] processAITurn: Skipping civilization ${civilizationId} - game is paused`);
      return;
    }
    // CRITICAL: Only allow AI to act during its own turn
    if (this.gameEngine.activePlayer !== civilizationId) {
      console.warn(`[AI] processAITurn: Civilization ${civilizationId} attempted to act outside its turn (active player: ${this.gameEngine.activePlayer})`);
      return;
    }
    // Return promise so RoundManager can coordinate timeouts/end-of-turn
    return this.runAITurn(civilizationId).catch(err => console.error('AI turn error', err));
  }

  /**
   * Secondary fronts for surplus army groups while a plan is committed.
   *
   * The committed objective is listed FIRST by the caller, so it gets first
   * pick of every marchable unit; these targets only ever absorb force the
   * primary cannot use — the alternative is a second 5-unit stack sieging
   * beside the first while the rest of the enemy empire burns nobody's
   * fingers. Enemy cities of the war's target come first (nearest to the
   * primary), then any other scouted enemy army. Capped at two, because five
   * thin fronts is worse than one deep one.
   */
  private secondaryGroupTargets(
    civilizationId: number,
    storage: PlayerTurnStorage,
    plan: { target: { col: number; row: number }; targetCivId?: number },
  ): Array<{ col: number; row: number; type: 'city' | 'unit'; estimatedStrength: number }> {
    const MAX_SECONDARY_FRONTS = 2;
    const out: Array<{ col: number; row: number; type: 'city' | 'unit'; estimatedStrength: number }> = [];
    const distToPrimary = (col: number, row: number): number =>
      this.gameEngine.squareGrid?.squareDistance(plan.target.col, plan.target.row, col, row) ?? Infinity;
    const isPrimary = (col: number, row: number): boolean =>
      col === plan.target.col && row === plan.target.row;
    const isKnown = (col: number, row: number): boolean =>
      out.some((t) => t.col === col && t.row === row);

    // 1) The plan enemy's other cities, nearest the primary first: the second
    //    front stays inside the same war instead of wandering off.
    const enemyCities = (this.gameEngine.cities ?? [])
      .filter((c: City) => c.civilizationId === plan.targetCivId)
      .filter((c: City) => !isPrimary(c.col, c.row))
      .filter((c: City) => this.engineTileReachableByLand(civilizationId, c.col, c.row))
      .sort((a, b) => distToPrimary(a.col, a.row) - distToPrimary(b.col, b.row));
    for (const city of enemyCities) {
      if (out.length >= MAX_SECONDARY_FRONTS) break;
      out.push({
        col: city.col,
        row: city.row,
        type: 'city',
        estimatedStrength: Math.max(1, city.population ?? 1) + 2,
      });
    }

    // 2) Any other scouted enemy army, nearest first.
    for (const target of this.getKnownEnemyTargets(civilizationId, storage)) {
      if (out.length >= MAX_SECONDARY_FRONTS) break;
      if (isPrimary(target.col, target.row) || isKnown(target.col, target.row)) continue;
      if (!this.engineTileReachableByLand(civilizationId, target.col, target.row)) continue;
      out.push(target);
    }
    return out;
  }

  /**
   * Run an asynchronous AI turn for civilizationId
   */
  private async runAITurn(civilizationId: number) {
    const civ = this.gameEngine.civilizations[civilizationId];
    if (!civ || civ.isHuman) {
      debugLog(`[AI] runAITurn: Skipping civilization ${civilizationId} - not AI or is human`);
      return;
    }
    // CRITICAL: Verify this is still the active player before proceeding
    if (this.gameEngine.activePlayer !== civilizationId) {
      console.warn(`[AI] runAITurn: Turn changed before AI could act (expected: ${civilizationId}, actual: ${this.gameEngine.activePlayer})`);
      return;
    }
    // Don't run AI while the game is paused
    if (this.gameEngine.isPaused) {
      console.warn(`[AI] runAITurn: Skipping civilization ${civilizationId} - game is paused`);
      return;
    }
    // A load replaces the whole world. Any await below can straddle that
    // replacement, so this turn captures the generation it belongs to and
    // stops the moment a newer load begins.
    // Harnesses replace the engine with a partial test double; a missing
    // epoch must mean "no load can happen here", not a crash.
    const loadEpoch = this.gameEngine.getLoadEpoch?.() ?? 0;
    const loadChanged = () => (this.gameEngine.getLoadEpoch?.() ?? 0) !== loadEpoch;
    debugLog(`[AI] 🤖 Starting AI turn for civilization ${civilizationId} (${civ.name})`);
    this.gameEngine.log('ai', `🤖 AI turn start — ${civ.name} (civ ${civilizationId})`, { civilizationId, action: 'turn_start', strategy: civ.productionProfile ?? 'balanced_growth' });

    // Pause before the AI acts so an observer can follow the game. The engine
    // owns the number: a self-playing scenario starts at zero and only pays
    // once an observer steps the speed down, while a watched game always pays
    // the readable pause it always paid.
    const turnStartDelay = this.gameEngine.getAITurnStartDelay?.() ?? 0;
    if (turnStartDelay > 0) {
      await this.gameEngine.sleep(turnStartDelay);
    }

    // The turn may have moved on during the delay (another path advanced the
    // phase chain). If we're no longer the active player, stop immediately —
    // continuing would process THIS civ's units on the WRONG player's turn
    // (turn-overlap), and the stale completion would advance the new player's
    // phases prematurely.
    if (this.gameEngine.activePlayer !== civilizationId) {
      console.warn(`[AI] runAITurn: Turn changed during AI start delay (expected: ${civilizationId}, actual: ${this.gameEngine.activePlayer}) — aborting stale AI turn`);
      return;
    }
    if (this.gameEngine.isPaused) {
      console.warn(`[AI] runAITurn: Game paused during AI start delay — aborting AI turn for civ ${civilizationId}`);
      return;
    }
    if (loadChanged()) {
      debugLog(`[AI] runAITurn: A save was loaded during the start delay — aborting stale AI turn for civ ${civilizationId}`);
      return;
    }

    // ─── Phase 0: Initialize / retrieve AI state ───────────────────────
    const storage = this.gameEngine.getPlayerStorage?.(civilizationId);
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;

    if (storage) {
      if (!storage.turnData) storage.turnData = {};
      if (!(storage.turnData as Record<string, unknown>).aiState) {
        (storage.turnData as Record<string, unknown>).aiState = createDefaultAIState();
        // Seed the research strategy from the civ's fixed production profile so
        // the AI researches in the same direction it produces.
        ((storage.turnData as Record<string, unknown>).aiState as AIState).strategyProfile =
          this.gameEngine.civilizations?.[civilizationId]?.productionProfile ?? 'balanced_growth';
      }
    }
    const aiState: AIState = (storage?.turnData?.aiState as AIState) ?? createDefaultAIState();

    // ─── Phase 1b: Trade planning (CaravanCoordinator) ─────────────────
    // Decided HERE, at the top of the turn, and not lazily under the first
    // caravan unit it finds: the city-production phase that follows this turn
    // asks the coordinator which cities want caravans (`citiesWantingCaravans`),
    // and a civ that has never built a caravan would never enter that branch —
    // so the plan was always empty, the gate in `shouldBuildCaravan` was always
    // inert, and the question "should this city build a caravan?" was answered
    // by the producer's own guesswork instead of by the plan. It is idempotent
    // per round, so the per-unit call further down is just a no-op.
    this.coordinateCaravans(civilizationId, roundNumber);

    // ─── Phase 1: Strategy evaluation ──────────────────────────────────
    const gameState = this.buildGameState(civilizationId);
    const newStrategy = AIStrategySelector.evaluateStrategy(civ, gameState, aiState);
    if (newStrategy !== aiState.strategyProfile) {
      debugLog(`[AI] Strategy changed: ${aiState.strategyProfile} -> ${newStrategy} for civ ${civilizationId}`);
      this.gameEngine.log('ai', `Strategy change — ${civ.name}: ${aiState.strategyProfile} → ${newStrategy}`, { civilizationId, action: 'strategy', from: aiState.strategyProfile, to: newStrategy });
      aiState.strategyProfile = newStrategy;
      aiState.lastStrategyEvaluation = roundNumber;
    }

    // ─── Phase 2: Technology research ──────────────────────────────────
    // The opening-round lock lives in GameEngine.setResearch (lowest level):
    // during the first rounds the selection below is scored but the engine
    // refuses to start it, so nothing here has to know about the lock.
    //
    // `civ.currentResearch` is NOT proof that this AI chose it. `Civilization.
    // completeTechnology` (reached from `updateScience`, i.e. every turn the
    // current tech finishes) auto-calls `selectNextResearch()`, a second and
    // much older AI picker living inside the Civilization class. It scores with
    // `evaluateTechnology`, which knows nothing about the caravan / naval /
    // fishing / nuclear hooks or the civ's strategy — so the moment `currency`
    // completes it stakes out some other tech, and the `if (!civ.currentResearch)`
    // guard this used to be skipped the scored selection entirely. That is why a
    // civ with caravan relevance 3 and `trade` scoring 85 (highest candidate by
    // 60 points) researched `alphabet` instead: the AI was never asked.
    //
    // So score EVERY turn, and replace a choice this AI did not make. A choice it
    // DID make is left alone, which is what protects in-progress beakers from
    // being reset turn after turn.
    {
      const currentId = (civ.currentResearch as { id?: string } | null)?.id ?? null;
      const aiChose = currentId !== null && this.researchChosenByAI.get(civilizationId) === currentId;
      if (!aiChose) {
        // selectResearch returns the chosen techId (string) or null.
        const techChoice = AIResearch.selectResearch(civ, resolveAICivStrategy(civ, aiState), gameState);
        if (techChoice) {
          aiState.researchPriority = { techId: techChoice, score: 0, reason: 'strategy' };
          // Use GameEngine's setResearch to properly set the tech
          if (typeof this.gameEngine.setResearch === 'function'
              && this.gameEngine.setResearch(civilizationId, techChoice)) {
            this.researchChosenByAI.set(civilizationId, techChoice);
            const replaced = currentId && currentId !== techChoice ? ` (was ${currentId})` : '';
            this.gameEngine.log('ai', `Research — ${civ.name} selects ${techChoice} (${aiState.strategyProfile})`, { civilizationId, action: 'research', tech: techChoice, strategy: aiState.strategyProfile });
            debugLog(`[AI] Research selected: ${techChoice}${replaced}`);
          }
        }
      }
    }

    // ─── Phase 2b: Government upgrade ───────────────────────────────
    // Evaluate the best government for the civ's situation and start a
    // revolution only when it is meaningfully better than the current one.
    // (No-op while already in anarchy / revolting.)
    if (this.gameEngine.governmentManager) {
      const govManager = this.gameEngine.governmentManager;
      if (!govManager.isInRevolution(civ)) {
        const bestGov = govManager.evaluateGovernmentForCiv(civ);
        if (bestGov) {
          debugLog(`[AI] ${civ.name} adopts ${bestGov} government (revolution)`);
          this.gameEngine.startRevolution(civilizationId, bestGov);
        }
      }
    }

    // ─── Phase 2c: AI Diplomacy ─────────────────────────────────────
    if (this.gameEngine.diplomacyManager) {
      this.gameEngine.diplomacyManager.processAIDiplomacy(civilizationId);
    }

    // ─── Phase 2d: Final war — nothing left to fight, pick the next one ──
    // Runs BEFORE the aggression read so the freshly declared war is visible
    // to the offensive plan, the army groups and the invasion mission below.
    this.maybeDeclareFinalWar(civ, storage, roundNumber);

    // ─── Phase 3: Situational aggression + offensive plan ─────────────
    const aggressionState = this.getAggressionState(civilizationId, storage, roundNumber);
    if (aggressionState.posture === 'aggressive') {
      debugLog(`[AI] ${civ.name} aggressive (score ${aggressionState.score}) — ${aggressionState.reasons.join(', ')}`);
      this.gameEngine.log?.('ai', `Aggression — ${civ.name} (score ${aggressionState.score})`, {
        civilizationId, action: 'aggression', score: aggressionState.score, reasons: aggressionState.reasons,
      });
    }

    this.updateOffensivePlan(civilizationId, storage, roundNumber);

    // Island colonization: keep the ferry-a-settler mission up to date.
    this.updateColonyMission(civ, storage);

    // Naval invasion: ferry a combat unit to an enemy city we cannot walk to.
    this.updateInvasionMission(civ, storage);

    // Naval-governor activation: if the sea war has no fleet/mission yet,
    // activate one (bootstrap hulls, fleet groups, escort pairs). Without this
    // a sea world whose islands/enemies are still in fog never builds its
    // first hull — the coordinator owns the activation gate.
    this.ensureNavalGovernorActive(civ, storage);

    // Strategic branch + nuclear delivery: the branch (endgame arm, total war,
    // island spread, steady) is computed once and stored for production,
    // research and spending; the nuke mission mates warheads with subs.
    const branch = this.computeStrategyBranch(civilizationId, storage);
    if (storage) {
      (storage.turnData as Record<string, unknown>).strategyBranch = branch.id;
    }
    this.updateNukeMission(civ, storage, branch);

    // A committed, aggressive civ declares war on its chosen bulk target —
    // this is the "rush": war is started deliberately instead of waiting for
    // first contact, and the bulk army then presses the city.
    if (aggressionState.posture === 'aggressive' && this.gameEngine.diplomacyManager) {
      const plan = storage?.turnData?.offensivePlan as { targetCivId?: number } | undefined | null;
      const targetCivId = plan?.targetCivId;
      // Barbarians and the nomad tribe are always hostile but have no
      // diplomacy relation — never "declare war" on a phantom seat (a no-op
      // that would still write a relation with a civ that is not in the
      // world); just fight them when the plan says to.
      if (typeof targetCivId === 'number' && targetCivId !== civilizationId && targetCivId >= 0) {
        const dm = this.gameEngine.diplomacyManager;
        // Never start a war the AI cannot prosecute. An AI-vs-AI run produced 17
        // declarations and 3 attacks: the Huns declared war on Russia from
        // another continent, mobilised nothing, and the war simply sat there
        // burning the treasury via upkeep. A war needs a reachable target.
        const canReachTarget = this.hasReachableEnemyTarget(civilizationId, {
          col: this.civCentroid(civilizationId).col,
          row: this.civCentroid(civilizationId).row,
        } as Unit, targetCivId);
        if (!canReachTarget) {
          debugLog(`[AI] ${civ.name} skips war on civ ${targetCivId} — no reachable target`);
          this.gameEngine.log?.('ai', `War declaration skipped — ${civ.name} cannot reach civ ${targetCivId}`, {
            civilizationId, action: 'declare_war_skipped', target: targetCivId, reason: 'no_reachable_target',
          });
        } else if (
          !dm.isAtWar(civilizationId, targetCivId) &&
          // A signed peace has to have had time to become a habit. The
          // diplomacy policy already imposes this 8-round cooldown
          // (`mayDeclareWar` → "peace is too young to abandon"); without it
          // here the military side re-declared the moment the enemy sued for
          // peace, and a 56-round test game logged 7 war/peace flips between
          // two civs that never took a city off each other.
          !this.peaceTooYoungToBreak(dm, civilizationId, targetCivId, roundNumber)
        ) {
          debugLog(`[AI] ${civ.name} declares war (aggression ${aggressionState.score}) — rush against civ ${targetCivId}`);
          this.gameEngine.log?.('ai', `War declaration — ${civ.name} rushes civ ${targetCivId}`, {
            civilizationId, action: 'declare_war', target: targetCivId, score: aggressionState.score,
          });
          dm.declareWar(civilizationId, targetCivId);
        }
      }
    }

    // Build army groups from known enemy positions. Army groups are LAND
    // formations: a target on another landmass (or behind water) is dropped
    // here — the navy/colony pipeline handles those — so a group can never
    // march to the coast and stall.
    //
    // A committed offensive plan is the army's SINGLE objective. Forming groups
    // from raw intel instead split the force: groups marched to stale sightings
    // while the plan assigned only a handful of stragglers, so a 17-unit army
    // gathered in waves and rarely pressed the siege (the "huge army but no
    // attacks" run). With a plan, every group marches on ITS target — and only
    // force the primary cannot use opens a SECOND front (see
    // `secondaryGroupTargets`), so coordination never eats the main blow.
    const combatUnits = this.gameEngine.units.filter(
      (u: Unit) => u.civilizationId === civilizationId && this.isCombatUnit(u)
    );
    const reserveIds = this.getCityDefenseReserveIds(civilizationId, combatUnits);
    // Naval sealift troops are NOT land-offensive units: a landing force
    // waiting at the rendezvous must not be drafted into a land army group
    // that marches it away from its ferry (the "invasion never sails because
    // its troops keep joining land groups" stall).
    const navalReservedIds = this.getNavalReservedUnitIds(storage);
    // Bodyguards already walking with a settler stay with it: drafting them
    // into a land group would abandon the walker mid-route. Stale links
    // (settler founded, joined or died) are dropped first.
    const guardPairs = this.pruneSettlerGuardLinks(civilizationId);
    const guardIds = new Set(guardPairs.values());
    const offensiveUnits = combatUnits.filter(
      (unit: Unit) => !reserveIds.has(unit.id) && !navalReservedIds.has(unit.id) && !guardIds.has(unit.id),
    );
    const plan = storage?.turnData?.offensivePlan as AIState['offensivePlan'] | null | undefined;
    const planGroupTargets = plan?.target && plan.reachableBy !== 'sea'
      ? [
          {
            col: plan.target.col,
            row: plan.target.row,
            type: (plan.targetType ?? 'city') as 'city' | 'unit',
            estimatedStrength: plan.targetDefense ?? 8,
          },
          // Multi-group coordination: the committed objective is listed first
          // and takes every unit it can use; the surplus opens at most two
          // secondary fronts instead of stacking beside the main siege.
          ...this.secondaryGroupTargets(civilizationId, storage, plan),
        ]
      : null;
    const targets = planGroupTargets ?? this.getKnownEnemyTargets(civilizationId, storage)
      .filter((t) => this.engineTileReachableByLand(civilizationId, t.col, t.row));

    const distFn = (c1: number, r1: number, c2: number, r2: number) =>
      this.gameEngine.squareGrid?.squareDistance(c1, r1, c2, r2) ?? Infinity;
    // Drop groups whose target was captured/killed.
    const isTargetValid = (target: { col: number; row: number }) => {
      const enemyUnit = this.gameEngine.getUnitAt(target.col, target.row);
      if (enemyUnit && enemyUnit.civilizationId !== civilizationId) return true;
      const enemyCity = this.gameEngine.getCityAt(target.col, target.row);
      return !!enemyCity && enemyCity.civilizationId !== civilizationId;
    };

    if (offensiveUnits.length >= 3 && targets.length > 0) {
      aiState.armyGroups = AICoordinator.formArmyGroups(
        offensiveUnits, targets, aiState.armyGroups, distFn, {
          // Rally points must be passable land the group can walk to.
          isPassable: (col, row) => this.gameEngine.isTilePassable(col, row),
          // A unit on another landmass cannot join a land march.
          isReachable: (unit, target) => this.areLandConnected(unit.col, unit.row, target.col, target.row),
          isTargetValid,
          roundNumber,
        }
      );
      AICoordinator.updateGroupStatuses(
        aiState.armyGroups, offensiveUnits, distFn, roundNumber
      );
    } else {
      // Quiet turn (too few free units, or no known targets): prune the dead
      // wood instead of dissolving everything. The old blanket wipe threw
      // away `forming` progress every target-less turn; a coherent group
      // keeps mustering and re-validates its target next turn.
      aiState.armyGroups = AICoordinator.pruneStaleGroups(
        aiState.armyGroups,
        new Set(combatUnits.map((u) => u.id)),
        { isTargetValid },
      );
      AICoordinator.updateGroupStatuses(aiState.armyGroups, combatUnits, distFn, roundNumber);
    }

    // ── Settler guards: walkers under threat get a bodyguard ──────────────
    this.assignSettlerGuardsForCiv(civilizationId, aiState, reserveIds, navalReservedIds, distFn);

    // Save updated state back
    if (storage?.turnData) {
      storage.turnData.aiState = aiState;
    }

    // ─── Phase 3b: Building analysis ──────────────────────────────────
    // Fed the groups formed just above, so the auditor can tell whether a
    // barracks or a harbour belongs to a city the army is actually using.
    this.runBuildingAnalysis(civ, aiState.armyGroups);

    // ─── Phase 4: Process units ────────────────────────────────────────
    // Fortified units keep zero movement and sit out the turn (a garrison
    // inside a city is not even drawn on the map, so calling it up would be
    // noise). Release the ones that are no longer garrisons — a unit parked at
    // its own city stays entrenched, anything else is unfortified so it can act
    // again (unfortifying hands its movement back).
    for (const unit of this.gameEngine.units) {
      if (unit.civilizationId !== civilizationId) continue;
      if (!unit.isFortified || unit.isDefeated || unit.embarkedOn) continue;
      const isGarrison =
        this.isGarrisonEligible(unit) &&
        this.isAtOrAdjacentToFriendlyCity(unit) &&
        this.shouldKeepGarrisonFortified(unit, storage);
      if (isGarrison) continue;
      // Island guards and consolidating beachheads stay entrenched: releasing
      // them every turn just re-fortifies them at dusk (log spam) and leaves
      // the post empty to anything that moves between turns.
      if (this.isOnIslandGuardPost(unit)) continue;
      this.gameEngine.unfortifyUnit(unit.id);
    }

    // Drop governor memory of caravans that died, delivered or were disbanded
    // since the last turn (missions and the per-civ scout role).
    this.caravanGovernor.pruneMissing(this.gameEngine.units);

    // Same deal for the fleet: advance the turn clock (which expires stale
    // contacts, sweeps and kill zones) and drop navigation intents for hulls
    // that no longer exist. A hull that vanished with an intent still held is
    // the fleet's clearest evidence of danger, so that tile becomes a kill zone
    // for a while instead of being quietly forgotten.
    this.syncNavalMemory(civilizationId);

    const aiUnits = this.gameEngine.units.filter(
      (u: Unit) => u.civilizationId === civilizationId && (u.movesRemaining || 0) > 0 && !u.embarkedOn,
    );
    debugLog(`[AI] Found ${aiUnits.length} units with moves remaining for civilization ${civilizationId}`);

    for (const unit of aiUnits) {
      // If the game was paused mid-AI-turn, stop processing further units.
      if (this.gameEngine.isPaused) {
        console.warn(`[AI] runAITurn: Game paused mid-turn — stopping AI for civ ${civilizationId}`);
        return;
      }
      if (loadChanged()) {
        debugLog(`[AI] runAITurn: A save was loaded mid-turn — stopping stale AI for civ ${civilizationId}`);
        return;
      }

      // Let the previous unit's visible movement/animation finish before acting
      // with this one, so the player can actually see what the AI is doing.
      // A no-op when animations are disabled and bounded so it can never stall
      // (or time out) the AI turn.
      await this.gameEngine.runtime.awaitPendingAnimations();
      if (loadChanged()) {
        debugLog(`[AI] runAITurn: A save was loaded during an animation — stopping stale AI for civ ${civilizationId}`);
        return;
      }

      // Check if any sleeping/fortified human units spotted enemies.
      // If so, pause the AI turn to alert the player.
      if (this.checkSleepingUnitsForEnemies()) {
        debugLog(`[AI] Pausing AI turn — sleeping unit spotted enemy`);
        // Give a player time to see the danger — but in a self-playing
        // scenario there is nobody to see it and the pause is pure dead time.
        if (!isAutoScenario(this.gameEngine.gameSettings?.mapType)) {
          await this.gameEngine.sleep(1500);
          if (loadChanged()) {
            debugLog(`[AI] runAITurn: A save was loaded during the danger pause — stopping stale AI for civ ${civilizationId}`);
            return;
          }
        }
        // Resume after brief pause — player can react on their turn
      }

      // Skip units that no longer exist (died in combat, disbanded for upkeep,
      // or consumed by founding a city) — prevents the "Skip: Unit not found"
      // warning spam and wasted processing on ghost units.
      if (!this.gameEngine.units.includes(unit)) {
        continue;
      }

      debugLog(`[AI] Processing unit ${unit.id} (${unit.type}) at (${unit.col},${unit.row}) with ${unit.movesRemaining} moves remaining`);

      // ── Oscillation detection: punish back-and-forth movement ──
      if (!unit.positionHistory) {
        unit.positionHistory = [];
      }

      // Only record position changes — a stuck unit (can't move) should not
      // accumulate the same position and trigger oscillation detection.
      const posHistory = unit.positionHistory;
      const currentPosTuple: [number, number] = [unit.col, unit.row];
      const currentPosKey = `${unit.col},${unit.row}`;
      const lastPos = posHistory.length > 0 ? posHistory[posHistory.length - 1] : null;
      if (!lastPos || lastPos[0] !== unit.col || lastPos[1] !== unit.row) {
        posHistory.push(currentPosTuple);
        if (posHistory.length > OSCILLATION_WINDOW) {
          posHistory.shift();
        }
      }

      // Single-pass frequency count with early exit
      const posCounts: Record<string, number> = {};
      let isOscillating = false;

      for (const pos of posHistory) {
        const key = `${pos[0]},${pos[1]}`;
        posCounts[key] = (posCounts[key] || 0) + 1;
        if (posCounts[key] >= OSCILLATION_THRESHOLD) {
          isOscillating = true;
          break; // Exit loop early as soon as threshold is met
        }
      }

      if (isOscillating) {
        console.warn(
          `[AI] 🔄🔄🔄 Civ: Unit ${unit.id} (${unit.type}) oscillating — visited ${currentPosKey} ${posCounts[currentPosKey]}x in last ${posHistory.length} positions, skipping`
        );
        
        this.gameEngine.log('ai', `Oscillation —   🔄🔄🔄 Civ ${civilizationId} ${unit.type}(${unit.id}) at (${unit.col},${unit.row})`, {
          civilizationId, 
          action: 'skip', 
          unitId: unit.id, 
          unitType: unit.type,
          reason: 'oscillation', 
          positions: posHistory.map(p => p.join(',')).join(' → '),
        });

        // Clear history after punishment so the unit can try fresh next turn
        posHistory.length = 0; 

        // A SETTLER that is standing on a legal city site and cannot make up
        // its mind should FOUND THERE. The random shuffle below walks it to a
        // neighbouring tile instead — which is how an empire ends up with
        // settlers pacing one square for a hundred turns and two cities
        // instead of ten. The loop is broken by doing the job, not by walking
        // away from it.
        if (unit.type === 'settler' && this.canFoundCityHere(unit)) {
          console.warn(`[AI] 🔄🔄🔄 Settler oscillating ON a city site — founding at (${unit.col},${unit.row})`);
          this.gameEngine.foundCityWithSettler(unit.id);
          continue;
        }

        // A settler that is NOT on a legal site has to look for another one —
        // the locked target is what keeps sending it back to the same tile.
        if (unit.type === 'settler') {
          delete unit._lastSettlementTarget;
          delete unit._blockedSettlementTargets;
        }

        // Get all 8 adjacent tiles in a randomized order
        const adjacentTiles = getShuffledAdjacentTiles(unit.col, unit.row, this.gameEngine.rng);
        let brokeLoop = false;

        for (const tile of adjacentTiles) {
          // Use your new engine method to check before moving
          if (this.gameEngine.canMoveUnit(unit.id, tile.col, tile.row)) {
            // `moveAsAI` also refuses a tile a neutral nomad camp occupies:
            // an oscillating unit must not break its deadlock by starting a
            // fight — keep trying the other directions instead.
            if (this.moveAsAI(unit, tile.col, tile.row).success) {
              console.warn(`[AI] 🔄🔄🔄 Breaking oscillation: Attempting random move to (${tile.col}, ${tile.row})`);
              brokeLoop = true;
              break; // Stop trying directions once one succeeds
            }
          }
        }

        if (!brokeLoop) {
          console.warn(`[AI] 🔄🔄🔄 Cannot move unit ${unit.id} to ANY adjacent tile — skipping`);
          this.gameEngine.skipUnit(unit.id);
        }

        // Move to the next unit in the loop
        continue; 
      }

      // Safety: Prevent infinite loops by limiting iterations per unit
      let movementAttempts = 0;
      const MAX_MOVEMENT_ATTEMPTS = 50; // Reasonable limit for movement attempts
      let previousMoves = unit.movesRemaining;
      let stuckCounter = 0;
      const MAX_STUCK_ITERATIONS = 3; // If moves don't change for 3 iterations, unit is stuck

      // While this unit can move, pick targets and attempt actions
      while ((unit.movesRemaining || 0) > 0) {
        movementAttempts++;

        // Turn-overlap guard: if the TurnManager force-ended our turn (AI
        // timeout) and the next turn already started, STOP — otherwise we keep
        // moving units on the next player's turn (teleporting, moves reset, and
        // the stuck detector fires every turn).
        if (this.gameEngine.activePlayer !== civilizationId || this.gameEngine.isPaused) {
          debugLog(`[AI] Turn ${civilizationId} ended mid-processing — stopping unit ${unit.id}`);
          break;
        }

        // Check if unit is stuck (moves not decreasing)
        if (unit.movesRemaining === previousMoves) {
          stuckCounter++;
          if (stuckCounter >= MAX_STUCK_ITERATIONS) {
           console.warn(`[AI] ⚠️ Unit ${unit.id} stuck - moves not decreasing after ${stuckCounter} iterations, forcing skip`);
            this.gameEngine.log('ai', `Unit stalled — ${civ.name} ${unit.type}(${unit.id})`, { civilizationId, action: 'skip', unitId: unit.id, unitType: unit.type, reason: 'stuck' });
           this.gameEngine.skipUnit(unit.id);
            break;
          }
        } else {
          stuckCounter = 0; // Reset stuck counter if moves changed
        }
        previousMoves = unit.movesRemaining;

        if (movementAttempts > MAX_MOVEMENT_ATTEMPTS) {
         console.warn(`[AI] ⚠️ Unit ${unit.id} exceeded maximum movement attempts (${MAX_MOVEMENT_ATTEMPTS}), forcing skip`);
          this.gameEngine.log('ai', `Movement limit — ${civ.name} ${unit.type}(${unit.id})`, { civilizationId, action: 'skip', unitId: unit.id, unitType: unit.type, reason: 'max_movement_attempts' });
         this.gameEngine.skipUnit(unit.id);
          break;
        }

        // Diplomats negotiate instead of fighting: the moment one stands next
        // to a foreign city or unit it performs its diplomatic action rather
        // than attacking (Civ I: diplomacy is initiated on physical contact).
        // The action consumes the diplomat's moves, ending its processing.
        if (unit.type === 'diplomat') {
          // The opening-era envoy gets first claim on the turn: a diplomat at
          // the human court tables the Exchange of Knowledge in person (see
          // considerTradeVisit) before its espionage menu runs.
          if (this.considerTradeVisit(unit)) {
            break;
          }
          const contacts = this.gameEngine.getDiplomatTargets?.(unit.id) ?? [];
          // Between two courts the diplomat opens with whichever one this turn
          // can be spent on most productively, rather than whichever tile the
          // grid yielded first.
          const choice = this.chooseDiplomatContact(unit, contacts);
          if (choice) {
            this.executeAIDiplomatAction(unit, choice.target);
            break;
          }
        }

        // An ordinary unit — a warrior, a scout, anything that is not a
        // diplomat — may still pay a visit. Civ I never restricted knowledge to
        // one unit type: an army that walks up to a neighbour's wall and comes
        // home with its libraries is the whole reason a scout is worth
        // building. The unit does not travel for this purpose; it trades only
        // if it is ALREADY standing beside a foreign city, so a civ cannot
        // launch a trade mission by accident.
        if (this.considerTradeVisit(unit)) {
          break;
        }

        // Nuclear weapons are LAUNCHED, not marched. This branch runs before
        // any targeting so a warhead is never swept into `isCombatUnit` land
        // targeting and walked into a melee it has 0 defense for.
        //
        // Two ways to fire: directly at an in-range, SDI-free target, or (no
        // such target) by boarding the delivery submarine when it sails
        // alongside. With no worthwhile target and no ride, the warhead is
        // held for next turn.
        if (unit.type === 'nuclear') {
          const strike = this.chooseNuclearStrike(unit);
          if (strike) {
          // Nuclear-threat diplomacy: before a strike on a human player, the AI
          // "demands" gold as a deterrent payment. 80% of the time that payment
          // (when it can be afforded) buys the attack off; otherwise the
          // warhead still falls.
          const targetCityForStrike = this.gameEngine.cities.find((c) => c.col === strike.col && c.row === strike.row);
          const targetUnitForStrike = this.gameEngine.units.find((u) =>
            !u.isDefeated && u.col === strike.col && u.row === strike.row && u.civilizationId !== unit.civilizationId);
          const targetCivId = (targetCityForStrike ?? targetUnitForStrike)?.civilizationId ?? -1;
          const targetCiv = this.gameEngine.civilizations?.[targetCivId];
          const isHumanTarget = targetCiv?.isHuman === true;
          if (isHumanTarget && (unit.civilizationId ?? -1) >= 0) {
            const fromCiv = this.gameEngine.civilizations?.[unit.civilizationId];
            const demand = 300;
            const available = targetCiv.resources?.gold ?? 0;
            if (available >= demand) {
              if (targetCiv.resources) targetCiv.resources.gold -= demand;
              if (fromCiv?.resources) fromCiv.resources.gold += demand;
              this.gameEngine.log('ai', `Nuclear threat — ${fromCiv?.name ?? unit.civilizationId} demands ${demand} gold from ${targetCiv.name}; payment accepted`, {
                civilizationId: unit.civilizationId, action: 'nuclear_threat', unitId: unit.id, goldAmount: demand,
              });
              if ((this.gameEngine.rng ?? Math.random)() < 0.8) {
                // The payment bought the strike off.
                this.gameEngine.skipUnit(unit.id);
                break;
              }
              // 20% of the time: threat was empty, fire anyway.
            } else {
              this.gameEngine.log('ai', `Nuclear threat — ${fromCiv?.name ?? unit.civilizationId} demands ${demand} gold from ${targetCiv.name}; target cannot pay`, {
                civilizationId: unit.civilizationId, action: 'nuclear_threat', unitId: unit.id, goldAmount: demand,
              });
            }
          }
          if (!this.gameEngine.detonateNuclear(unit.id, strike.col, strike.row)) {
            this.gameEngine.skipUnit(unit.id);
          }
          break;
          }
          // No in-range, SDI-free target: board the delivery submarine when it
          // sails alongside (the mission sub closes to launch waters and fires
          // from the hull). Otherwise hold the warhead for next turn.
          const nukeMission = this.getNukeMission(storage);
          if (nukeMission && nukeMission.nukeId === unit.id && nukeMission.subId) {
            const sub = this.gameEngine.units.find((u: Unit) => u.id === nukeMission.subId && !u.isDefeated);
            if (sub && typeof this.gameEngine.canLoadFerry === 'function'
              && this.gameEngine.canLoadFerry(sub.id, unit.id)) {
              this.gameEngine.loadFerry(sub.id, unit.id);
              nukeMission.stage = 'sail';
              this.setNukeMission(storage, nukeMission);
              this.gameEngine.log?.('ai', `Nuclear delivery — warhead boards submarine`, {
                civilizationId: unit.civilizationId, action: 'nuke_load', unitId: sub.id, troopId: unit.id,
              });
              break;
            }
          }
          this.gameEngine.skipUnit(unit.id);
          break;
        }

        // Settlers are never used for garrison duty. A settler standing in a
        // city may only remain there when the city or the settler itself is
        // directly threatened by an enemy; otherwise it must leave and resume
        // settlement or improvement work.
        if (unit.type === 'settler') {
          const cityHere = this.gameEngine.getCityAt?.(unit.col, unit.row);
          if (cityHere && cityHere.civilizationId === unit.civilizationId) {
            const threatened = this.isSettlerDirectlyThreatened(unit);
            if (!threatened) {
              debugLog(`[AI-SETTLER] Settler ${unit.id} leaves city ${cityHere.name} — not threatened`);
              this.gameEngine.log('ai', `Settler leaves city — ${civ.name} settler ${unit.id} departs ${cityHere.name}`, {
                civilizationId, action: 'settler_leaves_city', unitId: unit.id, cityId: cityHere.id,
              });
              unit._aiSettlement = null;
              unit._aiWorksTarget = null;
              unit._aiCommittedTarget = null;
              const stepOut = this.findAffordableStep(unit, {
                col: cityHere.col + (unit.col <= cityHere.col ? 1 : -1),
                row: cityHere.row,
              });
              if (stepOut) {
                const r = this.moveAsAI(unit, stepOut.col, stepOut.row);
                if (r?.success) {
                  debugLog(`[AI-SETTLER] Settler ${unit.id} moved out of city to (${stepOut.col},${stepOut.row})`);
                  break;
                }
              }
            }
          }
        }

        // Civ1: an AI settler founds a city, improves its tile, or explores.
        // The settlement search runs here (cached for chooseAITarget below) so
        // founding takes priority; without a settlement spot the settler builds
        // a road/irrigation/mine/railroad on its current tile instead of
        // wandering. Multi-turn construction continues automatically each turn
        // (advanceUnitWork), so starting is enough.
        //
        // A settler RESERVED for a colony mission is exempt. It must walk to
        // the coast and wait for the ferry, and this block runs the founding /
        // join / improve search first — so without the exemption the reserved
        // settler either founded a city on its home island or joined one, and
        // the colony rendezvous in chooseAITarget (which only runs when none of
        // those fired) was never reached. A 330-civ-turn naval run planned 28
        // colony missions and completed 0: every mission sat at stage 'gather'
        // with its settler frozen on the capital tile.
        // Emergency evacuation: if enemy troops near this settler are at least
        // 3x stronger than the local defenders, abandon settlement/founding
        // and head for the nearest friendly city or an available transport.
        if (unit.type === 'settler' && this.settlerNeedsEmergencyEvacuation(unit)) {
          const shelter = this.nearestSettlerShelter(unit);
          if (shelter) {
            const step = this.findAffordableStep(unit, shelter);
            if (step) {
              const r = this.moveAsAI(unit, step.col, step.row);
              if (r?.success) {
                debugLog(`[AI-SETTLER] Emergency evacuation: ${unit.id} -> (${step.col},${step.row})`);
                break;
              }
            }
          }
        }

        const colonyMission = unit.type === 'settler'
          ? this.getColonyMissionForSettler(storage, unit.id)
          : unit.type === 'ferry'
            ? this.getColonyMissionForFerry(storage, unit.id)
            : null;
        const reservedForColony = !!colonyMission
          && colonyMission.settlerId === unit.id
          && !unit.embarkedOn;

        // ── Forgive stale blocked targets ─────────────────────────────────
        // A settler writes a site off when it cannot path to it once. Nothing
        // ever took it back off, so one unlucky blockage — a unit in the way, a
        // road, a city founded on the spot — cost it that piece of ground
        // permanently. Measured on a pinned 4-civ game this was 93 idle settler
        // turns on its own.
        if (unit.type === 'settler' && unit._blockedSettlementTargets?.size) {
          const patience = (unit._blockedSettlementPatience ?? 0) + 1;
          if (patience >= BLOCKED_TARGET_PATIENCE) {
            debugLog(`[AI-SETTLER] Clearing ${unit._blockedSettlementTargets.size} stale blocked target(s) after ${patience} turns`);
            unit._blockedSettlementTargets = new Set<string>();
            unit._blockedSettlementPatience = 0;
            delete unit._lastSettlementTarget;
            if (unit._positionHistory) unit._positionHistory.length = 0;
          } else {
            unit._blockedSettlementPatience = patience;
          }
        }
        if (unit.type === 'settler' && !unit.workTarget && !reservedForColony) {
          const civStrategy = resolveAICivStrategy(civ, aiState);
          let worksTarget: { col: number; row: number } | null = null;

          // Offshore settlers found, they don't commute: a settler standing on
          // an island with no land path home must never be assigned a works
          // tile back on the mainland — it walks to the nearest shore and
          // stalls there forever instead of founding the city it was shipped
          // to build (70 landings → 4 cities in one profiled run). The
          // settlement search below is its only job.
          const canReachHomeFields = this.settlerSharesLandmassWithCities(unit);

          // From city size 6+, irrigation of surrounding tiles is the top
          // priority for settlers — unless the city is under direct threat
          // or being attacked. This runs BEFORE any other work. Offshore
          // settlers skip it (see canReachHomeFields above): there is no
          // field worth swimming home for.
          const irrigationTarget = canReachHomeFields ? this.findIrrigationTargetForMatureCity(unit) : null;
          if (irrigationTarget) {
            worksTarget = irrigationTarget;
          } else if (canReachHomeFields && (this.prefersInfrastructureOverExpansion(civ.id, civStrategy)
            // Size 6 and up: the city's own fields come first, whatever the
            // civ's strategy or city count says. This is the irrigation
            // mandate — see findInfrastructureWorksTarget for the two threat
            // conditions that override it.
            || this.hasMatureCity(civ.id)
            // …and ANY city whose workable area is still less than half
            // improved: raw tiles cannot pay for the citizens standing on
            // them, so build-out beats founding. Without this branch a settler
            // founded a city roughly every time one was produced (10 cities
            // founded vs 4 improvements in a 200-round test game), and the
            // empire grew wider than it ever grew up.
            || this.citiesNeedBuildOut(civ.id))) {
            // Late-game infrastructure mode (see LATE_INFRA_PROFILES): a civ that
            // already sprawled past LATE_INFRA_CITY_THRESHOLD cities stops
            // treating "found another city" as the default answer. Its settler
            // first works the fields of the cities it already owns — roads and
            // irrigation are permanent income and growth, while a 7th city only
            // adds upkeep — and is released to settle again once every own
            // city's area is half improved. This runs BEFORE the settlement
            // search, so founding genuinely takes second place.
            worksTarget = this.findInfrastructureWorksTarget(unit);
          }

          if (worksTarget) {
            // Standing on the tile it was sent to: build here rather than walk.
            if (worksTarget.col === unit.col && worksTarget.row === unit.row) {
              const improvement = this.chooseImprovementForSettler(unit, true);
              if (improvement && this.gameEngine.buildImprovement(unit.id, improvement)) {
                debugLog(`[AI-INFRA] ${civ.name} settler ${unit.id} builds ${improvement} at (${unit.col},${unit.row})`);
                this.gameEngine.log('ai', `Settler improves — ${civ.name} builds ${improvement} at (${unit.col},${unit.row})`, {
                  civilizationId, action: 'improve', unitId: unit.id, unitType: 'settler', improvement,
                });
                break; // the settler worked its turn
              }
              // Standing on the tile it was sent to and unable to start work:
              // without this line the settler just sat there and the reason was
              // invisible in every log we have.
              this.gameEngine.log('ai', `Settler cannot work tile — ${civ.name} settler ${unit.id} at (${unit.col},${unit.row})`, {
                civilizationId, action: 'works_fail', unitId: unit.id, unitType: 'settler',
                reason: improvement ? 'build_failed' : ('no_improvement|wt=' + (unit.workTarget ?? '-') + '|imp=' + ((tile) => tile?.improvement ?? '-')(this.gameEngine.getTileAt(unit.col, unit.row))),
              });
            }
            unit._aiWorksTarget = worksTarget;
            // A settlement target from an earlier turn must not outrank the
            // works tile this turn — chooseAITarget reads it first.
            unit._aiSettlement = null;
            // Otherwise fall through to chooseAITarget, which walks it there.
          } else {
            // No works target this turn: drop yesterday's. Leaving a stale
            // `_aiWorksTarget` pointing at a tile the SAME settler had just
            // finished irrigating made `worksArrival` fire on an already
            // improved tile, where nothing can be built — the settler skipped
            // its turn, kept the stale target, and repeated it (the bulk of the
            // `works_fail` / `no_improvement` pile in the test logs).
            unit._aiWorksTarget = null;
            // A settler RESERVED for an island must not found a city where it
            // is standing. The settlement search below runs first in the turn
            // and can consume the settler outright, so `chooseAITarget`'s colony
            // branch — which correctly walks it to the coast and waits for the
            // ferry — never got the chance to run. This is why island hopping
            // produced zero island cities across every benchmark: the mission
            // was planned, the ferry was built, and the settler founded a town
            // on its home island before the ferry arrived.
            const colonyMission = this.getColonyMissionForSettler(storage, unit.id);

            // Civ1: expansion FIRST — a settler founds a new city whenever a
            // valid spot exists, so empires actually grow. Previously the join
            // check ran first and every produced settler (spawned on the capital
            // tile) merged back into the capital, leaving civs at 1 city forever.
            let settlement: { col: number; row: number; score: number } | null = null;
            // …but never for a settler that is already promised to an island. The
            // search can consume the settler outright by founding, and skipping
            // only the TARGET (with `continue`) left it standing still forever —
            // so the search itself is what gets skipped, and the turn falls
            // through to `chooseAITarget`, which walks it to the rendezvous.
            if (!colonyMission) {
              try {
                settlement = this.findBestSettlementForSettler(unit, civStrategy);
              } catch (error) {
                console.error('[AI-SETTLER] Error in settlement search:', error);
              }
            }
            if (!this.gameEngine.units.includes(unit)) break; // consumed by founding
            unit._aiSettlement = settlement;

            if (!settlement) {
              // No founding spot worth walking to. Late game that means public
              // works, not fusion: while the civ still has improvements to build
              // on its worked tiles (roads/irrigation/railroads), keep the
              // settler working and only join a city as a last resort. Joining
              // first used to consume every late-game settler for +1 population
              // the moment it spawned on a city tile, so empires never paved or
              // irrigated their land.
              const wantsWorks = this.wantsPublicWorks(civ.id);
              const improvement = this.chooseImprovementForSettler(unit);
              if (improvement) {
                const started = this.gameEngine.buildImprovement(unit.id, improvement);
                if (started) {
                  debugLog(`[AI-SETTLER] ${civ.name} settler ${unit.id} builds ${improvement} at (${unit.col},${unit.row})`);
                  this.gameEngine.log('ai', `Settler improves — ${civ.name} builds ${improvement} at (${unit.col},${unit.row})`, {
                  civilizationId, action: 'improve', unitId: unit.id, unitType: 'settler', improvement,
                });
                  break; // the settler worked its turn
                }
              }
              worksTarget = wantsWorks && canReachHomeFields ? this.findTradeRoadTarget(unit) : null;
              if (!worksTarget && this.gameEngine.canJoinCity?.(unit.id)) {
                const joined = this.gameEngine.foundCityWithSettler(unit.id);
                if (joined) {
                  this.gameEngine.log('ai', `Settler joins city — ${civ.name} at (${unit.col},${unit.row})`, {
                    civilizationId, action: 'join_city', unitId: unit.id, unitType: unit.type,
                  });
                  break;
                }
              }
              // Otherwise fall through to chooseAITarget, which walks the settler
              // to the works target it just found.
              unit._aiWorksTarget = worksTarget;

              if (!worksTarget) {
                // ── The bottom of the ladder ──────────────────────────────
                // Nothing to found, nothing to build, nowhere to join. Before
                // this the settler simply skipped the turn — and the next, and
                // the next. Measured on a pinned 4-civ game, 94 % of settler
                // turns ended in exactly that state and no settler alive at
                // turn 120 had founded anything.
                //
                // A settler with no future is worth nothing, so each step below
                // is strictly worse than the one above it, down to marching at
                // the map for no reason at all — which is still movement, still
                // a settler off the capital, and still a chance that the map
                // changes underneath it.
                const lastResort = this.settlerLastResort(unit, civ);
                if (lastResort === 'acted') break;
                if (lastResort) {
                  // Shaped like a settlement candidate so the existing
                  // "walk to it, found on arrival" path picks it up unchanged.
                  unit._aiSettlement = { ...lastResort, score: 0 };
                }
              }
            }
          }
        }

        // Civ1: a unit stacked on the same tile as an enemy attacks it directly.
        // The engine's moveUnit handles same-tile combat, but AI target selection
        // only scans neighbouring tiles — detect the stacked enemy here.
        const stackedEnemy = this.gameEngine.units.find(u => u.col === unit.col && u.row === unit.row
          && u.id !== unit.id
          && u.civilizationId !== unit.civilizationId
          && !this.isTeammate(unit.civilizationId, u.civilizationId)
          && !this.isPeacefulNomad(unit.civilizationId, u.civilizationId)
          && !u.isDefeated);
        if (stackedEnemy) {
          // Pre-attack calculation (Civ1 guide: "do not attack without a quick
          // calculation") — stacked or not, a losing fight is still losing.
          const stackedOdds = this.evaluateAttackOdds(unit, stackedEnemy);
          if (!stackedOdds.allow) {
            this.holdInsteadOfAttacking(unit, civ, stackedEnemy, stackedOdds);
            break;
          }
          debugLog(`[AI] Unit ${unit.id} attacks stacked enemy ${stackedEnemy.type} on the same tile`);
          this.gameEngine.log('ai', `Attack — ${civ.name} ${unit.type}(${unit.id}) attacks enemy ${stackedEnemy.type} at (${unit.col},${unit.row})`, { civilizationId, action: 'attack', unitId: unit.id, unitType: unit.type, targetType: stackedEnemy.type, targetCol: unit.col, targetRow: unit.row });
          this.gameEngine.combatUnit(unit, stackedEnemy);
          this.noteFishingRaidKill(unit, stackedEnemy);
          if (!this.gameEngine.units.includes(unit)) break; // attacker fell
          break; // combatUnit zeroes the attacker's moves
        }

        // Colony mission: a ferry alongside its settler boards it; a loaded
        // ferry puts the settler ashore on the target island.
        if (unit.type === 'ferry' && colonyMission?.ferryId === unit.id) {
          if (this.tryColonyFerryAction(unit, colonyMission, storage)) break;
        }

        // Invasion mission: the ferry boards the troop, or lands it on the far
        // shore. Both are one-shot actions; anything else is plain sailing.
        const invasionMission = this.getInvasionMission(storage);
        if (unit.type === 'ferry' && invasionMission?.ferryId === unit.id) {
          if (this.tryInvasionFerryAction(unit, invasionMission, storage)) break;
        }

        // Nuclear delivery submarine: fires the warhead from aboard at launch
        // waters, or loads the waiting warhead while gathering. Anything else
        // is plain sailing (handled by the naval destination below).
        const deliveryMission = unit.type === 'submarine' ? this.getNukeMission(storage) : null;
        if (unit.type === 'submarine' && deliveryMission?.subId === unit.id) {
          if (this.tryNukeSubAction(unit, deliveryMission, storage)) break;
        }

        // Fisher Boat: deploy the net the moment it reaches a fish tile; with
        // an active route the engine's state machine owns its movement.
        if (unit.type === 'fisher_boat') {
          if (unit.fishingRoute) {
            // The boat is a stationary generator from here on: its route is
            // advanced by advanceFishing() at turn start and GoTo execution
            // ignores the sleep flag. Sleeping it once keeps it out of the
            // active queue — `skipUnit` here re-queued it every single turn
            // (537 consecutive skips for one boat in a profiled session).
            this.gameEngine.unitSleep(unit.id);
            break;
          }
          if (this.gameEngine.canDeployFishingNet?.(unit.id)) {
            const deployed = this.gameEngine.deployFishingNet(unit.id);
            if (deployed) {
              debugLog(`[AI-FISHER] ${civ.name} fisher ${unit.id} deploys net at (${unit.col},${unit.row})`);
              this.gameEngine.log('ai', `Fishing net — ${civ.name} deploys at (${unit.col},${unit.row})`, { civilizationId, action: 'fishing_net', unitId: unit.id, unitType: unit.type, targetCol: unit.col, targetRow: unit.row });
              break;
            }
          }
        }

        // ── Caravan Governor: sticky delivery missions, risk-aware routing,
        //    one scout caravan per civ, per-city caps, last-resort disband ──
        // Caravans get their STEP from the governor instead of the generic
        // target chooser. The old chooser re-scored every city every turn
        // (longer routes score higher), so walking toward a city changed the
        // ranking mid-walk and the caravan paced back and forth forever —
        // worst near enemies, whose tiles forced constant route re-finds.
        //
        // ── CaravanCoordinator: the civ-level layer above the governor ──────
        // Once per round per civ it decides how many caravans the civ needs
        // (one per free route slot), which cities should build them, and — the
        // part the per-unit governor cannot see — WHERE each caravan delivers,
        // de-duplicated so two caravans never race for the same route slot. Its
        // assignment is handed to the governor as a mission, so the sticky
        // routing still applies; the coordinator only ever changes the target.
        if (unit.type === 'caravan') {
          const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
          this.coordinateCaravans(civ.id, roundNumber);
          const assignment = this.caravanAssignments.get(unit.id);
          if (assignment && this.caravanSurplus.has(unit.id)) {
            this.gameEngine.log('ai', `Caravan disband — ${civ.name} caravan(${unit.id}) at (${unit.col},${unit.row}): surplus_over_cap`, {
              civilizationId: civ.id, action: 'disband', unitId: unit.id, unitType: 'caravan', reason: 'surplus_over_cap',
            });
            this.caravanGovernor.forget(unit.id);
            this.caravanAssignments.delete(unit.id);
            this.caravanSurplus.delete(unit.id);
            this.gameEngine.disbandUnit(unit.id);
            break;
          }
          if (assignment) {
            this.caravanGovernor.assignTarget(unit.id, assignment.targetCol, assignment.targetRow, roundNumber);
            // Memory: a caravan just committed to a (home -> dest) walk. Record the
            // attempt up front so failures/timeouts attribute to the right partner.
            const home = this.gameEngine.getCaravanHomeCity(unit);
            const destCity = this.gameEngine.getCityAt(assignment.targetCol, assignment.targetRow);
            if (home && destCity) {
              this.caravanGovernor.getMemory().recordAttempt(
                home.id, destCity.id, destCity.civilizationId,
              );
            }
          }
          // Advance the memory clock once per AI turn (always, not just when
          // an assignment exists).
          this.caravanGovernor.recordTurn(roundNumber);
          const plan = this.caravanGovernor.planUnit(unit, this.gameEngine, roundNumber);
          if (plan.kind === 'move') {
            const r = this.moveAsAI(unit, plan.step.col, plan.step.row);
            if (r && r.success) {
              this.caravanGovernor.reportProgress(unit.id);
              this.gameEngine.log('ai', `Caravan move — ${civ.name} caravan(${unit.id}) → (${plan.step.col},${plan.step.row}) towards (${plan.target.col},${plan.target.row})${plan.risky ? ' [risky route]' : ''}`, {
                civilizationId, action: 'move', unitId: unit.id, unitType: 'caravan',
                targetCol: plan.step.col, targetRow: plan.step.row, risky: plan.risky,
              });
            } else {
              // The step failed (something moved into it): let the governor's
              // patience retire the route instead of retrying it forever.
              this.caravanGovernor.reportMoveFailure(unit.id);
              this.gameEngine.roundManager?.clearUnitPath(unit.id);
              this.gameEngine.skipUnit(unit.id);
            }
            break;
          }
          if (plan.kind === 'wait') {
            this.gameEngine.skipUnit(unit.id);
            break;
          }
          if (plan.kind === 'disband') {
            this.gameEngine.log('ai', `Caravan disband — ${civ.name} caravan(${unit.id}) at (${unit.col},${unit.row}): ${plan.reason}`, {
              civilizationId, action: 'disband', unitId: unit.id, unitType: 'caravan', reason: plan.reason,
            });
            // Memory: terminal mission outcome — attribute the failure to the
            // partner the caravan was walking toward (if any).
            const m = this.caravanGovernor.getMission(unit.id);
            if (m?.targetCityId) {
              const home = this.gameEngine.getCaravanHomeCity(unit);
              const dest = this.gameEngine.cities.find((c) => c.id === m.targetCityId);
              if (home && dest) {
                const reason = (plan.reason === 'transit_deadline') ? 'transit_deadline'
                  : (plan.reason === 'surplus_over_cap') ? 'surplus_over_cap'
                  : (plan.reason === 'target_gone') ? 'target_gone'
                  : (plan.reason === 'target_ineligible') ? 'target_ineligible'
                  : (plan.reason === 'no_target') ? 'no_target'
                  : (plan.reason === 'no_route_patience') ? 'no_route_patience'
                  : 'unknown';
                this.recordCaravanFailure(home.id, dest.id, dest.civilizationId, reason, m.transitTurns);
              }
            }
            this.caravanGovernor.forget(unit.id);
            this.gameEngine.disbandUnit(unit.id);
            break;
          }
          // plan.kind === 'scout' — fall through: the generic civilian
          // exploration below gives the scout-caravan its destination (the
          // governor holds the single scout role for this civ).
        }

        const target = this.chooseAITarget(unit);
        if (!target) {
          // No valid target. A combat unit parked at/next to a friendly city is
          // defending it — entrench (fortify) for the +50% defense bonus
          // (Civ1: garrisons fortify instead of standing idle).
          if (UNIT_PROPS[unit.type]?.type !== 'air' && this.shouldFortifyForDefense(unit as Unit)) {
            debugLog(`[AI] No target — ${unit.type} fortifies to defend the city`);
            this.gameEngine.log('ai', `Fortify — ${civ.name} ${unit.type}(${unit.id}) defends city`, { civilizationId, action: 'fortify', unitId: unit.id, unitType: unit.type });
            this.gameEngine.unitFortify(unit.id);
            break;
          }
          debugLog(`[AI] No target found for unit ${unit.id}, skipping`);
          this.gameEngine.log('ai', `No target — ${civ.name} ${unit.type}(${unit.id}) skipped at (${unit.col},${unit.row})`, { civilizationId, action: 'no_target', unitId: unit.id, unitType: unit.type, reason: 'no_target' });
          this.gameEngine.skipUnit(unit.id);
          break;
        }

        // Highlight chosen target
        this.highlightAITarget(target.col, target.row);

        // Special handling for settlers: found city when at target location.
        // MUST run before the generic "already at target" skip below — that
        // block (identical condition) used to shadow this one, turning a
        // settler that reached its spot into a skipped, never-founding unit.
        //
        // A settler that walked here to IMPROVE a tile must not found on it.
        // That target is a field one of its own cities already works (or, for
        // margin irrigation, one it feeds), so founding there drops a city on
        // top of the empire's farmland — the exact overlap the settlement rule
        // forbids. It starts the improvement instead.
        //
        // The arrival check keys on the settler's SETTLEMENT target, not just
        // "standing on its target": a hold/flee order also returns a tile the
        // settler already occupies (or a shelter), and founding there would
        // drop a city on a hold position — next to the raider it hid from.
        //
        // A settler waiting for a colony ferry is NOT at a settlement site:
        // chooseAITarget returns its rendezvous (its own tile when already on
        // the coast), and treating that as "settle here" made it attempt to
        // found on the capital every turn, fail, skip, and retry — 86 times
        // for one unit in a profiled naval session, with 93 attempts and 2
        // founded cities across 200 rounds. The colony settler only founds
        // after the ferry has landed it and the mission has been cleared.
        // TRUE only when the settler is STANDING ON its works tile. Comparing
        // `_aiWorksTarget` to `target` looked equivalent — for a settler,
        // `chooseAITarget` returns `_aiWorksTarget` verbatim — but it tested
        // "do I have a works target?" rather than "have I arrived?". The
        // branch therefore fired on the very turn the target was assigned,
        // evaluated `chooseImprovementForSettler` at the settler's CURRENT
        // (mid-walk) position, found nothing there, cleared the target and
        // skipped the turn. The settler never walked to its field at all: that
        // is why settlers "sat idle" and the empire built 4–6 tile
        // improvements a game instead of dozens.
        const worksArrival = !!unit._aiWorksTarget
          && unit._aiWorksTarget.col === unit.col
          && unit._aiWorksTarget.row === unit.row
          // Already carrying an improvement → nothing to start here.
          && !this.gameEngine.getTileAt(unit.col, unit.row)?.improvement;
        if (unit.type === 'settler' && !worksArrival && !reservedForColony
            && unit._aiSettlement != null
            && unit.col === unit._aiSettlement.col && unit.row === unit._aiSettlement.row
            && unit.col === target.col && unit.row === target.row) {
          debugLog(`[AI-SETTLER] Settler ${unit.id} has reached settlement location (${target.col}, ${target.row}), founding city`);
          this.gameEngine.log('ai', `Settler settles — ${civ.name} founds city at (${target.col},${target.row})`, { civilizationId, action: 'settle', unitId: unit.id, unitType: unit.type, targetCol: target.col, targetRow: target.row });
          const result = this.gameEngine.foundCityWithSettler(unit.id);
          if (result) {
            debugLog(`[AI-SETTLER] City founded successfully`);
            break; // Settler consumed, end this unit's processing
          } else {
            debugLog(`[AI-SETTLER] Failed to found city, skipping settler`);
            this.gameEngine.skipUnit(unit.id);
            break;
          }
        }
        if (worksArrival) {
          const improvement = this.chooseImprovementForSettler(unit, true);
          if (improvement && this.gameEngine.buildImprovement(unit.id, improvement)) {
            debugLog(`[AI-INFRA] ${civ.name} settler ${unit.id} builds ${improvement} at (${unit.col},${unit.row})`);
            this.gameEngine.log('ai', `Settler improves — ${civ.name} builds ${improvement} at (${unit.col},${unit.row})`, {
              civilizationId, action: 'improve', unitId: unit.id, unitType: 'settler', improvement,
            });
            break; // the settler worked its turn
          }
          this.gameEngine.log('ai', `Settler cannot work tile — ${civ.name} settler ${unit.id} at (${unit.col},${unit.row})`, {
            civilizationId, action: 'works_fail', unitId: unit.id, unitType: 'settler',
            reason: improvement ? 'build_failed' : ('no_improvement|wt=' + (unit.workTarget ?? '-') + '|imp=' + ((tile) => tile?.improvement ?? '-')(this.gameEngine.getTileAt(unit.col, unit.row))),
          });
          unit._aiWorksTarget = null;
          this.gameEngine.skipUnit(unit.id);
          break;
        }

        // Target is the unit's own tile — it's already where it wants to be
        // (e.g. a scout garrisoning a threatened city via findScoutDefenseTarget).
        // Trying to "move" there makes the AI loop pathfind-to-self forever and
        // trip the stuck detector. A combat unit garrisoned at its city
        // fortifies for the +50% defense (Civ1: garrisons entrench).
        // HOWEVER: if an enemy is adjacent, always attack first — a unit
        // should never skip its turn while a hostile stands next to it.
        if (target.col === unit.col && target.row === unit.row) {
          // Always check for adjacent enemies before skipping — two adjacent
          // enemy scouts must be able to fight rather than freeze forever.
          const adjacentEnemy = AIUtility.findNearbyEnemy(
            unit.col, unit.row, unit.civilizationId,
            (c, r) => this.gameEngine.squareGrid!.getNeighbors(c, r),
            (c, r) => this.gameEngine.getUnitAt(c, r),
            (civId) => this.isTeammate(unit.civilizationId, civId),
          );
          if (adjacentEnemy
            && adjacentEnemy.civilizationId !== unit.civilizationId
            && !this.isPeacefulNomad(unit.civilizationId, adjacentEnemy.civilizationId)) {
            // Look up the full Unit object (findNearbyEnemy returns a lightweight UnitData)
            const fullEnemy = this.gameEngine.units.find(
              (u: Unit) => u.id === adjacentEnemy.id && u.civilizationId === adjacentEnemy.civilizationId,
            );
            if (!fullEnemy) break;
            const tt = this.gameEngine.getTileAt(fullEnemy.col, fullEnemy.row);
            const attackCost = Math.max(1, TERRAIN_PROPS[tt?.type ?? '']?.movement ?? 1);
            if (this.gameEngine.canUnitAffordMove(unit, attackCost)) {
              const adjacentOdds = this.evaluateAttackOdds(unit, fullEnemy);
              if (!adjacentOdds.allow) {
                this.holdInsteadOfAttacking(unit, civ, fullEnemy, adjacentOdds);
                break;
              }
              debugLog(`[AI] Unit ${unit.id} attacks adjacent enemy ${fullEnemy.type} at (${fullEnemy.col},${fullEnemy.row})`);
              this.gameEngine.log('ai', `Attack — ${civ.name} ${unit.type}(${unit.id}) attacks adjacent ${fullEnemy.type} at (${fullEnemy.col},${fullEnemy.row})`, { civilizationId, action: 'attack', unitId: unit.id, unitType: unit.type, targetType: fullEnemy.type, targetCol: fullEnemy.col, targetRow: fullEnemy.row });
              this.gameEngine.combatUnit(unit, fullEnemy);
              this.noteFishingRaidKill(unit, fullEnemy);
              if (!this.gameEngine.units.includes(unit)) break; // unit defeated
              break; // combatUnit zeroes moves
            } else {
              debugLog(`[AI] Unit ${unit.id} adjacent enemy but not enough moves, skipping`);
              this.gameEngine.skipUnit(unit.id);
              break;
            }
          }

          if (UNIT_PROPS[unit.type]?.type !== 'air' && this.shouldFortifyForDefense(unit as Unit)) {
            debugLog(`[AI] Unit ${unit.id} fortifies to defend the city`);
            this.gameEngine.log('ai', `Fortify — ${civ.name} ${unit.type}(${unit.id}) defends city`, { civilizationId, action: 'fortify', unitId: unit.id, unitType: unit.type });
            this.gameEngine.unitFortify(unit.id);
            break;
          }
          debugLog(`[AI] Unit ${unit.id} already at target (${target.col},${target.row}), skipping`);
          this.gameEngine.log('ai', `Already at target — ${civ.name} ${unit.type}(${unit.id}) holds (${target.col},${target.row})`, { civilizationId, action: 'hold', unitId: unit.id, unitType: unit.type, reason: 'already_at_target', targetCol: target.col, targetRow: target.row });
          this.gameEngine.skipUnit(unit.id);
          break;
        }

        // If target is adjacent, try to move or attack
        const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, target.col, target.row);
        debugLog(`[AI] Target distance: ${dist} for unit ${unit.id} to (${target.col},${target.row})`);
        if (dist === 1) {
          const targetUnit = this.gameEngine.getUnitAt(target.col, target.row);
          if (targetUnit
            && targetUnit.civilizationId !== unit.civilizationId
            && !this.isTeammate(unit.civilizationId, targetUnit.civilizationId)) {
            // A neutral nomad camp stands on our path: go round it, never
            // through it — entering the tile would resolve as combat and
            // start a war nobody planned. The tile is blacklisted so this
            // unit stops re-targeting the same blocker every turn.
            if (this.isPeacefulNomad(unit.civilizationId, targetUnit.civilizationId)) {
              this.blacklistScoutTarget(unit, target.col, target.row);
              this.gameEngine.skipUnit(unit.id);
              break;
            }
            // Pre-attack calculation: odds floor, focus-fire support and the
            // siege field rule (AttackOdds). A unit that must not start this
            // fight digs in instead of charging.
            const odds = this.evaluateAttackOdds(unit, targetUnit);
            if (!odds.allow) {
              this.holdInsteadOfAttacking(unit, civ, targetUnit, odds);
              break;
            }
            // Attack
            debugLog(`[AI] Unit ${unit.id} attacking unit at (${target.col},${target.row})`);
            this.gameEngine.log('ai', `Attack — ${civ.name} ${unit.type}(${unit.id}) attacks enemy ${targetUnit.type} at (${target.col},${target.row})`, { civilizationId, action: 'attack', unitId: unit.id, unitType: unit.type, targetType: targetUnit.type, targetCol: target.col, targetRow: target.row });
            // Check move cost before attempting attack
            const tt = this.gameEngine.getTileAt(target.col, target.row);
            const attackCost = Math.max(1, TERRAIN_PROPS[tt?.type ?? '']?.movement ?? 1);
            // Civ1 Minimum-1-Move: a fresh unit may always make its first move,
            // even into heavy terrain (cost > remaining points).
            if (this.gameEngine.canUnitAffordMove(unit, attackCost)) {
              this.gameEngine.combatUnit(unit, targetUnit);
              this.noteFishingRaidKill(unit, targetUnit);
            } else {
             debugLog(`[AI] Not enough moves for attack (${unit.movesRemaining} < ${attackCost}), skipping`);
              this.gameEngine.log('ai', `Attack blocked — ${civ.name} ${unit.type}(${unit.id})`, { civilizationId, action: 'skip', unitId: unit.id, unitType: unit.type, reason: 'insufficient_moves' });
             this.gameEngine.skipUnit(unit.id);
              break;
            }
          } else {
            // Move into the tile. Combat units spread off allied stacks on
            // open ground first (splash discipline): piling onto own troops
            // where the enemy splashes back is a free multi-kill. Cities and
            // fortresses stack freely (immunity), as do civilians.
            const spread = this.deStackStep(unit, target, target);
            const dest = spread ?? target;
            if (spread) {
              debugLog(`[AI] De-stacking: ${unit.id} steps to (${dest.col},${dest.row}) instead of piling onto (${target.col},${target.row})`);
            }
            const tt = this.gameEngine.getTileAt(dest.col, dest.row);
            const moveCost = Math.max(1, TERRAIN_PROPS[tt?.type ?? '']?.movement ?? 1);
            if (this.gameEngine.canUnitAffordMove(unit, moveCost)) {
              const r = this.moveAsAI(unit, dest.col, dest.row);
              if (!r || !r.success) {
                // A scout that cannot enter this tile should stop re-targeting
                // it forever (stuck-target guard).
                this.blacklistScoutTarget(unit, target.col, target.row);
                debugLog(`[AI] Move failed, skipping unit`);
                this.gameEngine.log('ai', `Move failed — ${civ.name} ${unit.type}(${unit.id}) to (${target.col},${target.row})`, { civilizationId, action: 'move_failed', unitId: unit.id, unitType: unit.type, reason: 'move_failed', targetCol: target.col, targetRow: target.row });
                // Settler fallback: block unreachable target and re-evaluate.
                if (unit.type === 'settler') {
                  if (this.settlerReevaluateSettlement(unit, civ.name, civilizationId, target, aiState)) break;
                }
                this.gameEngine.skipUnit(unit.id);
                break;
              }
              this.gameEngine.log('ai', `Move — ${civ.name} ${unit.type}(${unit.id}) → (${dest.col},${dest.row})`, { civilizationId, action: 'move', unitId: unit.id, unitType: unit.type, targetCol: target.col, targetRow: target.row });
            } else {
             debugLog(`[AI] Not enough moves for move (${unit.movesRemaining} < ${moveCost}), skipping`);
              this.gameEngine.log('ai', `Move blocked — ${civ.name} ${unit.type}(${unit.id})`, { civilizationId, action: 'skip', unitId: unit.id, unitType: unit.type, reason: 'insufficient_moves' });
              // Blacklist adjacent tile so scout doesn't retry it next turn
              this.blacklistScoutTarget(unit, target.col, target.row);
             this.gameEngine.skipUnit(unit.id);
              break;
            }
          }
        } else {
          // Pathfind towards target and take next step
          debugLog(`[AI] Pathfinding to non-adjacent target (${target.col},${target.row})`);
          const obstacles = unit.type === 'settler'
            ? this.getSettlerPathObstacles(unit.id, target)
            // Route around tiles that were previously blocked (an enemy/allied
            // unit or impassable spot that made moveUnit fail), so findPath does
            // not keep routing through the same blocker every turn.
            : (unit._blockedScoutTargets instanceof Set
                ? new Set<string>(unit._blockedScoutTargets)
                : new Set<string>());
          const path = this.pathForUnit(unit, target, obstacles);
          if (path.length > 1) {
            let next = path[1];
            debugLog(`[AI] Path found, next step to (${next.col},${next.row}), path length: ${path.length}`);
            const tt = this.gameEngine.getTileAt(next.col, next.row);
            const moveCost = Math.max(1, TERRAIN_PROPS[tt?.type ?? '']?.movement ?? 1);
            if (!this.gameEngine.canUnitAffordMove(unit, moveCost)) {
              // A* routed the first step through a tile this unit cannot afford
              // (Civ1: a unit must pay the full movement cost of the tile it
              // enters). Fall back to the best affordable neighbor instead of
              // getting permanently stuck on the first step.
              const affordable = this.findAffordableStep(unit, target);
              if (!affordable) {
               debugLog(`[AI] No affordable step for unit ${unit.id}, skipping`);
                this.gameEngine.log('ai', `No affordable step — ${civ.name} ${unit.type}(${unit.id})`, { civilizationId, action: 'skip', unitId: unit.id, unitType: unit.type, reason: 'no_affordable_step' });
                // Blacklist the target so the scout picks a different
                // destination next turn instead of retrying the same
                // unreachable one (which was the cause of the
                // "insufficient_moves" loop in late-game AI-vs-AI).
                this.blacklistScoutTarget(unit, target.col, target.row);
                // Settler fallback: block unreachable target and re-evaluate.
                if (unit.type === 'settler') {
                  if (this.settlerReevaluateSettlement(unit, civ.name, civilizationId, target, aiState)) break;
                }
               this.gameEngine.skipUnit(unit.id);
                break;
              }
              // Deviating from the A* path — the stored GoTo is no longer valid.
              this.gameEngine.roundManager?.clearUnitPath(unit.id);
              next = affordable;
            }
            // Splash discipline on the march, same as the adjacent branch:
            // never pile onto allied stacks on open ground. Deviating drops
            // the stored GoTo like any other off-path step.
            const spreadStep = this.deStackStep(unit, next, target);
            if (spreadStep) {
              this.gameEngine.roundManager?.clearUnitPath(unit.id);
              debugLog(`[AI] De-stacking march: ${unit.id} steps to (${spreadStep.col},${spreadStep.row}) instead of piling onto (${next.col},${next.row})`);
              next = spreadStep;
            }
            const r = this.moveAsAI(unit, next.col, next.row);
            if (!r || !r.success) {
              // A scout blocked on this step should not repeat it next turn.
              this.blacklistScoutTarget(unit, next.col, next.row);
              // Clear any stale GoTo path so processAutomatedMovements
              // doesn't try to walk the unit backward next turn.
              this.gameEngine.roundManager?.clearUnitPath(unit.id);

              // A blocked path step must not freeze the unit (e.g. two units
              // facing off, or a step pinned by an allied unit / impassable
              // tile). Step onto the best affordable adjacent tile toward the
              // target so it keeps moving and can route around the blocker.
              const fallbackStep = this.findAffordableStep(unit, target);
              if (fallbackStep) {
                const fb = this.moveAsAI(unit, fallbackStep.col, fallbackStep.row);
                if (fb && fb.success) {
                  debugLog(`[AI] Path step blocked — fallback move to (${fallbackStep.col},${fallbackStep.row})`);
                  this.gameEngine.log('ai', `Fallback move — ${civ.name} ${unit.type}(${unit.id}) → (${fallbackStep.col},${fallbackStep.row})`, { civilizationId, action: 'move', unitId: unit.id, unitType: unit.type, targetCol: fallbackStep.col, targetRow: fallbackStep.row, reason: 'path_step_fallback' });
                  break; // made progress; re-evaluate fresh next turn
                }
              }

             debugLog(`[AI] Path step failed, skipping unit`);
              this.gameEngine.log('ai', `Path step failed — ${civ.name} ${unit.type}(${unit.id})`, { civilizationId, action: 'move_failed', unitId: unit.id, unitType: unit.type, reason: 'path_move_failed' });
              // Settler fallback: block unreachable target and re-evaluate.
              if (unit.type === 'settler') {
                if (this.settlerReevaluateSettlement(unit, civ.name, civilizationId, target, aiState)) break;
              }
             this.gameEngine.skipUnit(unit.id);
              break;
            }
            // Store the remaining GoTo path (skip start pos + just-taken step)
            // and remember the destination, so processAutomatedMovements
            // continues forward next turn instead of walking the unit back to
            // its old position. If the AI picks a NEW target next turn,
            // syncAIPath drops this stale route before registering the new one.
            this.syncAIPath(unit, target, path);
            this.gameEngine.log('ai', `Move — ${civ.name} ${unit.type}(${unit.id}) → (${next.col},${next.row}) toward (${target.col},${target.row})`, { civilizationId, action: 'move', unitId: unit.id, unitType: unit.type, targetCol: target.col, targetRow: target.row });
          } else {
            // Unreachable target — a scout should drop it and pick another.
            this.blacklistScoutTarget(unit, target.col, target.row);
            // A target with no path must not freeze the unit — step onto the
            // best affordable adjacent tile toward it so it keeps moving.
            const fallbackStep = this.findAffordableStep(unit, target);
            if (fallbackStep) {
              const fb = this.moveAsAI(unit, fallbackStep.col, fallbackStep.row);
              if (fb && fb.success) {
                debugLog(`[AI] No path — fallback move to (${fallbackStep.col},${fallbackStep.row})`);
                this.gameEngine.log('ai', `Fallback move — ${civ.name} ${unit.type}(${unit.id}) → (${fallbackStep.col},${fallbackStep.row})`, { civilizationId, action: 'move', unitId: unit.id, unitType: unit.type, targetCol: fallbackStep.col, targetRow: fallbackStep.row, reason: 'no_path_fallback' });
                break;
              }
            }
           debugLog(`[AI] No path found to target, skipping unit`);
            this.gameEngine.log('ai', `No path — ${civ.name} ${unit.type}(${unit.id})`, { civilizationId, action: 'skip', unitId: unit.id, unitType: unit.type, reason: 'no_path' });
            // Settler fallback: block unreachable target and re-evaluate.
            if (unit.type === 'settler') {
              if (this.settlerReevaluateSettlement(unit, civ.name, civilizationId, target, aiState)) break;
            }
           this.gameEngine.skipUnit(unit.id);
            break;
          }
        }

        // Wait a little so moves are visible. At full speed a self-playing
        // scenario waits not at all; stepping the speed down adds one uniform
        // increment per move, which is what makes a duel watchable instead of
        // an instant blur.
        const moveDelay = this.gameEngine.getAIMoveDelay?.() ?? 0;
        if (moveDelay > 0) {
          await this.gameEngine.sleep(moveDelay);
          if (loadChanged()) {
            debugLog(`[AI] runAITurn: A save was loaded during a move animation — stopping stale AI for civ ${civilizationId}`);
            return;
          }
        }
      }
      debugLog(`[AI] Finished processing unit ${unit.id}, final moves remaining: ${unit.movesRemaining}`);
    }

    debugLog(`[AI] Finished all units for civilization ${civilizationId}`);
    // Emit event to clear highlights (UI decides how to handle)
    if (this.gameEngine.onStateChange) {
      this.gameEngine.onStateChange('AI_CLEAR_HIGHLIGHTS', { civilizationId });
    }

    if (loadChanged()) {
      debugLog(`[AI] runAITurn: A save was loaded before auto-production — stopping stale AI for civ ${civilizationId}`);
      return;
    }

    // Process auto-production for AI cities
    debugLog(`[AI] Processing auto-production for civilization ${civilizationId}`);
    this.gameEngine.autoProduction.processAutoProductionForCivilization(civilizationId);

    // Signal AI finished (for UI updates)
    debugLog(`[AI] AI turn completed for civilization ${civilizationId}`);
    if (this.gameEngine.onStateChange) {
      this.gameEngine.onStateChange('AI_FINISHED', { civilizationId });
    }

    // Auto scenarios skip every pacing sleep, which left the whole turn chain
    // running as promise microtasks: the phase/turn handoff resolves
    // immediately, so timers, canvas rendering and the game-log fetch starved
    // and the browser locked up at 100% CPU (tens of thousands of rounds, no
    // repaint, CDP unresponsive). Yield one macrotask per AI turn so the event
    // loop — and with it the UI — keeps running. The timeout is real but
    // tiny; the browser clamps it to a few ms, which still plays hundreds of
    // turns per second in spectator mode.
    if (isAutoScenario(this.gameEngine.gameSettings?.mapType)) {
      await this.gameEngine.sleep(0);
    }

    // RoundManager now responsible for evaluating end-of-turn and timeouts
  }

  /**
   * The AI's building phase: score every building, then sell what has stopped
   * earning its keep — including, if the treasury is short, buildings sold to
   * raise money for a specific plan (public works, an army, a bribe).
   *
   * Two different pressures produce a sale here:
   *
   *  1. **Passive.** The cost/usage equation says a building does nothing for
   *     this city (an SDI Defense with no rival atomic capability; a Factory,
   *     whose declared `production` the engine never reads) or costs more than
   *     it earns at the civ's current tax rate. It is dead weight.
   *
   *  2. **Forced.** The civ has a plan it wants to pay for — settlers for a
   *     city's roads and irrigation, units for an army, gold to bribe an enemy
   *     unit — and cannot afford it. `AICoordinator.planBuildingFunding` turns
   *     that shortfall into a list of buildings to liquidate, cheapest loss
   *     first. The hard rule is that only a building that is not paying its own
   *     way may be sold: raising money by giving up income is a loss on both
   *     sides of the trade.
   *
   * The analyzer owns the scoring and the one-sale-per-city-per-turn rule; this
   * gathers the situation, executes the plan and reports it.
   */
  private runBuildingAnalysis(civ: Civilization, armyGroups: ArmyGroup[] = []): void {
    if (civ.isHuman) return;
    const engine = this.gameEngine;
    const cities = engine.cities ?? [];
    const units = engine.units ?? [];
    const map = engine.map;
    if (!map) return;
    if (cities.every(c => c.civilizationId !== civ.id)) return;

    const ownCities = cities.filter(c => c.civilizationId === civ.id);
    if (ownCities.length === 0) return;

    const reports = new Map<string, ReturnType<typeof analyzeCityBuildings>>();
    for (const city of ownCities) {
      reports.set(
        city.id,
        analyzeCityBuildings(city, civ, units, cities, map, armyGroups, engine.civilizations ?? []),
      );
    }

    const soldThisTurn = new Set<string>();
    const executeSale = (cityId: string, buildingType: string, why: string, detail: Record<string, unknown>) => {
      const city = ownCities.find(c => c.id === cityId);
      if (!city) return false;
      if (soldThisTurn.has(cityId)) return false;
      const refund = Math.floor((BUILDING_PROPERTIES[buildingType]?.cost ?? 0) / 2);
      // `force` is required: sellBuilding refuses any civ that is not human, and
      // the AI never is. Without it every sale fails with "Not a human player"
      // and the audit silently does nothing.
      const result = engine.sellBuilding(cityId, buildingType, { force: true });
      if (!result.success) return false;

      soldThisTurn.add(cityId);
      // Keep the sale on record so production does not immediately rebuild it —
      // otherwise the audit becomes build → sell → build every turn.
      rememberBuildingSale(engine, civ.id, buildingType);
      debugLog(`[AI] Sold ${buildingType} in ${city.name} — ${why}`);
      engine.log('ai', `Building sold — ${civ.name} sells ${buildingType} in ${city.name}`, {
        civilizationId: civ.id,
        action: 'building_sold',
        cityId,
        buildingType,
        reason: why,
        refund,
        ...detail,
      });
      return true;
    };

    // ── 1. Passive audit: buildings that are simply not earning their upkeep ──
    // When maintenance costs are draining the treasury, sell ALL unprofitable
    // buildings, not just the worst one per city.
    const totalUpkeep = ownCities.reduce((sum, c) => {
      let upkeep = 0;
      for (const b of c.buildings ?? []) {
        const id = typeof b === 'string'
          ? b
          : (b as { id?: string; type?: string })?.id ?? (b as { type?: string })?.type ?? '';
        upkeep += BUILDING_PROPERTIES[id]?.maintenance ?? 0;
      }
      return sum + upkeep;
    }, 0);
    const maintenanceCrisis = totalUpkeep > 0
      && (civ.resources?.gold ?? 0) < totalUpkeep * 3;

    for (const city of ownCities) {
      const report = reports.get(city.id);
      const sellCandidates = maintenanceCrisis
        ? (report?.sellCandidates ?? [])
        : (report?.sellCandidates ? [report.sellCandidates[0]] : []);
      for (const worst of sellCandidates) {
        if (!worst) continue;
        const economics = report?.economics.find(e => e.buildingType === worst.buildingType);
        executeSale(city.id, worst.buildingType, worst.reasons.join(' ') || 'unprofitable', {
          score: worst.score,
          verdict: economics?.verdict,
          netPerTurn: economics?.netPerTurn,
          mode: maintenanceCrisis ? 'maintenance_crisis' : 'passive',
        });
      }
    }

    // ── 2. Forced liquidation to fund a plan ────────────────────────────────
    const funding = this.planFundingForCiv(civ, ownCities, reports, armyGroups, soldThisTurn);
    if (funding) {
      debugLog(
        `[AI] Funding plan for civ ${civ.id}: need ${Math.round(funding.totalNeeded)} gold, `
        + `have ${Math.round(funding.available)}, short ${Math.round(funding.shortfall)} — `
        + funding.reasons.join('; '),
      );
      for (const sale of funding.sales) {
        executeSale(sale.cityId, sale.buildingType, `funding: ${sale.reason}`, {
          netPerTurn: sale.netPerTurn,
          verdict: sale.verdict,
          mode: 'forced',
        });
      }
    }
  }

  /**
   * Cities this civ's army is currently relying on, and so must not be
   * stripped to pay a bill: any city actually under threat, and any city an
   * army group is staging from.
   */
  private citiesHoldingTheArmy(
    civilizationId: number,
    armyGroups: ArmyGroup[],
    atWar: boolean,
  ): Set<string> {
    const staging: string[] = [];
    const garrisons: string[] = [];
    const grid = this.gameEngine.squareGrid;
    if (!grid) return new Set<string>();

    // A group's rally point IS its staging base: the city it marches from is
    // the one holding the army.
    for (const group of armyGroups) {
      const rally = group.rallyPoint;
      for (const city of this.gameEngine.cities ?? []) {
        if (city.civilizationId !== civilizationId) continue;
        if (grid.squareDistance(city.col, city.row, rally.col, rally.row) <= ARMY_BASE_RADIUS) {
          staging.push(city.id);
        }
      }
    }

    // Troops in or beside a city mean that city is being held, so its defences
    // are the army's defences.
    if (atWar) {
      for (const unit of this.gameEngine.units ?? []) {
        if (unit.civilizationId !== civilizationId || unit.isDefeated) continue;
        for (const city of this.gameEngine.cities ?? []) {
          if (city.civilizationId !== civilizationId) continue;
          if (grid.squareDistance(unit.col, unit.row, city.col, city.row) <= ARMY_BASE_RADIUS) {
            garrisons.push(city.id);
          }
        }
      }
    }

    const storage = this.gameEngine.getPlayerStorage?.(civilizationId);
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const underThreat: string[] = storage
      ? this.identifyThreatenedCities(civilizationId, storage, roundNumber).map(c => c.city.id)
      : [];

    // Roles straight from the formations: a city an army group stages from
    // is a forward base even when its rally sits just outside the radius
    // above, and a city under assault keeps its defences whatever the
    // calendar says. This is the bridge `summarizeCityMilitarySituation`
    // was built for — without it the auditor never sees the roles.
    if (grid) {
      const distFn = (c1: number, r1: number, c2: number, r2: number) =>
        grid.squareDistance(c1, r1, c2, r2) ?? Infinity;
      const allUnits = this.gameEngine.units ?? [];
      for (const city of this.gameEngine.cities ?? []) {
        if (city.civilizationId !== civilizationId) continue;
        const situation = AICoordinator.summarizeCityMilitarySituation({
          city: { id: city.id, col: city.col, row: city.row },
          groups: armyGroups,
          units: allUnits,
          civilizationId,
          distanceFn: distFn,
        });
        if (situation.role === 'assault_staging' && !staging.includes(city.id)) {
          staging.push(city.id);
        } else if (situation.role === 'incoming_assault' && !underThreat.includes(city.id)) {
          underThreat.push(city.id);
        }
      }
    }

    return AICoordinator.armyDependentCities({
      cityIds: [],
      stagingCityIds: staging,
      garrisonCityIds: garrisons,
      underThreatCityIds: underThreat,
    });
  }

  /**
   * Work out what this civ wants to spend money on and, when it cannot afford
   * it, what it should sell. Returns null when there is nothing to fund, so the
   * caller can stay quiet in the common case.
   *
   * Public works are priced through settlers: improvements cost worker-turns,
   * and only a settler can spend them, so the gold a city needs is the settler
   * that will do the digging.
   */
  private planFundingForCiv(
    civ: Civilization,
    ownCities: City[],
    reports: Map<string, ReturnType<typeof analyzeCityBuildings>>,
    armyGroups: ArmyGroup[],
    alreadySold: Set<string>,
  ): BuildingFundingPlan | null {
    const demands: FundingDemand[] = [];

    // ── Infrastructure: settlers to work a city's tiles ─────────────────────
    // Reported for the log, never as a gold demand. Public works cost
    // worker-turns and the settler that spends them costs shields, so there is
    // no gold here to raise: the old `plan.goldNeeded` (settlers × 40) priced
    // shields as gold and made the AI liquidate income-producing buildings to
    // "fund" a unit it was about to build for free out of city production.
    const techs = new Set<string>(civ.technologies ?? []);
    const atWar = this.gameEngine.isCivAtWar?.(civ.id) === true;
    for (const city of ownCities) {
      const plan = this.planInfrastructureForCity(city, civ, techs, atWar);
      if (!plan?.wantsInfrastructure) continue;
      debugLog(`[AI] Public works in ${city.name}: ${plan.deficit} tiles to improve, ${plan.workerTurnsNeeded} worker-turns, needs ${plan.settlersNeeded} settlers (${plan.reasons.join('; ')})`);
    }

    // ── Army: what it costs to keep the army it already wants ─────────────
    // AIEconomicManager owns the sustainable-army policy; ask it rather than
    // re-deriving the number here.
    //
    // The demand used to be `shortfallUnits × (UNIT_MAINTENANCE × 4)` — four
    // gold per unit, a one-off number derived from a per-turn rate, and priced
    // at the flat 1-gold default rather than at what the unit it will actually
    // build costs to KEEP (a tank is 4, a battleship 6). A funding demand that
    // is neither the price of buying the unit nor the price of maintaining it
    // cannot be compared against a treasury, so the army is now priced the way
    // the engine will charge it: the
    // maintenance of the unit this civ fields, for the turns the reserve
    // covers. The real brake on over-building stays `sustainableUnits` — this
    // figure only sizes the sale.
    const sustainable = this.gameEngine.aiEconomicManager?.sustainableUnits?.(civ) ?? 0;
    const ownMilitary = (this.gameEngine.units ?? [])
      .filter(u => u.civilizationId === civ.id && this.isCombatUnit(u)).length;
    const shortfallUnits = Math.max(0, sustainable - ownMilitary);
    if (shortfallUnits > 0) {
      // Priced the way the engine will bill it: the maintenance of the unit this
      // civ fields (the cheapest credible answer, since we do not know which
      // unit the queue will pick).
      const unitUpkeepEach = this.gameEngine.economicManager?.unitMaintenanceOf?.(civ)
        ?? Math.max(UNIT_MAINTENANCE, 1);
      demands.push({
        kind: 'army',
        label: `${shortfallUnits} more combat unit(s) up to its sustainable army`,
        goldNeeded: shortfallUnits * unitUpkeepEach,
        urgency: atWar ? 0.9 : 0.4,
      });
    }

    // What the empire spends EVERY TURN — buildings AND units, from the engine
    // that actually charges it — and what it has to spend after keeping the
    // disband reserve out of reach. Both are needed before the demand list can
    // be closed, because they decide whether the civ is living hand to mouth.
    //
    // This used to sum building upkeep only, so the "is my upkeep draining the
    // treasury?" test below could not see the largest line in it: unit upkeep
    // runs 1.70 g/turn against 0.45 g/turn of buildings in a played game. A civ
    // bleeding to death through its army therefore tripped no crisis, sold
    // nothing, and let `EconomicManager.processTurn` disband the difference.
    const spendableGold = Math.max(0, (civ.resources?.gold ?? 0) - ABSOLUTE_MIN_GOLD);
    const upkeepPerTurn = typeof this.gameEngine.economicManager?.totalUpkeep === 'function'
      ? this.gameEngine.economicManager.totalUpkeep(civ.id)
      : ownCities.reduce((sum, c) => {
        let upkeep = 0;
        for (const b of c.buildings ?? []) {
          const id = typeof b === 'string'
            ? b
            : (b as { id?: string; type?: string })?.id ?? (b as { type?: string })?.type ?? '';
          upkeep += BUILDING_PROPERTIES[id]?.maintenance ?? 0;
        }
        return sum + upkeep;
      }, 0);
    const starvedTreasury = spendableGold < LIQUIDATION_BUDGET_GOLD
      && ownCities.length > LIQUIDATION_CITY_THRESHOLD;
    const maintenanceHeavy = upkeepPerTurn > 0 && spendableGold < upkeepPerTurn * 4;

    // ── Reserve: rebuild a treasury the upkeep bill can be paid from ────────
    // Without a purchase to fund, the demands above are empty and this civ
    // liquidates nothing however close to empty it is — yet a handful of cities
    // with a few dozen gold is an empire that cannot pay its own building upkeep
    // for the month. The shortfall here is the size of the bill it is trying to
    // get ahead of, which is exactly what the sales below are sized against.
    if (starvedTreasury && upkeepPerTurn > 0) {
      demands.push({
        kind: 'reserve',
        label: `a reserve to cover ${upkeepPerTurn} gold/turn of building upkeep`,
        goldNeeded: LIQUIDATION_RESERVE_TURNS * upkeepPerTurn,
        urgency: 0.5,
      });
    }

    // ── Maintenance crisis: upkeep is draining the treasury ────────────────
    // When building maintenance exceeds what the treasury can sustain, the AI
    // must shed buildings aggressively — not just the unprofitable ones, but
    // any building whose upkeep is bleeding the civ dry. This fires when the
    // upkeep bill alone would consume the entire spendable treasury within a
    // few turns, regardless of city count.
    if (maintenanceHeavy) {
      demands.push({
        kind: 'maintenance_crisis',
        label: `maintenance costs ${upkeepPerTurn} gold/turn exceed sustainable budget`,
        goldNeeded: upkeepPerTurn * LIQUIDATION_RESERVE_TURNS,
        urgency: 0.85,
      });
    }

    if (demands.length === 0) return null;

    // ── Candidates: buildings that are not paying for themselves ────────────
    const economicCandidates: BuildingFundingCandidate[] = [];
    for (const city of ownCities) {
      if (alreadySold.has(city.id)) continue;
      const report = reports.get(city.id);
      const economics = report?.economics ?? [];
      for (const e of economics) {
        if (!isSellableForBudget(e)) continue;
        economicCandidates.push({
          cityId: city.id,
          cityName: city.name,
          buildingType: e.buildingType,
          refund: Math.floor((BUILDING_PROPERTIES[e.buildingType]?.cost ?? 0) / 2),
          economics: e,
        });
      }
    }
    // …minus the ones the army cannot afford to lose. A liquidation that strips
    // a besieged city of its walls, or a staging base of its barracks, is how a
    // treasury shortage turns into a lost war: the refund is trivial, the
    // captured city is not.
    const candidates = AICoordinator.filterArmySafeCandidates({
      candidates: economicCandidates,
      protectedCityIds: this.citiesHoldingTheArmy(civ.id, armyGroups, atWar),
      atWar,
    });

    // How hard to liquidate. A civ at war, in deficit, or already broke is
    // raising money to settle a specific bill, and there is a whole tier of
    // buildings it has been ignoring: the ones that merely break even. Selling
    // one of those costs no income at all and still refunds half its cost, so it
    // is the cheapest gold in the game — strictly better than tearing down
    // something that is actually earning.
    //
    // `starvedTreasury` (computed above) joins them: a thin treasury over a
    // real-sized empire is the same signal even when the civ is not at war and
    // not formally in the red. `isUnderEconomicPressure` scales its reserve with
    // upkeep, so a civ whose buildings are cheap to run never trips it no matter
    // how little it holds; and a civ sitting on 40 gold is not "broke", yet
    // cannot fund a settler, a unit or a single purchase before next month's tax.
    const broke = (civ.resources?.gold ?? 0) <= 0;
    const underPressure = this.gameEngine.aiEconomicManager?.isUnderEconomicPressure?.(civ) === true;
    const aggression: BudgetAggression = (atWar || underPressure || broke || starvedTreasury || maintenanceHeavy)
      ? 'aggressive'
      : 'normal';

    return AICoordinator.planBuildingFunding({
      demands,
      // Keep the absolute reserve out of reach: a civ that funds its plans down
      // to zero is a civ that gets its units disbanded next turn.
      budget: spendableGold,
      candidates,
      aggression,
      upkeepPerTurn,
      reserveTurns: starvedTreasury ? LIQUIDATION_RESERVE_TURNS : 1,
    });
  }

  /**
   * How much public work this city still wants, or null when it needs none.
   * Threat is measured from the same army-group picture the building audit
   * uses: a settler walking into a raider is not a build programme.
   */
  private planInfrastructureForCity(
    city: City,
    civ: Civilization,
    techs: ReadonlySet<string>,
    atWar: boolean,
  ): InfrastructureDemand | null {
    const engine = this.gameEngine;
    const grid = engine.squareGrid;
    const map = engine.map;
    if (!grid || !map) return null;

    const storage = engine.getPlayerStorage?.(civ.id);
    const aiState = storage?.turnData?.aiState as AIState | undefined;
    const strategy = resolveAICivStrategy(civ, aiState);
    const balance = engine.economicManager?.cityFoodBalance?.(city, civ);

    let raidersNearby = 0;
    for (const unit of engine.units ?? []) {
      if (unit.civilizationId === civ.id || unit.isDefeated) continue;
      if (grid.squareDistance(unit.col, unit.row, city.col, city.row) <= 3) raidersNearby++;
    }
    // The groups are written to `turnData.aiState.armyGroups`, not to
    // `turnData.armyGroups`; reading the latter found nothing and left every
    // city looking unassailed while it was being attacked.
    const underAssault = (aiState?.armyGroups as ArmyGroup[] | undefined)?.some(group => {
      const target = group.targetLocation;
      return grid.squareDistance(target.col, target.row, city.col, city.row) <= 1;
    }) ?? false;

    return planCityInfrastructure(city, map.tiles as unknown as InfrastructureTile[], {
      civilizationId: civ.id,
      technologies: techs,
      isFoodConstrained: (balance?.surplus ?? 0) < 1
        || strategy === 'early_expansion'
        || strategy === 'balanced_growth',
      isAtWar: atWar,
      raidersNearby,
      underAssault,
      hasIrrigationSupply: typeof engine.canSupplyIrrigation === 'function'
        ? (col, row) => engine.canSupplyIrrigation(col, row)
        : undefined,
    });
  }

  /**
   * Find the best affordable next step toward a target for a unit whose
   * remaining movement cannot cover the A* path's first step. Civ1 units can
   * only enter tiles whose movement cost they can pay, so the AI picks the
   * cheapest affordable neighbor that reduces (or best limits) the distance to
   * the target. Returns null when the unit is genuinely boxed in.
   */
  /**
   * The bottom of the settler's ladder: what to do when there is nothing worth
   * founding on, nothing worth building, and nowhere to join.
   *
   * Each step is worse than the one above, and the point is that the chain never
   * runs out — a settler turn must never end in a bare `skipUnit`. In order:
   *
   *  1. **found anyway, on a lower bar.** A mediocre site still beats a settler
   *     that stands still for the rest of the game, so the score threshold is
   *     relaxed before giving up on founding entirely.
   *  2. **join the nearest own city.** Deliberately ignoring `canJoinCity`: that
   *     check is about the join being *legal*, and a settler that cannot legally
   *     join should not therefore do nothing. If it arrives and still cannot
   *     join, the next rung catches it, so this cannot loop.
   *  3. **pave the tile it is standing on.** Cheap, always legal on land, and it
   *     turns a wasted settler into trade.
   *  4. **march at the frontier.** Movement towards unexplored ground: still a
   *     settler in hand, and new land tends to show up there.
   *
   * Returns `'acted'` when it already did the thing this turn (the caller then
   * ends the unit's turn), a tile to walk to, or null if even the frontier is
   * unreachable.
   */
  private settlerLastResort(
    unit: Unit,
    civ: Civilization,
  ): 'acted' | { col: number; row: number } | null {
    const strategy = resolveAICivStrategy(civ);

    // 1. Found on a lower bar rather than not at all.
    for (const threshold of [SETTLE_SCORE_THRESHOLD * 0.6, 1]) {
      let site: { col: number; row: number; score: number } | null = null;
      try {
        site = this.findBestSettlementForSettler(unit, strategy, 0, threshold);
      } catch (error) {
        console.error('[AI-SETTLER] Relaxed settlement search failed:', error);
      }
      if (site) {
        delete unit._lastSettlementTarget;
        unit._lastSettlementTarget = site;
        debugLog(`[AI-SETTLER] Last resort: accepting a site worth ${site.score} at (${site.col},${site.row})`);
        return { col: site.col, row: site.row };
      }
    }

    // 2. Walk to the nearest own city and join it, legal or not.
    const home = this.nearestOwnCityTile(unit);
    if (home) {
      const grid = this.gameEngine.squareGrid;
      const onTopOfIt = grid
        ? grid.squareDistance(unit.col, unit.row, home.col, home.row) <= 1
        : unit.col === home.col && unit.row === home.row;
      if (onTopOfIt) {
        // Standing on it and still not legally joinable: stop trying, or this
        // becomes a two-tile loop that never resolves.
        if (this.gameEngine.canJoinCity?.(unit.id)) {
          const joined = this.gameEngine.foundCityWithSettler(unit.id);
          if (joined) {
            this.gameEngine.log('ai', `Settler joins city — ${civ.name} at (${unit.col},${unit.row})`, {
              civilizationId: civ.id, action: 'join_city', unitId: unit.id, unitType: unit.type,
              reason: 'last_resort',
            });
            return 'acted';
          }
        }
      } else {
        debugLog(`[AI-SETTLER] Last resort: walking to own city at (${home.col},${home.row}) to join`);
        return { col: home.col, row: home.row };
      }
    }

    // 3. Pave where it stands.
    if (this.gameEngine.canBuildImprovement?.(unit.id, 'road')) {
      const started = this.gameEngine.buildImprovement(unit.id, 'road');
      if (started) {
        this.gameEngine.log('ai', `Settler improves — ${civ.name} paves (${unit.col},${unit.row})`, {
          civilizationId: civ.id, action: 'settler_improve', unitId: unit.id, improvement: 'road', reason: 'last_resort',
        });
        return 'acted';
      }
    }

    // 4. March at the frontier.
    const frontier = this.findFrontierTile(unit);
    if (frontier) return frontier;

    // Absolute last resort: step onto any passable neighbour so the settler
    // is never stuck skipping a turn. Only null when truly boxed in.
    const grid = this.gameEngine.squareGrid;
    if (grid) {
      const steps = [
        { col: unit.col + 1, row: unit.row },
        { col: unit.col - 1, row: unit.row },
        { col: unit.col, row: unit.row + 1 },
        { col: unit.col, row: unit.row - 1 },
      ];
      for (const s of steps) {
        if (!grid.isValidSquare(s.col, s.row)) continue;
        const tile = this.gameEngine.getTileAt(s.col, s.row);
        const terrain = String(tile?.type ?? tile?.terrain ?? '').toLowerCase();
        if (terrain === 'ocean' || terrain === 'sea' || terrain === 'mountains') continue;
        if (this.gameEngine.canUnitMoveTo?.(unit.id, s.col, s.row) === false) continue;
        debugLog(`[AI-SETTLER] Last resort: stepping onto neighbour (${s.col},${s.row})`);
        return s;
      }
    }
    return null;
  }

  /** The own city tile closest to this unit, or null when it owns none. */
  private nearestOwnCityTile(unit: Unit): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    let best: { col: number; row: number } | null = null;
    let bestDist = Infinity;
    for (const city of this.gameEngine.cities ?? []) {
      if (city.civilizationId !== unit.civilizationId) continue;
      const d = grid
        ? grid.squareDistance(unit.col, unit.row, city.col, city.row)
        : Math.abs(unit.col - city.col) + Math.abs(unit.row - city.row);
      if (d < bestDist) {
        bestDist = d;
        best = { col: city.col, row: city.row };
      }
    }
    return best;
  }

  /**
   * The nearest piece of unexplored ground this unit can be pointed at.
   *
   * Scans outward from the settler for a land tile its civ has never seen. Used
   * as the very last rung: walking a settler towards the unknown is worth more
   * than leaving it parked, and unexplored ground is where a settler that was
   * boxed in by its own empire can still find somewhere to go.
   */
  private findFrontierTile(unit: Unit): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    const explored = this.gameEngine.getPlayerStorage?.(unit.civilizationId)?.explored;
    const width = this.gameEngine.map?.width;

    for (let radius = 3; radius <= 30; radius++) {
      for (let dc = -radius; dc <= radius; dc++) {
        for (let dr = -radius; dr <= radius; dr++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== radius) continue;
          const col = unit.col + dc;
          const row = unit.row + dr;
          if (!grid.isValidSquare(col, row)) continue;
          const tile = this.gameEngine.getTileAt(col, row);
          const terrain = String(tile?.type ?? tile?.terrain ?? '');
          if (terrain === 'ocean' || terrain === 'sea') continue;
          if (width && explored && explored[row * width + col] === true) continue; // already known
          return { col, row };
        }
      }
    }

    // Never leave a settler idle: if unexplored ground is unreachable, fall
    // back to the nearest passable tile the unit can actually enter, even if
    // it is already known territory.
    for (let radius = 1; radius <= 2; radius++) {
      for (let dc = -radius; dc <= radius; dc++) {
        for (let dr = -radius; dr <= radius; dr++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== radius) continue;
          const col = unit.col + dc;
          const row = unit.row + dr;
          if (!grid.isValidSquare(col, row)) continue;
          const tile = this.gameEngine.getTileAt(col, row);
          const terrain = String(tile?.type ?? tile?.terrain ?? '');
          if (terrain === 'ocean' || terrain === 'sea' || terrain === 'mountains') continue;
          if (this.gameEngine.canUnitMoveTo?.(unit.id, col, row) === false) continue;
          return { col, row };
        }
      }
    }

    return null;
  }

  /**
   * Settler fallback: when a settler cannot reach its settlement target, block
   * that target and re-evaluate the best reachable location.  If the search
   * finds a new walkable spot the settler heads there next turn; if nothing
   * better exists, it founds at the current tile (the settlement evaluator's
   * own "good enough" logic decides).  Returns true if the settler was
   * consumed (city founded), false otherwise (new target cached or no action).
   */
  private settlerReevaluateSettlement(
    unit: Unit,
    _civName: string,
    _civilizationId: number,
    unreachableTarget: { col: number; row: number },
    aiState: AIState,
  ): boolean {
    // Block the unreachable target so we don't chase it again.
    const blocked = unit._blockedSettlementTargets instanceof Set
      ? unit._blockedSettlementTargets
      : new Set<string>();
    blocked.add(`${unreachableTarget.col},${unreachableTarget.row}`);
    unit._blockedSettlementTargets = blocked;
    delete unit._lastSettlementTarget;

    debugLog(`[AI-SETTLER] Settler ${unit.id} blocked target (${unreachableTarget.col},${unreachableTarget.row}), re-evaluating`);

    // Re-run the settlement search — it will find the next best reachable
    // spot (or found at current tile if nothing is better).
    let settlement: { col: number; row: number; score: number } | null = null;
    try {
      settlement = this.findBestSettlementForSettler(
        unit,
        resolveAICivStrategy(this.gameEngine.civilizations?.[_civilizationId], aiState),
      );
    } catch (error) {
      console.error('[AI-SETTLER] Error re-evaluating settlement:', error);
    }
    if (!this.gameEngine.units.includes(unit)) return true; // consumed by founding
    unit._aiSettlement = settlement;

    // If findBestSettlementForSettler already founded at the current tile, the
    // settler is gone — signal the caller to break.
    if (!settlement && this.canFoundCityHere(unit)) {
      debugLog(`[AI-SETTLER] Settler ${unit.id} re-evaluation found no better spot — founding at current (${unit.col},${unit.row})`);
      this.gameEngine.foundCityWithSettler(unit.id);
      return true;
    }

    // If a new settlement target was picked, the main loop will move the
    // settler toward it on the next iteration.
    return false;
  }

  private findAffordableStep(
    unit: { col: number; row: number; movesRemaining?: number; civilizationId?: number; type?: string },
    target: { col: number; row: number },
  ): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    const movesLeft = unit.movesRemaining ?? 0;
    if (!grid || !grid.getNeighbors) return null;
    const isNaval = this.isNavalUnitType(String(unit.type ?? ''));
    const neighbors = grid.getNeighbors(unit.col, unit.row);
    let best: { col: number; row: number } | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const n of neighbors) {
      const tile = this.gameEngine.getTileAt(n.col, n.row);
      if (!tile) continue;
      const key = String(tile.type ?? tile.terrain ?? '').trim().toLowerCase();
      const isWater = key === 'ocean' || key === 'river';
      // `isTilePassable` is a LAND test: it rejects every ocean neighbour, so a
      // ship standing on water was offered no step at all, and a ship near a
      // shore was offered a land tile moveUnit then rejects. Judge the tile the
      // way Pathfinding does — a ship wants water, a land unit wants land.
      if (isNaval) {
        // Ships navigate any river (a wide river only blocks LAND units), so
        // the land-only `isTilePassable` gate must not be applied here.
        if (!isWater) continue;
      } else {
        if (typeof this.gameEngine.isTilePassable === 'function' && !this.gameEngine.isTilePassable(n.col, n.row)) continue;
      }
      const moveCost = Math.max(1, TERRAIN_PROPS[key]?.movement ?? 1);
      if (moveCost > movesLeft) continue;
      // Avoid stepping onto an allied unit.
      const occupant = this.gameEngine.getUnitAt(n.col, n.row);
      if (occupant && occupant.civilizationId === unit.civilizationId) continue;
      // Prefer tiles that move closer to the target; tie-break by cost.
      const dist = grid.squareDistance(n.col, n.row, target.col, target.row);
      const score = dist * 10 + moveCost;
      if (score < bestScore) {
        bestScore = score;
        best = n;
      }
    }
    return best;
  }

  /**
   * Splash-aware target pick among scanned enemies: a cluster on open ground
   * outranks the merely nearest single (its mates eat 25% each for free).
   * Under a roof there is no splash, so nearest wins exactly as before — the
   * strict comparison keeps the old order whenever no stack bonus applies.
   * Civilians keep nearest-first (they flank or flee, never stack-hunt).
   */
  private pickSplashTarget<T extends { col: number; row: number; distance?: number }>(
    unit: Unit,
    enemies: T[],
  ): T {
    if (!this.isCombatUnit(unit) || enemies.length === 0) return enemies[0];
    let best = enemies[0];
    let bestScore = -Infinity;
    for (const e of enemies) {
      const stack = (typeof this.gameEngine.getUnitsAt === 'function'
        ? this.gameEngine.getUnitsAt(e.col, e.row)
        : []).filter((u: Unit) => !u.isDefeated && u.civilizationId !== unit.civilizationId);
      const tile = this.gameEngine.getTileAt(e.col, e.row);
      const openGround = !this.gameEngine.getCityAt(e.col, e.row)
        && String((tile as { improvement?: unknown } | null)?.improvement ?? '').toLowerCase() !== 'fortress';
      const score = scoreStackTarget({
        stackSize: Math.max(1, stack.length),
        distance: e.distance ?? 0,
        openGround,
      });
      if (score > bestScore) {
        bestScore = score;
        best = e;
      }
    }
    return best;
  }

  /**
   * Spread off an allied stack on open ground: returns an alternate adjacent
   * tile (passable, unoccupied, nearest the objective) when stepping onto
   * `next` would pile onto own troops where splash applies. Null to proceed.
   * Cities and fortress tiles stack freely (splash immunity) — assaults and
   * garrisons concentrate there exactly as before. Combat units only.
   */
  private deStackStep(
    unit: Unit,
    next: { col: number; row: number },
    target: { col: number; row: number },
  ): { col: number; row: number } | null {
    if (!this.isCombatUnit(unit)) return null;
    if (this.gameEngine.getCityAt(next.col, next.row)) return null;
    const tile = this.gameEngine.getTileAt(next.col, next.row);
    if (String((tile as { improvement?: unknown } | null)?.improvement ?? '').toLowerCase() === 'fortress') return null;
    const allies = (typeof this.gameEngine.getUnitsAt === 'function'
      ? this.gameEngine.getUnitsAt(next.col, next.row)
      : []).filter((u: Unit) => u.civilizationId === unit.civilizationId && u.id !== unit.id && !u.isDefeated);
    if (allies.length === 0) return null;
    // findAffordableStep already skips allied tiles and prefers the tile
    // nearest the objective — exactly the spread step wanted here.
    return this.findAffordableStep(unit, target);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Naval AI
  // ──────────────────────────────────────────────────────────────────────

  /** Whether a unit type is a ship (naval). */
  private isNavalUnitType(type: string): boolean {
    return UNIT_PROPS[String(type ?? '').trim().toLowerCase()]?.naval === true;
  }

  /**
   * Safe wrappers around the engine's connectivity helpers. Lightweight test
   * doubles do not implement them; they fall back to the pre-lake behavior
   * (everything reachable / no fleet) instead of crashing.
   */
  private areLandConnected(c1: number, r1: number, c2: number, r2: number): boolean {
    const fn = this.gameEngine.areLandConnected;
    return typeof fn === 'function' ? fn.call(this.gameEngine, c1, r1, c2, r2) : true;
  }

  private engineCanBuildShips(civilizationId: number): boolean {
    const fn = this.gameEngine.civCanBuildShips;
    return typeof fn === 'function' ? fn.call(this.gameEngine, civilizationId) : false;
  }

  private engineTileReachableByLand(civilizationId: number, col: number, row: number): boolean {
    const fn = this.gameEngine.isTileReachableByLandFromCiv;
    return typeof fn === 'function' ? fn.call(this.gameEngine, civilizationId, col, row) : true;
  }

  buildLandReachableLookup(civilizationId: number): (col: number, row: number) => boolean {
    const fn = this.gameEngine.isTileReachableByLandFromCiv;
    if (typeof fn !== 'function') return () => true;
    return (col, row) => fn.call(this.gameEngine, civilizationId, col, row);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Colony missions: ferry settlers to small empty islands — in PARALLEL
  // ──────────────────────────────────────────────────────────────────────
  //
  // One mission per island: a civ facing an archipelago seeds several islands
  // at once instead of queueing them behind a single settler and hull. The
  // legacy single `colonyMission` slot migrates into the array on first read,
  // so old saves keep working.

  /**
   * How many islands a civ may seed at once.
   *
   * This used to be a flat 3, which is the whole answer to "why is island
   * hopping not more aggressive": an empire with six settlers and four ferries
   * was allowed exactly as many colonies as one with a single settler and no
   * hull at all, so the archipelago was settled three rocks at a time however
   * big the fleet got.
   *
   * The cap is now SUPPLY, not policy: a colony is a settler and a hull, so the
   * ceiling is what the civ actually has to send — free settlers plus free
   * hulls. Bounded below so a small empire still settles more than one island,
   * and above because the map cannot be seeded faster than the crossings take.
   */
  private maxParallelColonies(civId: number): number {
    let settlers = 0;
    let hulls = 0;
    for (const u of this.gameEngine.units) {
      if (u.civilizationId !== civId || u.isDefeated || u.embarkedOn) continue;
      if (u.type === 'settler') settlers++;
      const props = UNIT_PROPS[u.type];
      if (props?.naval && (props.transportCapacity ?? 0) > 0 && u.type !== 'submarine') hulls++;
    }
    return Math.max(3, Math.min(6, Math.floor(settlers + hulls)));
  }

  private getColonyMissions(storage?: PlayerTurnStorage): ColonyMission[] {
    const turnData = storage?.turnData as
      | { colonyMissions?: ColonyMission[]; colonyMission?: ColonyMission }
      | undefined;
    if (!turnData) return [];
    if (!Array.isArray(turnData.colonyMissions)) turnData.colonyMissions = [];
    // Migrate the legacy single slot once.
    if (turnData.colonyMission) {
      const legacy = turnData.colonyMission;
      delete turnData.colonyMission;
      if (legacy.settlerId && !turnData.colonyMissions.some((m) => m.settlerId === legacy.settlerId)) {
        turnData.colonyMissions.push(legacy);
      }
    }
    return turnData.colonyMissions;
  }

  private saveColonyMissions(storage: PlayerTurnStorage | undefined, missions: ColonyMission[]): void {
    if (!storage) return;
    (storage.turnData as { colonyMissions?: ColonyMission[] }).colonyMissions = missions;
  }

  /** The mission carrying this settler, if any. */
  private getColonyMissionForSettler(storage: PlayerTurnStorage | undefined, settlerId: string): ColonyMission | null {
    return this.getColonyMissions(storage).find((m) => m.settlerId === settlerId) ?? null;
  }

  /** The mission this ferry sails for, if any. */
  private getColonyMissionForFerry(storage: PlayerTurnStorage | undefined, ferryId: string): ColonyMission | null {
    return this.getColonyMissions(storage).find((m) => m.ferryId === ferryId) ?? null;
  }

  private removeColonyMission(storage: PlayerTurnStorage | undefined, mission: ColonyMission): void {
    if (!storage) return;
    this.saveColonyMissions(
      storage,
      this.getColonyMissions(storage).filter((m) => m !== mission),
    );
  }

  // ── Nuclear delivery ──────────────────────────────────────────────────

  private getNukeMission(storage?: PlayerTurnStorage): NukeMission | null {
    const raw = storage?.turnData?.nukeMission as NukeMission | undefined;
    return raw ?? null;
  }

  private setNukeMission(storage: PlayerTurnStorage | undefined, mission: NukeMission): void {
    if (!storage) return;
    storage.turnData.nukeMission = mission;
  }

  private clearNukeMission(storage?: PlayerTurnStorage): void {
    if (storage) delete storage.turnData.nukeMission;
  }

  /** This civ knows Fission (tech Set or array on test doubles). */
  private civKnowsFission(civId: number): boolean {
    const techs = this.gameEngine.civilizations?.[civId]?.technologies;
    return techs instanceof Set ? techs.has('nuclear_fission') : Array.isArray(techs) && techs.includes('nuclear_fission');
  }

  /** Manhattan Project built by anyone (unlocks every civ's arsenal). */
  private isManhattanBuilt(): boolean {
    try {
      return this.gameEngine.wonderManager?.isBuilt?.('manhattan_project') === true;
    } catch {
      return false;
    }
  }

  /** Own warheads ready to mate with a hull (alive, unembarked). */
  private readyNukes(civId: number): Unit[] {
    return this.gameEngine.units.filter(
      (u: Unit) => u.civilizationId === civId && u.type === 'nuclear' && !u.isDefeated && !u.embarkedOn,
    );
  }

  /** Own submarines with a free warhead slot. */
  private freeNukeSubs(civId: number): Unit[] {
    return this.gameEngine.units.filter((u: Unit) => {
      if (u.civilizationId !== civId || u.type !== 'submarine' || u.isDefeated || u.embarkedOn) return false;
      return this.ferryCargoIds(u).length < Math.max(1, UNIT_PROPS.submarine?.transportCapacity ?? 1);
    });
  }

  /**
   * Enemy cities worth a warhead, best first: SDI-shielded targets excluded
   * (firing wastes the warhead), each scored by the nuclear doctrine. Cities
   * only — stacks move, cities don't, and a delivery mission needs a stable
   * aim point.
   */
  private rankNukeTargets(civId: number): Array<{ col: number; row: number; score: number; reason: string; cityId: string }> {
    const grid = this.gameEngine.squareGrid;
    const dm = this.gameEngine.diplomacyManager;
    if (!grid || !dm) return [];
    const enemies = new Set((dm.getEnemies?.(civId) ?? []).map(Number));
    enemies.add(BARBARIAN_CIV_ID);
    const hostile = (other: { civilizationId: number }) => enemies.has(Number(other.civilizationId));
    const sdi = (col: number, row: number): boolean => {
      try {
        return typeof this.gameEngine.isCoveredBySDI === 'function'
          && this.gameEngine.isCoveredBySDI(col, row, civId);
      } catch {
        return false;
      }
    };
    const out: Array<{ col: number; row: number; score: number; reason: string; cityId: string }> = [];
    for (const city of this.gameEngine.cities) {
      if (city.civilizationId === civId || !hostile(city)) continue;
      const scored = scoreNuclearTarget({
        kind: 'city',
        col: city.col,
        row: city.row,
        weight: city.population ?? 1,
        bonus: city.isCapital === true ? 25 : 0,
        sdiCovered: sdi(city.col, city.row),
      });
      if (scored.hopeless) continue;
      out.push({ col: city.col, row: city.row, score: scored.score, reason: `enemy city ${city.name}`, cityId: city.id });
    }
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  /**
   * Keep the civ's nuclear delivery valid and plan one when the endgame
   * branch says arm: a high-value city no ready warhead can reach (16 tiles)
   * gets a nuke + sub pair. The sub sails alongside the waiting warhead,
   * loads it, closes to launch waters, and fires from the hull.
   */
  private updateNukeMission(civ: Civilization, storage: PlayerTurnStorage | undefined, branch: StrategyBranch): void {
    if (!storage) return;
    const civId = civ.id;
    let mission = this.getNukeMission(storage);
    if (mission) {
      const nuke = this.gameEngine.units.find((u: Unit) => u.id === mission!.nukeId && !u.isDefeated);
      const sub = mission.subId
        ? this.gameEngine.units.find((u: Unit) => u.id === mission!.subId && !u.isDefeated)
        : null;
      const targetCity = mission.targetCityId
        ? this.gameEngine.cities.find((c) => c.id === mission!.targetCityId)
        : null;
      const targetLost = mission.targetCityId != null
        && (!targetCity || targetCity.civilizationId === civId);
      let targetShielded = false;
      try {
        targetShielded = typeof this.gameEngine.isCoveredBySDI === 'function'
          && this.gameEngine.isCoveredBySDI(mission.targetCol, mission.targetRow, civId);
      } catch { targetShielded = false; }
      if (!nuke || (mission.subId && !sub) || targetLost || targetShielded) {
        // Warhead spent, hull sunk, city taken, or SDI raised over the aim
        // point — stand down (re-planning picks the next target below).
        this.clearNukeMission(storage);
        mission = null;
      } else {
        if (mission.subId && !sub) mission.subId = null;
        if (mission.stage !== 'sail' && nuke.embarkedOn) mission.stage = 'sail';
        this.setNukeMission(storage, mission);
      }
    }
    if (mission) return;
    if (branch.id !== 'nuclear_endgame') return;
    if (!this.civKnowsFission(civId) || !this.isManhattanBuilt()) return;

    const range = UNIT_PROPS.nuclear?.movement ?? 16;
    const grid = this.gameEngine.squareGrid;
    const ready = this.readyNukes(civId);
    if (ready.length === 0 || !grid) return;
    const targets = this.rankNukeTargets(civId);
    for (const target of targets) {
      // Covered by a ready warhead's own range: no delivery needed, the unit
      // loop fires it directly.
      const directCover = ready.some(
        (n) => grid.chebyshevDistance(n.col, n.row, target.col, target.row) <= range,
      );
      if (directCover) continue;
      // Deliverable by sea: launch waters within 16 of the aim point.
      if (!this.findLaunchWaters(target, { col: ready[0].col, row: ready[0].row })) continue;
      // A warhead waiting at a coastal city + a free launch hull.
      const nuke = ready.find((n) => {
        const cityHere = this.gameEngine.getCityAt?.(n.col, n.row);
        return cityHere?.civilizationId === civId && this.navigableWaterAt(n.col, n.row) != null;
      }) ?? ready[0];
      const sub = this.freeNukeSubs(civId)
        .map((s) => ({ s, d: grid.chebyshevDistance(s.col, s.row, nuke.col, nuke.row) }))
        .sort((a, b) => a.d - b.d)[0]?.s;
      if (!sub) continue;
      // One hull, one warhead: a sub already mated is not free (see
      // freeNukeSubs), so sister warheads wait for the next hull.
      const newMission: NukeMission = {
        nukeId: nuke.id,
        subId: sub.id,
        targetCol: target.col,
        targetRow: target.row,
        targetCityId: target.cityId,
        stage: nuke.embarkedOn ? 'sail' : 'gather',
      };
      this.setNukeMission(storage, newMission);
      this.gameEngine.log?.('ai', `Nuclear delivery — ${civ.name} mates a warhead with a submarine for ${target.reason}`, {
        civilizationId: civId,
        action: 'nuke_mission',
        unitId: nuke.id,
        troopId: sub.id,
        targetCol: target.col,
        targetRow: target.row,
      });
      return;
    }
  }

  /**
   * Nearest navigable water within warhead range of the aim point: where the
   * delivery sub parks to fire. Null when no launch waters exist (a city
   * deeper inland than 16 tiles from any water can only be struck directly).
   */
  private findLaunchWaters(
    target: { col: number; row: number },
    from: { col: number; row: number },
  ): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    const map = this.gameEngine.map;
    if (!grid || !map) return null;
    const range = UNIT_PROPS.nuclear?.movement ?? 16;
    let best: { col: number; row: number } | null = null;
    let bestDist = Infinity;
    for (let dc = -range; dc <= range; dc++) {
      for (let dr = -range; dr <= range; dr++) {
        const col = target.col + dc;
        const row = target.row + dr;
        if (!grid.isValidSquare(col, row)) continue;
        if (grid.chebyshevDistance(col, row, target.col, target.row) > range) continue;
        const key = String(this.gameEngine.getTileAt(col, row)?.type ?? '').trim().toLowerCase();
        if (key !== 'ocean' && key !== 'river') continue;
        if (this.gameEngine.getUnitAt(col, row)) continue;
        const dist = grid.squareDistance(from.col, from.row, col, row);
        if (dist < bestDist) {
          bestDist = dist;
          best = { col, row };
        }
      }
    }
    return best;
  }

  /**
   * Sail the mission sub (load the waiting warhead, or fire from aboard).
   * Returns true when the sub acted and its turn is spent.
   */
  private tryNukeSubAction(unit: Unit, mission: NukeMission, storage?: PlayerTurnStorage): boolean {
    if (!mission.subId || unit.id !== mission.subId) return false;
    const range = UNIT_PROPS.nuclear?.movement ?? 16;
    const grid = this.gameEngine.squareGrid;
    const cargo = this.ferryCargoIds(unit);
    const nuke = this.gameEngine.units.find((u: Unit) => u.id === mission.nukeId && !u.isDefeated);
    const target = { col: mission.targetCol, row: mission.targetRow };
    // Loaded: fire the moment the hull closes to range (re-checking SDI —
    // a shield raised after planning still saves the warhead).
    if (nuke && cargo.includes(nuke.id)) {
      let shielded = false;
      try {
        shielded = typeof this.gameEngine.isCoveredBySDI === 'function'
          && this.gameEngine.isCoveredBySDI(target.col, target.row, unit.civilizationId);
      } catch { shielded = false; }
      if (!shielded && grid && grid.chebyshevDistance(unit.col, unit.row, target.col, target.row) <= range) {
        if (this.gameEngine.detonateNuclear(nuke.id, target.col, target.row)) {
          this.clearNukeMission(storage);
          this.gameEngine.log?.('ai', `Nuclear strike — warhead fired from submarine at (${target.col},${target.row})`, {
            civilizationId: unit.civilizationId,
            action: 'nuke_strike',
            unitId: nuke.id,
            troopId: unit.id,
            targetCol: target.col,
            targetRow: target.row,
          });
          return true;
        }
      }
      return false;
    }
    // Gathering: load the waiting warhead when alongside.
    if (nuke && !nuke.embarkedOn
      && typeof this.gameEngine.canLoadFerry === 'function'
      && this.gameEngine.canLoadFerry(unit.id, nuke.id)) {
      this.gameEngine.loadFerry(unit.id, nuke.id);
      mission.stage = 'sail';
      this.setNukeMission(storage, mission);
      this.gameEngine.log?.('ai', `Nuclear delivery — warhead aboard submarine`, {
        civilizationId: unit.civilizationId,
        action: 'nuke_load',
        unitId: unit.id,
        troopId: nuke.id,
      });
      return true;
    }
    return false;
  }

  // ── Naval invasion ──────────────────────────────────────────────────────

  private getInvasionMission(storage?: PlayerTurnStorage): InvasionMission | null {
    const raw = storage?.turnData?.invasionMission as InvasionMission | undefined;
    return raw ?? null;
  }

  private setInvasionMission(storage: PlayerTurnStorage | undefined, mission: InvasionMission): void {
    if (!storage) return;
    storage.turnData.invasionMission = mission;
  }

  private clearInvasionMission(storage?: PlayerTurnStorage): void {
    if (storage) delete storage.turnData.invasionMission;
  }

  /**
   * Keep the civ's invasion mission valid and (re)assign a ferry, and plan a
   * new one when there is a worthwhile push: at war with a civ that owns a city
   * on a landmass we cannot walk to, combat units that can reach our coast,
   * and either an idle ferry or the tech to build one.
   *
   * The mission is abandoned as soon as it cannot work — the whole force died,
   * the target city was captured, the landing beach was taken, or the war ended.
   */
  private updateInvasionMission(civ: Civilization, storage?: PlayerTurnStorage): void {
    if (!storage) return;

    let mission = this.getInvasionMission(storage);
    if (mission) {
      // Drop troops that died; the mission only needs a live force to be worth
      // keeping (a hull with nobody aboard is just a ferry).
      mission.troopIds = (mission.troopIds ?? []).filter((id) =>
        this.gameEngine.units.some((u: Unit) => u.id === id && !u.isDefeated));
      mission.landedIds = (mission.landedIds ?? []).filter((id) =>
        this.gameEngine.units.some((u: Unit) => u.id === id && !u.isDefeated));
      const ferry = mission.ferryId
        ? this.gameEngine.units.find((u: Unit) => u.id === mission!.ferryId && !u.isDefeated)
        : null;
      const targetCity = this.gameEngine.cities.find((c) => c.id === mission!.targetCityId);
      const beachTaken =
        mission.stage !== 'siege' &&
        (this.gameEngine.getUnitAt(mission.landTile.col, mission.landTile.row) != null ||
          this.gameEngine.getCityAt(mission.landTile.col, mission.landTile.row) != null);

      if (mission.troopIds.length === 0 || !targetCity || targetCity.civilizationId === civ.id || beachTaken) {
        this.clearInvasionMission(storage);
        mission = null;
      } else {
        if (mission.ferryId && !ferry) mission.ferryId = null; // hull sunk: re-plan
        if (mission.stage !== 'siege' && !mission.ferryId) {
          const idle = this.findIdleFerry(civ.id);
          if (idle) mission.ferryId = idle.id;
        }
        this.setInvasionMission(storage, mission);
      }
    }
    if (mission) return;

    this.planInvasionMission(civ, storage);
  }

  /** Look for an enemy city across water worth landing a force for. */
  private planInvasionMission(civ: Civilization, storage: PlayerTurnStorage): void {
    const enemies = new Set(
      (this.gameEngine.diplomacyManager?.getEnemies?.(civ.id) ?? []).map(Number),
    );
    const canBuildShips = this.engineCanBuildShips(civ.id);
    const idleFerry = this.findIdleFerry(civ.id);
    // Nothing to row with and nothing to build a hull with: no mission.
    if (!idleFerry && !canBuildShips) return;

    // Our own landmass: everything the troops can walk to before boarding.
    const ownCities = this.gameEngine.cities.filter((c: City) => c.civilizationId === civ.id);
    if (ownCities.length === 0) return;
    const homeLandmass = this.gameEngine.getLandmassId?.(ownCities[0].col, ownCities[0].row) ?? -1;
    if (homeLandmass < 0) return;

    // A landing FORCE, not a single spear: take the strongest `capacity`
    // troops that can make it to a coastal rendezvous on our own landmass. One
    // hull now lifts a whole beach-assault group, so a ship is not spent
    // ferrying one unit at a time.
    const capacity = idleFerry ? this.engineTransportCapacity(idleFerry.type) : this.engineBestTransportCapacity(civ.id);
    const candidates = this.gameEngine.units
      .filter((u: Unit) => {
        if (u.civilizationId !== civ.id || u.isDefeated || u.embarkedOn) return false;
        if (!this.isCombatUnit(u)) return false;
        if (this.gameEngine.getLandmassId?.(u.col, u.row) !== homeLandmass) return false;
        return this.findColonyRendezvous(u) != null;
      })
      // Strongest first, so a three-slot hull takes the three best troops it can.
      .sort((a: Unit, b: Unit) => this.combatPowerOf(b) - this.combatPowerOf(a));
    if (candidates.length === 0) return;
    const force = candidates.slice(0, Math.max(1, capacity));
    const rendezvous = this.findColonyRendezvous(force[0]);
    if (!rendezvous) return;

    // Target: the least-defended enemy city on another landmass that has a
    // beach we can put a ferry next to.
    const seaDistance = (a: { col: number; row: number }, b: { col: number; row: number }) => {
      const grid = this.gameEngine.squareGrid;
      return grid ? grid.squareDistance(a.col, a.row, b.col, b.row) : 0;
    };

    let best:
      | {
          city: City;
          landmassId: number;
          landTile: { col: number; row: number };
          waterTile: { col: number; row: number };
          score: number;
        }
      | null = null;

    const landingPower = force.reduce((sum: number, u: Unit) => sum + this.combatPowerOf(u), 0);

    // Cooldown state for this fleet: which enemy cities were recently given up
    // on as unreachable, and whether anything that decides reachability has
    // improved since (see `seaMissionBlocked`). Without this the planner
    // re-planned the same impossible crossing every ~11 rounds — 496 plans,
    // 3 landings in one 5,875-round run.
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const failures = this.seaMissionFailures(storage);
    const idleFerries = this.idleTransportCount(civ.id, new Set([idleFerry?.id].filter(Boolean) as string[]));
    const troopCount = this.seaTroopCount(civ.id);
    const sailingKnown = this.civSailingKnown(civ.id);

    // Built lazily on the first cross-water target: one O(units × 9) sweep so
    // each beach on every enemy landmass is a O(1) lookup instead of an
    // O(units) scan (the old shape was O(beaches × units) per planning pass).
    let defenceGrid: number[][] | null = null;

    for (const enemyCity of this.gameEngine.cities) {
      if (enemyCity.civilizationId === civ.id) continue;
      if (!enemies.has(enemyCity.civilizationId)) continue;
      const landmassId = this.gameEngine.getLandmassId?.(enemyCity.col, enemyCity.row) ?? -1;
      if (landmassId < 0 || landmassId === homeLandmass) continue; // already walkable
      const fail = failures[`inv:${enemyCity.id}`];
      if (fail && this.seaMissionBlocked(fail, roundNumber, idleFerries, troopCount, sailingKnown).blocked) {
        continue; // this crossing was already proved impossible with this fleet
      }

      defenceGrid ??= this.buildDefenceGrid(1);
      const beach = this.findInvasionBeach(landmassId, enemyCity, rendezvous, landingPower, defenceGrid);
      if (!beach) continue;
      // A hull that cannot sail to the beach tile cannot deliver the force
      // there: planning the mission anyway is how the "invasion planned →
      // give up → plan again" loop was born. The bootstrap case (no transport
      // in the civ YET, but the tech to build one) still plans — the mission
      // is what justifies ordering the hull.
      if (idleFerry && !this.navalReachable(idleFerry, beach.waterTile)) continue;

      const defenders = this.gameEngine.units.filter(
        (u: Unit) =>
          u.civilizationId === enemyCity.civilizationId &&
          !u.isDefeated &&
          this.areLandConnected(enemyCity.col, enemyCity.row, u.col, u.row),
      );
      // Prefer a soft target close to home over a fortress on the far side.
      const score = seaDistance(rendezvous, beach.waterTile) + defenders.length * 6;
      if (!best || score < best.score) {
        best = { city: enemyCity, landmassId, landTile: beach.landTile, waterTile: beach.waterTile, score };
      }
    }
    if (!best) return;

    const mission: InvasionMission = {
      troopIds: force.map((u: Unit) => u.id),
      landedIds: [],
      ferryId: idleFerry?.id ?? null,
      targetCityId: best.city.id,
      targetLandmassId: best.landmassId,
      landTile: best.landTile,
      waterTile: best.waterTile,
      rendezvous,
      stage: 'gather',
    };
    this.setInvasionMission(storage, mission);
    this.gameEngine.log?.('ai', `Invasion — ${civ.name} sails against ${best.city.name}`, {
      civilizationId: civ.id,
      action: 'invasion_planned',
      unitIds: mission.troopIds,
      troopId: force[0].id,
      forceSize: mission.troopIds.length,
      ferryId: mission.ferryId,
      targetCityId: best.city.id,
      targetCol: best.city.col,
      targetRow: best.city.row,
      landCol: best.landTile.col,
      landRow: best.landTile.row,
    });
    debugLog(
      `[AI] ${civ.name} plans an invasion of ${best.city.name} (${best.city.civilizationId}) `
      + `with ${force.length} unit(s) — landing at (${best.landTile.col},${best.landTile.row})`,
    );
  }

  /**
   * The best beach on `landmassId` to put a landing force ashore, or null when
   * the enemy city cannot be assaulted from the sea at all.
   *
   * "Best" is decided by `scoreLandingSite`, not by "first tile found next to
   * the city": a hull that beaches next to a walled city and two tiles from its
   * garrison throws the whole landing force away, so defence and distance from
   * the hull both feed the score, and a beach the force cannot beat is rejected
   * outright (`hopeless`).
   */
  private findInvasionBeach(
    landmassId: number,
    enemyCity: City,
    rendezvous: { col: number; row: number } | undefined,
    landingPower: number,
    defenceGrid: number[][],
  ): { landTile: { col: number; row: number }; waterTile: { col: number; row: number } } | null {
    const grid = this.gameEngine.squareGrid;
    const map = this.gameEngine.map;
    if (!grid || !map) return null;

    // What the landing would have to beat: the city itself plus everything that
    // can reach the beach to defend it.
    const cityDefence = this.defenceAt(defenceGrid, enemyCity);
    let best: {
      landTile: { col: number; row: number };
      waterTile: { col: number; row: number };
      score: number;
    } | null = null;

    for (let row = 0; row < (map.height ?? 0); row++) {
      for (let col = 0; col < (map.width ?? 0); col++) {
        if (this.gameEngine.getLandmassId?.(col, row) !== landmassId) continue;
        // Never land on the city we are coming for (or on anything sitting there).
        if (this.gameEngine.getCityAt(col, row) || this.gameEngine.getUnitAt(col, row)) continue;
        const water = this.gameEngine.findAdjacentOcean?.(col, row);
        if (!water) continue; // no ferry can reach this tile
        // `findAdjacentOcean` returns the first ocean tile in its scan order,
        // which can be TWO steps away when the tiles between are land — a hull
        // parked there could not unload onto this beach, so the whole mission
        // would stall on the landing turn.
        if (grid.chebyshevDistance(water.col, water.row, col, row) > 1) continue;

        const adjacentToTarget = grid.squareDistance(col, row, enemyCity.col, enemyCity.row) <= 1;
        const { score, hopeless } = scoreLandingSite({
          ferryDistance: rendezvous
            ? grid.chebyshevDistance(rendezvous.col, rendezvous.row, water.col, water.row)
            : 0,
          landingForce: landingPower,
          beachDefence: this.defenceAt(defenceGrid, { col, row }),
          targetCityDefence: cityDefence,
          tileYield: this.tileYieldAt(col, row),
          adjacentToTarget,
        });
        // When the force cannot take the city, a beach away from it is still
        // worth landing on (somewhere to land and wait); only a beach next to a
        // hopeless target is pointless.
        if (hopeless && adjacentToTarget) continue;
        if (!best || score > best.score) {
          best = { landTile: { col, row }, waterTile: water, score };
        }
      }
    }
    return best;
  }

  /** Combined attack+defense of whatever defends a tile within `radius`. */
  private defenceOf(anchor: { col: number; row: number }, radius: number): number {
    let total = 0;
    for (const u of this.gameEngine.units) {
      if (u.isDefeated) continue;
      const d = this.gameEngine.squareGrid?.chebyshevDistance(anchor.col, anchor.row, u.col, u.row);
      if (d === undefined || d > radius) continue;
      total += Math.max(0, (u.attack ?? 0) + (u.defense ?? 0));
    }
    return total;
  }

  /**
   * Where a landed force should consolidate when it cannot take its city.
   * Returns null when the assault is winnable (march on). Otherwise the best
   * defensive tile by the beach: the force entrenches there (+50% fortified,
   * terrain, fortress) instead of attacking one unit at a time into a wall.
   * The ferry is already released for the next wave; the beachhead waits.
   */
  private findBeachheadHold(
    mission: InvasionMission,
    targetCity: City,
  ): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    let power = 0;
    for (const id of mission.landedIds ?? []) {
      const u = this.gameEngine.units.find((x: Unit) => x.id === id && !x.isDefeated);
      if (u) power += this.combatPowerOf(u);
    }
    if (power <= 0) return null;
    // City defenders only: the landed force itself stands inside the radius
    // and must not be counted as the defence it has to beat.
    let required = 0;
    for (const u of this.gameEngine.units) {
      if (u.isDefeated || u.civilizationId !== targetCity.civilizationId) continue;
      const d = this.gameEngine.squareGrid?.chebyshevDistance(targetCity.col, targetCity.row, u.col, u.row);
      if (d === undefined || d > 1) continue;
      required += Math.max(0, (u.attack ?? 0) + (u.defense ?? 0));
    }
    // Winnable (with the usual 1.5:1 margin): march on, as before.
    if (required <= 0 || power >= required * 1.5) return null;
    let best: { col: number; row: number } | null = null;
    let bestScore = -Infinity;
    for (let dc = -3; dc <= 3; dc++) {
      for (let dr = -3; dr <= 3; dr++) {
        const col = mission.landTile.col + dc;
        const row = mission.landTile.row + dr;
        if (!grid.isValidSquare(col, row)) continue;
        if (this.gameEngine.getLandmassId?.(col, row) !== mission.targetLandmassId) continue;
        const tile = this.gameEngine.getTileAt(col, row);
        if (!tile) continue;
        const key = String(tile.type ?? tile.terrain ?? '').trim().toLowerCase();
        if (key === 'ocean' || key === 'lake') continue;
        if (this.gameEngine.getCityAt(col, row)) continue;
        const occupant = this.gameEngine.getUnitAt(col, row);
        // Enemy defenders block the tile; our own landed force piles onto the
        // beach (amphibious landings stack on one tile), so own units pass.
        if (occupant && occupant.civilizationId === targetCity.civilizationId) continue;
        if (typeof this.gameEngine.isTilePassable === 'function' && !this.gameEngine.isTilePassable(col, row)) continue;
        const terrainDefence = TERRAIN_PROPS[key]?.defense ?? 1;
        const improvement = String((tile as { improvement?: unknown }).improvement ?? '').toLowerCase();
        const fortress = improvement === 'fortress' || (tile as { fortress?: unknown }).fortress === true;
        const score = scoreGuardTile({
          terrainDefence,
          fortress,
          nearFriendlyCity: false,
          beachDistance: grid.chebyshevDistance(col, row, mission.waterTile.col, mission.waterTile.row),
          threatened: true,
        }) - grid.chebyshevDistance(col, row, mission.landTile.col, mission.landTile.row);
        if (score > bestScore) {
          bestScore = score;
          best = { col, row };
        }
      }
    }
    return best;
  }

  /**
   * `defenceOf` for every tile of the map, precomputed in one pass: each unit
   * adds its weight to the tiles within Chebyshev `radius` of it. Callers that
   * score many tiles in a row (`findInvasionBeach` walks every coastal tile on
   * a landmass) go from O(beaches × units) to O(units × radius² + beaches).
   *
   * Unit positions must not change between building and use; the grid is built
   * for the duration of a single synchronous planning pass.
   */
  private buildDefenceGrid(radius: number): number[][] {
    const map = this.gameEngine.map;
    const height = map?.height ?? 0;
    const width = map?.width ?? 0;
    const grid: number[][] = Array.from({ length: height }, () => new Array<number>(width).fill(0));
    for (const u of this.gameEngine.units) {
      if (u.isDefeated) continue;
      const power = Math.max(0, (u.attack ?? 0) + (u.defense ?? 0));
      if (power === 0) continue;
      const rowStart = Math.max(0, u.row - radius);
      const rowEnd = Math.min(height - 1, u.row + radius);
      const colStart = Math.max(0, u.col - radius);
      const colEnd = Math.min(width - 1, u.col + radius);
      for (let r = rowStart; r <= rowEnd; r++) {
        const rowValues = grid[r];
        for (let c = colStart; c <= colEnd; c++) {
          rowValues[c] += power;
        }
      }
    }
    return grid;
  }

  /** Defence of a tile from a grid produced by {@link buildDefenceGrid}. */
  private defenceAt(grid: number[][], anchor: { col: number; row: number }): number {
    return grid[anchor.row]?.[anchor.col] ?? 0;
  }

  /** food + production + trade of a tile, for weighing colonisable land. */
  private tileYieldAt(col: number, row: number): number {
    const tile = this.gameEngine.getTileAt(col, row) as {
      computedYields?: { food?: number; production?: number; trade?: number };
      terrainInfo?: { baseFood?: number; baseProduction?: number; baseTrade?: number };
    } | null;
    const computed = tile?.computedYields;
    if (computed) {
      return (computed.food ?? 0) + (computed.production ?? 0) + (computed.trade ?? 0);
    }
    const base = tile?.terrainInfo;
    if (!base) return 0;
    return (base.baseFood ?? 0) + (base.baseProduction ?? 0) + (base.baseTrade ?? 0);
  }

  /** A unit's combat weight, used to pick the strongest landing force. */
  private combatPowerOf(unit: Unit): number {
    return Math.max(0, (unit.attack ?? 0) * 2 + (unit.defense ?? 0));
  }

  /** How many land units a hull of this type can carry. */
  private engineTransportCapacity(type: string): number {
    return Math.max(1, UNIT_PROPS[String(type ?? '').trim().toLowerCase()]?.transportCapacity ?? 1);
  }

  /** The largest transport the civ has the technology to build. */
  private engineBestTransportCapacity(civId: number): number {
    const civ = this.gameEngine.civilizations?.[civId];
    if (!civ) return 1;
    let best = 1;
    for (const type of Object.keys(UNIT_PROPS)) {
      const props = UNIT_PROPS[type];
      if (!props?.naval || !props.transportCapacity) continue;
      // Submarines lift one warhead, not landing forces — never size an
      // invasion wave by them.
      if (!isSealiftHull(type, props)) continue;
      if (canBuildUnit(civ as never, type)) best = Math.max(best, props.transportCapacity);
    }
    return best;
  }

  /**
   * Board the landing force (as many units as the hull has room for) when the
   * ferry is alongside, then put the force ashore on the beach.
   *
   * One boarding per turn, one landing per turn: the hull has to sit next to
   * the beach, and `canUnloadFerry` only lets a unit off onto a tile it is
   * within one step of. A three-unit force therefore crosses in one trip and
   * walks off the beach over three turns, all onto the SAME tile — an amphibious
   * force has to be able to pile onto one beach.
   */
  private tryInvasionFerryAction(
    unit: Unit,
    mission: InvasionMission,
    storage?: PlayerTurnStorage,
  ): boolean {
    if (!mission.ferryId || unit.id !== mission.ferryId) return false;
    // The force is already ashore and marching on the city: this ferry has no
    // job left. Re-boarding it here shipped the invasion force back to sea.
    if (mission.stage === 'siege') return false;

    const cargoIds = this.ferryCargoIds(unit);
    // Bound to the engine: these are methods, so detaching them loses `this`.
    const canLoad = typeof this.gameEngine.canLoadFerry === 'function'
      ? (id: string) => this.gameEngine.canLoadFerry(unit.id, id)
      : null;
    const doLoad = typeof this.gameEngine.loadFerry === 'function'
      ? (id: string) => this.gameEngine.loadFerry(unit.id, id)
      : null;
    const canUnload = typeof this.gameEngine.canUnloadFerry === 'function'
      ? (col: number, row: number, id?: string) => this.gameEngine.canUnloadFerry(unit.id, col, row, id)
      : null;
    const doUnload = typeof this.gameEngine.unloadFerry === 'function'
      ? (col: number, row: number, id?: string) => this.gameEngine.unloadFerry(unit.id, col, row, id)
      : null;

    // Load the force — but only while still gathering it. Once the hull has
    // started unloading, re-running the boarding branch would pick the troops
    // back up off the beach it had just landed them on, and the cargo count
    // would oscillate for the rest of the mission.
    const gathering = mission.stage === 'gather';
    if (gathering && canLoad && doLoad && cargoIds.length < this.engineTransportCapacity(unit.type)) {
      // Board the next waiting troop that is standing next to the hull.
      for (const troopId of mission.troopIds) {
        const troop = this.gameEngine.units.find((u: Unit) => u.id === troopId && !u.isDefeated);
        if (!troop || troop.embarkedOn) continue;
        if (!canLoad(troop.id)) continue;
        doLoad(troop.id);
        // Cross once the hull is full OR once there is nobody left to collect —
        // otherwise a force smaller than the hull's capacity would sit at the
        // coast forever waiting for troops that will never come.
        const aboardNow = this.ferryCargoIds(unit);
        const anyoneLeft = mission.troopIds.some((id) => {
          if (aboardNow.includes(id)) return false;
          return this.gameEngine.units.some((u: Unit) => u.id === id && !u.isDefeated);
        });
        if (!anyoneLeft || aboardNow.length >= this.engineTransportCapacity(unit.type)) {
          mission.stage = 'sail';
        }
        this.setInvasionMission(storage, mission);
        this.gameEngine.log?.('ai', `Invasion — ${unit.type} boards with ${troop.type}`, {
          civilizationId: unit.civilizationId,
          action: 'invasion_load',
          unitId: unit.id,
          troopId: troop.id,
          aboard: this.ferryCargoIds(unit).length,
        });
        return true;
      }
      // Nothing more can board here. If at least one unit is aboard, cross with
      // what we have rather than sitting alongside forever.
      if (cargoIds.length === 0) return false;
      if (mission.stage !== 'sail') {
        mission.stage = 'sail';
        this.setInvasionMission(storage, mission);
      }
    }

    // Loaded: put a unit ashore on the beach — but only once the beach is
    // actually ours to land on.
    //
    // `canUnloadFerry` refuses an enemy standing ON the beach tile. That is not
    // the same as the beach being safe: a tile one step away is shooting at
    // anything that walks onto the sand, and an invasion that lands anyway dies
    // in the surf having achieved nothing. The hull therefore waits offshore
    // while anything hostile holds the beach or its approaches, and the warships
    // work the shore (see `chooseNavalDestination`'s beaching branch).
    if (!canUnload || !doUnload) return false;
    if (!this.beachIsClear(unit.civilizationId, mission.landTile)) {
      // Mark the stall so the fleet knows where to concentrate.
      this.gameEngine.log?.('ai', `Invasion — ${unit.type} holds offshore, beach not yet clear`, {
        civilizationId: unit.civilizationId,
        action: 'invasion_hold',
        unitId: unit.id,
        targetCol: mission.landTile.col,
        targetRow: mission.landTile.row,
      });
      return false;
    }
    if (!canUnload(mission.landTile.col, mission.landTile.row)) return false;
    const landedId = this.ferryCargoIds(unit).find((id) => canUnload(mission.landTile.col, mission.landTile.row, id))
      ?? this.ferryCargoIds(unit)[0];
    if (!landedId) return false;
    doUnload(mission.landTile.col, mission.landTile.row, landedId);
    // This unit is ashore for good: move it out of the waiting list so nothing
    // tries to board it again.
    mission.troopIds = mission.troopIds.filter((id) => id !== landedId);
    mission.landedIds.push(landedId);
    const cargoType = this.gameEngine.units.find((u: Unit) => u.id === landedId)?.type ?? 'unit';
    // The hull is empty and the force is ashore: the beach is taken.
    if (this.ferryCargoIds(unit).length === 0) {
      mission.stage = 'siege';
      mission.ferryId = null; // released, so the hull can be used for something else
    }
    this.setInvasionMission(storage, mission);
    this.gameEngine.log?.('ai', `Invasion — ${unit.type} lands the ${cargoType} at (${mission.landTile.col},${mission.landTile.row})`, {
      civilizationId: unit.civilizationId,
      action: 'invasion_unload',
      unitId: unit.id,
      troopId: landedId,
      remaining: this.ferryCargoIds(unit).length,
      targetCol: mission.landTile.col,
      targetRow: mission.landTile.row,
    });
    return true;
  }

  /**
   * Whether a beach is clear to land on, approaches included.
   *
   * "Clear" means no foreign unit on the beach tile or within one step of it,
   * and no foreign city on it. Deliberately the SAME rule as
   * `canUnloadFerry` — which refuses an occupant of any other civilization, at
   * war or not — because a check that is merely "hostile" reads a beach as safe
   * while a neighbour's spearman is standing on it, and the landing then fails
   * at the exact moment the fleet thought it had succeeded.
   *
   * The outer ring matters as much as the tile: `canUnloadFerry` only refuses
   * an enemy standing exactly on the landing tile, so without the ring check a
   * force walks onto the sand into a waiting spearman every single time.
   */
  private beachIsClear(civId: number, beach: { col: number; row: number }): boolean {
    for (const unit of this.gameEngine.units) {
      if (unit.isDefeated) continue;
      if (unit.civilizationId === civId) continue;
      const d = Math.max(Math.abs(unit.col - beach.col), Math.abs(unit.row - beach.row));
      if (d <= 1) return false;
    }
    // A foreign city on the beach is worse than a unit: it is a fortification,
    // and `canUnloadFerry` refuses it outright.
    const city = this.gameEngine.getCityAt(beach.col, beach.row);
    if (city && city.civilizationId !== civId) return false;
    return true;
  }

  /**
   * The next hostile on the same landmass as `from` — the one the landed force
   * can actually walk to.
   *
   * "Available from land" is deliberate. An enemy three tiles inland is an
   * objective the invasion can take; an enemy hull on the far side of the ocean
   * is not, and sending the fleet after the latter strands the troops the fleet
   * was brought along to support. Falls back to the nearest hostile of any kind
   * when the engine cannot tell us which landmass a tile belongs to.
   */
  private nextEnemyFromLand(
    from: { col: number; row: number },
    civId: number,
  ): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    const landmassId = (this.gameEngine as unknown as {
      getLandmassId?: (c: number, r: number) => number;
    }).getLandmassId;
    const sameLandmass = (col: number, row: number): boolean => {
      if (typeof landmassId !== 'function') return true;
      try {
        const a = landmassId(from.col, from.row);
        const b = landmassId(col, row);
        return a >= 0 && a === b;
      } catch {
        return true;
      }
    };

    let best: { col: number; row: number } | null = null;
    let bestDist = Infinity;
    const consider = (col: number, row: number): void => {
      if (!sameLandmass(col, row)) return;
      const d = grid.chebyshevDistance(from.col, from.row, col, row);
      if (d < bestDist) {
        bestDist = d;
        best = { col, row };
      }
    };

    for (const unit of this.gameEngine.units) {
      if (unit.isDefeated) continue;
      if (unit.civilizationId === civId) continue;
      if (!this.isHostileTo(civId, unit.civilizationId)) continue;
      if (UNIT_PROPS[unit.type]?.naval) continue; // ships are not a land objective
      consider(unit.col, unit.row);
    }
    for (const city of this.gameEngine.cities) {
      if (city.civilizationId === civId) continue;
      if (!this.isHostileTo(civId, city.civilizationId)) continue;
      consider(city.col, city.row);
    }
    return best;
  }

  /** The land units aboard a hull, tolerating a stub engine without the API. */
  private ferryCargoIds(ferry: Unit): string[] {
    const get = (this.gameEngine as { getFerryCargo?: (f: Unit) => string[] }).getFerryCargo;
    if (typeof get === 'function') return get.call(this.gameEngine, ferry);
    if (Array.isArray(ferry.cargoUnitIds)) return ferry.cargoUnitIds.filter(Boolean);
    return ferry.cargoUnitId ? [ferry.cargoUnitId] : [];
  }

  /**
   * Keep the civ's colony missions valid and (re)assign ferries, and plan NEW
   * ones while unclaimed islands await: up to `maxParallelColonies` islands
   * are seeded at once — each with its own settler and hull — instead of one
   * mission queueing behind another. A mission needs a live settler that can
   * reach a coast, an island neither rivals nor our own missions have claimed,
   * and either an idle ferry or the tech to build one (production orders it).
   */
  private updateColonyMission(civ: Civilization, storage?: PlayerTurnStorage): void {
    if (!storage || typeof this.gameEngine.getColonizableIslands !== 'function') return;

    const claimedBySelf = new Set<number>();
    const refreshed: ColonyMission[] = [];
    const roundValue = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    for (const mission of this.getColonyMissions(storage)) {
      const settler = this.gameEngine.units.find(
        (u: Unit) => u.id === mission.settlerId && !u.isDefeated,
      );
      const ferry = mission.ferryId
        ? this.gameEngine.units.find((u: Unit) => u.id === mission.ferryId && !u.isDefeated)
        : null;
      const islands = this.gameEngine.getColonizableIslands(civ.id);
      const island = islands.find((i) => i.landmassId === mission.targetLandmassId);
      const rendezvous = settler && !settler.embarkedOn
        ? this.findColonyRendezvous(settler)
        : null;
      // Landed: the settler stands on its island (unloaded last turn with no
      // moves left to found). Drop the mission so it founds normally in the
      // unit phase instead of waiting for a ferry it no longer needs.
      if (settler && !settler.embarkedOn && island
        && (this.gameEngine.getLandmassId?.(settler.col, settler.row) ?? -1) === mission.targetLandmassId) {
        continue;
      }
      if (!settler || !island || (mission.ferryId && !ferry) || (!settler.embarkedOn && !rendezvous)) {
        // The settler/ferry died, the island got settled, or the settler is
        // landlocked — abandon this mission; its sisters sail on.
        continue;
      }
      // Dead-end release: the island is on a cooldown (a hull already gave up
      // on it), NO idle transport is waiting and the civ cannot even BUILD one.
      // Holding the settler on the beach for a crossing nobody can ever make
      // sterilises both the settler and its guard for the rest of the game —
      // release them so they found or work somewhere productive. A civ that
      // can still produce hulls keeps its mission: the sealift demand is what
      // makes production order the ferry in the first place.
      const canBuildShipsNow = typeof this.gameEngine.civCanBuildShips === 'function'
        && this.gameEngine.civCanBuildShips(civ.id);
      const fail = this.seaMissionFailures(storage)[`col:${mission.targetLandmassId}`];
      if (!canBuildShipsNow && fail
        && this.seaMissionBlocked(
          fail, roundValue,
          this.idleTransportCount(civ.id, new Set(refreshed.map((m) => m.ferryId).filter(Boolean) as string[])),
          this.seaTroopCount(civ.id), this.civSailingKnown(civ.id),
        ).blocked) {
        this.gameEngine.log?.('ai', `Colony mission released — ${civ.name} settler free (island unreachable, no ferry possible)`, {
          civilizationId: civ.id, action: 'colony_release',
          settlerId: mission.settlerId, landmassId: mission.targetLandmassId,
        });
        continue;
      }
      // Re-resolve the best founding tile: the island's nearest beach is an
      // unload point, not a city site. Recomputing is deterministic, so the
      // mission tracks the best tile even as exploration reveals more.
      const site = this.findBestColonySite(mission.targetLandmassId);
      mission.landTile = site?.landTile ?? island.landTile;
      mission.waterTile = site?.waterTile ?? island.waterTile;
      if (!mission.ferryId) {
        const idle = this.findIdleFerry(civ.id, refreshed);
        if (idle) mission.ferryId = idle.id;
      }
      claimedBySelf.add(mission.targetLandmassId);
      refreshed.push(mission);
    }
    this.saveColonyMissions(storage, refreshed);

    // ── Plan: seed further islands in parallel while settlers/hulls allow ───
    const canBuildShips = typeof this.gameEngine.civCanBuildShips === 'function'
      && this.gameEngine.civCanBuildShips(civ.id);
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const failures = this.seaMissionFailures(storage);
    const sailingKnown = this.civSailingKnown(civ.id);
    while (refreshed.length < this.maxParallelColonies(civ.id)) {
      const reservedSettlers = new Set(refreshed.map((m) => m.settlerId));
      const idleFerry = this.findIdleFerry(civ.id, refreshed);
      if (!idleFerry && !canBuildShips) break;

      // Candidate islands, best first: ranked exactly like
      // `chooseColonyTarget` did (size vs sailing time vs founding-tile yield),
      // then filtered by the two gates the old version lacked:
      //   cooldown  — an island a hull recently failed to close on is left
      //               alone unless the fleet state changed (that is what kept
      //               the 522 colony-plan/abandon pairs churning);
      //   reach     — an idle hull that cannot SAIL to the island's staging
      //               water tile is sent nowhere: a mission whose ferry path
      //               does not exist is not a mission.
      const idleFerries = this.idleTransportCount(civ.id, new Set([idleFerry?.id].filter(Boolean) as string[]));
      const troopCount = this.seaTroopCount(civ.id);
      const ordered = this.gameEngine.getColonizableIslands(civ.id)
        .map((island) => {
          const site = this.findBestColonySite(island.landmassId);
          const landTile = site?.landTile ?? island.landTile;
          const waterTile = site?.waterTile ?? island.waterTile;
          const score = scoreColonyIsland({
            size: island.size,
            distance: island.distance,
            siteYield: site?.siteYield ?? 0,
          });
          return { island, landTile, waterTile, score };
        })
        .sort((a, b) => b.score - a.score)
        .filter((pick) => {
          if (claimedBySelf.has(pick.island.landmassId)) return false;
          const fail = failures[`col:${pick.island.landmassId}`];
          return !fail
            || !this.seaMissionBlocked(fail, roundNumber, idleFerries, troopCount, sailingKnown).blocked;
        });

      let planned: (typeof ordered)[number] | null = null;
      let plannedSettler: Unit | null = null;
      // Same eligibility the old planner used: settlers already standing on an
      // unsettled island are excluded (founding is their job), so only ones on
      // home/claimed landmasses are shipping candidates.
      if (ordered.length > 0) {
        const islandMasses = new Set(ordered.map((p) => p.island.landmassId));
        const settler = this.findColonySettler(civ.id, reservedSettlers, islandMasses);
        const rendezvous = settler ? this.findColonyRendezvous(settler) : null;
        if (settler && rendezvous) {
          for (const pick of ordered) {
            if (idleFerry && !this.navalReachable(idleFerry, pick.waterTile)) continue;
            planned = pick;
            plannedSettler = settler;
            break;
          }
        }
      }
      if (!planned || !plannedSettler) break;
      const { island, landTile, waterTile } = planned;
      const newMission: ColonyMission = {
        settlerId: plannedSettler.id,
        ferryId: idleFerry?.id ?? null,
        targetLandmassId: island.landmassId,
        landTile,
        waterTile,
        stage: 'gather',
      };
      refreshed.push(newMission);
      claimedBySelf.add(island.landmassId);
      this.saveColonyMissions(storage, refreshed);
      if (refreshed.length > 1) {
        this.gameEngine.log?.('ai', `Colony parallel — ${civ.name} seeds ${refreshed.length} islands at once`, {
          civilizationId: civ.id,
          action: 'colony_parallel',
          count: refreshed.length,
          settlerId: plannedSettler.id,
          landmassId: island.landmassId,
        });
      }
      this.gameEngine.log?.('ai', `Colony mission — ${civ.name} targets a ${island.size}-tile island`, {
        civilizationId: civ.id,
        action: 'colony_mission',
        settlerId: plannedSettler.id,
        landmassId: island.landmassId,
        targetCol: landTile.col,
        targetRow: landTile.row,
      });
    }
  }

  /**
   * An own ferry with room aboard and nothing to carry. Capacity, not "any
   * cargo": a hull with 2 of 3 slots filled is still in use, but one holding a
   * single settler can take a second passenger if a mission wants one. Hulls
   * already claimed by a colony mission (or the invasion mission) are NOT idle
   * — handing one hull to two missions sailed neither settler anywhere.
   */
  private findIdleFerry(civId: number, colonyMissions?: ColonyMission[]): Unit | null {
    const claimed = new Set<string>();
    for (const m of colonyMissions ?? this.getColonyMissions(this.gameEngine.getPlayerStorage?.(civId))) {
      if (m.ferryId) claimed.add(m.ferryId);
    }
    try {
      const invasion = this.getInvasionMission(this.gameEngine.getPlayerStorage?.(civId));
      if (invasion?.ferryId) claimed.add(invasion.ferryId);
    } catch { /* storage shape varies in tests */ }
    return this.gameEngine.units.find((u: Unit) => {
      if (u.civilizationId !== civId || u.type !== 'ferry' || u.isDefeated) return false;
      if (u.embarkedOn) return false;
      if (claimed.has(u.id)) return false;
      return this.ferryCargoIds(u).length < this.engineTransportCapacity(u.type);
    }) ?? null;
  }

  /**
   * An own settler available to be shipped to a new island: idle, reachable
   * coast, not already reserved by a sister mission — and not already standing
   * on an unsettled island (it landed: founding is its job, and reserving it
   * for another ferry ride means the island city is never founded).
   */
  private findColonySettler(
    civId: number,
    reservedSettlerIds?: Set<string>,
    settledLandmasses?: Set<number>,
  ): Unit | null {
    return this.gameEngine.units.find(
      (u: Unit) => u.civilizationId === civId
        && u.type === 'settler'
        && !u.isDefeated
        && !u.embarkedOn
        && !u.workTarget
        && !reservedSettlerIds?.has(u.id)
        && (settledLandmasses == null
          || !settledLandmasses.has(this.gameEngine.getLandmassId?.(u.col, u.row) ?? -1)),
    ) ?? null;
  }

  /**
   * How many colony settlers this civ still needs spawned: parallel missions
   * want one settler each, and a mission holding no live settler is a hull
   * with nobody to carry. Public for production: it sizes the settler corps.
   */
  colonySettlerShortfall(civilizationId: number): number {
    try {
      if (typeof this.gameEngine.getColonizableIslands !== 'function') return 0;
      if (!this.engineCanBuildShips(civilizationId)) return 0;
      const storage = this.gameEngine.getPlayerStorage?.(civilizationId);
      const missions = this.getColonyMissions(storage);
      const islands = this.gameEngine.getColonizableIslands(civilizationId);
      const desired = Math.min(this.maxParallelColonies(civilizationId), islands.length);
      const covered = missions.filter((m) =>
        this.gameEngine.units.some((u: Unit) => u.id === m.settlerId && !u.isDefeated),
      ).length;
      // Missions already holding a live settler need none; islands beyond the
      // parallel cap need none either (no mission will claim them yet).
      return Math.max(0, desired - covered);
    } catch {
      return 0;
    }
  }

  /**
   * Whether a settler can walk to its civ's cities (same landmass as at least
   * one of them). Offshore settlers cannot commute to home fields: every
   * works assignment below assumes walkability, so without this gate an
   * island settler is ordered onto a mainland field, marches to the nearest
   * shore, and stalls there instead of founding.
   */
  private settlerSharesLandmassWithCities(unit: Unit): boolean {
    try {
      for (const city of this.gameEngine.cities ?? []) {
        if ((city as City).civilizationId !== unit.civilizationId) continue;
        if (this.areLandConnected(unit.col, unit.row, (city as City).col, (city as City).row)) return true;
      }
    } catch { /* stub engine */ }
    return false;
  }

  /**
   * Where the mission settler waits for the ferry: its own tile when it is
   * already on the coast, otherwise the safest near coastal land tile on the
   * SAME landmass (a settler can only walk there). Safety first: a rendezvous
   * next to an enemy patrol is a dead settler, so among the nearest coastal
   * tiles the one with no hostiles nearby wins over the merely closest one.
   */
  private findColonyRendezvous(unit: Unit): { col: number; row: number } | null {
    if (this.gameEngine.findAdjacentOcean?.(unit.col, unit.row)) {
      return { col: unit.col, row: unit.row };
    }
    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    if (!map || !grid) return null;
    // Hostile positions, gathered once: everything the waiting (unescorted)
    // settler must be kept away from while it stands on the shore.
    const hostiles: Array<{ col: number; row: number }> = [];
    try {
      for (const u of this.gameEngine.units) {
        if (u.isDefeated || u.civilizationId === unit.civilizationId) continue;
        if (this.isHostileTo(unit.civilizationId, u.civilizationId)) {
          hostiles.push({ col: u.col, row: u.row });
        }
      }
    } catch { /* stub engine */ }
    const radius = 20;
    const candidates: Array<{ col: number; row: number; dist: number }> = [];
    for (let dc = -radius; dc <= radius; dc++) {
      for (let dr = -radius; dr <= radius; dr++) {
        const col = unit.col + dc;
        const row = unit.row + dr;
        if (!grid.isValidSquare(col, row)) continue;
        const tile = this.gameEngine.getTileAt(col, row);
        if (!tile) continue;
        const key = String(tile.type ?? tile.terrain ?? '').trim().toLowerCase();
        if (key === 'ocean' || key === 'lake') continue;
        if (!this.areLandConnected(unit.col, unit.row, col, row)) continue;
        if (!this.gameEngine.findAdjacentOcean?.(col, row)) continue;
        candidates.push({ col, row, dist: grid.squareDistance(unit.col, unit.row, col, row) });
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.dist - b.dist);
    // Nearest handful by feet, safest by hostiles: a short walk past enemies
    // loses the settler, a slightly longer walk to a quiet beach keeps it.
    let best: { col: number; row: number } | null = null;
    let bestScore = Infinity;
    for (const c of candidates.slice(0, 8)) {
      let near = 0;
      for (const h of hostiles) {
        if (grid.squareDistance(c.col, c.row, h.col, h.row) <= 4) near++;
      }
      const score = c.dist + near * 10;
      if (score < bestScore) {
        bestScore = score;
        best = { col: c.col, row: c.row };
      }
    }
    return best;
  }

  /**
   * The best founding tile on a colony island: high yields first (a city lives
   * on food and shields), high ground second (hills defend the newborn city),
   * and it must touch water or the ferry cannot unload onto it.
   */
  private findBestColonySite(landmassId: number): { landTile: { col: number; row: number }; waterTile: { col: number; row: number }; siteYield: number } | null {
    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    if (!map || !grid) return null;
    let best: { landTile: { col: number; row: number }; waterTile: { col: number; row: number }; siteYield: number; score: number } | null = null;
    for (let row = 0; row < (map.height ?? 0); row++) {
      for (let col = 0; col < (map.width ?? 0); col++) {
        if (this.gameEngine.getLandmassId?.(col, row) !== landmassId) continue;
        const tile = this.gameEngine.getTileAt(col, row);
        if (!tile) continue;
        const key = String(tile.type ?? tile.terrain ?? '').trim().toLowerCase();
        if (key === 'ocean' || key === 'lake') continue;
        if (this.gameEngine.getCityAt(col, row)) continue;
        const water = this.gameEngine.findAdjacentOcean?.(col, row);
        if (!water) continue;
        if (grid.chebyshevDistance(water.col, water.row, col, row) > 1) continue;
        const siteYield = this.tileYieldAt(col, row);
        const defence = TERRAIN_PROPS[key]?.defense ?? 1;
        const score = siteYield * 2 + defence * 2;
        if (!best || score > best.score) {
          best = { landTile: { col, row }, waterTile: water, siteYield, score };
        }
      }
    }
    return best;
  }

  /**
   * Which island to seed: scored by size against sailing time, with the
   * prospective founding tile's yields breaking ties. Returns the island plus
   * its best founding/unload tiles (falling back to the probe's nearest-beach
   * tiles when no better site scans).
   */
  /** Board/unload the mission settler when the ferry is in position. */  private tryColonyFerryAction(
    unit: Unit,
    mission: ColonyMission,
    storage?: PlayerTurnStorage,
  ): boolean {
    if (!mission.ferryId || unit.id !== mission.ferryId) return false;
    const aboard = this.ferryCargoIds(unit);
    const settler = this.gameEngine.units.find(
      (u: Unit) => u.id === mission.settlerId && !u.isDefeated,
    );
    if (!settler) return false;
    if (!aboard.includes(settler.id)) {
      if (aboard.length >= this.engineTransportCapacity(unit.type)) return false;
      if (typeof this.gameEngine.canLoadFerry === 'function'
          && this.gameEngine.canLoadFerry(unit.id, settler.id)) {
        this.gameEngine.loadFerry(unit.id, settler.id);
        mission.stage = 'sail';
        // Mission object lives in the missions array by reference: the stage
        // change is already stored, no save call needed.
        this.gameEngine.log?.('ai', `Colony ferry loaded ${settler.type}`, {
          civilizationId: unit.civilizationId, action: 'colony_load', unitId: unit.id,
        });
        return true;
      }
      return false;
    }
    if (typeof this.gameEngine.canUnloadFerry === 'function'
        && this.gameEngine.canUnloadFerry(unit.id, mission.landTile.col, mission.landTile.row, settler.id)) {
      this.gameEngine.unloadFerry(unit.id, mission.landTile.col, mission.landTile.row, settler.id);
      // Only THIS mission completes: sister missions seeding other islands
      // sail on with their own settlers and hulls.
      this.removeColonyMission(storage, mission);
      this.gameEngine.log?.('ai', `Colony ferry landed a settler on the island`, {
        civilizationId: unit.civilizationId, action: 'colony_unload', unitId: unit.id,
        targetCol: mission.landTile.col, targetRow: mission.landTile.row,
      });
      return true;
    }
    return false;
  }

  /** Nearest deep-ocean tile to a position (ferry staging when no coast yet). */
  private findNearestOceanTo(col: number, row: number, radius = 12): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    let best: { col: number; row: number } | null = null;
    let bestDist = Infinity;
    for (let dc = -radius; dc <= radius; dc++) {
      for (let dr = -radius; dr <= radius; dr++) {
        const c = col + dc;
        const r = row + dr;
        if (!grid.isValidSquare(c, r)) continue;
        const tile = this.gameEngine.getTileAt(c, r);
        if (!tile) continue;
        if (String(tile.type ?? tile.terrain ?? '').trim().toLowerCase() !== 'ocean') continue;
        const dist = grid.squareDistance(col, row, c, r);
        if (dist < bestDist) {
          bestDist = dist;
          best = { col: c, row: r };
        }
      }
    }
    return best;
  }

  /**
   * Fishing ground for a Fisher Boat without a route: the ground the
   * FisherEconomics equation picks for its home city. A net on a tile the city
   * cannot work, or a ground whose round trip eats the catch, is not worth the
   * upkeep — but a rich ground further out can be, and the equation compares
   * exactly that. Falls back to the nearest known fish when the boat has no
   * home city (it will acquire one at the next unload).
   */
  private findFishingGround(unit: Unit): { col: number; row: number } | null {
    const home = this.resolveFishingHomeCity(unit);
    if (home) {
      const ground = bestFishingGround(this.gameEngine, home);
      if (ground) return { col: ground.col, row: ground.row };
    }

    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    // Same restrictions the deploy gate enforces: never head for a ground a
    // city works or another boat already owns.
    const workedTiles = typeof this.gameEngine.getWorkedTileKeys === 'function'
      ? this.gameEngine.getWorkedTileKeys()
      : null;
    const takenGrounds = typeof this.gameEngine.getFishingGroundKeys === 'function'
      ? this.gameEngine.getFishingGroundKeys()
      : null;
    let best: { col: number; row: number } | null = null;
    let bestDist = Infinity;
    const width = grid.width ?? 0;
    const height = grid.height ?? 0;
    for (let col = 0; col < width; col++) {
      for (let row = 0; row < height; row++) {
        const tile = this.gameEngine.getTileAt(col, row);
        const resource = String((tile as { resource?: string } | null)?.resource ?? '').toLowerCase();
        if (resource !== 'fish') continue;
        const key = `${col},${row}`;
        if (workedTiles?.has(key) || takenGrounds?.has(key)) continue;
        if (typeof this.gameEngine.isExploredByPlayer === 'function'
            && !this.gameEngine.isExploredByPlayer(unit.civilizationId, col, row)) {
          continue;
        }
        const dist = grid.chebyshevDistance(unit.col, unit.row, col, row);
        if (dist < bestDist) {
          bestDist = dist;
          best = { col, row };
        }
      }
    }
    return best;
  }

  /**
   * The city a Fisher Boat unloads into: its registered home port, or the
   * nearest own city when it has none yet (matches GameEngine.getFishingHomeCity).
   */
  private resolveFishingHomeCity(unit: Unit): City | null {
    if (unit.homeCityId) {
      const home = this.gameEngine.cities.find(
        (c: City) => c.id === unit.homeCityId && c.civilizationId === unit.civilizationId,
      );
      if (home) return home;
    }
    let best: City | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const city of this.gameEngine.cities) {
      if (city.civilizationId !== unit.civilizationId) continue;
      const distance = this.gameEngine.squareGrid?.squareDistance(
        city.col, city.row, unit.col, unit.row,
      ) ?? Number.POSITIVE_INFINITY;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = city;
      }
    }
    return best;
  }

  /**
   * Whether `otherCivId` may be attacked by `unit`'s civ: a civ we are at war
   * with, or the barbarian faction (always hostile), or the nomad tribe when
   * it has turned or our war plan names it (see
   * `AIUtility.isHostileTo`, which owns the rule). A missing
   * `diplomacyManager` means the engine cannot declare war either, so nothing
   * is hostile — naval units then stay home instead of picking fights that
   * would kill them (a Ferry has 0 attack and always loses a sea fight).
   */
  private isHostileTo(unitCivId: number, otherCivId: number | null | undefined): boolean {
    return AIUtility.isHostileTo(this.gameEngine, unitCivId, otherCivId);
  }

  /**
   * Is THAT unit a member of the neutral tribe we must not strike? True for a
   * nomad camp that is neither angry nor named by our war plan — the AI walks
   * around it instead of through it, because `moveUnit` resolves entering an
   * occupied tile as combat and an unprovoked blow on a peaceful camp is taken
   * as first blood (the tribe goes angry and raids the court that drew it).
   * Real rivals are unaffected: they are struck exactly as before.
   */
  private isPeacefulNomad(unitCivId: number, otherCivId: number | null | undefined): boolean {
    return otherCivId === NOMAD_CIV_ID
      && !AIUtility.isHostileTo(this.gameEngine, unitCivId, otherCivId);
  }

  /**
   * The AI's one way onto a tile. It refuses to step where a NEUTRAL nomad
   * camp stands — entering an occupied tile resolves as combat, and first
   * blood turns the tribe angry at whoever drew it, so a path the AI merely
   * WALKED must never start that fight — and answers with the same blocked
   * result `moveUnit` would, so every caller's existing handling (blacklist
   * the tile, clear the route, skip the unit) applies unchanged. A deliberate
   * attack never comes through here: it is a target the AI chose, which the
   * hostility gate already cleared.
   */
  private moveAsAI(unit: Unit, col: number, row: number): ReturnType<GameEngine['moveUnit']> {
    const occupant = this.gameEngine.getUnitAt(col, row);
    if (occupant && this.isPeacefulNomad(unit.civilizationId, occupant.civilizationId)) {
      return { success: false, reason: 'neutral_nomad_camp' } as ReturnType<GameEngine['moveUnit']>;
    }
    return this.gameEngine.moveUnit(unit.id, col, row);
  }

  /**
   * A water tile a naval unit can actually sail to, at (col,row) or right
   * next to it. A ship can never path onto a land city square
   * (Pathfinding.getMovementCost returns Infinity), so handing it a city tile
   * made it stall on `no_path` every turn. A tile that is already water is
   * returned as-is so a hunt aims at the hull, not at a neighbouring square.
   */
  private navigableWaterAt(col: number, row: number): { col: number; row: number } | null {
    const key = String(this.gameEngine.getTileAt(col, row)?.type ?? '').trim().toLowerCase();
    if (key === 'ocean' || key === 'river') return { col, row };
    // A river-only shore (or a hull parked inside a coastal city) has no
    // deep-ocean neighbour; fall back to the closest navigable water.
    const adjacent = typeof this.gameEngine.findAdjacentOcean === 'function'
      ? this.gameEngine.findAdjacentOcean(col, row)
      : null;
    if (adjacent) return adjacent;
    return this.findNearestOceanTo(col, row);
  }

  /**
   * A naval unit's target, in priority order:
   *   1. a fishing bay for a hull assigned to a raid station (and its
   *      fisher boats while they are in sight),
   *   2. the nearest enemy ship of a civ we are at war with (sea control),
   *   3. a water tile next to a known enemy city we are at war with
   *      (blockade / escort the invasion),
   *   4. unexplored open water, then any nearby water (patrol/exploration).
   *
   * Every branch is gated on `isHostileTo`: without that gate a Ferry sailed
   * to the nearest foreign hull and attacked it, and `combatUnit` auto-declares
   * war — so the fleet started wars nobody planned and died doing it (a 417
   * round naval game: 62 ship-on-ship attacks, 58 ships lost of 86 built, 10
   * of 129 wars started by a transport ramming a transport at peace).
   */
  /**
   * Where a hull should sail this turn.
   *
   * The objective comes from `chooseNavalDestination`; this wrapper watches
   * whether the hull is actually getting there. A hull that stops closing on
   * its destination is not going to arrive — the beach is walled off, the
   * anchorage is full of other hulls, the settler will never reach a boardable
   * tile — and re-issuing the same unreachable tile every turn is what made
   * transports sit in a circle off one island forever. When that happens the
   * hull gives the objective up and sails somewhere else.
   */
  private chooseNavalTarget(unit: Unit): { col: number; row: number } | null {
    const target = this.chooseNavalDestination(unit);
    if (!target) return null;
    return this.hullIsClosing(unit, target)
      ? target
      : this.retargetStalledHull(unit, target);
  }

  /**
   * Whether this hull reduced its distance to its destination since last turn,
   * tolerating a single blocked turn (a hull routinely cannot move on the turn
   * it finishes loading or unloading).
   */
  private hullIsClosing(unit: Unit, target: { col: number; row: number }): boolean {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return true;
    const memory = this.navalMemoryFor(unit.civilizationId);
    const dist = grid.squareDistance(unit.col, unit.row, target.col, target.row);
    const previous = memory.intentFor(unit.id);
    // Holding station over an empty fishing bay is intentional, not a stalled
    // approach. Without this exemption the stall detector fires after two
    // turns and `retargetStalledHull` sails the raider 12+ tiles away, so it is
    // nowhere near the bay when the next crop of fisher boats appears.
    const station = memory.fishingRaidStationForShip(unit.id);
    const stationWater = station ? this.navigableWaterAt(station.col, station.row) : null;
    const loitering = !!stationWater && stationWater.col === target.col && stationWater.row === target.row;
    let stalled = 0;
    if (previous && previous.col === target.col && previous.row === target.row) {
      stalled = loitering || dist < previous.dist ? 0 : previous.stalled + 1;
    }
    // The intent — including where the hull was standing and whether it was
    // loaded — used to be written onto `unit._navalIntent`, which put AI
    // bookkeeping inside a unit the save serialiser copies. It lives in the
    // civ's naval memory now, so it is prunable and never saved.
    memory.setIntent(unit.id, {
      col: target.col,
      row: target.row,
      fromCol: unit.col,
      fromRow: unit.row,
      dist,
      stalled,
      loaded: isSealiftHull(unit.type, UNIT_PROPS[unit.type])
        ? this.ferryCargoIds(unit).length > 0
        : undefined,
    });
    return stalled < NAVAL_STALL_TURNS;
  }

  /**
   * The civ's sea-mission failure book, created lazily in `turnData`.
   *
   * Keyed by mission type and target (`col:<landmassId>` / `inv:<cityId>`).
   * Lives in `turnData` like every other AI memory so a save carries it and a
   * round boundary wipes nothing; bounded by the number of coasts a civ knows,
   * and every entry is one round older than the round it was written in.
   */
  private seaMissionFailures(storage?: PlayerTurnStorage): Record<string, SeaMissionFailure> {
    if (!storage) return {};
    const turnData = storage.turnData as Record<string, unknown>;
    if (!turnData.seaMissionFailures || typeof turnData.seaMissionFailures !== 'object') {
      turnData.seaMissionFailures = {};
    }
    return turnData.seaMissionFailures as Record<string, SeaMissionFailure>;
  }

  /**
   * How many of this civ's transports are idle AND have free space — the same
   * count the planner sees, so "changed circumstances" reads exactly the fleet
   * a new mission would sail with. Any hull part of a live mission is not idle.
   */
  private idleTransportCount(civId: number, reservedIds: Set<string> = new Set()): number {
    let count = 0;
    for (const u of this.gameEngine.units) {
      if (u.civilizationId !== civId || u.isDefeated || u.embarkedOn) continue;
      const props = UNIT_PROPS[u.type];
      if (!props?.naval || (props.transportCapacity ?? 0) <= 0) continue;
      if (reservedIds.has(u.id)) continue;
      if (this.ferryCargoIds(u).length >= this.engineTransportCapacity(u.type)) continue;
      count++;
    }
    return count;
  }

  /** Combat troops this civ could put into a landing force (cheap census). */
  private seaTroopCount(civId: number): number {
    return this.gameEngine.units.filter(
      (u: Unit) => u.civilizationId === civId && !u.isDefeated && this.isCombatUnit(u),
    ).length;
  }

  /**
   * Whether the civ can even consider sailing this round: knowing the sailing
   * tech is the hard floor for a ferry. Cheap enough to re-read each round.
   */
  private civSailingKnown(civId: number): boolean {
    const civ = this.gameEngine.civilizations?.[civId];
    if (!civ) return false;
    if (civ.technologies?.length) return civ.technologies.includes('sailing');
    // Fallback: what production would refuse anyway.
    return this.engineCanBuildShips(civId);
  }

  /**
   * Whether the target of a failed sea mission is still blocked.
   *
   * Unblocked when the cooldown has run out — but sooner when the state that
   * decides reachability improved: an extra transport, a bigger landing force,
   * or a sailing tech arriving can turn yesterday's impossible river into
   * today's doable crossing. A failure streak only ever lengthens the lull,
   * never blocks unconditionally: the planner's job is still to plan, this only
   * stops it from whispering the same unreachable mission eleven rounds in a
   * row.
   */
  private seaMissionBlocked(
    failures: SeaMissionFailure,
    roundNumber: number,
    idleFerries: number,
    troopCount: number,
    sailingKnown: boolean,
  ): { blocked: boolean; reason: 'cooldown' | 'changed' | 'ready' } {
    const changed =
      idleFerries > failures.ferries ||
      troopCount > failures.troops ||
      (sailingKnown && !failures.sailing);
    if (changed) return { blocked: false, reason: 'changed' };
    const lull = SEA_MISSION_COOLDOWN_ROUNDS * Math.max(1, failures.failures);
    const round = roundNumber - failures.round;
    return { blocked: round < lull, reason: round < lull ? 'cooldown' : 'ready' };
  }

  /** Record that a hull could not close on this sea-mission target. */
  private recordSeaMissionFailure(
    storage: PlayerTurnStorage | undefined,
    key: string,
    idleFerries: number,
    troopCount: number,
    sailingKnown: boolean,
  ): void {
    const failures = this.seaMissionFailures(storage);
    const previous = failures[key];
    failures[key] = {
      round: this.gameEngine.roundManager?.getRoundNumber?.() ?? 0,
      ferries: idleFerries,
      troops: troopCount,
      sailing: sailingKnown,
      failures: (previous?.failures ?? 0) + 1,
    };
  }

  /**
   * A hull that cannot reach its objective: release the claim that was pinning
   * it there, and send it to water a real distance away.
   *
   * Releasing the claim matters as much as moving. A colony mission reserves a
   * settler AND an island; keeping either after the hull has proved it cannot
   * deliver means the settler stands on a coast forever while the island stays
   * off-limits to every other civ — one unreachable rock quietly sterilising a
   * whole archipelago.
   */
  private retargetStalledHull(
    unit: Unit,
    stuck: { col: number; row: number },
  ): { col: number; row: number } | null {
    const storage = this.gameEngine.getPlayerStorage?.(unit.civilizationId);
    const colony = this.getColonyMissionForFerry(storage, unit.id);
    if (colony) {
      // Remember the rock the hull could not close on. Without this the planner
      // resets next round, re-plans the same island, the hull gives up again —
      // the 522-abandon churn this cooldown closes.
      const idleFerries = this.idleTransportCount(unit.civilizationId, new Set([unit.id]));
      this.recordSeaMissionFailure(
        storage, `col:${colony.targetLandmassId}`, idleFerries, this.seaTroopCount(unit.civilizationId),
        this.civSailingKnown(unit.civilizationId),
      );
      this.removeColonyMission(storage, colony);
      this.gameEngine.log?.('ai', `Colony abandoned — ${unit.type} cannot reach the island`, {
        civilizationId: unit.civilizationId, action: 'colony_abandon',
        unitId: unit.id, targetCol: stuck.col, targetRow: stuck.row,
      });
    }
    const invasion = this.getInvasionMission(storage);
    if (invasion?.ferryId === unit.id) {
      const idleFerries = this.idleTransportCount(unit.civilizationId, new Set([unit.id]));
      this.recordSeaMissionFailure(
        storage, `inv:${invasion.targetCityId}`, idleFerries, this.seaTroopCount(unit.civilizationId),
        this.civSailingKnown(unit.civilizationId),
      );
      this.clearInvasionMission(storage);
    }
    this.navalMemoryFor(unit.civilizationId).clearIntent(unit.id);

    const elsewhere = this.findDistantNavalWater(unit, stuck, NAVAL_RETARGET_MIN_DISTANCE);
    if (elsewhere) {
      debugLog(`[AI] Hull ${unit.id} stalled on (${stuck.col},${stuck.row}) — sailing elsewhere to (${elsewhere.col},${elsewhere.row})`);
      return elsewhere;
    }
    return this.findNavalPatrolTarget(unit);
  }

  /** Navigable water at least `minDistance` from `avoid`, unknown water first. */
  private findDistantNavalWater(
    unit: Unit,
    avoid: { col: number; row: number },
    minDistance: number,
  ): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    const map = this.gameEngine.map;
    if (!grid || !map) return null;
    const explored = this.gameEngine.getPlayerStorage?.(unit.civilizationId)?.explored;

    const unknown: Array<{ col: number; row: number }> = [];
    const known: Array<{ col: number; row: number }> = [];
    for (let radius = minDistance; radius <= minDistance + 16; radius++) {
      for (let dc = -radius; dc <= radius; dc++) {
        for (let dr = -radius; dr <= radius; dr++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== radius) continue;
          const col = unit.col + dc;
          const row = unit.row + dr;
          if (!grid.isValidSquare(col, row)) continue;
          if (grid.squareDistance(col, row, avoid.col, avoid.row) < minDistance) continue;
          const key = String(this.gameEngine.getTileAt(col, row)?.type ?? '').trim().toLowerCase();
          if (key !== 'ocean' && key !== 'river') continue;
          if (this.gameEngine.getUnitAt(col, row)) continue;
          if (this.isAdjacentToHostileCity(unit, { col, row })) continue;
          if (!explored || explored[row * map.width + col] !== true) unknown.push({ col, row });
          else known.push({ col, row });
        }
      }
      if (unknown.length >= 4 || known.length >= 4) break;
    }

    const pool = unknown.length > 0 ? unknown : known;
    if (pool.length === 0) return null;
    return pool[this.hullChoiceIndex(unit.id, pool.length)];
  }

  private chooseNavalDestination(unit: Unit): { col: number; row: number } | null {
    if (!this.gameEngine.squareGrid) return null;

    const storage = this.gameEngine.getPlayerStorage?.(unit.civilizationId);

    // A ferry on an invasion runs its invasion route, not its patrol: sit next
    // to the waiting troop, then cross to the landing beach with it aboard.
    // Once the troop is ashore (`siege`) the ferry is free again — without this
    // stage check it kept steering to `findAdjacentOcean(ownTroop)` and then
    // held that water tile forever.
    const invasion = this.getInvasionMission(storage);
    if (invasion?.ferryId === unit.id && invasion.stage !== 'siege') {
      if (this.ferryCargoIds(unit).length > 0) return invasion.waterTile;
      // Empty hull: come alongside the rendezvous to collect the force.
      const troops = invasion.troopIds
        .map((id) => this.gameEngine.units.find((u: Unit) => u.id === id && !u.isDefeated && !u.embarkedOn))
        .filter((u): u is Unit => !!u);
      const gatheringPoint = troops[0] ?? { col: invasion.rendezvous.col, row: invasion.rendezvous.row };
      const alongside = this.gameEngine.findAdjacentOcean?.(gatheringPoint.col, gatheringPoint.row)
        ?? this.gameEngine.findAdjacentOcean?.(invasion.rendezvous.col, invasion.rendezvous.row);
      if (alongside) return alongside;
      const nearestWater = this.findNearestOceanTo(gatheringPoint.col, gatheringPoint.row);
      if (nearestWater) return nearestWater;
      return invasion.waterTile;
    }

    // A warship with an invasion pending and an uncleared beach goes to the
    // beach. This is what makes "clear the beach FIRST" a real sequence rather
    // than a comment: the ferry holds offshore (see `tryInvasionFerryAction`)
    // and the fleet concentrates on the approaches until nothing hostile is
    // left standing on them. Only fighting hulls — a transport has no business
    // parking under a shore battery.
    if (invasion && invasion.stage !== 'siege' && (unit.attack ?? 0) > 0) {
      const beach = invasion.landTile;
      if (beach && !this.beachIsClear(unit.civilizationId, beach)) {
        const offBeach = this.navigableWaterAt(beach.col, beach.row)
          ?? this.gameEngine.findAdjacentOcean?.(beach.col, beach.row);
        if (offBeach) return offBeach;
      }
    }

    // Beach clear and the force ashore (`siege`): the released hulls follow the
    // advance. "Available from land" is the rule here — the fleet exists to
    // support troops that have to WALK to their objective, so the next target is
    // the next hostile on the same landmass as the beachhead, not the nearest
    // enemy hull anywhere on the ocean. The troops pick the target; the fleet
    // keeps up with them.
    if (invasion && invasion.stage === 'siege' && (unit.attack ?? 0) > 0) {
      const nextEnemy = this.nextEnemyFromLand(invasion.landTile, unit.civilizationId);
      if (nextEnemy) {
        const offEnemy = this.navigableWaterAt(nextEnemy.col, nextEnemy.row);
        if (offEnemy) return offEnemy;
      }
    }

    // A ferry on a colony mission ignores the war and runs its route.
    const mission = this.getColonyMissionForFerry(storage, unit.id);
    if (mission) {
      if (this.ferryCargoIds(unit).length > 0) {
        return mission.waterTile; // sail the settler to the island
      }
      const settler = this.gameEngine.units.find(
        (u: Unit) => u.id === mission.settlerId && !u.isDefeated,
      );
      if (settler) {
        const alongside = this.navigableWaterAt(settler.col, settler.row);
        if (alongside) return alongside;
      }
      return mission.waterTile;
    }

    // A delivery sub on a nuke mission sails its own route, not the war's: to
    // launch waters with a warhead aboard, or alongside the waiting warhead
    // while gathering. (Free submarines hunt via the doctrine below.)
    const nukeMission = this.getNukeMission(storage);
    if (nukeMission?.subId === unit.id) {
      if (this.ferryCargoIds(unit).length > 0) {
        const launch = this.findLaunchWaters(
          { col: nukeMission.targetCol, row: nukeMission.targetRow }, unit,
        );
        if (launch) return launch;
      } else {
        const nuke = this.gameEngine.units.find(
          (u: Unit) => u.id === nukeMission.nukeId && !u.isDefeated,
        );
        if (nuke && !nuke.embarkedOn) {
          const alongside = this.navigableWaterAt(nuke.col, nuke.row);
          if (alongside) return alongside;
        }
      }
      return this.findNavalPatrolTarget(unit);
    }

    // 1 + 2. Offensive naval doctrine for a hull that can actually fight.
    //    Ranked by `scoreNavalTarget` rather than by "nearest enemy hull":
    //    transports first (a loaded hull is a landing force the enemy cannot
    //    easily replace), then the enemy fleet, then coastal cities, then the
    //    small civilian hulls that pay for it. A 0-attack Ferry never hunts —
    //    it would only ever lose, and `combatUnit` would declare war over it.
    if ((unit.attack ?? 0) > 0) {
      const best = this.chooseWarshipTarget(unit, storage);
      if (best) return best;
    }

    return this.findNavalPatrolTarget(unit);
  }

  /**
   * The best thing for a warship to shoot at, per `scoreNavalTarget`, plus the
   * "sail adjacent and move into it" rule for coastal cities: a ship cannot
   * path onto a land city square, so it is sent to the water beside the city
   * and only aims at the city itself once it is close enough to step in.
   */
  private chooseWarshipTarget(
    unit: Unit,
    storage?: PlayerTurnStorage,
  ): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    const ownCivId = unit.civilizationId;
    // Fleet cohesion: a hull assigned as an escort screens its transport
    // instead of hunting alone. The transport is the mission; a lone hunter
    // that abandons it trades a landing force for a skirmish.
    try {
      const fleets = (storage?.turnData as Record<string, unknown> | undefined)?.navalFleets as
        | Array<{ shipIds: string[]; mission: string; targetLocation: { col: number; row: number } }> | undefined;
      if (fleets) {
        for (const fleet of fleets) {
          if (fleet.mission !== 'escort' || !fleet.shipIds.includes(unit.id)) continue;
          const transportId = fleet.shipIds.find((id) => {
            if (id === unit.id) return false;
            const other = this.gameEngine.units.find((u: Unit) => u.id === id);
            // Sealift only: a submarine launch platform is escorted, it does
            // not escort (its station is the launch waters, not a ferry).
            return !!other && isSealiftHull(other.type, UNIT_PROPS[other.type]);
          });
          const transport = transportId ? this.gameEngine.units.find((u: Unit) => u.id === transportId && !u.isDefeated) : null;
          if (transport && !transport.embarkedOn) {
            const escortPos = this.navigableWaterAt(transport.col, transport.row);
            if (escortPos) {
              const d = grid.chebyshevDistance(unit.col, unit.row, escortPos.col, escortPos.row);
              if (d > 2) return escortPos;
              // Close enough to screen: fall through to hunting from the screen.
            }
          }
        }
      }
    } catch { /* escort cohesion is advisory */ }
    // Damage control: a battered hull (<=1/3 health) sails home to the nearest
    // friendly port instead of hunting — a sunk ship screens nothing.
    try {
      const maxHp = (unit as { maxHitPoints?: number }).maxHitPoints ?? (unit as { hitPoints?: number }).hitPoints ?? 2;
      const hp = (unit as { hitPoints?: number }).hitPoints ?? maxHp;
      if (maxHp > 0 && hp <= Math.max(1, Math.ceil(maxHp / 3))) {
        let home: { col: number; row: number } | null = null;
        let bestD = Infinity;
        for (const c of this.gameEngine.cities) {
          if ((c as City).civilizationId !== ownCivId) continue;
          const d = grid.chebyshevDistance(unit.col, unit.row, (c as City).col, (c as City).row);
          if (d < bestD) {
            bestD = d;
            home = this.navigableWaterAt((c as City).col, (c as City).row);
          }
        }
        if (home) return home;
      }
    } catch { /* damage check is advisory */ }

    // A hull assigned to a fishing station hunts that bay first, and RETURNS
    // to it when the boats are briefly gone — a station is a standing raid, not
    // a one-off kill. Live fisher boats inside the 10x10 window outrank every
    // other target (they are the reason this ship was built); an empty bay is
    // watched for the next crop until the station's TTL expires.
    try {
      const round = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
      const station = this.navalMemoryFor(ownCivId).fishingRaidStationForShip(unit.id, round);
      if (station) {
        const anchorCol = station.col - Math.floor((FISHING_RAID_WINDOW - 1) / 2);
        const anchorRow = station.row - Math.floor((FISHING_RAID_WINDOW - 1) / 2);
        const inBay = (c: number, r: number): boolean =>
          c >= anchorCol && c < anchorCol + FISHING_RAID_WINDOW
          && r >= anchorRow && r < anchorRow + FISHING_RAID_WINDOW;
        const prey = this.gameEngine.units
          .filter((u: Unit) => !u.isDefeated && u.type === 'fisher_boat'
            && this.isHostileTo(ownCivId, u.civilizationId) && inBay(u.col, u.row))
          .sort((a: Unit, b: Unit) =>
            grid.chebyshevDistance(unit.col, unit.row, a.col, a.row)
            - grid.chebyshevDistance(unit.col, unit.row, b.col, b.row));
        const aim = prey.length > 0
          ? this.navigableWaterAt(prey[0].col, prey[0].row)
          : this.navigableWaterAt(station.col, station.row);
        if (aim && this.navalReachable(unit, aim)) return aim;
      }
    } catch { /* station targeting is advisory, hunting continues below */ }

    let best: { col: number; row: number } | null = null;
    // Every candidate is scored and kept, then the BEST REACHABLE one is taken.
    // Scoring and reachability have to be two steps: a hull can only be asked
    // "can you sail there?" about a handful of tiles, so the full candidate list
    // is ranked on value first and pathfinding only answers for the front of it.
    const candidates: Array<{
      targetClass: NavalTargetClass;
      aim: { col: number; row: number };
      dist: number;
      valueMultiplier: number;
    }> = [];
    // Role-aware hunting: raiders (subs) want merchants, heavies want fleets,
    // scouts shadow rather than suicide. Small bonuses — class order never flips.
    let attackerRole: 'scout' | 'screen' | 'heavy' | 'raider' | 'carrier' = 'screen';
    try {
      const props = UNIT_PROPS[unit.type];
      if (props) {
        attackerRole = classifyWarshipRole({
          type: unit.type,
          cost: props.cost,
          maintenance: props.maintenance ?? 1,
          attack: unit.attack ?? props.attack,
          defense: unit.defense ?? props.defense,
          transportCapacity: props.transportCapacity ?? 0,
        });
      }
    } catch { attackerRole = 'screen'; }

    const consider = (targetClass: NavalTargetClass, aim: { col: number; row: number }, dist: number, valueMultiplier = 1) => {
      if (dist < 0) return;
      candidates.push({ targetClass, aim, dist, valueMultiplier });
    };

    // Enemy hulls: transports outrank warships, then fisher boats and scouts.
    for (const ship of this.gameEngine.units) {
      if (ship.isDefeated) continue;
      if (!this.isHostileTo(ownCivId, ship.civilizationId)) continue;
      const dist = grid.chebyshevDistance(unit.col, unit.row, ship.col, ship.row);
      // Memory: this hull is in sight RIGHT NOW, so write the sighting down
      // before deciding what to do about it. That record is what lets a warship
      // sail to the raider's last position after it breaks over the horizon,
      // instead of dropping back to a blind patrol.
      this.navalMemoryFor(ownCivId).recordContact({
        enemyCivId: ship.civilizationId,
        col: ship.col,
        row: ship.row,
        type: ship.type,
        transportCapacity: UNIT_PROPS[ship.type]?.transportCapacity ?? 0,
        strength: ship.attack ?? 0,
      });
      const targetClass = classifyNavalTarget({
        type: ship.type,
        transportCapacity: UNIT_PROPS[ship.type]?.transportCapacity,
        cargoCount: ship.civilizationId !== ownCivId ? this.ferryCargoIds(ship).length : 0,
        attack: ship.attack,
      });
      // A loaded transport is worth double: it is a whole landing force.
      const aboard = this.ferryCargoIds(ship).length;
      const capacity = UNIT_PROPS[ship.type]?.transportCapacity ?? 0;
      let valueMultiplier = capacity > 0 ? 0.6 + 0.4 * Math.min(1, aboard / Math.max(1, capacity)) : 1;
      // A running Trade Ship pays the enemy treasury on every leg and hands
      // the sinker its whole prize, so the richer the run, the harder the
      // hull is hunted. The cap keeps the class order intact (a jackpot trader
      // outbids coastal cities, never the battle line or a loaded transport).
      if (ship.type === 'trade_ship') {
        valueMultiplier = Math.min(1.8, 1 + this.gameEngine.computeTradeShipPrizeValue(ship) / 300);
      }
      // A land unit (a scout raiding the shore) is only reachable from the
      // water next to it, which is what `navigableWaterAt` gives us.
      const aim = this.isNavalUnitType(ship.type)
        ? this.navigableWaterAt(ship.col, ship.row)
        : this.navigableWaterAt(ship.col, ship.row);
      if (!aim) continue;
      consider(targetClass, aim, dist, valueMultiplier);
    }

    // Enemy coastal cities. Sailing to a city's land square is impossible, so
    // the aim point is the water beside it — and when the hull is ALREADY
    // within one step, aim at the city itself so the unit loop's
    // adjacent-move branch calls moveUnit and the city is actually assaulted.
    for (const city of this.gameEngine.cities) {
      if (!this.isHostileTo(ownCivId, city.civilizationId)) continue;
      const hasNavalAccess = typeof this.gameEngine.tileHasNavalAccess === 'function'
        ? this.gameEngine.tileHasNavalAccess(city.col, city.row)
        : this.gameEngine.tileHasOceanAccess?.(city.col, city.row) === true;
      if (!hasNavalAccess) continue;
      const dist = grid.chebyshevDistance(unit.col, unit.row, city.col, city.row);
      const adjacent = dist <= 1;
      const aim = adjacent ? { col: city.col, row: city.row } : this.navigableWaterAt(city.col, city.row);
      if (!aim) continue;
      // An undefended city is a far better prize than a walled one, and a walled
      // city is no prize at all for a lone ship.
      const defended = this.defenceOf(city, 1);
      const walled = (city.buildings ?? []).includes('city_walls');
      consider('coastal_city', aim, dist, walled ? 0.4 : (defended > 0 ? 0.8 : 1.2));
    }

    // Take the best candidate this hull can actually SAIL to.
    //
    // "Reachable" is the whole point of the two-step design: a target on the far
    // side of a continent scores exactly as well as one in the next bay, and
    // without a path check a warship would spend the war re-issuing orders to a
    // tile it can never enter. The try/catch is deliberate — a pathfinding
    // failure must never cost the hull its turn.
    best = this.bestReachableCandidate(unit, candidates, attackerRole);

    // Nothing live is reachable. Fall back to remembered enemy HULLS — the naval
    // memory's own contribution. This can never outbid a live target; it just
    // gives a hull with nothing else to do a lead worth following instead of a
    // blind patrol. Hostility is re-checked here (the filter is mandatory, not
    // advisory): sailing toward a remembered contact of a civ we are at peace
    // with is pointless, and acting on that tile would declare war.
    if (!best) {
      const contact = this.navalMemoryFor(ownCivId).bestContact({
        hostileTo: (civId) => this.isHostileTo(ownCivId, civId),
      });
      if (contact) {
        const water = this.navigableWaterAt(contact.col, contact.row)
          ?? this.navigableWaterAt(contact.col, contact.row + 1)
          ?? this.navigableWaterAt(contact.col + 1, contact.row);
        if (water) {
          const dist = grid.chebyshevDistance(unit.col, unit.row, water.col, water.row);
          consider(
            contact.transportCapacity > 0 ? 'transport' : 'warship',
            water,
            dist,
            0.5, // remembered: worth half of a sighting, never more
          );
          best = this.bestReachableCandidate(unit, candidates, attackerRole);
        }
      }
    }

    // Still nothing: remembered enemy positions we have lost sight of, so a
    // warship with no lead at all still has somewhere to be useful.
    if (!best && storage?.enemyLocations) {
      for (const [ownerCivId, locations] of storage.enemyLocations) {
        if (!this.isHostileTo(ownCivId, ownerCivId)) continue;
        for (const loc of locations) {
          if (loc.type !== 'city') continue;
          const water = this.navigableWaterAt(loc.col, loc.row);
          if (!water) continue;
          const dist = grid.chebyshevDistance(unit.col, unit.row, water.col, water.row);
          consider('coastal_city', water, dist, 0.5);
        }
      }
      best = this.bestReachableCandidate(unit, candidates, attackerRole);
    }

    return best;
  }

  /**
   * The highest-scoring candidate of `candidates` this hull can actually sail
   * to, or null when every one of them is behind a coastline.
   */
  private bestReachableCandidate(
    unit: Unit,
    candidates: Array<{
      targetClass: NavalTargetClass;
      aim: { col: number; row: number };
      dist: number;
      valueMultiplier: number;
    }>,
    attackerRole: 'scout' | 'screen' | 'heavy' | 'raider' | 'carrier',
  ): { col: number; row: number } | null {
    const ordered = [...candidates].sort((a, b) =>
      scoreNavalTarget({ targetClass: b.targetClass, distance: b.dist, valueMultiplier: b.valueMultiplier, isFresh: true, attackerRole }).score
      - scoreNavalTarget({ targetClass: a.targetClass, distance: a.dist, valueMultiplier: a.valueMultiplier, isFresh: true, attackerRole }).score
      || a.dist - b.dist);

    // Only the front of the ranked list is pathchecked: the point is to reject
    // unreachable targets, not to guarantee the mathematically best one.
    for (const candidate of ordered.slice(0, NAVAL_REACHABILITY_CANDIDATES)) {
      try {
        if (this.navalReachable(unit, candidate.aim)) return candidate.aim;
      } catch {
        // No path answer available: try the next candidate rather than letting
        // the hull stand idle over an exception.
      }
    }
    return null;
  }

  /**
   * Whether this hull can actually sail to `aim`.
   *
   * Chebyshev distance says a target is close; it cannot see a continent in the
   * way. This is the gate that stops a warship from hunting a unit it will never
   * reach — the naval equivalent of the caravan's "does a route exist at all".
   *
   * Cheap on purpose: the search is capped at `NAVAL_REACH_MAX_TURNS` movement
   * points and results are memoised per turn, so a fleet of eight hulls costs
   * eight short A* runs a turn rather than one per candidate per hull.
   */
  private navalReachable(unit: Unit, aim: { col: number; row: number }): boolean {
    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    if (!map || !grid) return false;
    if (unit.col === aim.col && unit.row === aim.row) return true;

    const round = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const cache = this.navalReachCache;
    if (cache.round !== round) {
      cache.round = round;
      cache.entries.clear();
    }
    const key = `${unit.id}:${aim.col},${aim.row}`;
    const cached = cache.entries.get(key);
    if (cached !== undefined) return cached;

    const result = Pathfinding.findPath(
      unit.col,
      unit.row,
      aim.col,
      aim.row,
      (c, r) => this.gameEngine.getTileAt(c, r),
      unit.type,
      map.width,
      map.height,
    );
    // `success` is what matters: A* answers "is there a route" directly, and
    // reading the last node instead would report an unreachable tile as
    // reachable whenever the search stopped on a partial path.
    const reachable = result.success === true;
    cache.entries.set(key, reachable);
    return reachable;
  }

  /**
   * A patrol destination for an idle ship: unexplored water first (so the fleet
   * still reveals the map), then the nearest already-mapped water. The second
   * pass is what matters: the old version only ever accepted UNEXPLORED ocean,
   * so the moment the local water was revealed every ship returned null and
   * spent its turn in the `no_target` stall branch. The mapped fallback is
   * deliberately the NEAREST such tile — a ship is standing in water, so the
   * closest water is always one legal step away. Aiming further out would look
   * more like a patrol but risks handing A* a tile it cannot reach, which is
   * the `no_path` stall this is meant to remove.
   */
  private findNavalPatrolTarget(unit: Unit): { col: number; row: number } | null {
    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    if (!map || !grid) return null;
    const explored = this.gameEngine.getPlayerStorage?.(unit.civilizationId)?.explored;
    const memory = this.navalMemoryFor(unit.civilizationId);

    // The tile this hull is standing on has, by definition, been patrolled. This
    // is what lets a later hull tell "water nobody has looked at" from "water we
    // swept three turns ago and found nothing", which is what stops a fleet from
    // converging on one corner of the ocean and milling there forever.
    memory.recordSweep(unit.col, unit.row);

    // Gather candidates ring by ring, then CHOOSE among them. Returning the
    // first one found was the bug: the scan starts at the top-left diagonal, so
    // "the nearest water" meant "two tiles up and to the left" for every hull in
    // the game. Idle ships therefore all migrated into the same map corner, and
    // on arriving there (with nothing up-left left to pick) they milled about
    // each other. The pick below is offset by the hull's own identity, so two
    // ships standing on the same tile still steer apart.
    const unknown: Array<{ col: number; row: number }> = [];
    const known: Array<{ col: number; row: number }> = [];
    for (let radius = 2; radius <= 20; radius++) {
      for (let dc = -radius; dc <= radius; dc++) {
        for (let dr = -radius; dr <= radius; dr++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== radius) continue;
          const col = unit.col + dc;
          const row = unit.row + dr;
          if (!grid.isValidSquare(col, row)) continue;
          const tile = this.gameEngine.getTileAt(col, row);
          const key = String(tile?.type ?? tile?.terrain ?? '').trim().toLowerCase();
          // Rivers are navigable too, so a river navy can patrol them.
          if (key !== 'ocean' && key !== 'river') continue;
          if (this.gameEngine.getUnitAt(col, row)) continue;
          if (this.isAdjacentToHostileCity(unit, { col, row })) continue;
          if (!explored || explored[row * map.width + col] !== true) {
            unknown.push({ col, row });
            // One ring of unexplored water is plenty to choose from.
            if (unknown.length >= 8) break;
          } else {
            known.push({ col, row });
          }
        }
      }
      if (unknown.length >= 8) break;
    }

    const pool = unknown.length > 0 ? unknown : known;
    if (pool.length === 0) return this.findAnyNavalWater(unit);

    // Team region claim (team coordination): water a teammate's hull has
    // already claimed is only taken when this hull has no claim of its own
    // in the scan — deduplicates the fleet without ever stalling a ship.
    const coordinator = this.gameEngine.teamCoordinator;
    const ownPool = coordinator
      ? pool.filter((t) => !coordinator.shouldYield(unit, t.col, t.row))
      : pool;
    if (ownPool.length < pool.length) coordinator?.noteClaimYield();
    const finalPool = ownPool.length > 0 ? ownPool : pool;
    if (ownPool.length === 0 && pool.length > 0) coordinator?.noteFallbackPick();

    // Memory ranks the pool: water never patrolled wins, then water patrolled
    // longest ago, and remembered kill zones push a tile down. Everything else
    // about the candidates is unchanged — this only reorders a pool the scan
    // already accepted, so it can never introduce a tile the old code refused.
    // `hullChoiceIndex` stays as the tie-break, so two hulls reading the same
    // memory still pick different tiles.
    const ranked = [...finalPool].sort((a, b) => {
      const score = (t: { col: number; row: number }): number =>
        memory.sweepPriority(t.col, t.row) + memory.dangerPressure(t.col, t.row) * 2;
      return score(a) - score(b) || a.col - b.col || a.row - b.row;
    });
    // Take the better half of the memory ranking before the identity offset, so
    // the offset still spreads hulls out instead of dragging in the worst tile.
    const shortlist = ranked.slice(0, Math.max(1, Math.ceil(ranked.length / 2)));
    return shortlist[this.hullChoiceIndex(unit.id, shortlist.length)];
  }

  /**
   * A stable per-hull index into a list of candidate destinations.
   *
   * Two hulls that share a tile must not also share a destination, or they
   * arrive together and then fight over the same water. Deriving the index from
   * the unit id keeps it deterministic (a replayed turn picks the same tile) and
   * spreads it across hulls for free.
   */
  private hullChoiceIndex(unitId: string, length: number): number {
    if (length <= 1) return 0;
    let hash = 0;
    for (let i = 0; i < unitId.length; i++) {
      hash = (hash * 31 + unitId.charCodeAt(i)) >>> 0;
    }
    return hash % length;
  }

  /** The first water tile we can reach, used when patrol water is exhausted. */
  private findAnyNavalWater(unit: Unit): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    for (let radius = 1; radius <= 24; radius++) {
      for (let dc = -radius; dc <= radius; dc++) {
        for (let dr = -radius; dr <= radius; dr++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== radius) continue;
          const col = unit.col + dc;
          const row = unit.row + dr;
          if (!grid.isValidSquare(col, row)) continue;
          const key = String(this.gameEngine.getTileAt(col, row)?.type ?? '').trim().toLowerCase();
          if (key !== 'ocean' && key !== 'river') continue;
          if (this.gameEngine.getUnitAt(col, row)) continue;
          if (this.isAdjacentToHostileCity(unit, { col, row })) continue;
          return { col, row };
        }
      }
    }
    return null;
  }

  /** Whether a candidate water tile touches a city we are at war with. */
  private isAdjacentToHostileCity(unit: Unit, tile: { col: number; row: number }): boolean {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return false;
    return this.gameEngine.cities.some((city: City) =>
      this.isHostileTo(unit.civilizationId, city.civilizationId)
      && grid.squareDistance(tile.col, tile.row, city.col, city.row) <= 1);
  }

  /**
   * Unit-aware route computation through the terrain-aware `Pathfinding`, so
   * the AI route obeys exactly what `moveUnit` enforces: terrain costs,
   * roads, naval/lake rules and the wide-river crossing block.
   */
  private pathForUnit(
    unit: Unit,
    target: { col: number; row: number },
    obstacles: Set<string>,
  ): { col: number; row: number }[] {
    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    if (!map || !grid) return [];

    // Both land and naval units use the terrain-aware Pathfinding so the AI
    // route obeys the same rules as moveUnit — including the wide-river
    // crossing block (a 2–3 tile river is impassable to land units, which
    // `squareGrid.findPath`'s terrain-only filter never modelled).
    const result = Pathfinding.findPath(
      unit.col, unit.row, target.col, target.row,
      (c, r) => this.gameEngine.getTileAt(c, r),
      unit.type,
      map.width, map.height,
      (c, r) => this.gameEngine.getUnitAt(c, r),
      unit.civilizationId,
      (c, r) => this.gameEngine.getCityAt(c, r),
      obstacles,
    );
    return result.path;
  }

  /**
   * Keep the engine's GoTo path aligned with the AI's current destination.
   * When the destination changed, the stale path is dropped and the freshly
   * computed route is registered, so TurnManager can continue walking it next
   * turn and processAutomatedMovements never walks the unit backward.
   */
  private syncAIPath(
    unit: Unit,
    target: { col: number; row: number },
    path: { col: number; row: number }[],
  ): void {
    const roundManager = this.gameEngine.roundManager;
    if (!roundManager) return;
    const previous = unit._aiMoveTarget;
    const changed = !previous || previous.col !== target.col || previous.row !== target.row;
    if (changed) roundManager.clearUnitPath(unit.id);
    unit._aiMoveTarget = { col: target.col, row: target.row };
    if (path.length > 2) {
      roundManager.setUnitPath(unit.id, path.slice(2));
    }
  }

  /**
   * The best tile a warhead this civ owns should be detonated over, or null
   * when nothing justifies spending 160 shields and a 5-gold-per-turn upkeep.
   *
   * "Target key enemy cities and key enemy military units" — so a city scores
   * on population (capitals first), a unit stack scores on summed combat
   * strength, and a lone weak unit is never worth a warhead. The blast is two
   * tiles, so anything we have standing next to the target would die with it:
   * a strike that would touch our own troops is never chosen.
   *
   * Two hard gates from the doctrine: the aim point must be inside the
   * warhead's 16-tile flight range from the launch point, and SDI must not
   * cover it (a shielded strike dies in mid-air — firing wastes the warhead).
   * Only civs we are actually at war with (plus the barbarian faction) are
   * targets, so a peacetime AI holds its arsenal until the war it is fighting
   * says otherwise.
   */
  private chooseNuclearStrike(
    unit: Unit,
  ): { col: number; row: number; score: number; reason: string } | null {
    const grid = this.gameEngine.squareGrid;
    const dm = this.gameEngine.diplomacyManager;
    if (!grid || !dm) return null;

    const civId = unit.civilizationId;
    const enemies = new Set((dm.getEnemies?.(civId) ?? []).map(Number));
    enemies.add(BARBARIAN_CIV_ID);
    if (enemies.size === 0) return null;

    const range = UNIT_PROPS.nuclear?.movement ?? 16;
    const inRange = (at: { col: number; row: number }) =>
      grid.chebyshevDistance(unit.col, unit.row, at.col, at.row) <= range;
    const shielded = (at: { col: number; row: number }): boolean => {
      try {
        return typeof this.gameEngine.isCoveredBySDI === 'function'
          && this.gameEngine.isCoveredBySDI(at.col, at.row, civId);
      } catch {
        return false;
      }
    };

    const hostile = (other: { civilizationId: number }) =>
      enemies.has(Number(other.civilizationId));
    const inBlast = (col: number, row: number, at: { col: number; row: number }) =>
      grid.chebyshevDistance(at.col, at.row, col, row) <= NUCLEAR_BLAST_RADIUS;
    // Friendly fire is a hard veto: our own troops in the blast make the
    // target unusable, however juicy it is.
    const ownInBlast = (at: { col: number; row: number }) =>
      this.gameEngine.units.some(
        (u) =>
          !u.isDefeated &&
          (u.civilizationId === civId || this.isTeammate(civId, u.civilizationId)) &&
          inBlast(u.col, u.row, at),
      );

    let best: { col: number; row: number; score: number; reason: string } | null = null;
    const consider = (at: { col: number; row: number }, score: number, reason: string) => {
      if (ownInBlast(at)) return;
      if (!best || score > best.score) best = { col: at.col, row: at.row, score, reason };
    };

    // 1. Key enemy cities. Population is what makes a city worth a nuke, and
    //    a capital is worth extra because it carries the government. Out of
    //    range or under an SDI shield: never (the missile cannot get there, or
    //    dies on the way).
    for (const city of this.gameEngine.cities) {
      if (city.civilizationId === civId || !hostile(city)) continue;
      if (!inRange(city)) continue;
      const ranked = scoreNuclearTarget({
        kind: 'city',
        col: city.col,
        row: city.row,
        weight: city.population ?? 1,
        bonus: city.isCapital === true ? 25 : 0,
        sdiCovered: shielded(city),
      });
      if (ranked.hopeless) continue;
      const garrison = this.gameEngine.units.filter(
        (u) => !u.isDefeated && hostile(u) && inBlast(u.col, u.row, city),
      ).length;
      consider(city, ranked.score + garrison * 6, `enemy city ${city.name}`);
    }

    // 2. Key enemy military units: a stack we can wipe in one blast. A single
    //    weak unit is never worth the warhead (the doctrine says hopeless).
    for (const enemy of this.gameEngine.units) {
      if (enemy.isDefeated || enemy.civilizationId === civId || !hostile(enemy)) continue;
      if ((enemy.attack ?? 0) <= 0) continue;
      if (!inRange(enemy)) continue;
      const stack = this.gameEngine.units.filter(
        (u) => !u.isDefeated && hostile(u) && inBlast(u.col, u.row, enemy),
      );
      const strength = stack.reduce(
        (sum, u) => sum + Math.max(1, u.attack ?? 0) + (u.defense ?? 0) * 0.5,
        0,
      );
      const ranked = scoreNuclearTarget({
        kind: 'stack',
        col: enemy.col,
        row: enemy.row,
        weight: strength,
        sdiCovered: shielded(enemy),
      });
      if (ranked.hopeless) continue;
      consider(enemy, ranked.score, `enemy stack of ${stack.length}`);
    }

    return best;
  }

  /**
   * Choose a target for AI unit
   */
  private chooseAITarget(unit: Unit): { col: number; row: number } | null {
    if (!this.gameEngine.map || !this.gameEngine.squareGrid) return null;

    // The opening-era envoy walks to the human court: nearest known, peaceful
    // human city, approached to an ADJACENT tile (that is where visits happen —
    // see considerTradeVisit). Once it arrives the visit tables the exchange;
    // after the window this returns null and the diplomat resumes its own menu.
    if (unit.type === 'diplomat') {
      const envoy = this.earlyEnvoyTarget(unit);
      if (envoy) return envoy;
    }

    // A unit reserved for a naval invasion ignores everything else: walk to
    // the boarding beach, and once it is ashore, march on the enemy city. It
    // is usually the only way to reach that city at all. Every unit in the
    // landing force is reserved, not just the one that happened to be picked
    // first — a hull that could only ever lift a single spear could not take a
    // city at all.
    const invasionStorage = this.gameEngine.getPlayerStorage?.(unit.civilizationId);
    const invasion = this.getInvasionMission(invasionStorage);
    if (invasion && (invasion.troopIds.includes(unit.id) || invasion.landedIds.includes(unit.id))) {
      if (invasion.stage === 'gather') return invasion.rendezvous;
      if (invasion.stage === 'siege' || invasion.landedIds.includes(unit.id)) {
        const targetCity = this.gameEngine.cities.find((c) => c.id === invasion.targetCityId);
        if (targetCity) {
          // Outmatched ashore: consolidate on defensible ground by the beach
          // and fortify instead of feeding the force into a fortified town one
          // unit at a time. The ferry is released for the next wave while the
          // beachhead waits for reinforcements (or a siege train).
          const hold = this.findBeachheadHold(invasion, targetCity);
          if (hold) {
            (unit as { _aiHoldPost?: { col: number; row: number } })._aiHoldPost = hold;
            return hold;
          }
          delete (unit as { _aiHoldPost?: { col: number; row: number } })._aiHoldPost;
          return { col: targetCity.col, row: targetCity.row };
        }
        // The city is gone (captured or razed): the job is done.
        this.clearInvasionMission(invasionStorage);
        return null;
      }
      // stage 'sail' — the unit is aboard the ferry and the ferry is driving.
      return null;
    }

    // Fisher Boats: a routed boat is driven by the engine's automatic fishing
    // state machine (advanceFishing); an unrouted one heads for the nearest
    // known fish tile, where it deploys its net.
    if (unit.type === 'fisher_boat') {
      if (unit.fishingRoute) return null;
      return this.findFishingGround(unit);
    }

    // Trade Ships: a routed one is driven by the engine's automatic trade
    // state machine (advanceTradeShip). The route is opened automatically on
    // the ship's turn start (autoEstablishTradeShipRoute: the best-paying
    // partner harbour the civ has met), so an unrouted Trade Ship only falls
    // through to the generic naval AI until the next turn boundary picks it up.
    if (unit.type === 'trade_ship' && unit.tradeShipRoute) return null;

    // Naval units never use the land targeting logic — they hunt enemy ships,
    // blockade known enemy coastal cities, or patrol/explore open water.
    if (this.isNavalUnitType(unit.type)) {
      return this.chooseNavalTarget(unit);
    }

    // AIR units: a bomber has no business following the land targeting
    // search — it does not walk, it does not garrison, and the ground search's
    // movement math prices a river as an obstacle this bomber does not have.
    // The doctrine decides the target and it only changes once per round, so
    // the verdict is cached, and the reach check runs every TURN because the
    // unit itself is what's moving.
    if (UNIT_PROPS[unit.type]?.type === 'air' && unit.type !== 'nuclear') {
      return this.chooseAirTarget(unit);
    }

    const storage = this.gameEngine.getPlayerStorage?.(unit.civilizationId);
    const aiState: AIState = (storage?.turnData?.aiState as AIState) ?? createDefaultAIState();

    // ── Army group targeting for combat units ──
    // A committed group (marching/attacking) overrides the retreat check: a
    // unit that breaks formation mid-assault leaves the group too weak to
    // fight and the assault never happens.
    if (this.isCombatUnit(unit)) {
      // ── Bodyguard duty ──
      // A guard walks WITH its settler and neither retreats, probes nor
      // chases: breaking off leaves the walker alone, which is the failure
      // this pairing exists to prevent.
      if (unit._aiGuardFor) {
        const settler = this.gameEngine.units.find(
          (u: Unit) => u.id === unit._aiGuardFor && !u.isDefeated
        );
        const missioned = !!settler && settler.civilizationId === unit.civilizationId
          && (settler._aiSettlement != null || settler._aiWorksTarget != null);
        if (missioned && settler) {
          return { col: settler.col, row: settler.row };
        }
        unit._aiGuardFor = null;
      }
      const groupTarget = AICoordinator.getGroupTarget(unit.id, aiState.armyGroups);
      const groupCommitted = groupTarget?.groupStatus === 'marching' || groupTarget?.groupStatus === 'attacking';

      if (!groupCommitted) {
        // ── Retreat check for uncommitted combat units ──
        const localEnemyStrength = this.estimateLocalEnemyStrength(unit);
        const unitStrength = Math.max(1, unit.attack || 0) + (unit.defense || 0) * 0.5;
        const isInGroup = aiState.armyGroups.some(g => g.unitIds.includes(unit.id));

        if (AICoordinator.shouldRetreat(unitStrength, localEnemyStrength, isInGroup)) {
          debugLog(`[AI] Unit ${unit.id} retreating (own: ${unitStrength.toFixed(1)}, enemy: ${localEnemyStrength.toFixed(1)})`);
          const friendlyCities = this.gameEngine.cities.filter((c: City) => c.civilizationId === unit.civilizationId);
          const distFn = (c1: number, r1: number, c2: number, r2: number) =>
            this.gameEngine.squareGrid?.squareDistance(c1, r1, c2, r2) ?? Infinity;
          const retreat = AICoordinator.getRetreatTarget(
            unit.col, unit.row, friendlyCities, aiState.armyGroups, distFn
          );
          if (retreat) return retreat;
        }
      }

      if (groupTarget) {
        debugLog(`[AI] Army group target for ${unit.id}: (${groupTarget.col},${groupTarget.row}) [${groupTarget.groupStatus}]`);
        return { col: groupTarget.col, row: groupTarget.row };
      }

      // ── Wide-area enemy scan (5-tile radius, respects diplomacy) ──
      const distFn = (c1: number, r1: number, c2: number, r2: number) =>
        this.gameEngine.squareGrid?.squareDistance(c1, r1, c2, r2) ?? Infinity;
      const dm = this.gameEngine.diplomacyManager;
      // Scan everything in radius and RECORD it into global intelligence — the
      // offensive planner can only plan against enemies it knows about, and
      // scouts alone proved too unreliable (stuck scouts starved the whole
      // war-planning pipeline, so no war was ever declared). Any unit that sees
      // the enemy feeds the planner.
      const scannedEnemies = scanAreaForEnemies(
        unit.col, unit.row, unit.civilizationId, 5,
        () => this.gameEngine.units,
        () => this.gameEngine.cities,
        distFn,
        (civId) => this.isTeammate(unit.civilizationId, civId),
      );
      for (const e of scannedEnemies) {
        if (typeof this.gameEngine.recordEnemyLocation === 'function') {
          this.gameEngine.recordEnemyLocation(unit.civilizationId, {
            col: e.col, row: e.row,
            targetType: e.type, targetId: e.id, distance: e.distance, priority: e.type === 'city' ? 2 : 1,
          });
        }
      }
      // Respond only to civs we are at war with — plus the barbarian faction,
      // which has no diplomacy relation entries but is always hostile. The AI
      // must attack/capture barbarian cities exactly like any other enemy's.
      const nearbyEnemies = scannedEnemies.filter(e => {
        const targetCivId = this.getOwnerCivId(e);
        if (targetCivId === BARBARIAN_CIV_ID) return true;
        // Only target civs we are at war with
        return targetCivId !== undefined && (!dm || dm.isAtWar(unit.civilizationId, targetCivId));
      }).filter(e =>
        // Land units can only act on enemies on their own landmass. Targets on
        // another continent are excluded until the civ can build ships and
        // invade — a unit must never march to the coast and freeze there.
        this.areLandConnected(unit.col, unit.row, e.col, e.row),
      );

      if (nearbyEnemies.length > 0) {
        // Splash-aware pick: a cluster on open ground outranks the merely
        // nearest single — every mate beyond the first eats 25% of the hit
        // for free. Under a roof there is no splash and nearest wins, as
        // before. Civilians keep the old nearest-first pick.
        const closest = this.pickSplashTarget(unit, nearbyEnemies);
        debugLog(`[AI] Area scan found ${nearbyEnemies.length} enemies near ${unit.id}, closest: ${closest.type} at (${closest.col},${closest.row}) dist=${closest.distance}`);

        // Broadcast threat alert so other nearby units rally
        this.broadcastThreatAlert(unit.civilizationId, closest.col, closest.row, closest.strength, storage);

        // If enemy is adjacent, attack directly
        if (closest.distance === 1) {
          return { col: closest.col, row: closest.row };
        }

        // Move toward enemy using terrain-aware intercept
        const intercept = findInterceptPosition(
          unit.col, unit.row, closest.col, closest.row,
          (c, r) => this.gameEngine.squareGrid!.getNeighbors(c, r),
          (c, r) => {
            const tile = this.gameEngine.getTileAt(c, r);
            if (!tile) return null;
            // Enrich the raw tile with the engine's position-aware land
            // passability (includes the wide-river rule) — without this the
            // intercept helper saw `passable === undefined` everywhere.
            return {
              ...tile,
              type: String(tile.type ?? tile.terrain ?? ''),
              passable: this.gameEngine.isTilePassable?.(c, r) ?? true,
            };
          },
          (c, r) => this.gameEngine.getUnitAt(c, r),
          distFn
        );
        if (intercept) {
          debugLog(`[AI] Intercepting enemy via defensive terrain at (${intercept.col},${intercept.row})`);
          return intercept;
        }

        // Direct move toward enemy
        return { col: closest.col, row: closest.row };
      }

      // ── Sticky commitment: keep the previous target for a few rounds so the
      // unit does not flip between target sources every single turn (defend
      // home ↔ attack enemy ↔ probe), which is the "walk up and down" pattern.
      // Combat (enemy within scan radius, handled above) and retreat still
      // preempt the sticky target.
      const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
      const committed = unit._aiCommittedTarget;
      if (committed) {
        if (committed.target.col === unit.col && committed.target.row === unit.row) {
          delete unit._aiCommittedTarget; // reached — pick something new
        } else if (roundNumber - committed.round < 4 && this.isCommittedTargetValid(unit, committed.target)) {
          return committed.target;
        } else {
          delete unit._aiCommittedTarget; // stale or invalid — re-evaluate
        }
      }
      const remember = (target: { col: number; row: number } | null): { col: number; row: number } | null => {
        if (target) unit._aiCommittedTarget = { target, round: roundNumber };
        return target;
      };

      // ── Respond to threat alerts from allied units ──
      const alertTarget = this.getActiveAlertTarget(unit, storage);
      if (alertTarget) {
        debugLog(`[AI] Unit ${unit.id} responding to threat alert at (${alertTarget.col},${alertTarget.row})`);
        return remember(alertTarget);
      }

      // ── Defend threatened cities ──
      const strategicTarget = this.selectStrategicTarget(unit as Unit);
      if (strategicTarget) {
        debugLog(`[AI] Strategic target chosen for ${unit.type} ${unit.id} -> (${strategicTarget.col}, ${strategicTarget.row})`);
        return remember(strategicTarget);
      }

      // ── Collect villages (goody huts) before probing outward ──
      // Villages are one-time free rewards (tech/gold/units/city) sitting in
      // territory the civ has already scouted. The old ordering checked
      // villages LAST (after the probe and forward picket), so idle units
      // always chased unexplored tiles or enemy leads first and villages were
      // only ever collected by accident — the 167-round log shows a single
      // village-granted mercenary in 167 rounds.
      const villageTarget = this.findNearestVillage(unit);
      if (villageTarget) {
        debugLog(`[AI] Unit ${unit.id} (${unit.type}) heading to village at (${villageTarget.col},${villageTarget.row})`);
        return remember(villageTarget);
      }

      // ── Island guard: spare troops on a small island stand a fortified
      // watch instead of pacing the same beaches. Outranks probe/picket/
      // patrol (which would march them off the high ground) but never combat,
      // alerts or city defence above. Group-committed troops are left alone.
      if (!unit.isFortified) {
        const post2guard = AICoordinator.getGroupTarget(unit.id, aiState.armyGroups);
        const guardCommitted = post2guard?.groupStatus === 'marching' || post2guard?.groupStatus === 'attacking';
        if (!guardCommitted) {
          const guardPost = this.findIslandGuardPost(unit);
          if (guardPost) {
            debugLog(`[AI] Island guard for ${unit.id}: (${guardPost.col},${guardPost.row})`);
            return remember(guardPost);
          }
        }
      }

      // ── Probe outward when idle: idle military units expand the frontier ──
      // Without this the army sat in its capital forever and never made
      // contact with the enemy, so no intel → no war → no planned play.
      const probeTarget = this.findCombatProbeTarget(unit, storage, distFn);
      if (probeTarget) {
        debugLog(`[AI] Probe target for ${unit.id}: (${probeTarget.col},${probeTarget.row})`);
        return remember(probeTarget);
      }

      // ── Forward picket: idle units push toward the frontier ──
      // After the walk-up-and-down fix removed the patrol, an idle unit whose
      // local area was fully explored had nothing left to do and froze at
      // home. With both sides parked apart, no contact was made: no intel →
      // no war plan → no aggression (the 205-round log shows 0-3 attacks).
      // A forward picket marches toward the nearest KNOWN enemy (even stale
      // intel — re-contacting refreshes it) or, with no intel at all, toward
      // the nearest unexplored tile, keeping the front line moving.
      const picketTarget = this.findForwardPicketTarget(unit, distFn);
      if (picketTarget) {
        debugLog(`[AI] Forward picket for ${unit.id}: (${picketTarget.col},${picketTarget.row})`);
        return remember(picketTarget);
      }

      // ── Patrol between cities when idle ──
      const patrolTarget = findPatrolWaypoint(
        unit, unit.col, unit.row,
        this.gameEngine.cities,
        unit.civilizationId,
        distFn
      );
      if (patrolTarget) {
        debugLog(`[AI] Patrol waypoint for ${unit.id}: (${patrolTarget.col},${patrolTarget.row})`);
        return remember(patrolTarget);
      }
    }

      // ── Garrison duty: after every task, before idle wandering ─────────
      // The ordering is the whole design. Above the army group it turned the AI
      // into a garrison that never attacked; above the defence task a soldier
      // walked onto the city tile instead of standing beside it. It sits last,
      // after the march, the fight, the sticky target, the threat alert, the
      // defence order and the frontier work, and and after patrol/probing — so a garrison is what a unit
      // does with a turn it had nothing else to spend on, never a way to avoid a
      // task it was given. Units already committed to a group are left alone;
      // taking them back would undo the planner.
      // Recomputed here rather than reusing the combat branch's local: this
      // block sits below it, after patrol and probing.
      const post2 = AICoordinator.getGroupTarget(unit.id, aiState.armyGroups);
      const committedNow = post2?.groupStatus === 'marching' || post2?.groupStatus === 'attacking';

      if (!committedNow) {
        const post = this.findGarrisonPost(unit, aiState.armyGroups);
        if (post) {
          debugLog(`[AI] Unit ${unit.id} takes garrison duty at (${post.col},${post.row})`);
          return post;
        }
      } else {
        // Second pass, and only this one: a committed soldier is normally
        // untouchable, but not while a city it could be defending stands empty.
        const lastResort = this.findGarrisonPost(unit, aiState.armyGroups, true);
        if (lastResort) {
          debugLog(`[AI] Unit ${unit.id} breaks from its group to cover an empty city at (${lastResort.col},${lastResort.row})`);
          return lastResort;
        }
      }

    // ── Caravan delivery is governed by the CaravanGovernor (see the
    //    interception block in the unit loop): sticky missions, risk-aware
    //    routing, one scout at a time, last-resort disband. A caravan that
    //    reaches this point is on SCOUT duty and falls through to the generic
    //    exploration at the bottom of this function.

    // Diplomats head to a known foreign city to open negotiations (Civ I).
    if (unit.type === 'diplomat') {
      const diplomatTarget = this.chooseDiplomatTarget(unit);
      if (diplomatTarget) {
        debugLog(`[AI-DIPLOMAT] Diplomat ${unit.id} heading to foreign city (${diplomatTarget.col},${diplomatTarget.row})`);
        return diplomatTarget;
      }
      // No known foreign city — fall through and explore like other civilians.
    }

    // Special handling for settlers: the movement loop's settler interception
    // already ran the settlement search this turn and cached the result here,
    // so founding a city takes priority over everything else. When no spot was
    // found (and no improvement to build) the settler falls through and
    // explores like any other civilian.
    if (unit.type === 'settler') {
      // Colony mission: this settler is reserved for a small island. Walk to
      // the coast and wait for the ferry instead of founding at home.
      const mission = this.getColonyMissionForSettler(storage, unit.id);
      if (mission && mission.stage === 'gather') {
        const rendezvous = this.findColonyRendezvous(unit);
        if (rendezvous) {
          return rendezvous;
        }
      }

      const cached = unit._aiSettlement;
      if (cached) {
        // Exposed and alone: shelter or hold instead of walking into the
        // raider. Guarded walks are covered — the guard soaks the attack.
        const hold = this.settlerHoldTarget(unit, cached);
        if (hold) return hold;
        debugLog(`[AI-SETTLER] Settler ${unit.id} heading to settlement (${cached.col},${cached.row})`);
        return { col: cached.col, row: cached.row };
      }
      // Late-game infrastructure mode: the settler was assigned a field of one
      // of its own cities to work and walks there instead of founding.
      const worksTile = unit._aiWorksTarget;
      if (worksTile) {
        // Standing on the assigned tile with work already running: the tile is
        // being built, nothing to do here.
        if (unit.workTarget) {
          debugLog(`[AI-INFRA] Settler ${unit.id} is building on (${worksTile.col},${worksTile.row})`);
          unit._aiWorksTarget = null;
        } else if (worksTile.col === unit.col && worksTile.row === unit.row) {
          // Standing on it and NOT building. Returning it as a target sends the
          // settler to the square it already occupies, which the movement code
          // answers with `hold:already_at_target` — a turn spent doing nothing,
          // repeated for the rest of the game. This was the single largest
          // idle-settler source in the pinned game: 103 of 113 idle turns were
          // one settler holding on the same tile. Drop the assignment so the
          // settler picks another tile (or founds) next turn.
          debugLog(`[AI-INFRA] Settler ${unit.id} stands on unusable works tile (${worksTile.col},${worksTile.row}) — releasing it`);
          this.gameEngine.log('ai', `Settler releases works tile — ${unit.civilizationId} settler ${unit.id} at (${unit.col},${unit.row})`, {
            civilizationId: unit.civilizationId, action: 'works_release', unitId: unit.id, unitType: 'settler',
          });
          unit._aiWorksTarget = null;
        } else {
          debugLog(`[AI-INFRA] Settler ${unit.id} heading to works tile (${worksTile.col},${worksTile.row})`);
          return { col: worksTile.col, row: worksTile.row };
        }
      }
      // Civ1 income strategy: no settlement worth founding — walk to the
      // nearest friendly worked tile (grassland/plains/desert) lacking a road
      // and build a road there to boost the city's commerce → tax + science.
      if (!unit.workTarget) {
        const tradeRoad = this.findTradeRoadTarget(unit);
        if (tradeRoad) {
          debugLog(`[AI-SETTLER] Settler ${unit.id} heading to worked tile (${tradeRoad.col},${tradeRoad.row}) to build a trade road`);
          // Record it. The movement loop's "did I arrive?" test is keyed on
          // `_aiWorksTarget`, so returning a works tile WITHOUT recording it
          // sent the settler there and then let it hold at the target with
          // nothing to do — a whole turn spent standing on the field it had
          // been sent to improve.
          unit._aiWorksTarget = tradeRoad;
          unit._aiSettlement = null;
          return tradeRoad;
        }
      }
      unit._aiWorksTarget = null;
    }

    // Special handling for scouts: use EnemySearcher to find enemies
    if (unit.type === 'scout') {
      debugLog(`[AI-SCOUT] Scout detected at (${unit.col}, ${unit.row}), checking for enemies`);

      // Defense override: exploration is less important than garrisoning an
      // undefended friendly city while an enemy is close. When the threat
      // clears (enemy gone or other troops arrive) this returns null and the
      // scout resumes exploring.
      try {
        const defenseTarget = this.findScoutDefenseTarget(unit);
        if (defenseTarget) {
          debugLog(`[AI-SCOUT] Defending undefended city at (${defenseTarget.col},${defenseTarget.row}) — enemy close`);
          return defenseTarget;
        }
      } catch (error) {
        console.error(`[AI-SCOUT] Error in scout defense check:`, error);
      }

      // Scouts collect scouted villages before resuming zone exploration —
      // the one-time rewards (free tech, units, gold, even a city) are worth
      // a short detour, and the village is consumed so the scout returns to
      // reconnaissance immediately after.
      {
        const scoutVillage = this.findNearestVillage(unit);
        if (scoutVillage) {
          debugLog(`[AI-SCOUT] Scout ${unit.id} heading to village at (${scoutVillage.col},${scoutVillage.row})`);
          return scoutVillage;
        }
      }

      try {
        // Check if scout already found an enemy (stored in unit state)
        if (unit.enemyFound) {
          debugLog(`[AI-SCOUT] Scout ${unit.id} has found enemy, returning to nearest city`);
          const nearestCity = AIUtility.findNearestOwnCity(
            unit.col,
            unit.row,
            unit.civilizationId,
            this.gameEngine.cities,
            (col1, row1, col2, row2) => this.gameEngine.squareGrid!.squareDistance(col1, row1, col2, row2)
          );
          if (nearestCity) {
            // Once home, clear the return order so this scout can resume
            // reconnaissance next turn. Leaving enemyFound set made it
            // select its own city forever and starved the army's intelligence.
            if (nearestCity.col === unit.col && nearestCity.row === unit.row) {
              unit.enemyFound = false;
              unit.enemyLocation = undefined;
            } else {
              debugLog(`[AI-SCOUT] Scout returning to nearest city at (${nearestCity.col}, ${nearestCity.row})`);
              return { col: nearestCity.col, row: nearestCity.row };
            }
          }
        }

        // Phase 1: Initialize scout zones for this civilization
        this.gameEngine.assignScoutZones(unit.civilizationId);

        // Find this scout's zone index
        const scouts = this.gameEngine.units.filter((u: Unit) => u.civilizationId === unit.civilizationId && u.type === 'scout');
        const scoutIndex = scouts.findIndex(s => s.id === unit.id);
        debugLog(`[AI-SCOUT] Scout ${scoutIndex + 1}/${scouts.length} searching zone ${scoutIndex}`);

        // Get visibility check function - use per-player visibility storage
        const playerStorage = this.gameEngine.getPlayerStorage(unit.civilizationId);
        const isVisible = (col: number, row: number) => {
          if (playerStorage) {
            const idx = row * this.gameEngine.map!.width + col;
            return playerStorage.visibility[idx] || playerStorage.explored[idx] || false;
          }
          // Fallback to tile visibility if storage not available
          const tile = this.gameEngine.getTileAt(col, row);
          return tile && (tile.visible || tile.explored);
        };

        // Phase 1 & 4: Search only within scout's assigned zone with performance monitoring
        const enemyResult = this.gameEngine.measurePerformance('Scout enemy search', () =>
          EnemySearcher.findNearestEnemy(
            unit.col,
            unit.row,
            this.gameEngine.map.width,
            this.gameEngine.map.height,
            (col, row) => {
              // Filter getUnitAt results to zone boundary
              if (scoutIndex >= 0 && !this.gameEngine.isInScoutZone(unit.civilizationId, scoutIndex, col, row)) return null;
              return this.gameEngine.getUnitAt(col, row);
            },
            (col, row) => {
              // Filter getCityAt results to zone boundary
              if (scoutIndex >= 0 && !this.gameEngine.isInScoutZone(unit.civilizationId, scoutIndex, col, row)) return null;
              return this.gameEngine.getCityAt(col, row);
            },
            isVisible,
            unit.civilizationId,
            undefined,
            (civId) => this.isTeammate(unit.civilizationId, civId),
          )
        );

        if (enemyResult) {
          debugLog(`[AI-SCOUT] Enemy ${enemyResult.targetType} found at (${enemyResult.col}, ${enemyResult.row}), distance: ${enemyResult.distance}`);

          // Phase 3.3: Check if this enemy was already discovered by another scout
          const storage = this.gameEngine.getPlayerStorage(unit.civilizationId);
          let alreadyKnown = false;
          if (storage) {
            // Get enemy civilization ID
            let enemyCivId = -1;
            if (enemyResult.targetType === 'unit') {
              const unit = this.gameEngine.getUnitAt(enemyResult.col, enemyResult.row);
              if (unit) enemyCivId = unit.civilizationId;
            } else if (enemyResult.targetType === 'city') {
              const city = this.gameEngine.getCityAt(enemyResult.col, enemyResult.row);
              if (city) enemyCivId = city.civilizationId;
            }

            if (enemyCivId >= 0 && storage.enemyLocations.has(enemyCivId)) {
              const existing = storage.enemyLocations.get(enemyCivId)!.find(e => e.id === enemyResult.targetId);
              if (existing) {
                alreadyKnown = true;
                debugLog(`[AI-SCOUT] Enemy ${enemyResult.targetType} at (${enemyResult.col}, ${enemyResult.row}) already known, updating last seen`);
                existing.lastSeenRound = this.gameEngine.roundManager.getRoundNumber();
              }
            }
          }

          if (!alreadyKnown) {
            // Store enemy location in player storage for civilization-wide decision making
            this.gameEngine.recordEnemyLocation(unit.civilizationId, enemyResult);

            // Civ1: a scout that spots a lone enemy UNIT keeps exploring — the
            // army handles units. Only an enemy CITY is valuable enough to
            // report home (it feeds the offensive plan so the army can
            // besiege it). Previously the scout returned home on ANY enemy
            // contact, so enemy cities were never recorded and the AI never
            // laid siege (its armies only ever chased dead unit locations).
            if (enemyResult.targetType === 'city') {
              const targetCity = this.gameEngine.getCityAt(enemyResult.col, enemyResult.row);

              // Scout rush: if the enemy city is undefended, the AI scout
              // attempts a 30% rush capture instead of running home.
              if (targetCity
                && targetCity.civilizationId !== unit.civilizationId
                && !this.isTeammate(unit.civilizationId, targetCity.civilizationId)) {
                const cityDefenders = this.gameEngine.units.filter(
                  (u: Unit) => u.civilizationId === targetCity.civilizationId
                    && u.col === targetCity.col
                    && u.row === targetCity.row
                    && u.isDefeated !== true
                    && u.id !== unit.id,
                );
                if (cityDefenders.length === 0) {
                  // Move the scout onto the city tile — moveUnit will
                  // evaluate the 30% rush chance automatically.
                  debugLog(`[AI-SCOUT] Rush opportunity: undefended city ${targetCity.name} at (${enemyResult.col},${enemyResult.row})`);
                  return { col: enemyResult.col, row: enemyResult.row };
                }
              }

              // Mark that scout found enemy
              unit.enemyFound = true;
              unit.enemyLocation = { col: enemyResult.col, row: enemyResult.row };

              // Start returning to nearest city
              const nearestCity = AIUtility.findNearestOwnCity(
                unit.col,
                unit.row,
                unit.civilizationId,
                this.gameEngine.cities,
                (col1, row1, col2, row2) => this.gameEngine.squareGrid!.squareDistance(col1, row1, col2, row2)
              );
              if (nearestCity) {
                debugLog(`[AI-SCOUT] Scout returning to nearest city at (${nearestCity.col}, ${nearestCity.row})`);
                return { col: nearestCity.col, row: nearestCity.row };
              }
            }
            // Enemy unit spotted: record it for the army, then keep exploring
            // (fall through to the zone search below) to find their cities.
          }
        } else {
          debugLog(`[AI-SCOUT] No enemy found near (${unit.col}, ${unit.row}), continuing exploration`);
        }
      } catch (error) {
        console.error(`[AI-SCOUT] Error using EnemySearcher:`, error);
      }
    }

    // 1) Nearby enemy unit (check before exploration for combat awareness)
    const enemy = AIUtility.findNearbyEnemy(
      unit.col,
      unit.row,
      unit.civilizationId,
      (col, row) => this.gameEngine.squareGrid!.getNeighbors(col, row),
      (col, row) => this.gameEngine.getUnitAt(col, row),
      (civId) => this.isTeammate(unit.civilizationId, civId),
    );
    // 1) Nearby hostile unit. Scouts flank it and a SCOUTING CARAVAN routes
    //    around it (it is cargo, not a fighter — charging the enemy would
    //    throw the delivery away); other units take it on.
    if (enemy
      && unit.type !== 'caravan'
      && !this.isPeacefulNomad(unit.civilizationId, enemy.civilizationId)) {
      // Scouts are intelligence units, not disposable melee units.  When a
      // hostile unit blocks the direct route, choose a passable waypoint on
      // either side of it.  This creates a real flanking/scouting flow: the
      // scout keeps looking for a route around the enemy and can reach the
      // unexplored territory behind it instead of repeating contact/retreat.
      if (unit.type === 'scout') {
        const flank = this.findScoutRouteAroundEnemy(unit, enemy as { col: number; row: number });
        if (flank) {
          debugLog(`[AI-SCOUT] Routing around enemy at (${enemy.col},${enemy.row}) via (${flank.col},${flank.row})`);
          return flank;
        }
      }
      debugLog(`[AI] Chose enemy unit at (${enemy.col},${enemy.row})`);
      return { col: enemy.col, row: enemy.row };
    }

    // 2) Nearby unexplored tile.
    //    Team region preference: frontier tiles claimed by a teammate's
    //    explorer are skipped FIRST (so two scouts stop sweeping the same
    //    fog); if that left nothing AND a claim actually filtered a candidate,
    //    the plain filter runs as fallback — so a scout can never starve
    //    behind a teammate's region. The `yieldedToTeammate` guard keeps the
    //    fallback from running in free-for-all games (or when nothing was
    //    claimed), which would burn extra seeded-RNG draws in
    //    `findNearbyUnexplored`'s shuffle and shift the whole deterministic
    //    turn stream for no benefit.
    let yieldedToTeammate = false;
    const nearbyFilter = (preferOwnRegion: boolean) => (col: number, row: number) => {
      if (!(this.gameEngine.isTilePassable?.(col, row) ?? true)) return false;
      if (!this.areLandConnected(unit.col, unit.row, col, row)) return false;
      if (unit._blockedScoutTargets instanceof Set && unit._blockedScoutTargets.has(`${col},${row}`)) return false;
      const occupant = this.gameEngine.getUnitAt?.(col, row);
      if (occupant && occupant.civilizationId === unit.civilizationId) return false;
      if (preferOwnRegion && (this.gameEngine.teamCoordinator?.shouldYield(unit, col, row) ?? false)) {
        yieldedToTeammate = true;
        this.gameEngine.teamCoordinator?.noteClaimYield();
        return false;
      }
      return true;
    };
    const unexploredFilter: (col: number, row: number) => boolean =
      (col, row) => typeof this.gameEngine.isExploredByPlayer === 'function'
        ? this.gameEngine.isExploredByPlayer(unit.civilizationId, col, row)
        : !!this.gameEngine.getTileAt(col, row)?.explored;
    const unexplored = AIUtility.findNearbyUnexplored(
      unit.col,
      unit.row,
      (col, row) => this.gameEngine.squareGrid!.getNeighbors(col, row),
      (col, row) => this.gameEngine.getTileAt(col, row) as { type: string; explored?: boolean; resource?: string | null; fortress?: boolean; river?: boolean; passable?: boolean } | null | undefined,
      // Island movement + reachability filter:
      //  - only unexplored tiles on the unit's own landmass are reachable by
      //    land (across the water needs a ship),
      //  - tiles the scout already failed to enter (blocked-target guard) are
      //    skipped so it stops re-picking the same occupied/blocked tile,
      //  - tiles held by a friendly unit are skipped (no stacking),
      //  - tiles claimed by a teammate's explorer are skipped on the first
      //    pass (team coordination, see above).
      nearbyFilter(true),
      unexploredFilter,
      this.gameEngine.rng
    ) ?? (yieldedToTeammate ? AIUtility.findNearbyUnexplored(
      unit.col,
      unit.row,
      (col, row) => this.gameEngine.squareGrid!.getNeighbors(col, row),
      (col, row) => this.gameEngine.getTileAt(col, row) as { type: string; explored?: boolean; resource?: string | null; fortress?: boolean; river?: boolean; passable?: boolean } | null | undefined,
      nearbyFilter(false),
      unexploredFilter,
      this.gameEngine.rng
    ) : null);
    if (unexplored) {
      debugLog(`[AI] Chose unexplored tile at (${unexplored.col},${unexplored.row})`);
      return { col: unexplored.col, row: unexplored.row };
    }

    // ScoutMemory: re-scout stale enemy positions if no immediate exploration targets.
    // Scans discoveries of ALL enemy civs (previously it searched the scout's OWN
    // civ id, which never matched anything).
    if (unit.type === 'scout' && this.gameEngine.scoutMemory) {
      const staleTarget = this.gameEngine.scoutMemory.getNearestStaleTarget?.(
        unit.col, unit.row, unit.civilizationId
      );
      if (staleTarget && (staleTarget.col !== unit.col || staleTarget.row !== unit.row)) {
        debugLog(`[AI-SCOUT] ScoutMemory target at (${staleTarget.col},${staleTarget.row})`);
        return { col: staleTarget.col, row: staleTarget.row };
      }
    }

    // Special exploration logic for scouts when no immediate unexplored tiles
    if (unit.type === 'scout') {
      const scoutExplorationTarget = this.findScoutExplorationTarget(unit);
      if (scoutExplorationTarget) {
        debugLog(`[AI-SCOUT] Chose exploration target at (${scoutExplorationTarget.col},${scoutExplorationTarget.row})`);
        return { col: scoutExplorationTarget.col, row: scoutExplorationTarget.row };
      }
    }

    // 3) Choose best neighbor based on terrain cost
    debugLog(`[AI] No unexplored or enemy targets found, choosing best neighbor`);

    const neighbors = this.gameEngine.squareGrid.getNeighbors(unit.col, unit.row);
    const terrainAnalysis = AIUtility.analyzeSurroundingTerrain(
      unit.col,
      unit.row,
      neighbors,
      (col, row) => this.gameEngine.getTileAt(col, row) as { type: string; explored?: boolean; resource?: string | null; fortress?: boolean; river?: boolean; passable?: boolean } | null | undefined,
      (col, row) => this.gameEngine.getUnitAt(col, row),
      (col, row) => this.gameEngine.squareGrid!.isValidSquare(col, row)
    );
    if (terrainAnalysis.passableMoves.length > 0) {
      debugLog(`[AI] Terrain analysis: ${terrainAnalysis.passableMoves.length} passable tiles, min cost: ${terrainAnalysis.minCost}, avg cost: ${terrainAnalysis.averageCost.toFixed(1)}`);

      const bestMove = AIUtility.chooseBestMove(terrainAnalysis);
      if (bestMove) {
        const terrainName = AIUtility.getTerrainName(bestMove.terrainType);
        debugLog(`[AI] Chose best neighbor at (${bestMove.col},${bestMove.row}) - ${terrainName} (cost: ${bestMove.moveCost})`);
        return { col: bestMove.col, row: bestMove.row };
      }
    }

    debugLog(`[AI] No valid target found for unit ${unit.id}`);
    return null;
  }

  /** Pick a safe waypoint that moves a scout around a nearby blocking enemy. */
  public findScoutRouteAroundEnemy(
    scout: Pick<Unit, 'col' | 'row' | 'civilizationId'>,
    enemy: Pick<Unit, 'col' | 'row'>
  ): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;

    const dx = scout.col - enemy.col;
    const dy = scout.row - enemy.row;
    const side = Math.abs(dx) >= Math.abs(dy) ? { col: 0, row: 1 } : { col: 1, row: 0 };
    const candidates = [
      { col: enemy.col + side.col * 2, row: enemy.row + side.row * 2 },
      { col: enemy.col - side.col * 2, row: enemy.row - side.row * 2 },
      { col: enemy.col + side.col * 3, row: enemy.row + side.row * 3 },
      { col: enemy.col - side.col * 3, row: enemy.row - side.row * 3 },
    ];

    return candidates
      .filter((candidate) => grid.isValidSquare(candidate.col, candidate.row))
      .filter((candidate) => this.gameEngine.isTilePassable?.(candidate.col, candidate.row) ?? true)
      .filter((candidate) => !this.gameEngine.getUnitAt?.(candidate.col, candidate.row))
      .map((candidate) => ({
        ...candidate,
        distance: grid.squareDistance(scout.col, scout.row, candidate.col, candidate.row),
      }))
      .sort((a, b) => a.distance - b.distance)[0] ?? null;
  }

  // ─── AI diplomat units (Civ I: diplomats move to an enemy city/unit to
  //      initiate diplomacy) ───────────────────────────────────────────

  /**
   * Pick a destination for an AI diplomat: the nearest foreign city the civ
   * knows about. Civs we are NOT at war with are preferred (a diplomat walking
   * into a war zone is wasted); among those, pick the nearest.
   */
  private chooseDiplomatTarget(unit: Unit): { col: number; row: number } | null {
    const civId = unit.civilizationId;
    const storage = this.gameEngine.getPlayerStorage?.(civId);
    const dm = this.gameEngine.diplomacyManager;
    const squareDistance = (c1: number, r1: number, c2: number, r2: number) =>
      this.gameEngine.squareGrid?.squareDistance(c1, r1, c2, r2) ?? Infinity;

    const candidates: Array<{ col: number; row: number; civId: number; distance: number }> = [];

    // 1) Known enemy cities recorded by scouts.
    if (storage?.enemyLocations instanceof Map) {
      for (const [enemyCivId, locations] of storage.enemyLocations.entries()) {
        if (enemyCivId === civId) continue;
        for (const loc of locations) {
          if (loc.type !== 'city') continue;
          candidates.push({
            col: loc.col,
            row: loc.row,
            civId: enemyCivId,
            distance: squareDistance(unit.col, unit.row, loc.col, loc.row),
          });
        }
      }
    }

    // 2) Foreign cities this civ has already explored (belt & braces — scouts
    //    may not have recorded every one).
    if (this.gameEngine.cities) {
      for (const city of this.gameEngine.cities) {
        if (city.civilizationId === civId) continue;
        if (typeof this.gameEngine.isExploredByPlayer === 'function' &&
            !this.gameEngine.isExploredByPlayer(civId, city.col, city.row)) continue;
        if (candidates.some(c => c.col === city.col && c.row === city.row)) continue;
        candidates.push({
          col: city.col,
          row: city.row,
          civId: city.civilizationId,
          distance: squareDistance(unit.col, unit.row, city.col, city.row),
        });
      }
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => a.distance - b.distance);
    const atPeace = candidates.filter(c => !dm?.isAtWar(civId, c.civId));
    return (atPeace.length > 0 ? atPeace : candidates)[0];
  }

  /**
   * Choose which diplomatic action an AI diplomat performs on contact with a
   * foreign civ.
   *
   * The negotiation itself (peace when outmatched, alliance when friendly,
   * tribute when dominant) is a short ladder because those are the only terms
   * whose answer depends on nothing but the two civs. Everything else is asked
   * of the shared policy scorer instead — `AIDiplomacyPolicy.scoreCandidates`
   * is what the per-turn pass already uses, so a diplomat proposing a trade
   * pact is weighed exactly as carefully as a civ deciding on its own. The
   * candidates it returns are then filtered down to what the engine actually
   * offers at this spot, so the AI can never pick an ability the rules do not
   * grant (an embassy inside a war zone, a bribe of a city).
   */
  private chooseDiplomatAction(unit: Unit, targetCivId: number, available: string[]): string {
    const civId = unit.civilizationId;
    const dm = this.gameEngine.diplomacyManager;
    const ownStrength = dm?.estimateTeamStrength?.(civId) ?? dm?.estimateMilitaryStrength?.(civId) ?? 0;
    const theirStrength = dm?.estimateTeamStrength?.(targetCivId) ?? dm?.estimateMilitaryStrength?.(targetCivId) ?? 0;
    const attitude = dm?.getAttitude?.(civId, targetCivId) ?? 'neutral';
    const status = dm?.getStatus?.(civId, targetCivId) ?? 'peace';
    const personality = this.gameEngine.civilizations?.[civId]?.personality
      ?? { aggression: 5, diplomacy: 5, military: 5 };
    const has = (a: string) => available.includes(a);

    // A bribe buys an enemy UNIT outright, mid-war, for gold — the fastest way
    // to swing a fight that is going badly, and the one action here that costs
    // money rather than asking for it. Worth it only for a target expensive
    // enough to matter and only when the treasury can survive the fee.
    if (has('bribe_unit') && this.wouldPayToBribe(civId, targetCivId, unit)) {
      return 'bribe_unit';
    }

    // Standing inside a foreign city at peace is an infiltration, and the
    // scoring for it lives with the rest of the diplomacy arithmetic rather
    // than in this ladder — see EspionagePolicy. It runs before the treaty
    // options because founding an embassy is what unlocks them.
    const infiltration = this.chooseInfiltration(unit, targetCivId, available);
    if (infiltration) return infiltration;

    if (status === 'war') {
      // Outmatched → sue for peace outright; otherwise a ceasefire.
      if (theirStrength > ownStrength * 1.3 && has('propose_peace')) return 'propose_peace';
      if (has('propose_ceasefire')) return 'propose_ceasefire';
      if (has('propose_peace')) return 'propose_peace';
    } else if (status === 'ceasefire') {
      if (has('propose_peace')) return 'propose_peace';
    } else if (status === 'peace') {
      // Alliance if friendly + comparable strength + a diplomatic leader.
      const ratio = Math.min(ownStrength, theirStrength) / Math.max(ownStrength, theirStrength, 1);
      if (attitude === 'friendly' && ratio > 0.5 && personality.diplomacy >= 6 && has('propose_alliance')) return 'propose_alliance';
      // Otherwise demand tribute when clearly stronger.
      if (personality.aggression >= 6 && ownStrength > theirStrength * 2 && has('demand_tribute')) return 'demand_tribute';
    }

    // ── The remaining terms ───────────────────────────────────────────
    // Open borders, trade, an exchange of knowledge, a non-aggression pact, a
    // defence pact, an embargo: all of them are scored by the same policy the
    // AI's own turn-to-turn diplomacy uses, so a diplomat standing in a city is
    // not a worse negotiator than the civ that never built one.
    const treaty = this.chooseDiplomatTreaty(civId, targetCivId, available);
    if (treaty) return treaty;

    return 'gather_intelligence';
  }

  /**
   * The best treaty term this diplomat can put on the table here, or null.
   *
   * Scored by `AIDiplomacyPolicy.scoreCandidates` and filtered to `available`,
   * so a term the engine has not offered — one that needs an embassy this pair
   * has not founded, or one already in force — is never selected.
   */
  private chooseDiplomatTreaty(civId: number, targetCivId: number, available: string[]): string | null {
    const dm = this.gameEngine.diplomacyManager;
    const ctx = dm?.policyContextFor?.(civId, targetCivId);
    if (!ctx) return null;

    // The policy also weighs declaring war and breaking an alliance. A diplomat
    // is not an army: it cannot take a city or walk away from a partner, so
    // those two are not abilities it has and are dropped before scoring.
    const candidates = scoreCandidates(ctx).filter(
      c => c.action !== 'declare_war' && c.action !== 'break_alliance' && available.includes(c.action),
    );
    const chosen = chooseAction(candidates, ctx);
    if (!chosen) return null;
    debugLog(
      `[AI-DIPLOMAT] Civ ${civId} → ${targetCivId}: ${chosen.action} `
      + `(${chosen.score}, because ${chosen.because})`,
    );
    return chosen.action;
  }

  /**
   * Pick which of the adjacent courts this diplomat opens with.
   *
   * A diplomat can stand between two rivals. Choosing by neighbour order meant
   * the civ silently picked whichever tile the grid happened to yield first, so
   * the answer is now the court this turn can be spent on most productively:
   * each is offered to `chooseDiplomatAction` and the resulting action ranked.
   */
  private chooseDiplomatContact(
    unit: Unit,
    targets: DiplomatTarget[],
  ): { target: DiplomatTarget; action: string } | null {
    let best: { target: DiplomatTarget; action: string; value: number } | null = null;
    for (const target of targets) {
      const action = this.chooseDiplomatAction(unit, target.targetCivId, target.actions);
      const value = this.diplomatActionValue(unit, target, action);
      if (!best || value > best.value) best = { target, action, value };
    }
    return best ? { target: best.target, action: best.action } : null;
  }

  /**
   * How much this turn's action is worth at this target, used only to rank two
   * courts against each other. Ordered the way a diplomat's time is: open the
   * channel first (nothing else is possible without it), then take the
   * irreversible gains, then the negotiations, then the treaties, and read the
   * enemy's books only when there is nothing better to do.
   */
  private diplomatActionValue(unit: Unit, target: DiplomatTarget, action: string): number {
    const dm = this.gameEngine.diplomacyManager;
    const civId = unit.civilizationId;
    const city = target.cityId
      ? this.gameEngine.cities.find(c => c.id === target.cityId)
      : undefined;
    const cityShields = city?.productionProgress ?? 0;
    const techsWeWant = dm?.getTechTradeOptions?.(civId, target.targetCivId)?.theyHaveWeLack.length ?? 0;

    switch (action) {
      // The gateway: without an embassy there is no treaty, no exchange and no
      // negotiation screen for this court at all.
      case 'establish_embassy': return 40;
      case 'steal_technology': return techsWeWant > 0 ? 32 : 5;
      case 'industrial_sabotage': return cityShields > 0 ? 26 : 4;
      case 'bribe_unit': return 24;
      case 'propose_peace': return 22;
      case 'propose_ceasefire': return 16;
      case 'offer_tech_exchange': return 20;
      case 'offer_tech_for_gold': return 19;
      case 'gift_technology': return 17;
      case 'demand_tribute': return 18;
      case 'propose_trade_agreement': return 15;
      case 'propose_alliance': return 14;
      case 'propose_non_aggression': return 12;
      case 'offer_open_borders': return 10;
      case 'propose_mutual_defense': return 9;
      case 'propose_embargo': return 6;
      case 'investigate_city': return 8;
      default: return 2;
    }
  }

  /**
   * Which infiltration this diplomat runs, given what the engine is actually
   * offering it. Returns null when the city offers nothing to infiltrate (a
   * unit target, or a war — the engine refuses those anyway) or when the
   * scoring says nothing is worth the risk.
   *
   * The scores live in `EspionagePolicy`; this only assembles the facts the
   * policy needs, so the decision stays testable without a live engine.
   */
  private chooseInfiltration(unit: Unit, targetCivId: number, available: string[]): string | null {
    const ESPIONATIONS: DiplomatAction[] = ['establish_embassy', 'investigate_city', 'steal_technology', 'industrial_sabotage'];
    const offered = available.filter((a) => ESPIONATIONS.includes(a as DiplomatAction)) as DiplomatAction[];
    if (offered.length === 0) return null;

    const civId = unit.civilizationId;
    const dm = this.gameEngine.diplomacyManager;
    const civ = this.gameEngine.civilizations?.[civId];
    const weights = dm?.weightsFor?.(civId) ?? {
      hostility: 5, warmongering: 5, trustSensitivity: 5, greed: 5, loyalty: 5,
      paranoia: 5, vengeance: 5, xenophobia: 5, patience: 5,
    };

    // The city this diplomat is infiltrating. `getDiplomatTargets` finds it in
    // the diplomat's NEIGHBOURHOOD — a diplomat stands beside a city, never on
    // it — so looking at the diplomat's own tile would always come back empty
    // and sabotage would never be scored at all.
    const city = this.adjacentCityOf(unit, targetCivId);

    const ctx: EspionageContext = {
      civId,
      targetCivId,
      weights,
      status: dm?.getStatus?.(civId, targetCivId) ?? 'peace',
      attitude: dm?.getAttitude?.(civId, targetCivId) ?? 'neutral',
      exhaustion: dm?.getWarExhaustion?.(civId) ?? 0,
      hasEmbassy: dm?.hasEmbassy?.(civId, targetCivId) ?? false,
      techsWeWant: dm?.getTechTradeOptions?.(civId, targetCivId)?.theyHaveWeLack ?? [],
      cityShields: (city as { productionProgress?: number } | undefined)?.productionProgress ?? 0,
      round: this.gameEngine.roundManager?.getRoundNumber?.() ?? 0,
      sequence: (civ?.name?.length ?? 0) + available.length,
    };

    const chosen = chooseEspionageAction(ctx);
    if (!chosen) return null;
    // Only run what the engine actually put on the menu.
    return offered.includes(chosen.action) ? chosen.action : null;
  }

  /**
   * The enemy city of `civId` this unit stands next to, if any — the same
   * lookup `GameEngine.getDiplomatTargets` performs when it decides what the
   * menu offers. Units on the city tile are not considered: that is combat.
   */
  private adjacentCityOf(unit: Unit, civId: number): City | undefined {
    const grid = this.gameEngine.squareGrid;
    if (!grid?.getNeighbors) return undefined;
    for (const n of grid.getNeighbors(unit.col, unit.row)) {
      const city = this.gameEngine.getCityAt?.(n.col, n.row);
      if (city && city.civilizationId === civId) return city;
    }
    return undefined;
  }

  /**
   * The opening-era envoy's destination: a walkable tile ADJACENT to the
   * nearest known, peaceful human city. Null outside the window, at war, or
   * when no human court has been met/seen yet — the diplomat then resumes its
   * ordinary menu. This is the "the AI seeks you" half of the early exchange:
   * once contact exists, a diplomat walks to the player's door so the visit
   * (considerTradeVisit) can table the deal in person.
   */
  private earlyEnvoyTarget(unit: Unit): { col: number; row: number } | null {
    if (this.roundOf() > EARLY_TECH_EXCHANGE_MAX_ROUND) return null;
    const dm = this.gameEngine.diplomacyManager;
    if (!dm) return null;
    const civId = unit.civilizationId;
    const grid = this.gameEngine.squareGrid;

    let target: { col: number; row: number } | null = null;
    let best = Infinity;
    for (const city of this.gameEngine.cities ?? []) {
      const owner = this.gameEngine.civilizations?.[city.civilizationId];
      if (owner?.isHuman !== true || owner.isAlive === false) continue;
      if (!dm.hasContacted?.(civId, city.civilizationId)) continue;
      if (dm.isAtWar?.(civId, city.civilizationId)) continue;
      // Only courts this civ has actually SEEN: an envoy does not march at a
      // rumour on the far side of an unexplored map.
      if (!this.gameEngine.isExploredByPlayer?.(civId, city.col, city.row)) continue;
      const dist = grid?.squareDistance?.(unit.col, unit.row, city.col, city.row)
        ?? Math.max(Math.abs(unit.col - city.col), Math.abs(unit.row - city.row));
      if (dist < best) {
        best = dist;
        target = { col: city.col, row: city.row };
      }
    }
    // Already standing at the court (Chebyshev <= 1) — the visit flow tables
    // the deal itself; a target here would just re-walk the diplomat.
    if (!target || best <= 1) return null;

    // Approach tile: any passable, unoccupied neighbour of the city.
    for (const n of grid?.getNeighbors?.(target.col, target.row) ?? []) {
      if (this.gameEngine.isTilePassable?.(n.col, n.row) && !this.gameEngine.getUnitAt?.(n.col, n.row)) {
        return { col: n.col, row: n.row };
      }
    }
    return null;
  }

  /**
   * An ordinary unit, already standing beside a foreign city, pays a visit and
   * proposes an Exchange of Knowledge — if the evaluator says the trade leaves
   * this civ better off.
   *
   * Two things make this a visit rather than a trade mission. The unit never
   * *travels* for it: it only trades when it is already adjacent, so a warrior
   * marching past a neighbour's wall may come home with its libraries, and a
   * civ cannot dispatch one on purpose. And it is not consumed — it has simply
   * spent a turn talking, so the exchange costs the visit and nothing else.
   *
   * Returns true when the visit happened, so the caller can stop processing
   * the unit: the offer is on its way and the unit has nothing left to do.
   */
  private considerTradeVisit(unit: Unit): boolean {
    // The opening era gives diplomats a second job: they become the ENVOY and
    // seek the human court to table the Exchange of Knowledge in person.
    // Everyone else keeps the ordinary visit rules; outside the window a
    // diplomat is back to its own, richer menu.
    const earlyWindow = this.roundOf() <= EARLY_TECH_EXCHANGE_MAX_ROUND;
    if (unit.type === 'diplomat') {
      if (!earlyWindow) return false;
    } else if (NON_VISITING_UNIT_TYPES.has(unit.type)) {
      // Civilians and transports have jobs that are not conversation.
      return false;
    }

    const civId = unit.civilizationId;
    const dm = this.gameEngine.diplomacyManager;
    if (!dm) return false;

    for (const other of this.gameEngine.civilizations ?? []) {
      if (other.id === civId || other.isAlive === false) continue;

      // An envoy seeks the HUMAN court only; ordinary units may visit anyone.
      if (unit.type === 'diplomat' && other.isHuman !== true) continue;

      // Only a city the unit is standing NEXT TO counts. Standing on the tile
      // itself is combat, and a unit elsewhere is not visiting anything.
      const city = this.adjacentCityOf(unit, other.id);
      if (!city) continue;

      // A visit is a peacetime courtesy. At war the unit is a soldier.
      if (dm.isAtWar?.(civId, other.id)) continue;

      // Civ I: no Exchange of Knowledge without a channel. The same embassy
      // gate the negotiation screen uses, so a civ cannot skip it by walking
      // a warrior up to the wall. The opening-era envoy IS the channel: the
      // deal travels with the messenger standing at the human court's door.
      if (!dm.hasEmbassy?.(civId, other.id) && !(unit.type === 'diplomat' && other.isHuman === true)) continue;

      // Do not offer the same court a swap every single turn it stands there.
      if ((this.recentTradeVisit.get(other.id) ?? -Infinity) >= this.roundOf()) continue;

      const opts = dm.getTechTradeOptions?.(civId, other.id);
      if (!opts) continue;

      // Inside the window the envoy tablets the guaranteed exchange; after it
      // (and for ordinary units always) the deal must pay for itself.
      const deal = unit.type === 'diplomat'
        ? this.pickEarlyVisitDeal(civId, other.id, opts)
        : this.pickVisitDeal(civId, other.id, opts);
      if (!deal) continue;

      // An envoy's visit cools the pair down for several rounds — it stands
      // at the court, it does not re-knock every turn.
      this.recentTradeVisit.set(other.id, this.roundOf() + (unit.type === 'diplomat' ? 8 : 0));
      const otherName = other.name ?? `Civ ${other.id}`;
      const techName = (id: string): string =>
        TECHNOLOGIES_DATA.find((t) => t.id === id)?.name ?? id;
      // The visit is the meeting: the unit stands at the other court's own
      // door, so the knowledge travels with it and no diplomat has to cross
      // between the two.
      const inPerson = true;
      const message = deal.action === 'offer_tech_exchange'
        ? `${otherName} offers an Exchange of Knowledge: `
          + `their ${techName(deal.techRequested ?? '')} for your ${techName(deal.techOffered ?? '')}.`
        : deal.action === 'gift_technology'
          ? `${otherName} offers its knowledge of ${techName(deal.techOffered ?? '')} as a gift.`
          : deal.techOffered
            ? `${otherName} offers its knowledge of ${techName(deal.techOffered)} for ${deal.goldAmount} gold.`
            : `${otherName} offers ${deal.goldAmount} gold for its knowledge of ${techName(deal.techRequested ?? '')}.`;

      if (other.isHuman === true) {
        dm.presentOffer(
          civId,
          other.id,
          deal.action,
          deal.goldAmount,
          message,
          // The terms travel with the message — without them the audience
          // screen has a sentence but no deal to accept.
          deal.techOffered,
          deal.techRequested,
          undefined,
          inPerson,
        );
      } else {
        // An AI court answers through the ordinary proposal machinery, so the
        // same arithmetic decides — an AI never deals on a whim.
        dm.processProposal({
          fromCivId: civId,
          toCivId: other.id,
          action: deal.action,
          goldAmount: deal.goldAmount,
          techOffered: deal.techOffered,
          techRequested: deal.techRequested,
          inPerson,
        });
      }

      this.gameEngine.log?.(
        'ai',
        `Trade visit — ${this.gameEngine.civilizations?.[civId]?.name ?? civId} unit ${unit.id} at `
        + `(${unit.col},${unit.row}) proposes ${deal.action} (${deal.because})`,
      );
      unit.movesRemaining = 0;
      return true;
    }

    return false;
  }

  /**
   * What a civ puts on the table when one of its units is standing at another
   * court's wall.
   *
   * The AI deals in knowledge in all three shapes the player can: a straight
   * swap when one is worth making, a secret sold for gold, and a gift of the
   * same — the last one is what a court that likes the giver gets, and it is
   * worth far more goodwill than the money would have been.
   *
   * None of these may leave the civ worse off, so a swap that does not pay is
   * not proposed and neither is a sale the civ has no spare knowledge for.
   */
  private pickVisitDeal(
    civId: number,
    otherId: number,
    opts: { weHaveTheyLack: string[]; theyHaveWeLack: string[] },
  ): {
    action: DiplomatAction;
    techOffered?: string;
    techRequested?: string;
    goldAmount?: number;
    because: string;
  } | null {
    const dm = this.gameEngine.diplomacyManager;
    if (!dm) return null;

    const pick = wouldProposeExchange(
      opts.weHaveTheyLack,
      opts.theyHaveWeLack,
      dm.tradeContext(civId, otherId),
    );
    if (pick) {
      return {
        action: 'offer_tech_exchange',
        techOffered: pick.proposal.techOffered,
        techRequested: pick.proposal.techRequested,
        because: pick.verdict.because,
      };
    }

    // A court that likes us gets a gift of knowledge rather than a bill.
    const goodwill = dm.getAttitudeScore?.(otherId, civId) ?? 0;
    if (goodwill > 30 && opts.weHaveTheyLack.length > 0) {
      const gift = dm.pickTechGiftTerm?.(civId, otherId);
      if (gift?.techOffered) {
        return {
          action: 'gift_technology',
          techOffered: gift.techOffered,
          because: 'they are friends',
        };
      }
    }

    // Being ahead in learning, we can spare a secret — and a secret has a
    // price. A civ that is not ahead has nothing worth selling.
    const ourTechs = this.gameEngine.civilizations?.[civId]?.technologies?.length ?? 0;
    const theirTechs = this.gameEngine.civilizations?.[otherId]?.technologies?.length ?? 0;
    if (ourTechs > theirTechs && opts.weHaveTheyLack.length > 0) {
      const terms = dm.pickTechForGoldTerm?.(civId, otherId);
      if (terms?.techOffered && terms.goldAmount) {
        return {
          action: 'offer_tech_for_gold',
          techOffered: terms.techOffered,
          goldAmount: terms.goldAmount,
          because: 'a secret has a price',
        };
      }
    }
    return null;
  }

  /**
   * What the OPENING ERA puts on the table when its envoy reaches the human
   * court. Inside the window the exchange itself is the goal — unlike
   * `pickVisitDeal` no evaluator margin has to clear, because knowledge is
   * worth the most when there is least of it: a straight swap when both sides
   * hold something the other lacks, otherwise a free gift of our most
   * valuable spare secret, and a purchase when the player leads and the
   * treasury can pay.
   */
  private pickEarlyVisitDeal(
    civId: number,
    otherId: number,
    opts: { weHaveTheyLack: string[]; theyHaveWeLack: string[] },
  ): {
    action: DiplomatAction;
    techOffered?: string;
    techRequested?: string;
    goldAmount?: number;
    because: string;
  } | null {
    const dm = this.gameEngine.diplomacyManager;
    if (!dm) return null;
    const cost = (id: string): number =>
      TECHNOLOGIES_DATA.find((t) => t.id === id)?.cost ?? 50;

    // 1. Both directions: a straight swap — our cheapest spare for their
    //    dearest one, the same mechanical shape Civ I used in its first years.
    if (opts.weHaveTheyLack.length > 0 && opts.theyHaveWeLack.length > 0) {
      const offered = [...opts.weHaveTheyLack].sort((a, b) => cost(a) - cost(b))[0];
      const requested = [...opts.theyHaveWeLack].sort((a, b) => cost(b) - cost(a))[0];
      if (offered && requested) {
        return {
          action: 'offer_tech_exchange',
          techOffered: offered,
          techRequested: requested,
          because: 'the opening era — a first exchange',
        };
      }
    }

    // 2. One direction only: hand over our most valuable spare secret. The
    //    early era has no use for a court that hoards what it cannot use.
    if (opts.weHaveTheyLack.length > 0) {
      const gift = dm.pickTechGiftTerm?.(civId, otherId);
      if (gift?.techOffered) {
        return {
          action: 'gift_technology',
          techOffered: gift.techOffered,
          because: 'the opening era — shared learning',
        };
      }
    }

    // 3. The player leads in learning: buy what we lack, if we can pay.
    if (opts.theyHaveWeLack.length > 0) {
      const terms = dm.pickTechForGoldTerm?.(civId, otherId);
      if (terms?.techRequested && terms.goldAmount) {
        return {
          action: 'offer_tech_for_gold',
          techRequested: terms.techRequested,
          goldAmount: terms.goldAmount,
          because: 'the opening era — they lead and we can pay',
        };
      }
    }
    return null;
  }

  /** The round this AI pass is running in, for the visit cooldown. */
  private roundOf(): number {
    return this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
  }

  /**
   * Whether a bribe is worth attempting right now.
   *
   * `DiplomacyManager.bribeUnit` charges 25 gold × (attack + defense) and only
   * debits on success, so a failed attempt costs nothing but the diplomat — but
   * a successful one is a real transfer. Three things have to line up:
   *
   *  - we are actually at war with them (bribing declares war, so doing it in
   *    peacetime would start a war over it);
   *  - there is a worthwhile unit adjacent to the diplomat, measured in
   *    strength rather than in count — turning a Phalanx is worth more than
   *    three Warriors because its price and its value scale the same way;
   *  - the treasury can pay without dropping below the reserve, since the
   *    money is spent the instant the bribe lands.
   */
  private wouldPayToBribe(civId: number, targetCivId: number, thisDiplomat?: Unit): boolean {
    const dm = this.gameEngine.diplomacyManager;
    if (!dm?.isAtWar?.(civId, targetCivId)) return false;

    const diplomat = thisDiplomat ?? (this.gameEngine.units ?? []).find(
      u => u.civilizationId === civId && String(u.type ?? '') === 'diplomat' && !u.isDefeated,
    );
    if (!diplomat) return false;

    const gold = this.gameEngine.civilizations?.[civId]?.resources?.gold ?? 0;
    const available = gold - ABSOLUTE_MIN_GOLD;
    if (available <= 0) return false;

    // Best adjacent enemy unit the diplomat could actually reach.
    const grid = this.gameEngine.squareGrid;
    if (!grid) return false;
    let bestValue = 0;
    let bestCost = Infinity;
    for (const other of this.gameEngine.units ?? []) {
      if (other.civilizationId !== targetCivId || other.isDefeated) continue;
      if (grid.squareDistance(diplomat.col, diplomat.row, other.col, other.row) > 1) continue;
      const cost = Math.floor(bribeUnitCost(other));
      if (cost > available) continue;
      const value = (other.attack || 0) + (other.defense || 0);
      if (value > bestValue || (value === bestValue && cost < bestCost)) {
        bestValue = value;
        bestCost = cost;
      }
    }
    if (bestValue <= 0) return false;

    // Only spend on something that meaningfully dents their force: a bribe that
    // buys a single scout is not worth touching the reserve for.
    const theirStrength = dm.estimateTeamStrength?.(targetCivId)
      ?? dm.estimateMilitaryStrength?.(targetCivId) ?? 0;
    return bestValue >= 3 && bestValue >= theirStrength * 0.1;
  }

  /**
   * The tribute an AI diplomat demands (same formula as processAIDiplomacy).
   */
  private diplomatTributeDemand(unit: Unit, targetCivId: number): number {
    const dm = this.gameEngine.diplomacyManager;
    const ownStrength = dm?.estimateTeamStrength?.(unit.civilizationId)
      ?? dm?.estimateMilitaryStrength?.(unit.civilizationId) ?? 0;
    const theirStrength = dm?.estimateTeamStrength?.(targetCivId)
      ?? dm?.estimateMilitaryStrength?.(targetCivId) ?? 0;
    return Math.max(25, Math.floor((ownStrength / Math.max(theirStrength, 1)) * 20));
  }

  /**
   * Execute an AI diplomat's action when adjacent to a foreign city/unit.
   *
   * `info` is one entry of `GameEngine.getDiplomatTargets`, so the abilities
   * are exactly the ones the engine would grant the human's diplomat in the
   * same spot. Human targets get an interactive offer (negotiation screen);
   * AI targets resolve through the normal proposal path.
   *
   * Every term travels with the offer. A tech exchange sent without its two
   * technologies, or an embargo without its third party, reached the player as
   * a sentence with no deal behind it — accepting it could only ever fail.
   */
  private executeAIDiplomatAction(unit: Unit, info: { targetCivId: number; actions: string[] } & Partial<DiplomatTarget>): void {
    const civId = unit.civilizationId;
    const targetCivId = info.targetCivId;
    const civ = this.gameEngine.civilizations?.[civId];
    const targetCiv = this.gameEngine.civilizations?.[targetCivId];
    const civName = civ?.name ?? `Civ ${civId}`;
    const action = this.chooseDiplomatAction(unit, targetCivId, info.actions);

    debugLog(`[AI-DIPLOMAT] ${civName} diplomat at (${unit.col},${unit.row}) contacting ${targetCiv?.name ?? targetCivId} → ${action}`);

    // The terms, spelled out once so the offer and the direct resolution can
    // never propose different deals.
    const dm = this.gameEngine.diplomacyManager;
    // Knowledge can be swapped, sold, or given away — and each of those names
    // its terms differently.
    const swap = action === 'offer_tech_exchange' ? dm?.pickTechSwap?.(civId, targetCivId) : null;
    const techForGold = action === 'offer_tech_for_gold'
      ? dm?.pickTechForGoldTerm?.(civId, targetCivId)
      : null;
    const techGift = action === 'gift_technology'
      ? dm?.pickTechGiftTerm?.(civId, targetCivId)
      : null;
    const embargoTargetId = action === 'propose_embargo' ? this.chooseEmbargoTarget(civId, targetCivId) : undefined;
    const gold = action === 'demand_tribute'
      ? this.diplomatTributeDemand(unit, targetCivId)
      : action === 'propose_trade_agreement' ? 2
        : action === 'offer_tech_for_gold' ? techForGold?.goldAmount
          : undefined;
    const techOffered = swap?.techOffered ?? techForGold?.techOffered ?? techGift?.techOffered;
    const techRequested = swap?.techRequested ?? techForGold?.techRequested;
    const terms: DiplomatActionOptions = {
      cityId: info.cityId,
      unitId: info.unitId,
      goldAmount: gold,
      techOffered,
      techRequested,
      embargoTargetId,
    };

    if (targetCiv?.isHuman === true) {
      // Espionage is not negotiable — nobody is asked whether they consent to
      // being spied on. It resolves in the engine, and the ESPIONAGE_RESULT
      // event carries it to the player's screen.
      if (ESPIONAGE_DIPLOMAT_ACTIONS.has(action as DiplomatAction)) {
        this.gameEngine.executeDiplomatAction?.(unit.id, action, targetCivId, terms);
      } else if (action === 'gather_intelligence') {
        // The human decides — surface an interactive offer, consume the move.
        this.gameEngine.executeDiplomatAction?.(unit.id, 'gather_intelligence', targetCivId, terms);
      } else if (action === 'bribe_unit') {
        // Bribery is not a proposal either: the money changes hands or it does
        // not. The UNIT_BRIBED event tells the player their unit changed hands.
        this.gameEngine.executeDiplomatAction?.(unit.id, action, targetCivId, terms);
      } else {
        const techName = (id: string): string =>
          TECHNOLOGIES_DATA.find((t) => t.id === id)?.name ?? id;
        const message = swap
          ? `${civName} offers an Exchange of Knowledge: their ${techName(swap.techRequested)} for your ${techName(swap.techOffered)}.`
          : techGift?.techOffered
            ? `${civName} offers its knowledge of ${techName(techGift.techOffered)} as a gift.`
            : techForGold
              ? (techForGold.techOffered
                ? `${civName} offers its knowledge of ${techName(techForGold.techOffered)} for ${techForGold.goldAmount} gold.`
                : `${civName} offers ${techForGold.goldAmount} gold for its knowledge of ${techName(techForGold.techRequested ?? '')}.`)
              : `${civName}'s diplomat proposes ${action.replace(/_/g, ' ')}.`;
        // The diplomat is physically standing at that court (this branch only
        // runs for getDiplomatTargets contacts) — the deal is made in person,
        // so it travels with the messenger and needs no second diplomat.
        this.gameEngine.diplomacyManager?.presentOffer?.(
          civId, targetCivId, action as DiplomatAction, gold, message,
          techOffered, techRequested, undefined, true,
        );
        unit.movesRemaining = 0;
      }
    } else {
      this.gameEngine.executeDiplomatAction?.(unit.id, action, targetCivId, terms);
    }

    this.gameEngine.log?.('ai', `Diplomat — ${civName} ${action.replace(/_/g, ' ')} with ${targetCiv?.name ?? targetCivId}`);
  }

  /**
   * The third party this AI would name in a joint embargo: an enemy it shares
   * with the partner if there is one — an embargo is worth agreeing to when you
   * both hate someone — and otherwise the weakest other civ it has met.
   */
  private chooseEmbargoTarget(civId: number, targetCivId: number): number | undefined {
    const dm = this.gameEngine.diplomacyManager;
    const third = (this.gameEngine.civilizations ?? []).filter(
      c => c.id !== civId && c.id !== targetCivId && c.isAlive !== false && dm?.hasContacted?.(civId, c.id),
    );
    if (third.length === 0) return undefined;
    const theirEnemies = new Set(dm?.getEnemies?.(targetCivId) ?? []);
    const shared = third.filter(c => theirEnemies.has(c.id));
    const pool = shared.length > 0 ? shared : third;
    return pool.reduce((weakest, c) =>
      (c.resources?.gold ?? 0) < (weakest.resources?.gold ?? 0) ? c : weakest,
    ).id;
  }

  /**
   * Improvement budget: at most ~2 improvements per city, so a big civ does
   * not funnel every spare settler into endless road building. In the MID
   * game (several techs researched) the budget grows so the AI invests
   * properly in roads/mines/irrigation. Shared by `chooseImprovementForSettler`
   * and `findTradeRoadTarget` so both use the same allowance.
   */
  improvementBudget(civId: number): number {
    const civ = this.gameEngine.civilizations?.[civId];
    const friendlyCities = this.gameEngine.cities.filter((c: City) => c.civilizationId === civId).length;
    const techs = Array.isArray(civ?.technologies) ? (civ.technologies ?? []) : [];
    // Later eras field a real public-works programme: rail and irrigation on
    // every worked tile is a bigger permanent income/growth lever than another
    // corps of units, so the ceiling scales with the era, not just early techs.
    const eraBoost = techs.length >= 30 ? 6 : techs.length >= 20 ? 5 : techs.length >= 14 ? 3 : techs.length >= 6 ? 2 : 1;
    // Floor of 8 on the FINAL number, not on the multiplier: a one-city civ
    // used to be allowed TWO improvements in its whole empire (the budget
    // counts improvements within 4 tiles of a city), so its fields stayed raw
    // — no roads, no commerce, no luxury, and the city hit civil unrest at
    // size 4 and stayed there. The floor only lifts the early/small case; from
    // six techs on the era term dominates and the ceiling scales as before.
    return Math.max(friendlyCities * 2 * eraBoost, 8);
  }

  /**
   * Whether the civ still has improvements to build on its land (its owned
   * improvements are below the era's budget). AutoProduction keeps a settler
   * corps for it and the settler logic prefers works over joining a city.
   */
  wantsPublicWorks(civId: number): boolean {
    return this.countOwnImprovements(civId) < this.improvementBudget(civId);
  }

  /**
   * Whether some own city's workable area is still less than half improved.
   *
   * Raw tiles cannot pay for the citizens standing on them: no roads means no
   * trade, no trade means no luxury, and no luxury means civil unrest at a
   * size the empire cannot afford. Build-out is therefore NOT subject to the
   * civ-wide improvement budget — a young empire with eight improvements to
   * its name stops building roads at exactly the moment it needs them most.
   */
  citiesNeedBuildOut(civId: number): boolean {
    return this.ownCities(civId).some(
      (c: City) => this.improvedFractionOfCityArea(c) < CITY_AREA_IMPROVED_TARGET,
    );
  }

  /** How many tile improvements the civ already owns near its cities. */
  countOwnImprovements(civId: number): number {
    return (this.gameEngine.map?.tiles ?? []).filter((t: MapTile) =>
      !!t.improvement && ['road', 'railroad', 'mines', 'irrigation', 'fortress'].includes(t.improvement) &&
      this.gameEngine.cities.some((c: City) =>
        c.civilizationId === civId &&
        this.gameEngine.squareGrid.squareDistance(t.col, t.row, c.col, c.row) <= 4
      )
    ).length;
  }

  /**
   * Whether this civ's settlers should work its fields rather than found a new
   * city. Two independent reasons:
   *
   *  - **Late and sprawling**: past {@link LATE_INFRA_CITY_THRESHOLD} cities
   *    running one of {@link LATE_INFRA_PROFILES}.
   *  - **Broke**: at or above the {@link ABSOLUTE_MIN_GOLD} reserve but unable
   *    to net a positive gold. Such a civ has money and no income, so a 7th city
   *    would only add upkeep it cannot pay. The road a settler lays is bought
   *    with shields instead of gold and pays +trade back every turn after. This
   *    is the settler half of the same spiral
   *    {@link AutoProduction.economyBeforeArmy} decides production for, so the
   *    two agree on which civs are in it.
   */
  prefersInfrastructureOverExpansion(civId: number, strategy: StrategyProfile): boolean {
    if (this.brokeButSolvent(civId) && this.wantsPublicWorks(civId)) return true;
    if (!LATE_INFRA_PROFILES.has(strategy)) return false;
    return this.ownCities(civId).length > LATE_INFRA_CITY_THRESHOLD;
  }

  /**
   * Whether this civ owns a city from size 6 on — the size at which the AI is
   * required to start irrigating and paving the tiles around it.
   */
  hasMatureCity(civId: number): boolean {
    return this.ownCities(civId).some(
      (c: City) => (c.population ?? 1) >= MATURE_CITY_POPULATION,
    );
  }

  /**
   * Public: `AutoProduction` uses this to keep a public-works corps of
   * settlers on the payroll while a size-6+ city still has fields to improve.
   */
  hasSettlerWorksMandate(civId: number): boolean {
    return this.hasMatureCity(civId);
  }

  /**
   * How many tiles inside this civ's CITY RADII still need an improvement.
   *
   * This is the number the whole road/irrigation economy hangs on, and it used
   * not to exist: the public-works corps was sized from the SettlerGovernor's
   * own improvement queue, which nothing ever fills — so the corps was
   * permanently zero, the works programme had no settlers to run, and a played
   * game built 2 roaded tiles in 150 rounds while every city's commerce sat on
   * the centre floor.
   *
   * Counted on the ground (tiles the engine would actually accept), not from a
   * wish list: a tile that is already improved, ocean, arctic or otherwise
   * unworkable does not count. Deduplicated per tile so a tile in two cities'
   * radii is one job, not two.
   */
  countOutstandingWorks(civId: number): number {
    const seen = new Set<string>();
    let outstanding = 0;
    for (const city of this.ownCities(civId)) {
      for (const { col, row } of this.cityAreaTiles(city)) {
        const key = `${col},${row}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const tile = this.gameEngine.getTileAt(col, row);
        if (!tile || tile.improvement) continue;
        const terrain = tile.terrain || tile.type || '';
        if (terrain === 'ocean' || terrain === 'arctic') continue;
        if (this.isWorkableTerrain(terrain)) outstanding++;
      }
    }
    return outstanding;
  }

  /**
   * Outstanding work this civ's settlers can actually REACH: the same tile
   * census as {@link countOutstandingWorks}, minus the tiles no settler could
   * walk to.
   *
   * A settler works only on its own landmass (`settlerSharesLandmassWithCities`
   * gates every works assignment), so an empire split by water has tiles in
   * `countOutstandingWorks` it can never improve. The works corps was sized from
   * the raw count, so an island civ was told to field 5 settlers for 2 jobs —
   * and the surplus stood still. That is what moved the settler idle share from
   * 40 % to 41.1 %, and `scripts/trade_pipeline_sim.py` prices it (G3).
   *
   * Falls back to the raw count when the engine has no connectivity probe, so
   * lightweight test doubles keep the previous behaviour.
   */
  countReachableWorks(civId: number): number {
    const connected = typeof this.gameEngine.areLandConnected === 'function';
    if (!connected) return this.countOutstandingWorks(civId);

    const cities = this.ownCities(civId);
    const seen = new Set<string>();
    let reachable = 0;

    for (const city of cities) {
      // A tile is workable from THIS city only if some settler standing at this
      // city can walk to it — which is the same test the works chooser applies.
      const anchored = cities.filter((c: City) =>
        this.areLandConnected(c.col, c.row, city.col, city.row),
      );
      for (const { col, row } of this.cityAreaTiles(city)) {
        const key = `${col},${row}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const tile = this.gameEngine.getTileAt(col, row);
        if (!tile || tile.improvement) continue;
        const terrain = tile.terrain || tile.type || '';
        if (terrain === 'ocean' || terrain === 'arctic') continue;
        if (!this.isWorkableTerrain(terrain)) continue;
        if (anchored.some((c: City) => this.areLandConnected(c.col, c.row, col, row))) {
          reachable++;
        }
      }
    }
    return reachable;
  }

  /**
   * Outstanding work for ONE city's radius. Same rule as
   * {@link countOutstandingWorks}, scoped: the city screen shows what the
   * player can act on, not what the whole empire still owes.
   */
  countOutstandingWorksForCity(cityId: string): number {
    const city = this.ownCities(0).find((c: City) => c.id === cityId)
      ?? this.gameEngine.cities.find((c: City) => c.id === cityId);
    if (!city) return 0;
    let outstanding = 0;
    for (const { col, row } of this.cityAreaTiles(city)) {
      const tile = this.gameEngine.getTileAt(col, row);
      if (!tile || tile.improvement) continue;
      const terrain = tile.terrain || tile.type || '';
      if (terrain === 'ocean' || terrain === 'arctic') continue;
      if (this.isWorkableTerrain(terrain)) outstanding++;
    }
    return outstanding;
  }

  /** Whether a settler can put SOMETHING useful on this terrain. */
  private isWorkableTerrain(terrain: string): boolean {
    const roadTerrains = IMPROVEMENT_PROPERTIES[IMPROVEMENT_TYPES.ROAD]?.tradeBonusTerrains ?? [];
    return roadTerrains.includes(terrain)
      || IRRIGABLE_TERRAINS.includes(terrain)
      || MINABLE_TERRAINS.includes(terrain);
  }

  /**
   * Whether a settler may safely work this city's fields right now.
   *
   * The ONLY two reasons the works mission is refused are the two the design
   * calls for: a direct threat to the city, and attacks still going on there.
   *  - **ongoing attack** — the city was assaulted within the last
   *    {@link ONGOING_ATTACK_WINDOW} rounds (`lastAttackedRound` is written by
   *    `GameEngine.resolveCityCombat`);
   *  - **direct threat** — an enemy unit within {@link DIRECT_THREAT_RADIUS},
   *    or the civ's own threat assessment saying this city needs defence.
   */
  private cityIsUnderDirectThreat(city: City, roundNumber: number): boolean {
    const attackedAt = city.lastAttackedRound;
    if (typeof attackedAt === 'number' && roundNumber - attackedAt <= ONGOING_ATTACK_WINDOW) {
      return true;
    }

    const grid = this.gameEngine.squareGrid;
    if (grid) {
      const enemyNear = this.gameEngine.units.some(
        (u: Unit) =>
          !u.isDefeated &&
          u.civilizationId !== city.civilizationId &&
          grid.chebyshevDistance(u.col, u.row, city.col, city.row) <= DIRECT_THREAT_RADIUS,
      );
      if (enemyNear) return true;
    }
    // Deliberately NOT the 8-tile `identifyThreatenedCities` assessment: that
    // is a defence signal ("does this city need an army?") and on a map with
    // barbarians it is true most of the time, which silenced the works
    // programme completely — a city a raider had walked past eight tiles ago
    // never got its roads. The design asks for exactly two blockers: a direct
    // threat (an enemy standing IN the fields) and attacks still going on.
    return false;
  }

  /**
   * A civ that has climbed back to the minimum reserve and still cannot fund
   * another unit: money in hand, no income. Mirrors
   * `AutoProduction.canAffordAnotherUnit`'s test (a projected per-turn surplus of
   * at least 1) rather than reusing it, so neither subsystem has to reach into
   * the other's private state.
   */
  private brokeButSolvent(civId: number): boolean {
    const civ = this.gameEngine.civilizations?.[civId];
    if (!civ) return false;
    if ((civ.resources?.gold ?? 0) < ABSOLUTE_MIN_GOLD) return false;
    // The civ's REAL rates. `?? 50` on each of the three used to hand the
    // preview 50/50/50 — 150 %, a split `setRates` would never produce (it
    // renormalises to 100) and `previewEconomy` does not renormalise either.
    // A civ running 80/20/0 was previewed at 50/50/50, understating its tax
    // income by 37 %, so it looked broke when it was not and the AI sold
    // buildings it did not have to sell. Same fix as
    // `AutoProduction.canAffordAnotherUnit`.
    const preview = this.gameEngine.economicManager?.previewEconomy?.(civ, {
      tax: civ.taxRate ?? 0,
      science: civ.scienceRate ?? 0,
      luxury: civ.luxuryRate ?? 0,
    });
    return !!preview && preview.net < 1;
  }

  private ownCities(civId: number): City[] {
    return (this.gameEngine.cities ?? []).filter((c: City) => c.civilizationId === civId);
  }

  /**
   * The tiles a city actually works: the `CITY_RADIUS` box with the four far
   * corners dropped, exactly as `EconomicManager.cityTerritory` builds it. Kept
   * in step with that shape on purpose — "how much of my city is improved" is
   * meaningless if it is measured over a different set of tiles than the city
   * gets its food from.
   */
  private cityAreaTiles(city: City): Array<{ col: number; row: number }> {
    const out: Array<{ col: number; row: number }> = [];
    const isValid = (col: number, row: number): boolean =>
      typeof this.gameEngine.squareGrid?.isValidSquare === 'function'
        ? this.gameEngine.squareGrid.isValidSquare(col, row)
        : true;
    for (let dCol = -CITY_RADIUS; dCol <= CITY_RADIUS; dCol++) {
      for (let dRow = -CITY_RADIUS; dRow <= CITY_RADIUS; dRow++) {
        if (dCol === 0 && dRow === 0) continue;
        if (Math.abs(dCol) === CITY_RADIUS && Math.abs(dRow) === CITY_RADIUS) continue;
        const col = city.col + dCol;
        const row = city.row + dRow;
        if (isValid(col, row)) out.push({ col, row });
      }
    }
    return out;
  }

  /** How much of a city's workable area carries an improvement, 0..1. */
  private improvedFractionOfCityArea(city: City): number {
    const tiles = this.cityAreaTiles(city);
    if (tiles.length === 0) return 1;
    let improved = 0;
    for (const { col, row } of tiles) {
      const tile = this.gameEngine.getTileAt(col, row);
      if (tile?.improvement) improved++;
    }
    return improved / tiles.length;
  }

  /**
   * Whether a city needs food: a negative surplus, or one about to run out.
   * Uses the engine's own `cityFoodBalance`, which already charges this
   * settler's own upkeep, so a settler standing in the city counts itself.
   */
  private cityNeedsFood(city: City, civRef: Civilization | undefined): boolean {
    const balance = this.gameEngine.economicManager?.cityFoodBalance?.(city, civRef);
    if (!balance) return false;
    return balance.surplus < 1
      || (balance.turnsUntilStarvation >= 0 && balance.turnsUntilStarvation <= 3);
  }

  /** Whether a tile could carry irrigation at all — the engine's own rule, which
   * looks up to IRRIGATION_WATER_REACH orthogonal steps for fresh water rather
   * than only immediate neighbours. Delegating keeps the AI from walking to
   * tiles the engine would then refuse. */
  private canTileBeIrrigated(col: number, row: number): boolean {
    return typeof this.gameEngine.canSupplyIrrigation === 'function'
      ? this.gameEngine.canSupplyIrrigation(col, row)
      : ORTHOGONAL.some(([dCol, dRow]) => {
        const neighbour = this.gameEngine.getTileAt(col + dCol, row + dRow);
        if (!neighbour) return false;
        const terrain = neighbour.terrain || neighbour.type || '';
        return terrain === 'river' || terrain === 'lake' || neighbour.improvement === IMPROVEMENT_TYPES.IRRIGATION;
      });
  }

  /**
   * The tile this settler should work on the way to serving `city`, or null.
   *
   * Preference order: when the city needs COMMERCE (unhappy and its trade
   * cannot cover its unhappiness) a road on a trade terrain wins, because only
   * trade converts into happiness. Otherwise a field inside the city's own
   * area that can be irrigated — whether the city is short of food OR the
   * settler is there on the size-6 irrigation mandate — then any unimproved
   * field inside the area, then — food-short cities only — an irrigable tile
   * in the margin up to {@link OUTSIDE_IRRIGATION_FIELDS} outside, which
   * chains a ditch back onto the fields it feeds.
   */
  private pickWorksTileForCity(
    unit: Unit,
    city: City,
    needsFood: boolean,
    preferIrrigation = false,
    preferTrade = false,
  ): { col: number; row: number } | null {
    const roadDef = IMPROVEMENT_PROPERTIES[IMPROVEMENT_TYPES.ROAD];
    const roadTerrains = roadDef?.tradeBonusTerrains ?? [];
    const marginRadius = CITY_RADIUS + OUTSIDE_IRRIGATION_FIELDS;

    const workable = (terrain: string): boolean =>
      roadTerrains.includes(terrain)
      || IRRIGABLE_TERRAINS.includes(terrain)
      || MINABLE_TERRAINS.includes(terrain);

    let bestInArea: { col: number; row: number } | null = null;
    let bestInAreaDist = Infinity;
    let bestIrrigation: { col: number; row: number } | null = null;
    let bestIrrigationDist = Infinity;
    let bestOutside: { col: number; row: number } | null = null;
    let bestOutsideDist = Infinity;
    let bestRoad: { col: number; row: number } | null = null;
    let bestRoadScore = -Infinity;

    for (let dCol = -marginRadius; dCol <= marginRadius; dCol++) {
      for (let dRow = -marginRadius; dRow <= marginRadius; dRow++) {
        // BOTH axes. This used to bound only `dCol`, so the whole vertical
        // strip of |dRow| up to marginRadius qualified as "in the city's
        // area" — a works target five rows above the city, which the arrival
        // side (correctly) refused as outside the radius: 62 of the idle
        // settler turns in a pinned 120-round game.
        const inArea = Math.abs(dCol) <= CITY_RADIUS && Math.abs(dRow) <= CITY_RADIUS
          && !(Math.abs(dCol) === CITY_RADIUS && Math.abs(dRow) === CITY_RADIUS);
        const chebyshev = Math.max(Math.abs(dCol), Math.abs(dRow));
        if (!inArea && !needsFood) continue;

        const col = city.col + dCol;
        const row = city.row + dRow;
        if (this.gameEngine.squareGrid?.isValidSquare?.(col, row) === false) continue;
        const tile = this.gameEngine.getTileAt(col, row);
        if (!tile) continue;
        // Skip anything already improved, and skip the centre tile itself.
        if (tile.improvement) continue;
        const terrain = tile.terrain || tile.type || '';
        if (terrain === 'ocean' || terrain === 'arctic' || !workable(terrain)) continue;

        const dist = this.gameEngine.squareGrid?.squareDistance(unit.col, unit.row, col, row) ?? Infinity;
        const irrigable = IRRIGABLE_TERRAINS.includes(terrain) && this.canTileBeIrrigated(col, row);

        if (!inArea) {
          // Outside the area only irrigation is worth the trip: fresh water
          // spreads one tile at a time, so a food-short city chains a ditch
          // out to the next river and back onto its own fields.
          if (irrigable && chebyshev <= marginRadius && dist < bestOutsideDist) {
            bestOutsideDist = dist;
            bestOutside = { col, row };
          }
          continue;
        }
        if ((needsFood || preferIrrigation) && irrigable && dist < bestIrrigationDist) {
          bestIrrigationDist = dist;
          bestIrrigation = { col, row };
        }
        if (roadTerrains.includes(terrain)) {
          // A tile the city already works is worth twice one it does not: the
          // road's trade turns into happiness (or tax) on the very next turn.
          const worked = city.workingTiles?.has(`${col},${row}`) ?? false;
          const score = (worked ? 100 : 0) - dist;
          if (score > bestRoadScore) {
            bestRoadScore = score;
            bestRoad = { col, row };
          }
        }
        if (dist < bestInAreaDist) {
          bestInAreaDist = dist;
          bestInArea = { col, row };
        }
      }
    }

    if (preferTrade && bestRoad) return bestRoad;
    // No margin tiles. The ±(CITY_RADIUS + OUTSIDE_IRRIGATION_FIELDS) ring was
    // returned for food-short cities so a ditch could be chained outward, but
    // the settler that walked out there is judged by a DIFFERENT rule on
    // arrival (`!inMargin && !(prioritizeFood && canIrrigate)`) and rejects the
    // tile: 62 of the idle settler turns in a pinned 120-round game were a
    // settler standing on a margin tile it had been told to improve and being
    // told it could not. Candidates stay inside the city's radius, so both ends
    // of the hand-off agree.
    return bestIrrigation ?? bestInArea ?? bestOutside;
  }

  /**
   * Late-game infrastructure mode: the tile this settler should work before it
   * is allowed to found another city, or null when every own city's area has
   * reached {@link CITY_AREA_IMPROVED_TARGET} and settlement may resume.
   *
   * Cities are visited nearest-first, so a settler finishes the city it is
   * standing next to before travelling across the map for a better one, and a
   * city with almost nothing improved is preferred over one that is nearly
   * finished. Cities whose food is short get their irrigation first, including
   * the margin tiles outside the area.
   */
  private findInfrastructureWorksTarget(unit: Unit): { col: number; row: number } | null {
    const civId = unit.civilizationId;
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;

    // Two independent reasons to work instead of found: a city whose area is
    // still raw (build-out, NOT subject to the civ-wide budget — see
    // `citiesNeedBuildOut`), and the size-6 mandate. When neither holds there
    // is nothing worth doing here and the settler goes back to settlement.
    if (!this.citiesNeedBuildOut(civId) && !this.hasMatureCity(civId)) return null;

    const civRef = this.gameEngine.civilizations?.[civId];
    const grid = this.gameEngine.squareGrid;
    const candidates = this.ownCities(civId)
      .map((city: City) => ({
        city,
        mature: (city.population ?? 1) >= MATURE_CITY_POPULATION,
        improved: this.improvedFractionOfCityArea(city),
        dist: grid?.squareDistance(unit.col, unit.row, city.col, city.row) ?? Infinity,
      }))
      // The ONLY thing that removes a city from the works programme is a direct
      // threat or an attack still going on there.
      .filter((entry) => !this.cityIsUnderDirectThreat(entry.city, roundNumber))
      .filter((entry) => (entry.mature
        // A mature city keeps its settler until its fields are actually built
        // out — roads AND irrigation — not merely until half the area carries
        // something. Raw tiles cannot pay for the citizens standing on them,
        // which is exactly how a big city ends up in civil unrest.
        ? entry.improved < CITY_AREA_BUILT_UP_TARGET
          || this.hasUnimprovedIrrigableTile(entry.city)
          || this.hasUnimprovedRoadTile(entry.city)
        : entry.improved < CITY_AREA_IMPROVED_TARGET))
      .sort((a, b) => a.dist - b.dist || a.improved - b.improved);

    for (const { city, improved, mature } of candidates) {
      const target = this.pickWorksTileForCity(
        unit,
        city,
        this.cityNeedsFood(city, civRef),
        mature,
        this.cityNeedsCommerce(city, civRef),
      );
      if (target) {
        debugLog(
          `[AI-INFRA] ${civId} settler ${unit.id} works tile (${target.col},${target.row}) for city (${city.col},${city.row}) at ${(improved * 100).toFixed(0)}% improved`,
        );
        return target;
      }
    }
    return null;
  }

  /**
   * Whether a city's workable area still holds a tile that could carry
   * irrigation and does not have an improvement yet. This is the stopping
   * condition for the size-6 mandate: once every irrigable field around the
   * city is watered, the settler is free to found again.
   */
  private hasUnimprovedIrrigableTile(city: City): boolean {
    for (const { col, row } of this.cityAreaTiles(city)) {
      const tile = this.gameEngine.getTileAt(col, row);
      if (!tile || tile.improvement) continue;
      const terrain = tile.terrain || tile.type || '';
      if (IRRIGABLE_TERRAINS.includes(terrain) && this.canTileBeIrrigated(col, row)) return true;
    }
    return false;
  }

  /**
   * Whether a city's workable area still holds an unimproved tile that a road
   * would turn into commerce. Roads are the ONLY thing that raises trade, and
   * trade is what the luxury rate converts into happiness — so a city without
   * roads around it cannot pay for its own citizens, however much food it has.
   */
  private hasUnimprovedRoadTile(city: City): boolean {
    const roadDef = IMPROVEMENT_PROPERTIES[IMPROVEMENT_TYPES.ROAD];
    const roadTerrains = roadDef?.tradeBonusTerrains ?? [];
    for (const { col, row } of this.cityAreaTiles(city)) {
      const tile = this.gameEngine.getTileAt(col, row);
      if (!tile || tile.improvement) continue;
      const terrain = tile.terrain || tile.type || '';
      if (roadTerrains.includes(terrain)) return true;
    }
    return false;
  }

  /**
   * Whether a city needs COMMERCE more than it needs food: it is unhappy and
   * its trade cannot cover its unhappiness even at a 100 % luxury rate. While
   * that is true a road is worth more than irrigation, because only trade
   * converts into happiness — and the moment trade catches up the city goes
   * back to farming. Self-limiting: road until trade >= unhappiness, irrigate
   * after.
   */
  private cityNeedsCommerce(city: City, civ: Civilization | undefined): boolean {
    if (!civ) return false;
    const happy = this.gameEngine.economicManager?.cityHappiness?.(city, civ);
    if (!happy) return false;
    if (!happy.disorder && happy.unhappiness < happy.happiness) return false;
    return (city.yields?.trade ?? 0) < happy.unhappiness;
  }

  /**
   * Decide whether an AI settler should improve the tile it stands on (Civ1),
   * returning the improvement type or null. Only tiles near a friendly city
   * are improved (so the effort feeds the economy instead of decorating the
   * wilderness), and the civ keeps an improvement budget so settlers don't
   * spend forever re-rolling the same tiles.
   *
   * Food/growth is now part of the decision, not an afterthought:
   *  - the nearest friendly city's REAL food balance is consulted (it includes
   *    the food this settler itself eats), and
   *  - a growth/expansion strategy (or a food-constrained city) makes
   *    irrigation the first choice; otherwise production (mine) comes first.
   *  - `canBuildImprovement` is the single source of truth for fresh water, so
   *    lakes and already-irrigated neighbours count too.
   */
  private chooseImprovementForSettler(unit: Unit, targetIsGated = false): string | null {
    const civId = unit.civilizationId;
    // Every refusal is logged when the tile came from the works programme —
    // "the settler stood on its field and did nothing" is invisible otherwise.
    const reject = (why: string): null => {
      if (targetIsGated) {
        this.gameEngine.log('ai', `Settler improvement rejected — ${why}`, {
          civilizationId: civId, action: 'improve_reject', unitId: unit.id,
          unitType: 'settler', reason: why,
        });
      }
      return null;
    };
    const tile = this.gameEngine.getTileAt(unit.col, unit.row);
    if (!tile) return reject('no_tile');
    const terrain = tile.terrain || tile.type || '';
    if (terrain === 'ocean' || terrain === 'arctic') return reject('bad_terrain');

    // Inside the working radius the settler improves the tile freely; outside it,
    // only a food-short city's chained irrigation is worth the trip (see
    // OUTSIDE_IRRIGATION_FIELDS). Anything further out is wilderness.
    // Chebyshev, not `squareDistance`: the works programme scans a Chebyshev
    // ±(CITY_RADIUS + OUTSIDE_IRRIGATION_FIELDS) box, while `squareDistance`
    // is Manhattan. A tile it happily picked out there measured 6–10 on the
    // Manhattan scale and was rejected here as "not near any city" — the
    // settler had walked to its field and been told the field was wilderness.
    const chebyshev = (c: City) =>
      Math.max(Math.abs(unit.col - c.col), Math.abs(unit.row - c.row));
    const inMargin = this.gameEngine.cities.some(
      (c: City) => c.civilizationId === civId && chebyshev(c) <= CITY_RADIUS,
    );
    const nearCity = inMargin || this.gameEngine.cities.some(
      (c: City) => c.civilizationId === civId
        && chebyshev(c) <= CITY_RADIUS + OUTSIDE_IRRIGATION_FIELDS,
    );
    if (!nearCity) return reject('not_near_city');

    // The improvement budget exists so settlers don't pave the wilderness for
    // ever. It does NOT apply while a city still has to be built out or the
    // size-6 mandate is live — those are the improvements the city's own
    // happiness depends on, and the counter was never meant to starve them.
    if (!this.citiesNeedBuildOut(civId) && !this.hasMatureCity(civId)
      && this.countOwnImprovements(civId) >= this.improvementBudget(civId)) return reject('budget');

    const civ = this.gameEngine.civilizations?.[civId];
    const strategy = resolveAICivStrategy(
      civ,
      this.gameEngine.getPlayerStorage?.(civId)?.turnData?.aiState as AIState | undefined,
    );

    // Nearest friendly city — its food balance decides whether the settler
    // should farm first. `cityFoodBalance` already subtracts this settler's
    // own food support, so the settler's cost is part of the equation.
    const nearestCity = this.gameEngine.cities
      .filter((c: City) => c.civilizationId === civId)
      .sort((a: City, b: City) =>
        this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, a.col, a.row) -
        this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, b.col, b.row),
      )[0];
    // The city this settler serves has to be safe to work — but only when it
    // chose the tile ITSELF. A tile handed over by the works programme already
    // passed the threat test for the city it belongs to; re-testing it here
    // against the NEAREST city (which may be a different, embattled one, or
    // merely one that was hit within the last six rounds) vetoed 117 work
    // attempts per game and left settlers standing on their field doing
    // nothing turn after turn.
    if (
      !targetIsGated &&
      nearestCity &&
      this.cityIsUnderDirectThreat(
        nearestCity,
        this.gameEngine.roundManager?.getRoundNumber?.() ?? 0,
      )
    ) {
      return reject('threat');
    }
    const balance = nearestCity
      ? this.gameEngine.economicManager?.cityFoodBalance?.(nearestCity, civ)
      : null;
    const foodConstrained = !!balance && (
      balance.surplus < 1 ||
      (balance.turnsUntilStarvation >= 0 && balance.turnsUntilStarvation <= 3)
    );
    const growthStrategy = strategy === 'early_expansion' || strategy === 'balanced_growth';
    const prioritizeFood = foodConstrained || growthStrategy;

    const terrainIrrigable = IRRIGABLE_TERRAINS.includes(terrain);
    // The engine enforces fresh water (river/lake/irrigated neighbour).
    const canIrrigate = terrainIrrigable && this.gameEngine.canBuildImprovement(unit.id, 'irrigation');
    const canMine = MINABLE_TERRAINS.includes(terrain) &&
      this.gameEngine.canBuildImprovement(unit.id, 'mine');

    // COMMERCE before food when the city cannot pay for its own citizens: an
    // unhappy city whose trade is below its unhappiness gains nothing from
    // another +1 food, because food does not convert into happiness. A road on
    // a trade terrain does — and the moment trade catches up with unhappiness
    // `cityNeedsCommerce` turns itself off and farming resumes.
    const roadProps = IMPROVEMENT_PROPERTIES[IMPROVEMENT_TYPES.ROAD];
    const roadable =
      (roadProps?.tradeBonusTerrains ?? []).includes(terrain) && !tile.improvement;
    if (
      nearestCity &&
      this.cityNeedsCommerce(nearestCity, civ) &&
      roadable &&
      this.gameEngine.canBuildImprovement(unit.id, 'road')
    ) {
      return 'road';
    }

    // Outside every own city's workable area, the ONLY worthwhile improvement is
    // irrigation for a city that is short of food: fresh water spreads one tile
    // at a time, so a fully-watered city gains food by chaining a ditch out to
    // the next river and back onto its own fields. A mine or a road out there
    // feeds nothing, so it is refused.
    // Outside a city's radius ONLY irrigation makes sense — but "the city is
    // short of food" is not a precondition. The food test here is made against
    // the NEAREST city while the works target belongs to whichever city was
    // picked, so the two disagreed and the settler was told the tile it had
    // been sent to was worthless (62 refusals, 47 of them idle turns, in a
    // pinned 120-round game). What actually decides it is whether the ditch
    // can be dug.
    if (!inMargin && !canIrrigate) return reject('outside_no_irrigation');

    // Food first when the city needs to grow; production first otherwise.
    if (prioritizeFood && canIrrigate) return 'irrigation';

    // Civ1 guide: "Building Railroads should be your top priority as soon as
    // you can build them" — +50 % on food, production and trade for every
    // worked tile, plus free movement. An existing road is the base a
    // railroad needs (`canBuildImprovement` re-checks both that and the
    // tech), so the upgrade fires before new irrigation/mines start on the
    // same tile.
    const hasRoad = tile.improvement === IMPROVEMENT_TYPES.ROAD
      || (tile as { road?: boolean; hasRoad?: boolean }).road === true
      || (tile as { road?: boolean; hasRoad?: boolean }).hasRoad === true;
    if (hasRoad && this.gameEngine.canBuildImprovement(unit.id, 'railroad')) return 'railroad';

    if (canMine) return 'mine';
    if (canIrrigate) return 'irrigation';

    // Civ1 income strategy: a road on a tile a city WORKS grants +1 trade on
    // grassland/plains/desert (IMPROVEMENT_PROPERTIES.road.tradeBonusTerrains).
    // More trade → more tax + science, so building roads on worked tiles is a
    // direct income boost. (`workedByCity` is computed above, with the early
    // commerce-first road branch.)
    const roadDef = IMPROVEMENT_PROPERTIES[IMPROVEMENT_TYPES.ROAD];
    // (`hasRoad` is computed above, next to the railroad upgrade.)
    const workedByCity = this.gameEngine.cities.some((c: City) =>
      c.civilizationId === civId && c.workingTiles?.has(`${unit.col},${unit.row}`)
    );
    if (workedByCity && !hasRoad && roadDef?.tradeBonusTerrains?.includes(terrain) &&
        !tile.improvement && this.gameEngine.canBuildImprovement(unit.id, 'road')) {
      return 'road';
    }
    if (this.gameEngine.canBuildImprovement(unit.id, 'road')) return 'road';
    return reject(`no_candidate:${terrain}:${tile.improvement ?? '-'}`);
  }

  /**
   * From city size 6+, the AI should prioritize irrigating the surrounding
   * tiles of that city with settlers. This is the most impactful use of a
   * settler in the mid-to-late game: irrigation permanently boosts food, which
   * drives population growth and ultimately more production and gold.
   *
   * Returns the best irrigation target tile, or null if:
   * - No city of size 6+ exists
   * - The city is under direct threat or being attacked
   * - No irrigable tile is available near the city
   */
  private findIrrigationTargetForMatureCity(unit: Unit): { col: number; row: number } | null {
    const civId = unit.civilizationId;
    const friendlyCities = this.gameEngine.cities.filter(
      (c: City) => c.civilizationId === civId && (c.population ?? 0) >= 6,
    );
    if (friendlyCities.length === 0) return null;

    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const storage = this.gameEngine.getPlayerStorage?.(civId);

    const sortedCities = friendlyCities
      .map((city: City) => ({
        city,
        dist: this.gameEngine.squareGrid?.squareDistance(unit.col, unit.row, city.col, city.row) ?? Infinity,
      }))
      .sort((a, b) => a.dist - b.dist);

    const civRef = this.gameEngine.civilizations?.[civId];
    for (const { city } of sortedCities) {
      if (this.cityIsUnderDirectThreat(city, roundNumber)) continue;
      // A city whose trade cannot cover its unhappiness needs ROADS, not
      // another +1 food: food never converts into happiness, trade does (via
      // the luxury rate). This shortcut ran first and won unconditionally, so
      // a size-6+ city irrigated every field it owned, sat at trade 2 with
      // luxury 0 % and stayed in disorder — 2 of 4 cities in a pinned
      // 150-round run.
      if (this.cityNeedsCommerce(city, civRef)) continue;

      const underAttack = (storage as { turnData?: { lastCityAssaultRound?: number } })?.turnData?.lastCityAssaultRound;
      if (typeof underAttack === 'number' && roundNumber - underAttack <= ONGOING_ATTACK_WINDOW) continue;

      if (!city.workingTiles || city.workingTiles.size === 0) continue;

      let bestTile: { col: number; row: number; score: number } | null = null;

      for (const key of city.workingTiles) {
        const parts = key.split(',');
        const col = Number(parts[0]);
        const row = Number(parts[1]);
        if (!Number.isFinite(col) || !Number.isFinite(row)) continue;

        const tile = this.gameEngine.getTileAt(col, row);
        if (!tile) continue;
        if (tile.improvement) continue;

        const terrain = tile.terrain || tile.type || '';
        if (!IRRIGABLE_TERRAINS.includes(terrain)) continue;
        if (!this.canTileBeIrrigated(col, row)) continue;
        if (!this.gameEngine.canBuildImprovement(unit.id, 'irrigation')) continue;

        const dist = this.gameEngine.squareGrid?.squareDistance(unit.col, unit.row, col, row) ?? Infinity;
        const score = -dist;
        if (!bestTile || score > bestTile.score) {
          bestTile = { col, row, score };
        }
      }

      if (bestTile) {
        debugLog(`[AI-IRRIGATE] Settler ${unit.id} irrigating tile (${bestTile.col}, ${bestTile.row}) for city ${city.name}`);
        return { col: bestTile.col, row: bestTile.row };
      }
    }

    return null;
  }

  /**
   * Civ1 income strategy: find the nearest tile a friendly city WORKS that has
   * no improvement yet and where a road grants +1 trade (grassland/plains/
   * desert — see IMPROVEMENT_PROPERTIES.road.tradeBonusTerrains). Roads on
   * worked tiles raise the city's commerce → more tax + science, so an idle
   * settler walks there to build the road instead of wandering. Respects the
   * civ's improvement budget so settlers don't over-improve.
   */
  private findTradeRoadTarget(unit: Unit): { col: number; row: number } | null {
    const civId = unit.civilizationId;
    const roadDef = IMPROVEMENT_PROPERTIES[IMPROVEMENT_TYPES.ROAD];
    if (!roadDef?.tradeBonusTerrains) return null;

    // Same improvement budget as chooseImprovementForSettler (and the same
    // build-out / size-6 exemption).
    const friendlyCities = this.gameEngine.cities.filter((c: City) => c.civilizationId === civId);
    if (friendlyCities.length === 0) return null;
    if (!this.citiesNeedBuildOut(civId) && !this.hasMatureCity(civId)
      && this.countOwnImprovements(civId) >= this.improvementBudget(civId)) return null;

    // Terrains where SOME improvement is useful: roads/irrigation on the
    // worked plain/grass/desert belt, mines on hills and mountains. The
    // on-arrival chooser (`chooseImprovementForSettler`) decides which one
    // and validates fresh water, so the walk target only has to be workable.
    const isWorkable = (terrain: string): boolean =>
      roadDef.tradeBonusTerrains.includes(terrain) ||
      IRRIGABLE_TERRAINS.includes(terrain) ||
      MINABLE_TERRAINS.includes(terrain);

    // Food/growth civs should walk to tiles that can actually be irrigated
    // (orthogonal fresh water or an already-irrigated neighbour) instead of
    // the nearest worked tile, or irrigation never chains outward from the
    // first river tile.
    const civRef = this.gameEngine.civilizations?.[civId];
    const strategy = resolveAICivStrategy(
      civRef,
      this.gameEngine.getPlayerStorage?.(civId)?.turnData?.aiState as AIState | undefined,
    );
    const growthCiv = strategy === 'early_expansion' || strategy === 'balanced_growth';
    const foodNeeded = growthCiv || friendlyCities.some((c: City) => {
      const balance = this.gameEngine.economicManager?.cityFoodBalance?.(c, civRef);
      return !!balance && balance.surplus < 1;
    });
    const isIrrigationEligible = (col: number, row: number, terrain: string): boolean =>
      IRRIGABLE_TERRAINS.includes(terrain) && this.canTileBeIrrigated(col, row);

    let best: { col: number; row: number } | null = null;
    let bestDist = Infinity;
    let bestFood: { col: number; row: number } | null = null;
    let bestFoodDist = Infinity;
    for (const city of friendlyCities) {
      if (!city.workingTiles || city.workingTiles.size === 0) continue;
      for (const key of city.workingTiles) {
        const parts = key.split(',');
        const col = Number(parts[0]);
        const row = Number(parts[1]);
        if (!Number.isFinite(col) || !Number.isFinite(row)) continue;
        const tile = this.gameEngine.getTileAt(col, row);
        if (!tile) continue;
        const terrain = tile.terrain || tile.type || '';
        if (!isWorkable(terrain)) continue;
        // Skip tiles that already have a road (canonical `tile.improvement` or
        // legacy `tile.road`/`tile.hasRoad` flags) or any other improvement.
        if (tile.improvement) continue;
        if ((tile as { road?: boolean; hasRoad?: boolean }).road === true
            || (tile as { road?: boolean; hasRoad?: boolean }).hasRoad === true) continue;
        const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, col, row);
        if (dist < bestDist) {
          bestDist = dist;
          best = { col, row };
        }
        if (foodNeeded && dist < bestFoodDist && isIrrigationEligible(col, row, terrain)) {
          bestFoodDist = dist;
          bestFood = { col, row };
        }
      }
    }
    return bestFood ?? best;
  }

  /**
   * Whether the settler may found a city on the tile it is standing on.
   *
   * Buildable terrain with no city on it is not enough. Two things are checked:
   * the engine's own spacing rule (`canPlaceCityAt`, absolute — no city of
   * anybody's within MIN_CITY_CENTER_DISTANCE) and the workable-area overlap.
   * The engine rule is the important one: it is what `foundCityWithSettler`
   * enforces, and a settler that only checked its own cities used to be told
   * "go ahead and found here", be refused silently by the engine, and spend the
   * rest of the game standing on the same tile.
   */
  private canFoundCityHere(unit: Unit): boolean {
    const tile = this.gameEngine.getTileAt(unit.col, unit.row);
    if (!tile) return false;
    if (tile.type === 'ocean' || tile.type === 'lake' || tile.type === 'mountains') return false;
    if (this.gameEngine.getCityAt(unit.col, unit.row)) return false;
    if (typeof this.gameEngine.canPlaceCityAt === 'function'
      && !this.gameEngine.canPlaceCityAt(unit.col, unit.row, unit.civilizationId)) {
      return false;
    }
    if (this.overlapsOwnCityArea(unit.col, unit.row, unit.civilizationId)) return false;
    return true;
  }

  /** The general no-overlap rule, delegated to the evaluator that owns it. */
  private overlapsOwnCityArea(col: number, row: number, civilizationId: number): boolean {
    return SettlementEvaluator.overlapsOwnCityArea(
      col, row,
      (c, r) => this.gameEngine.getCityAt(c, r),
      civilizationId,
    );
  }

  /**
   * Find best settlement location for a settler
   */
  private findBestSettlementForSettler(
    unit: Unit,
    strategy: StrategyProfile = 'balanced_growth',
    replanDepth = 0,
    /**
     * Overrides the score a site must beat. The last rung of the settler's
     * ladder passes a low bar rather than none: a mediocre site is still worth
     * more than a settler that spends the rest of the game standing still.
     */
    thresholdOverride?: number,
  ): { col: number; row: number; score: number } | null {
    debugLog(`[AI-SETTLER] Evaluating settlement locations for settler at (${unit.col}, ${unit.row})`);
    // A settler that has just finished working its own cities' fields faces a
    // higher bar than one that has just been produced: it may found where it
    // stands unless the best site is clearly, clearly better.
    const settleThreshold = thresholdOverride ?? (this.prefersInfrastructureOverExpansion(unit.civilizationId, strategy)
      ? LATE_SETTLE_SCORE_THRESHOLD
      : SETTLE_SCORE_THRESHOLD);

    // Track position history to detect oscillation
    if (!unit._positionHistory) {
      unit._positionHistory = [];
    }
    const history = unit._positionHistory;
    const currentPos = `${unit.col},${unit.row}`;

    // Add current position to history
    history.push(currentPos);

    // Keep only last 6 positions
    if (history.length > 6) {
      history.shift();
    }

    // Detect oscillation: if we've visited the same position 3+ times in last 6 moves, we're oscillating
    const positionCounts = history.reduce((acc: Record<string, number>, pos: string) => {
      acc[pos] = (acc[pos] || 0) + 1;
      return acc;
    }, {});

    const isOscillating = Object.values(positionCounts).some((count: number) => count >= 3);
    // Moving at all counts as progress, so a settler merely walking around a
    // blockage does not have its target list wiped mid-journey.
    if (unit._blockedSettlementTargets?.size && !isOscillating) {
      unit._blockedSettlementPatience = 0;
    }

    // Keep a settlement destination stable across turns. The search window is
    // centred on the moving settler, so recomputing the maximum every turn can
    // make the destination drift and cause a produced settler to wander.
    const lockedTarget = unit._lastSettlementTarget;
    const blockedTargets = this.getBlockedSettlementTargets(unit);

    // A target that repeatedly sends the settler back and forth is no longer
    // useful. Mark it unavailable and immediately choose another reachable
    // site instead of allowing the settler to spend the rest of the game in a
    // two-tile loop.
    if (lockedTarget && isOscillating) {
      const lastPosition = history[history.length - 1];
      const previousPosition = history[history.length - 2];
      if (lastPosition !== previousPosition) {
        blockedTargets.add(this.settlementTargetKey(lockedTarget));
        unit._blockedSettlementTargets = blockedTargets;
        delete unit._lastSettlementTarget;
        // Clear history so the next evaluation starts fresh and doesn't
        // immediately re-trigger oscillation with stale position data.
        history.length = 0;
        console.warn(`[AI-SETTLER] Abandoning oscillating settlement target (${lockedTarget.col},${lockedTarget.row})`);
        if (replanDepth === 0) {
          return this.findBestSettlementForSettler(unit, strategy, 1, thresholdOverride);
        }
        // Already retried once — force settle at current tile to break loop.
        if (this.canFoundCityHere(unit)) {
          debugLog(`[AI-SETTLER] 🔄 Replan exhausted, founding at current tile (${unit.col},${unit.row})`);
          this.gameEngine.foundCityWithSettler(unit.id);
        }
        return null;
      }
    }

    // ── A locked target that is not getting any closer ────────────────────
    // 194 of 353 measured idle settler turns had a locked target: the settler
    // had somewhere to be and never arrived. `isSettlementTargetValid` only
    // checks that the site is still *legal* — a legal site on the far side of
    // an ocean passes every turn, so the lock is re-issued for ever and the
    // settler walks in place. Unlocking after a fixed number of turns lets the
    // search pick a different site, which is what "blocked" was supposed to do
    // but only ever did once the settler had already given up on it.
    if (lockedTarget && unit._lockedTargetAge !== undefined) {
      unit._lockedTargetAge++;
      if (unit._lockedTargetAge >= LOCKED_TARGET_PATIENCE) {
        debugLog(`[AI-SETTLER] Unlocking settlement target (${lockedTarget.col},${lockedTarget.row}) after ${unit._lockedTargetAge} turns`);
        unit._lockedTargetAge = 0;
        delete unit._lastSettlementTarget;
      }
    }

    if (lockedTarget && this.isSettlementTargetValid(unit, lockedTarget)) {
      if (lockedTarget.col === unit.col && lockedTarget.row === unit.row) {
        debugLog(`[AI-SETTLER] Reached locked settlement target (${lockedTarget.col},${lockedTarget.row}), founding city`);
        this.gameEngine.foundCityWithSettler(unit.id);
        return null;
      }
      debugLog(`[AI-SETTLER] Continuing to locked settlement target (${lockedTarget.col},${lockedTarget.row})`);
      return { ...lockedTarget, score: 0 };
    }
    if (lockedTarget) {
      // A city, unit, visibility, or terrain change invalidated the old site.
      delete unit._lastSettlementTarget;
    }

    // First, check if current location is a good settlement spot
    const currentPosValid = this.canFoundCityHere(unit);

    if (currentPosValid && isOscillating) {
      debugLog(`[AI-SETTLER] 🔄 Oscillation detected! Position history: ${history.join(' -> ')}`);
      debugLog(`[AI-SETTLER] Founding city at current location to break oscillation`);
      // Directly found city here instead of returning target
      this.gameEngine.foundCityWithSettler(unit.id);
      return null;
    }

    // Choose appropriate weights based on strategy
    const weights = this.getSettlementWeightsForStrategy(strategy);
    debugLog(`[AI-SETTLER] Using strategy: ${strategy} with weights:`, weights);

    // If the civ has no coastal city yet, strongly prefer founding on connected
    // water: naval units can only ever be built from a coastal city, so a
    // landlocked empire must deliberately claim a coast before it can project
    // power (or defend against ships) on the sea.
    const hasWaterCity = typeof this.gameEngine.civHasNavalCity === 'function'
      ? this.gameEngine.civHasNavalCity(unit.civilizationId)
      : (typeof this.gameEngine.civHasCoastalCity === 'function'
        && this.gameEngine.civHasCoastalCity(unit.civilizationId));
    const wantsCoast = !hasWaterCity;
    const extraCoastalBonus = wantsCoast ? 8 : 0;
    if (wantsCoast) {
      debugLog('[AI-SETTLER] Civ has no coastal city — favouring a coastal settlement site');
    }

    // Sites another settler of this civ is ALREADY on their way to. The
    // evaluator only knew about cities and this settler's own blocked list,
    // so two settlers picked the SAME best site, walked to it together and
    // spent the game shoving each other off a single tile — the empire grew
    // one city per settler-pair instead of one per settler.
    const claimedByOtherSettlers = new Set<string>();
    for (const other of this.gameEngine.units) {
      if (other.id === unit.id) continue;
      if (other.civilizationId !== unit.civilizationId) continue;
      if (other.type !== 'settler' || other.isDefeated) continue;
      const claim = other._aiSettlement ?? other._lastSettlementTarget;
      if (claim) claimedByOtherSettlers.add(`${claim.col},${claim.row}`);
    }

    // Use SettlementEvaluator to find best location
    const bestLocation = SettlementEvaluator.findBestSettlementLocation(
      unit.col,
      unit.row,
      (col, row) => this.gameEngine.getTileAt(col, row),
      (col, row) => this.gameEngine.getCityAt(col, row)
        || (blockedTargets.has(`${col},${row}`) || claimedByOtherSettlers.has(`${col},${row}`)
          ? { id: `${col},${row}`, civilizationId: -1, col, row }
          : null),
      (col, row) => this.gameEngine.getUnitAt(col, row),
      weights,
      MIN_CITY_CENTER_DISTANCE, // keep complete workable areas separate
      unit.civilizationId,
      (col, row) => {
        // Check visibility - AI can only settle on visible tiles
        const tile = this.gameEngine.getTileAt(col, row);
        return tile && (tile.visible || tile.explored);
      },
      (fromCol, fromRow, toCol, toRow) => {
        // Check if settler can reach the location with the SAME rules the
        // movement code enforces (wide rivers block land units). Without this
        // the evaluator kept proposing a site across a 2–3 tile river.
        const map = this.gameEngine.map;
        if (!map || !this.gameEngine.squareGrid) return false;
        const result = Pathfinding.findPath(
          fromCol, fromRow, toCol, toRow,
          (c, r) => this.gameEngine.getTileAt(c, r),
          unit.type,
          map.width, map.height,
          (c, r) => this.gameEngine.getUnitAt(c, r),
          unit.civilizationId,
          (c, r) => this.gameEngine.getCityAt(c, r),
          this.getSettlerPathObstacles(unit.id, { col: toCol, row: toRow }),
        );
        return result.path.length > 0;
      },
      extraCoastalBonus,
    );

    if (bestLocation) {
      debugLog(`[AI-SETTLER] Best settlement location found: (${bestLocation.col}, ${bestLocation.row})`);
      debugLog(`[AI-SETTLER] Score: ${bestLocation.score}, Yields:`, bestLocation.yields);
      debugLog(`[AI-SETTLER] Water access: ${bestLocation.hasWaterAccess}`);

      // ── "Good enough" settling ────────────────────────────────────────────
      // The 10x10 search re-centers on the settler every turn, so the best
      // tile keeps moving ahead as the settler walks toward it — the old code
      // chased that moving maximum forever and only founded via the 3-visit
      // oscillation breaker (cities appeared after 100+ rounds, if at all).
      // Instead: found at the current tile unless the best location is clearly
      // better AND close enough to bother walking to.
      if (currentPosValid) {
        const currentScore = SettlementEvaluator.scoreLocation(
          unit.col,
          unit.row,
          (col, row) => this.gameEngine.getTileAt(col, row),
          (col, row) => this.gameEngine.getCityAt(col, row),
          (col, row) => this.gameEngine.getUnitAt(col, row),
          weights,
          unit.civilizationId,
          unit.col,
          unit.row,
          extraCoastalBonus
        );
        const bestDist = Math.max(
          Math.abs(bestLocation.col - unit.col),
          Math.abs(bestLocation.row - unit.row)
        );
        const bestClearlyBetter = currentScore !== null &&
          bestLocation.score - currentScore > settleThreshold;
        const bestIsFar = bestDist > MAX_SETTLE_WALK_DISTANCE;

        if (currentScore !== null && (!bestClearlyBetter || bestIsFar)) {
          debugLog(`[AI-SETTLER] 🏙 Current tile good enough (current=${currentScore.toFixed(1)}, best=${bestLocation.score.toFixed(1)}, bestDist=${bestDist}) — founding city here`);
          this.gameEngine.foundCityWithSettler(unit.id);
          return null;
        }
        debugLog(`[AI-SETTLER] Best location clearly better (current=${currentScore?.toFixed(1)}, best=${bestLocation.score.toFixed(1)}, bestDist=${bestDist}) — walking there`);
      }

      // If we have a pathfinding grid available, precompute and store a path.
      // Uses the centralized Pathfinding so wide rivers (RiverRules) are
      // avoided exactly like `moveUnit` would enforce.
      try {
        const map = this.gameEngine.map;
        if (map && this.gameEngine.squareGrid && this.gameEngine.roundManager) {
          const result = Pathfinding.findPath(
            unit.col, unit.row, bestLocation.col, bestLocation.row,
            (c, r) => this.gameEngine.getTileAt(c, r),
            unit.type,
            map.width, map.height,
            (c, r) => this.gameEngine.getUnitAt(c, r),
            unit.civilizationId,
            (c, r) => this.gameEngine.getCityAt(c, r),
            this.getSettlerPathObstacles(unit.id, bestLocation),
          );
          if (result.path.length > 0) {
            debugLog(`[AI-SETTLER] Precomputed path for settler ${unit.id} with ${result.path.length} steps`);
            this.gameEngine.roundManager.setUnitPath(unit.id, result.path);
          } else {
            debugLog(`[AI-SETTLER] No path found to best location for settler ${unit.id}`);
          }
        }
      } catch (e) {
        console.error('[AI-SETTLER] Error while precomputing path for settler:', e);
      }

      // Check if settler is already at the best location
      if (bestLocation.col === unit.col && bestLocation.row === unit.row) {
        debugLog(`[AI-SETTLER] Settler is already at best location, will found city`);
        // Found city immediately
        this.gameEngine.foundCityWithSettler(unit.id);
        return null; // No need to move
      }

      // Store target to detect oscillation on next evaluation
      unit._lastSettlementTarget = { col: bestLocation.col, row: bestLocation.row };

      return bestLocation;
    }

    // No suitable location found in the window — if the settler is standing on
    // a valid tile (the window search can fail due to the reachability check,
    // e.g. findPath to the settler's own tile returning empty), just found the
    // city here instead of wandering forever.
    if (currentPosValid) {
      debugLog(`[AI-SETTLER] No better location found, founding city at current tile (${unit.col}, ${unit.row})`);
      this.gameEngine.foundCityWithSettler(unit.id);
      return null;
    }

    debugLog(`[AI-SETTLER] No suitable settlement location found`);
    return null;
  }

  /** Validate a cached destination without allowing the settler to chase it. */
  private isSettlementTargetValid(
    unit: Unit,
    target: { col: number; row: number },
  ): boolean {
    const tile = this.gameEngine.getTileAt?.(target.col, target.row);
    if (!tile || tile.type === 'ocean' || tile.type === 'lake' || tile.type === 'mountains') return false;
    if (this.gameEngine.getCityAt?.(target.col, target.row)) return false;

    const occupant = this.gameEngine.getUnitAt?.(target.col, target.row);
    // Settlers cannot enter an occupied tile, regardless of ownership. The
    // old check only rejected enemy units, so a cached target behind a friendly
    // unit could still produce an impossible route.
    if (occupant) return false;

    // Keep the whole 20-tile workable area separate from friendly cities —
    // the general no-overlap rule, from the evaluator that owns it.
    if (this.overlapsOwnCityArea(target.col, target.row, unit.civilizationId)) return false;

    // The engine's founding rule is absolute (no city of anybody's within
    // MIN_CITY_CENTER_DISTANCE), so a cached target inside a foreign or
    // barbarian city area is not merely unattractive — it can never be
    // founded. Checking only own cities kept the lock alive for ever while the
    // settler paced around it.
    if (typeof this.gameEngine.canPlaceCityAt === 'function'
      && !this.gameEngine.canPlaceCityAt(target.col, target.row, unit.civilizationId)) {
      return false;
    }

    // SettlementEvaluator uses the tile's visible/explored state. Keep the
    // cached-target check consistent with it; some headless/test engines do
    // not mirror those flags through isExploredByPlayer yet.
    const tileKnown = !!tile.visible || !!tile.explored ||
      (typeof this.gameEngine.isExploredByPlayer === 'function' &&
        this.gameEngine.isExploredByPlayer(unit.civilizationId, target.col, target.row));
    if (!tileKnown) {
      return false;
    }

    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    if (!map || !grid) return false;
    // Use the engine-consistent Pathfinding so a wide river (impassable to
    // land units) invalidates the cached target instead of producing a route
    // the settler can never walk.
    const result = Pathfinding.findPath(
      unit.col, unit.row, target.col, target.row,
      (c, r) => this.gameEngine.getTileAt(c, r),
      unit.type,
      map.width, map.height,
      (c, r) => this.gameEngine.getUnitAt(c, r),
      unit.civilizationId,
      (c, r) => this.gameEngine.getCityAt(c, r),
      this.getSettlerPathObstacles(unit.id, target),
    );
    return result.path.length > 0;
  }

  private settlementTargetKey(target: { col: number; row: number }): string {
    return `${target.col},${target.row}`;
  }

  private getBlockedSettlementTargets(unit: Unit): Set<string> {
    const existing = unit._blockedSettlementTargets;
    if (existing instanceof Set) return new Set(existing);
    if (Array.isArray(existing)) return new Set(existing);
    return new Set<string>();
  }

  /**
   * Build obstacles using the rules settlers actually obey when moving.
   * SquareGrid's terrain-only pathfinder otherwise routes through units and
   * cities, after which moveUnit rejects the next step and the settler can
   * oscillate around the blocker.
   */
  private getSettlerPathObstacles(
    unitId: string,
    target?: { col: number; row: number },
  ): Set<string> {
    const obstacles = new Set<string>();
    for (const otherUnit of this.gameEngine.units ?? []) {
      if (otherUnit.id !== unitId) {
        obstacles.add(`${otherUnit.col},${otherUnit.row}`);
      }
    }
    for (const city of this.gameEngine.cities ?? []) {
      const key = `${city.col},${city.row}`;
      if (!target || key !== this.settlementTargetKey(target)) {
        obstacles.add(key);
      }
    }
    return obstacles;
  }

  /**
   * Scout defense override: if a friendly city within response range has no
   * other defender and an enemy is close, garrison the city tile. Exploration
   * is lower priority than defending an exposed city. Returns null (so the
   * scout keeps exploring) when the city is defended, no enemy is near, or
   * the scout is too far away. Re-evaluated every turn, so the scout resumes
   * exploring automatically once the enemy leaves or other troops arrive.
   */
  public findScoutDefenseTarget(unit: Unit): { col: number; row: number } | null {
    if (!this.gameEngine.squareGrid || !this.gameEngine.map) return null;

    const civId = unit.civilizationId;
    const storage = this.gameEngine.getPlayerStorage?.(civId);
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const distFn = (c1: number, r1: number, c2: number, r2: number) =>
      this.gameEngine.squareGrid.squareDistance(c1, r1, c2, r2);

    const SCOUT_DEFENSE_RESPONSE_RADIUS = 8;
    const SCOUT_DEFENSE_ENEMY_RADIUS = 3;

    const friendlyCities = this.gameEngine.cities.filter((c: City) => c.civilizationId === civId);
    let bestTarget: { col: number; row: number } | null = null;
    let bestThreat = -Infinity;

    for (const city of friendlyCities) {
      // The scout must be reasonably close to respond (no cross-map teleport).
      const scoutDist = distFn(unit.col, unit.row, city.col, city.row);
      if (scoutDist > SCOUT_DEFENSE_RESPONSE_RADIUS) continue;

      // City already has another defender (non-scout) in/near it.
      const hasOtherDefender = this.gameEngine.units.some((u: Unit) =>
        u.civilizationId === civId &&
        u.id !== unit.id &&
        u.type !== 'scout' &&
        this.isDefensiveUnit(u) &&
        distFn(u.col, u.row, city.col, city.row) <= 1
      );
      if (hasOtherDefender) continue;

      // Is an enemy close to the city? (visible units + recent known locations)
      const samples = collectCityThreatSamples(this.gameEngine, city, civId, storage, roundNumber);
      const closeEnemy = samples.find(s => s.distance <= SCOUT_DEFENSE_ENEMY_RADIUS);
      if (!closeEnemy) continue;

      // Prefer the most threatened city we can respond to.
      const threat = Math.max(0, SCOUT_DEFENSE_ENEMY_RADIUS - closeEnemy.distance);
      if (threat <= bestThreat) continue;
      bestThreat = threat;

      // Garrison the city tile when free; otherwise the nearest passable neighbor.
      const cityUnit = this.gameEngine.getUnitAt?.(city.col, city.row);
      const cityOccupied = !!cityUnit && cityUnit.civilizationId !== civId;
      if (!cityOccupied) {
        bestTarget = { col: city.col, row: city.row };
      } else {
        const neighbors = this.gameEngine.squareGrid.getNeighbors(city.col, city.row);
        const passable = neighbors.find((n: { col: number; row: number }) => {
          return this.gameEngine.isTilePassable?.(n.col, n.row) !== false && !this.gameEngine.getUnitAt?.(n.col, n.row);
        });
        if (passable) bestTarget = { col: passable.col, row: passable.row };
      }
    }

    return bestTarget;
  }

  /** A unit that can actually defend a city (non-civilian, non-scout, has defense). */
  private isDefensiveUnit(u: Unit): boolean {
    const civilian = new Set(['settler', 'worker', 'caravan', 'diplomat', 'scout', 'ferry', 'fisher_boat', 'trade_ship']);
    if (civilian.has(u.type)) return false;
    const props = UNIT_PROPS[u.type];
    return !!props && (props.defense || 0) > 0;
  }

  /**
   * Find the nearest visible/known village (goody hut) from a unit's position.
   * Uses BFS up to 15 tiles to avoid long detours. Only considers tiles the
   * AI has explored so we don't leak map information.
   */
  private findNearestVillage(
    unit: { col: number; row: number; civilizationId: number }
  ): { col: number; row: number } | null {
    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    if (!map || !grid) return null;

    const maxRadius = 15;
    const startCol = Math.max(0, unit.col - maxRadius);
    const endCol = Math.min(map.width - 1, unit.col + maxRadius);
    const startRow = Math.max(0, unit.row - maxRadius);
    const endRow = Math.min(map.height - 1, unit.row + maxRadius);

    let nearest: { col: number; row: number; dist: number } | null = null;
    const ownCities = this.gameEngine.cities.filter(
      (c: City) => c.civilizationId === unit.civilizationId,
    );

    for (let row = startRow; row <= endRow; row++) {
      for (let col = startCol; col <= endCol; col++) {
        const tileIndex = row * map.width + col;
        const tile = map.tiles?.[tileIndex];
        if (!tile || !tile.village) continue;

        // Only target villages the AI has explored
        const storage = this.gameEngine.getPlayerStorage?.(unit.civilizationId);
        const explored = storage?.explored?.[tileIndex] ?? tile.explored ?? false;
        if (!explored) continue;

        const dist = grid.squareDistance(unit.col, unit.row, col, row);
        if (dist === 0) continue;

        // A land unit can only walk to a hut on its own landmass; a hut across
        // the water is unreachable until ships can ferry it.
        if (!this.areLandConnected(unit.col, unit.row, col, row)) continue;

        // Risk model: popping a hut can spawn Barbarians, so a hut next to a
        // town is dangerous while a far hut in a big empire is worth taking.
        // The decision is deterministic per (civ, village) so the AI does not
        // oscillate between taking and ignoring the same hut every turn.
        if (!this.shouldTakeVillage(unit.civilizationId, col, row, ownCities)) continue;

        if (!nearest || dist < nearest.dist) {
          nearest = { col, row, dist };
        }
      }
    }

    return nearest ? { col: nearest.col, row: nearest.row } : null;
  }

  /**
   * Whether the AI accepts the barbarian risk of a village. The farther the
   * village from the nearest own city and the more cities the civ owns, the
   * higher the chance (`calculateVillageTakeChance`). A stable hash makes the
   * roll deterministic per village so a unit does not flip-flop each turn.
   *
   * Early in the game the AI is less eager to take villages — the barbarian
   * risk is not worth it when the civ is still small. A village next to an
   * enemy city is always taken regardless (strategic value).
   */
  private shouldTakeVillage(
    civId: number,
    col: number,
    row: number,
    ownCities: City[],
  ): boolean {
    let nearestCityDistance = Infinity;
    for (const city of ownCities) {
      nearestCityDistance = Math.min(
        nearestCityDistance,
        this.gameEngine.squareGrid.squareDistance(city.col, city.row, col, row),
      );
    }

    // Always take villages next to an enemy city — they have strategic value
    // (denying the enemy a free city / units, and clearing the front yard).
    const enemyCities = this.gameEngine.cities.filter(
      (c: City) => c.civilizationId !== civId && c.civilizationId >= 0,
    );
    for (const enemyCity of enemyCities) {
      const dist = this.gameEngine.squareGrid.squareDistance(enemyCity.col, enemyCity.row, col, row);
      if (dist <= AI_VILLAGE_ENEMY_CITY_OVERRIDE_RADIUS) return true;
    }

    // Early game: be much less eager. A young empire has few defenders, and a
    // barbarian ambush next to a size-1 capital costs more than a free tech is
    // worth; the multiplier ramps back to full eagerness over the first 120
    // rounds. The enemy-city exception above still applies.
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const earlyGameFactor = villageEarlyGameFactor(roundNumber);
    const chance = calculateVillageTakeChance(nearestCityDistance, ownCities.length) * earlyGameFactor;
    return villageDecisionRoll(civId, col, row) <= chance;
  }

  /**
   * Idle combat-unit probe: push the frontier toward a weighted-random
   * unexplored, passable tile (within a bounded radius). Without this the army
   * sits in its capital forever, never contacts the enemy, and the whole
   * war-planning pipeline stays starved of intelligence. Returns null when
   * nothing is left to explore nearby (falls back to city patrol).
   */
  private findCombatProbeTarget(
    unit: Unit,
    _storage: PlayerTurnStorage,
    distFn: (c1: number, r1: number, c2: number, r2: number) => number,
  ): { col: number; row: number } | null {
    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    if (!map || !grid) return null;

    // Commit to a locked probe target so the unit walks a stable line instead
    // of re-picking an exploration tile every turn — recomputing made units
    // zig-zag (and even double back) as the tiles they passed became explored
    // and the nearest frontier jumped sideways.
    const locked = unit._probeTarget;
    if (locked) {
      if (locked.col === unit.col && locked.row === unit.row) {
        delete unit._probeTarget; // reached the frontier tile
      } else if (this.isProbeTargetValid(unit, locked)) {
        const lockedDist = distFn(unit.col, unit.row, locked.col, locked.row);
        if (lockedDist <= 24) {
          return { col: locked.col, row: locked.row };
        }
        delete unit._probeTarget; // went stale (unit was diverted far away)
      } else {
        delete unit._probeTarget; // became impassable / occupied
      }
    }

    const searchRadius = 12;
    const startCol = Math.max(0, unit.col - searchRadius);
    const endCol = Math.min(map.width - 1, unit.col + searchRadius);
    const startRow = Math.max(0, unit.row - searchRadius);
    const endRow = Math.min(map.height - 1, unit.row + searchRadius);

    const candidates: Array<{ col: number; row: number; dist: number }> = [];

    for (let row = startRow; row <= endRow; row++) {
      for (let col = startCol; col <= endCol; col++) {
        if (col === unit.col && row === unit.row) continue;
        // Never send a unit onto impassable terrain (ocean etc.).
        if (typeof this.gameEngine.isTilePassable === 'function' && !this.gameEngine.isTilePassable(col, row)) continue;
        // Island movement: a land unit can only reach its own landmass.
        if (!this.areLandConnected(unit.col, unit.row, col, row)) continue;

        const isExplored = typeof this.gameEngine.isExploredByPlayer === 'function'
          ? this.gameEngine.isExploredByPlayer(unit.civilizationId, col, row)
          : !!this.gameEngine.getTileAt?.(col, row)?.explored;
        if (isExplored) continue;

        // Never target a tile occupied by our own city or unit.
        const occUnit = this.gameEngine.getUnitAt?.(col, row);
        if (occUnit && occUnit.civilizationId === unit.civilizationId) continue;
        const occCity = this.gameEngine.getCityAt?.(col, row);
        if (occCity && occCity.civilizationId === unit.civilizationId) continue;

        candidates.push({ col, row, dist: distFn(unit.col, unit.row, col, row) });
      }
    }

    if (candidates.length > 0) {
      // Weighted-random pick from the nearest frontier band, biased by the
      // unit's random exploration bearing — different units push out in
      // different, random directions instead of all streaming to one edge.
      const bearing = this.getExplorationBearing(unit);
      const pick = AIUtility.pickRandomExplorationTarget(unit, candidates, bearing, 8, this.gameEngine.rng);
      if (pick) {
        unit._probeTarget = { col: pick.col, row: pick.row };
        unit._exploreTarget = { col: pick.col, row: pick.row };
        return { col: pick.col, row: pick.row };
      }
    }
    return null;
  }

  /** Roll a random 8-direction exploration bearing (never the zero vector). */
  private rollExplorationBearing(): { dx: number; dy: number } {
    const dirs = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
    const d = dirs[Math.floor((this.gameEngine.rng ?? Math.random)() * dirs.length)];
    return { dx: d[0], dy: d[1] };
  }

  /**
   * The unit's exploration bearing: a random START direction, re-rolled
   * whenever the unit reaches its previous exploration target so every new
   * leg of the exploration heads out in a fresh random direction.
   */
  private getExplorationBearing(unit: { col: number; row: number }): { dx: number; dy: number } {
    const u = unit as Unit;
    const prev = u._exploreTarget;
    if (!u._exploreBearing || (prev && u.col === prev.col && u.row === prev.row)) {
      u._exploreBearing = this.rollExplorationBearing();
    }
    return u._exploreBearing as { dx: number; dy: number };
  }

  /** A locked probe tile is usable when still passable and unoccupied by us. */
  private isProbeTargetValid(unit: Unit, target: { col: number; row: number }): boolean {
    if (typeof this.gameEngine.isTilePassable === 'function' && !this.gameEngine.isTilePassable(target.col, target.row)) return false;
    if (!this.areLandConnected(unit.col, unit.row, target.col, target.row)) return false;
    const occupant = this.gameEngine.getUnitAt?.(target.col, target.row);
    if (occupant && occupant.civilizationId === unit.civilizationId) return false;
    const city = this.gameEngine.getCityAt?.(target.col, target.row);
    if (city && city.civilizationId === unit.civilizationId) return false;
    return true;
  }

  /** A committed target is still usable when passable and not our own city/unit. */
  private isCommittedTargetValid(unit: Unit, target: { col: number; row: number }): boolean {
    if (typeof this.gameEngine.isTilePassable === 'function' && !this.gameEngine.isTilePassable(target.col, target.row)) return false;
    // A land unit must not stay committed to a target on another landmass.
    if (!this.areLandConnected(unit.col, unit.row, target.col, target.row)) return false;
    // …nor to a tile it already failed to enter (stuck-target guard).
    if (unit._blockedScoutTargets instanceof Set
        && unit._blockedScoutTargets.has(`${target.col},${target.row}`)) {
      return false;
    }
    const occupant = this.gameEngine.getUnitAt?.(target.col, target.row);
    if (occupant && occupant.civilizationId === unit.civilizationId) return false;
    const city = this.gameEngine.getCityAt?.(target.col, target.row);
    if (city && city.civilizationId === unit.civilizationId) return false;
    return true;
  }

  /**
   * Forward picket for an idle combat unit: push toward the frontier so the
   * civ keeps contact with the enemy. Sources, best first:
   *   1. nearest known enemy location (ANY age — stale intel is still a
   *      direction to march; arriving refreshes the sighting and triggers
   *      combat, feeding the war-planning pipeline);
   *   2. nearest unexplored, passable tile within a far radius.
   * Returns null only when the unit genuinely has nowhere better to be.
   */
  private findForwardPicketTarget(
    unit: { col: number; row: number; civilizationId: number },
    distFn: (c1: number, r1: number, c2: number, r2: number) => number,
  ): { col: number; row: number } | null {
    const storage = this.gameEngine.getPlayerStorage?.(unit.civilizationId);

    // 1. Nearest known enemy, regardless of staleness.
    if (storage?.enemyLocations) {
      let best: { col: number; row: number; dist: number } | null = null;
      for (const [enemyCivId, enemyList] of storage.enemyLocations) {
        // A neutral nomad camp is not an enemy to march on: the picket pushes
        // the front line toward RIVALS (contact → intel → war plan), never
        // toward a tribe we may not strike.
        if (this.isPeacefulNomad(unit.civilizationId, enemyCivId)) continue;
        for (const loc of enemyList) {
          if (!loc || typeof loc.col !== 'number' || typeof loc.row !== 'number') continue;
          const dist = distFn(unit.col, unit.row, loc.col, loc.row);
          if (dist === 0) continue;
          if (!best || dist < best.dist) {
            best = { col: loc.col, row: loc.row, dist };
          }
        }
      }
      if (best) return { col: best.col, row: best.row };
    }

    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    if (!map || !grid) return null;

    // 2. Weighted-random unexplored tile within a far radius (the probe covers
    //    12; the picket reaches 24 so a unit whose local area is explored still
    //    pushes toward genuinely unknown territory).
    const candidates: Array<{ col: number; row: number; dist: number }> = [];
    const radius = 24;
    const startCol = Math.max(0, unit.col - radius);
    const endCol = Math.min(map.width - 1, unit.col + radius);
    const startRow = Math.max(0, unit.row - radius);
    const endRow = Math.min(map.height - 1, unit.row + radius);
    for (let row = startRow; row <= endRow; row++) {
      for (let col = startCol; col <= endCol; col++) {
        const dist = grid.squareDistance(unit.col, unit.row, col, row);
        if (dist === 0 || dist > radius) continue;
        const explored = typeof this.gameEngine.isExploredByPlayer === 'function'
          ? this.gameEngine.isExploredByPlayer(unit.civilizationId, col, row)
          : !!this.gameEngine.getTileAt(col, row)?.explored;
        if (explored) continue;
        if (typeof this.gameEngine.isTilePassable === 'function' && !this.gameEngine.isTilePassable(col, row)) continue;
        // Island movement: never picket toward a tile on another landmass.
        if (!this.areLandConnected(unit.col, unit.row, col, row)) continue;
        // Never target a tile occupied by our own city or unit.
        const occUnit = this.gameEngine.getUnitAt?.(col, row);
        if (occUnit && occUnit.civilizationId === unit.civilizationId) continue;
        const occCity = this.gameEngine.getCityAt?.(col, row);
        if (occCity && occCity.civilizationId === unit.civilizationId) continue;
        candidates.push({ col, row, dist });
      }
    }
    if (candidates.length > 0) {
      const bearing = this.getExplorationBearing(unit);
      const pick = AIUtility.pickRandomExplorationTarget(unit, candidates, bearing, 8, this.gameEngine.rng);
      if (pick) {
        (unit as Unit)._exploreTarget = { col: pick.col, row: pick.row };
        return { col: pick.col, row: pick.row };
      }
    }
    return null;
  }

  /**
   * Remember a tile a unit could not enter so it stops re-targeting the same
   * unreachable square every turn (the old behavior produced 10+ consecutive
   * `move_failed` rounds). Used for scouts AND military units: the blacklist
   * is fed to pathfinding as obstacles, so routes go around the blocker
   * instead of repeating the failed step.
   */
  private blacklistScoutTarget(unit: Unit, col: number, row: number): void {
    const key = `${col},${row}`;
    const blocked = unit._blockedScoutTargets instanceof Set
      ? unit._blockedScoutTargets
      : new Set<string>();
    blocked.add(key);
    // Keep the blacklist bounded so it can never grow without limit.
    if (blocked.size > 12) {
      const toDrop = Array.from(blocked as Set<string>).slice(0, blocked.size - 12);
      toDrop.forEach(k => blocked.delete(k));
    }
    unit._blockedScoutTargets = blocked;
  }

  /**
   * Find exploration target for scouts within their zone
   */
  private findScoutExplorationTarget(unit: Unit): { col: number; row: number } | null {
    if (!this.gameEngine.map || !this.gameEngine.squareGrid) return null;

    // Get scout's zone
    const scouts = this.gameEngine.units.filter((u: Unit) => u.civilizationId === unit.civilizationId && u.type === 'scout');
    const scoutIndex = scouts.findIndex(s => s.id === unit.id);

    if (scoutIndex < 0) return null;

    const storage = this.gameEngine.getPlayerStorage(unit.civilizationId);
    if (!storage || !storage.scoutZones[scoutIndex]) return null;

    const zone = storage.scoutZones[scoutIndex];

    // Find the nearest unexplored, passable tiles within the scout's zone and
    // pick a weighted-random one from the nearest frontier band, biased by the
    // scout's random exploration bearing. Ties (and near-ties) resolve
    // RANDOMLY: the original code kept the first (smallest row) — a systematic
    // bias that made every scout drift toward the TOP map edge, where it then
    // got stuck trying to reach impassable row-0 tiles. A tight radius first,
    // then a wide one — a scout parked in a fully explored patch must keep
    // pushing into far territory instead of freezing (the log shows a scout
    // stuck at one tile for 100+ rounds).
    const searchRadii = [10, 25];
    for (const searchRadius of searchRadii) {
      const candidates: Array<{ col: number; row: number; dist: number }> = [];
      // Frontier tiles claimed by a teammate's explorer (team coordination).
      // Only taken when this scout has no claim of its own in the radius.
      const teamCandidates: Array<{ col: number; row: number; dist: number }> = [];

      // Search within zone boundaries (limit search to avoid performance issues)
      const startCol = Math.max(zone.minCol, unit.col - searchRadius);
      const endCol = Math.min(zone.maxCol, unit.col + searchRadius);
      const startRow = Math.max(zone.minRow, unit.row - searchRadius);
      const endRow = Math.min(zone.maxRow, unit.row + searchRadius);

      for (let col = startCol; col < endCol; col++) {
        for (let row = startRow; row < endRow; row++) {
          // Check if tile is in zone
          if (!this.gameEngine.isInScoutZone(unit.civilizationId, scoutIndex, col, row)) continue;

          // Skip tiles that previously failed to move into (stuck-target guard).
          const blockedKey = `${col},${row}`;
          if (unit._blockedScoutTargets instanceof Set && unit._blockedScoutTargets.has(blockedKey)) continue;

          const tile = this.gameEngine.getTileAt(col, row);
          if (!tile) continue;

          // Prefer per-player explored state so each scout targets ITS OWN
          // unexplored areas. (AI reveals are stored per-player; the global
          // `tile.explored` is never set for AI moves, so we must not fall back
          // to it — that made every tile look unexplored and the scout oscillate
          // between two tiles at the map edge.)
          const isExplored = typeof this.gameEngine.isExploredByPlayer === 'function'
            ? this.gameEngine.isExploredByPlayer(unit.civilizationId, col, row)
            : !!tile.explored;
          if (isExplored) continue;

          // Skip impassable targets (e.g. ocean) — sending scouts after them only
          // wastes turns on failed moves (the old "move failed to row 0" spam).
          if (typeof this.gameEngine.isTilePassable === 'function' && !this.gameEngine.isTilePassable(col, row)) continue;

          // Island movement: a scout must explore its OWN landmass. Without
          // this it kept targeting the far shore across water and froze at the
          // coast once the local island was explored.
          if (!this.areLandConnected(unit.col, unit.row, col, row)) continue;

          // Never target a tile occupied by our own city or unit.
          const occUnit = this.gameEngine.getUnitAt?.(col, row);
          if (occUnit && occUnit.civilizationId === unit.civilizationId) continue;
          const occCity = this.gameEngine.getCityAt?.(col, row);
          if (occCity && occCity.civilizationId === unit.civilizationId) continue;

          // Team region claim: prefer tiles nobody on the team has claimed;
          // a claimed tile is only a fallback (pool below), never a stall.
          if (this.gameEngine.teamCoordinator?.shouldYield(unit, col, row) ?? false) {
            teamCandidates.push({ col, row, dist: Math.max(Math.abs(col - unit.col), Math.abs(row - unit.row)) });
            continue;
          }
          candidates.push({ col, row, dist: Math.max(Math.abs(col - unit.col), Math.abs(row - unit.row)) });
        }
      }

      // Own claims first; teammate claims only when this radius has nothing
      // of ours — better a teammate's frontier tile than the zone-center
      // fallback (the scout still reveals ground the team can use).
      const pool = candidates.length > 0 ? candidates : teamCandidates;
      if (teamCandidates.length > 0) {
        this.gameEngine.teamCoordinator?.noteClaimYield();
        if (pool === teamCandidates) this.gameEngine.teamCoordinator?.noteFallbackPick();
      }
      if (pool.length > 0) {
        // Weighted-random pick from the nearest frontier band, biased by the
        // scout's random exploration bearing — scouts fan out in different,
        // random directions instead of all drifting the same way.
        const bearing = this.getExplorationBearing(unit);
        const pick = AIUtility.pickRandomExplorationTarget(unit, pool, bearing, 8, this.gameEngine.rng);
        if (pick) {
          unit._exploreTarget = { col: pick.col, row: pick.row };
          debugLog(`[AI-SCOUT] Found unexplored tile at (${pick.col},${pick.row}) in zone (of ${pool.length})`);
          return pick;
        }
      }
    }

    // The zone is fully explored as far as we can see, but the blocked-target
    // list may itself be what cripples the scout (a long chain of failed
    // moves). Reset it once it has grown large so exploration can retry.
    if (unit._blockedScoutTargets instanceof Set && unit._blockedScoutTargets.size >= 12) {
      const wasBlocked = unit._blockedScoutTargets.size;
      unit._blockedScoutTargets = new Set<string>();
      debugLog(`[AI-SCOUT] Scout ${unit.id} reset ${wasBlocked} blocked targets to unstick`);
    }

    // If no unexplored tiles found in zone, move toward zone center to explore systematically
    const zoneCenterCol = Math.floor((zone.minCol + zone.maxCol) / 2);
    const zoneCenterRow = Math.floor((zone.minRow + zone.maxRow) / 2);

    // If scout is not at zone center, move toward it
    if (unit.col !== zoneCenterCol || unit.row !== zoneCenterRow) {
      // Find path toward zone center, preferring unexplored directions
      const neighbors = this.gameEngine.squareGrid.getNeighbors(unit.col, unit.row);
      const currentDistanceToCenter = Math.max(Math.abs(unit.col - zoneCenterCol), Math.abs(unit.row - zoneCenterRow));
      let bestNeighbor: { col: number; row: number } | null = null;
      let bestDistanceToCenter = currentDistanceToCenter;
      // Closest passable in-zone neighbor in ANY direction — the escape hatch
      // that lets a scout work its way around a terrain block instead of
      // parking on the spot forever.
      let anyPassableNeighbor: { col: number; row: number; dist: number } | null = null;

      for (const neighbor of neighbors) {
        if (!this.gameEngine.isInScoutZone(unit.civilizationId, scoutIndex, neighbor.col, neighbor.row)) continue;

        // NOTE: MapTile has no `passable` field; use the engine's terrain check
        // (the old `tile.passable` was always undefined, so this fallback never
        // found a valid neighbor).
        if (typeof this.gameEngine.isTilePassable !== 'function' || !this.gameEngine.isTilePassable(neighbor.col, neighbor.row)) continue;

        const distanceToCenter = Math.max(Math.abs(neighbor.col - zoneCenterCol), Math.abs(neighbor.row - zoneCenterRow));
        if (distanceToCenter < bestDistanceToCenter) {
          bestDistanceToCenter = distanceToCenter;
          bestNeighbor = neighbor;
        }
        if (!anyPassableNeighbor || distanceToCenter < anyPassableNeighbor.dist) {
          anyPassableNeighbor = { col: neighbor.col, row: neighbor.row, dist: distanceToCenter };
        }
      }

      if (bestNeighbor) {
        debugLog(`[AI-SCOUT] Moving toward zone center at (${zoneCenterCol},${zoneCenterRow}) via (${bestNeighbor.col},${bestNeighbor.row})`);
        return bestNeighbor;
      }

      // No direction reduces the distance to the zone center (boxed in by
      // terrain) — step to the closest passable tile anyway so the scout
      // navigates around the obstacle instead of freezing.
      if (anyPassableNeighbor) {
        debugLog(`[AI-SCOUT] Boxed in, stepping to (${anyPassableNeighbor.col},${anyPassableNeighbor.row}) around terrain`);
        return { col: anyPassableNeighbor.col, row: anyPassableNeighbor.row };
      }
    }

    debugLog(`[AI-SCOUT] No exploration targets found in zone ${scoutIndex}`);
    return null;
  }

  private isCombatUnit(unit: Unit): boolean {
    const nonCombatTypes = new Set(['settler', 'caravan', 'diplomat', 'worker', 'nuclear']);
    if (nonCombatTypes.has(unit.type)) {
      return false;
    }
    return (unit.attack || 0) > 0.5;
  }

  /**
   * Garrison-eligible = exactly what the GARRISON METRIC counts: any
   * non-civilian with attack > 0 standing on a city tile (scouts included —
   * `garrisonOnCityTile` credits them for martial law). Keeping duty,
   * entrenching and release on this definition instead of the stricter
   * combat-only one stops the metric and the AI from disagreeing: a
   * scout-holding civ could never satisfy "every city has a guard" when
   * duty refused to post — or let dig in — the one unit the metric counted.
   */
  /**
   * Where does an airframe go this turn?
   *
   * Order of precedence, earliest wins:
   *   1. Aboard a carrier the HULL drives (stage 'sail'): the airframe
   *      contributes nothing to steering while it is cargo.
   *   2. The mission target, if the airframe is within STRIKE REACH of it
   *      RIGHT NOW: move onto the enemy city — that is an attack, walls
   *      ignored (CombatSystem), capture when defense breaks.
   *   3. Otherwise the mission target as a route: Pathfinding is air-aware
   *      now (flat cost everywhere), so the GoTo layer flies across water
   *      instead of stalling on an ocean Infinity.
   *   4. No plan (or killed while en route): drift home to the nearest own
   *      city — a bomber parked on its base is an airframe available next
   *      round; a bomber hovering alone at the front is a target.
   *
   * IMPORTANT: strike reach checks are against the UNIT'S OWN position, not
   * the doctrine's base positions: the doctrine plans FROM BASES, execution
   * flies from wherever the airframe is AFTER last round's strike (cities on
   * the way home) — the two must never be confused or a bomber marching to a
   * target from the wrong city will be judged unreachable.
   */
  private chooseAirTarget(unit: Unit): { col: number; row: number } | null {
    if (unit.embarkedOn) return null; // stage 'sail': the deck is driving.

    const ap = this.gameEngine.autoProduction as
      | { airDoctrineFor?: (id: number) => AirDoctrineVerdict | null }
      | undefined;
    const verdict = typeof ap?.airDoctrineFor === 'function'
      ? ap.airDoctrineFor(unit.civilizationId)
      : null;

    // 1. Immediate strike from wherever this airframe is.
    if (verdict && this.gameEngine.squareGrid) {
      const reach = airReachOf(unit.type);
      const mission = verdict.mission?.target;
      const candidates: Array<{ col: number; row: number; cityId: string }> = [];
      if (mission) candidates.push(mission);
      for (const t of verdict.directTargets) if (t.cityId !== mission?.cityId) candidates.push(t);
      for (const t of verdict.carrierTargets) if (t.cityId !== mission?.cityId) candidates.push(t);

      let best: { col: number; row: number; distance: number } | null = null;
      for (const t of candidates) {
        const d = this.gameEngine.squareGrid.squareDistance(
          unit.col, unit.row, t.col, t.row,
        );
        if (d <= reach && (!best || d < best.distance)) {
          best = { col: t.col, row: t.row, distance: d };
        }
      }
      if (best) {
        debugLog(`[AI-AIR] ${unit.type} ${unit.id} strikes @${best.col},${best.row} (${best.distance}/${reach})`);
        return { col: best.col, row: best.row };
      }

      // 2. Route towards the mission even when it is out of reach (GoTo fly).
      if (mission) return { col: mission.col, row: mission.row };
    }

    // 3. No plan: drift to the nearest own city and sit ready.
    return this.nearestOwnCityTo(unit);
  }

  /** Nearest own-city point for an idle airframe; null when none exists. */
  private nearestOwnCityTo(unit: Unit): { col: number; row: number } | null {
    let best: { col: number; row: number; distance: number } | null = null;
    for (const c of this.gameEngine.cities) {
      if (c.civilizationId !== unit.civilizationId) continue;
      const d = this.gameEngine.squareGrid?.squareDistance?.(unit.col, unit.row, c.col, c.row);
      if (d === undefined || d === null) continue;
      if (!best || d < best.distance) best = { col: c.col, row: c.row, distance: d };
    }
    return best ? { col: best.col, row: best.row } : null;
  }

  private isGarrisonEligible(unit: Unit): boolean {
    const civilianTypes = new Set(['settler', 'caravan', 'diplomat', 'worker', 'nuclear']);
    if (civilianTypes.has(unit.type)) return false;
    if (UNIT_PROPS[unit.type]?.type === 'air') return false;
    return (unit.attack || 0) > 0;
  }

  /**
   * Emergency evacuation trigger: enemy military strength within 4 tiles of
   * the settler is at least 3x the defending strength (friendly military
   * strength within the same radius plus any city garrison). When true the
   * settler must abandon its mission and flee.
   */
  private settlerNeedsEmergencyEvacuation(unit: Unit): boolean {
    if (!this.gameEngine.squareGrid) return false;
    const dm = this.gameEngine.diplomacyManager;
    const enemies = dm ? new Set((dm.getEnemies?.(unit.civilizationId) ?? []).map(Number)) : new Set<number>();
    if (enemies.size === 0) return false;

    let enemyStrength = 0;
    for (const other of this.gameEngine.units) {
      if (other.isDefeated || other.civilizationId === unit.civilizationId) continue;
      const isHostile = other.civilizationId === BARBARIAN_CIV_ID
        || (dm?.isAtWar?.(unit.civilizationId, other.civilizationId) ?? false);
      if (!isHostile) continue;
      const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, other.col, other.row);
      if (dist <= 4) {
        enemyStrength += (other.attack ?? 1) + (other.defense ?? 1);
      }
    }
    // city garrisons count as defenders
    let defenderStrength = 0;
    for (const u of this.gameEngine.units) {
      if (u.isDefeated || u.civilizationId !== unit.civilizationId) continue;
      const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, u.col, u.row);
      if (dist <= 4) defenderStrength += (u.defense ?? 1);
    }
    for (const city of this.gameEngine.cities) {
      if (city.civilizationId !== unit.civilizationId) continue;
      const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, city.col, city.row);
      if (dist <= 4) defenderStrength += 5; // garrison proxy
    }
    if (defenderStrength <= 0) defenderStrength = 1;
    return enemyStrength >= defenderStrength * 3;
  }

  /** Nearest friendly city or transport ship tile for an evacuating settler. */
  private nearestSettlerShelter(unit: Unit): { col: number; row: number } | null {
    if (!this.gameEngine.squareGrid) return null;
    let best: { col: number; row: number; dist: number } | null = null;
    for (const city of this.gameEngine.cities ?? []) {
      if (city.civilizationId !== unit.civilizationId) continue;
      const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, city.col, city.row);
      if (!best || dist < best.dist) best = { col: city.col, row: city.row, dist };
    }
    for (const u of this.gameEngine.units ?? []) {
      if (u.isDefeated || u.civilizationId !== unit.civilizationId) continue;
      if (u.type !== 'ferry' && u.type !== 'transport') continue;
      const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, u.col, u.row);
      if (!best || dist < best.dist) best = { col: u.col, row: u.row, dist };
    }
    return best ? { col: best.col, row: best.row } : null;
  }

  private isSettlerDirectlyThreatened(unit: Unit): boolean {
    if (!this.gameEngine.squareGrid) return false;
    const dm = this.gameEngine.diplomacyManager;
    const enemies = dm ? new Set((dm.getEnemies?.(unit.civilizationId) ?? []).map(Number)) : new Set<number>();
    if (enemies.size === 0) return false;

    for (const other of this.gameEngine.units) {
      if (other.civilizationId === unit.civilizationId || other.isDefeated) continue;
      const isHostile = other.civilizationId === BARBARIAN_CIV_ID
        || (dm?.isAtWar?.(unit.civilizationId, other.civilizationId) ?? false);
      if (!isHostile) continue;
      const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, other.col, other.row);
      if (dist <= 2) return true;
    }

    for (const city of this.gameEngine.cities) {
      if (city.civilizationId === unit.civilizationId) continue;
      const isHostile = city.civilizationId === BARBARIAN_CIV_ID
        || (dm?.isAtWar?.(unit.civilizationId, city.civilizationId) ?? false);
      if (!isHostile) continue;
      const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, city.col, city.row);
      if (dist <= 2) return true;
    }

    return false;
  }

  /** Whether the unit is standing on or immediately adjacent to one of its own cities. */
  private isAtOrAdjacentToFriendlyCity(unit: Unit): boolean {
    if (!this.gameEngine.squareGrid) return false;
    const cities = this.gameEngine.cities ?? [];
    for (const city of cities) {
      if (city.civilizationId !== unit.civilizationId) continue;
      const d = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, city.col, city.row);
      if (d <= 1) return true;
    }
    return false;
  }

  /**
   * Where an exposed, unguarded settler goes instead of its found site: the
   * nearest own shelter within a short walk, or nowhere (hold) when already
   * sheltered. Walking on into a killer is death; the mission stays cached
   * so the walk resumes once the threat — or a guard — moves.
   * Returns null when the walk is safe to continue.
   */
  private settlerHoldTarget(
    unit: Unit,
    destination: { col: number; row: number },
  ): { col: number; row: number } | null {
    // A live guard covers the walk — the guard soaks the attack.
    if (unit._aiGuardId) {
      const guard = this.gameEngine.units.find((u: Unit) => u.id === unit._aiGuardId && !u.isDefeated);
      if (guard) return null;
      unit._aiGuardId = null;
    }
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    const distFn = (c1: number, r1: number, c2: number, r2: number) =>
      grid.squareDistance(c1, r1, c2, r2) ?? Infinity;
    const exposure = AICoordinator.scoreSettlerExposure({
      settler: unit,
      destination,
      units: this.gameEngine.units ?? [],
      civilizationId: unit.civilizationId,
      hostileCivIds: this.hostileCivIdsFor(unit.civilizationId),
      distanceFn: distFn,
    });
    if (!AICoordinator.shouldSettlerHold(exposure, false)) return null;
    if (!this.isAtOrAdjacentToFriendlyCity(unit)) {
      const shelter = this.nearestOwnCityWithin(unit, 4);
      if (shelter) {
        debugLog(`[AI-ESCORT] Settler ${unit.id} flees to ${shelter.name} — threat ${exposure.threat} at ${exposure.nearestThreatDistance}`);
        return { col: shelter.col, row: shelter.row };
      }
    }
    debugLog(`[AI-ESCORT] Settler ${unit.id} holds — threat ${exposure.threat} at ${exposure.nearestThreatDistance}, no guard`);
    return { col: unit.col, row: unit.row };
  }

  /** Nearest own city within maxDist of the unit, if any. */
  private nearestOwnCityWithin(unit: Unit, maxDist: number): City | null {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    let best: City | null = null;
    let bestD = Infinity;
    for (const city of this.gameEngine.cities ?? []) {
      if (city.civilizationId !== unit.civilizationId) continue;
      const d = grid.squareDistance(unit.col, unit.row, city.col, city.row) ?? Infinity;
      if (d <= maxDist && d < bestD) {
        best = city;
        bestD = d;
      }
    }
    return best;
  }

  /**
   * Whether an AI combat unit should entrench: it is defending — a combat unit
   * holding on/next to one of its own cities and not already fortified. Used
   * when the unit has no other order (no target / already at its garrison spot).
   */
  /**
   * Where this unit should stand to keep a city garrisoned, if anywhere.
   *
   * Counts garrisons the same way the happiness rule does — on the tile, or
   * fortified beside it — so the deficit this fills is the deficit the city
   * actually feels. A unit already holding a city that is still below its floor
   * is left where it is instead of being sent to a different city, which is what
   * stops two garrisons shuffling between neighbours every turn.
   */
  private findGarrisonPost(
    unit: Unit,
    armyGroups: ArmyGroup[],
    allowCommitted = false,
  ): { col: number; row: number } | null {
    if (!this.isGarrisonEligible(unit) || unit.isFortified) return null;

    const cities = (this.gameEngine.cities ?? []).filter(
      (c: City) => c.civilizationId === unit.civilizationId,
    );
    if (cities.length === 0) return null;

    const attacking = armyGroups.some(
      (g) => g.status === 'marching' || g.status === 'attacking',
    );
    // The raised floor during an offensive is a preference, not a licence to
    // leave a city empty: with a small army the whole force can be marching and
    // the walls would end up with nobody. `allowCommitted` is the second pass,
    // taken only when the first found nothing, and it drops back to the absolute
    // floor of one so a campaign can never strip a city bare.
    const floor = allowCommitted
      ? MIN_GARRISON_PER_CITY
      : attacking ? MIN_GARRISON_WHILE_ATTACKING : MIN_GARRISON_PER_CITY;

    const econ = this.gameEngine.economicManager;
    const held = (c: City): number => {
      if (typeof econ?.garrisonOnCityTile !== 'function') return 0;
      return econ.garrisonOnCityTile(this.gameEngine.civilizations?.find(
        (civ: Civilization) => civ.id === unit.civilizationId,
      ), c);
    };

    // Worst-served city first: the emptiest walls are the ones worth a soldier.
    // Only cities on the unit's OWN landmass: a garrison order for a city
    // across water marches the unit to the shore and stalls it there forever
    // (island cities were garrisoned by nobody while mainland troops held at
    // the coast). Island cities are served by island troops.
    const needy = cities
      .filter((c: City) => this.areLandConnected(unit.col, unit.row, c.col, c.row))
      .map((c: City) => ({ city: c, count: held(c) }))
      .filter((n) => n.count < floor)
      .sort((a, b) => a.count - b.count);

    for (const { city } of needy) {
      // Already this city's garrison? Stay put rather than drift.
      if (unit.col === city.col && unit.row === city.row) {
        return null;
      }
      return { col: city.col, row: city.row };
    }

    // Nothing needs filling AND the unit is standing on friendly walls: HOLD
    // here (the caller's "already at target" branch then fortifies it). Without
    // this the unit fell through to picket/patrol, walked away from the very
    // walls it was garrisoning, and no AI unit ever stayed fortified long
    // enough to be counted — a garrison on a quiet turn is exactly this.
    if (this.isAtOrAdjacentToFriendlyCity(unit)) {
      return { col: unit.col, row: unit.row };
    }
    return null;
  }

  private shouldFortifyForDefense(unit: Unit): boolean {
    if (!this.isGarrisonEligible(unit) || unit.isFortified) return false;
    if (this.isAtOrAdjacentToFriendlyCity(unit)) return true;
    // Island guard on its post, or a beachhead force consolidating: entrench
    // for the +50% instead of standing idle (or wandering off it next turn).
    const hold = (unit as { _aiHoldPost?: { col: number; row: number } })._aiHoldPost;
    if (hold && hold.col === unit.col && hold.row === unit.row) return true;
    const guard = this.findIslandGuardPost(unit);
    return !!guard && guard.col === unit.col && guard.row === unit.row;
  }

  /**
   * Where an island troop should stand guard when its cities need no filling.
   *
   * Beyond the garrison floor, spare troops on a small island used to probe
   * and picket — on a 10-tile island that means pacing the same beaches while
   * the island stands empty of defenders. A guard post is defensible ground
   * (hills, forest, fortress) watching the water, near a city to fall back
   * on. Returns null for mainland troops, troops with no own city on their
   * landmass, and troops already committed elsewhere (invasion troops are
   * claimed by the invasion branch before this ever runs).
   */
  private findIslandGuardPost(unit: Unit): { col: number; row: number } | null {
    if (!this.isGarrisonEligible(unit)) return null;
    const grid = this.gameEngine.squareGrid;
    if (!grid) return null;
    const landmassId = this.gameEngine.getLandmassId?.(unit.col, unit.row) ?? -1;
    if (landmassId < 0) return null;
    let islandSize = Infinity;
    try {
      islandSize = this.gameEngine.getLandmassSize?.(unit.col, unit.row) ?? Infinity;
    } catch { islandSize = Infinity; }
    if (islandSize > SMALL_ISLAND_MAX_TILES) return null; // mainland: normal duty
    const ownCitiesHere = (this.gameEngine.cities ?? []).filter(
      (c: City) => c.civilizationId === unit.civilizationId
        && this.gameEngine.getLandmassId?.(c.col, c.row) === landmassId,
    );
    if (ownCitiesHere.length === 0) return null; // no footprint, no guard
    const atWar = this.gameEngine.isCivAtWar?.(unit.civilizationId) === true;
    let best: { col: number; row: number } | null = null;
    let bestScore = -Infinity;
    const R = 10;
    for (let dc = -R; dc <= R; dc++) {
      for (let dr = -R; dr <= R; dr++) {
        const col = unit.col + dc;
        const row = unit.row + dr;
        if (!grid.isValidSquare(col, row)) continue;
        if (this.gameEngine.getLandmassId?.(col, row) !== landmassId) continue;
        const tile = this.gameEngine.getTileAt(col, row);
        if (!tile) continue;
        const key = String(tile.type ?? tile.terrain ?? '').trim().toLowerCase();
        if (key === 'ocean' || key === 'lake') continue;
        if (this.gameEngine.getCityAt(col, row)) continue; // cities have garrisons
        const occupant = this.gameEngine.getUnitAt(col, row);
        if (occupant && occupant.id !== unit.id && occupant.civilizationId === unit.civilizationId) continue;
        if (typeof this.gameEngine.isTilePassable === 'function' && !this.gameEngine.isTilePassable(col, row)) continue;
        const terrainDefence = TERRAIN_PROPS[key]?.defense ?? 1;
        const improvement = String((tile as { improvement?: unknown }).improvement ?? '').toLowerCase();
        const fortress = improvement === 'fortress' || (tile as { fortress?: unknown }).fortress === true;
        let nearestCity = Infinity;
        for (const c of ownCitiesHere) {
          const d = grid.squareDistance(col, row, c.col, c.row);
          if (d < nearestCity) nearestCity = d;
        }
        const beachDistance = this.gameEngine.findAdjacentOcean?.(col, row) ? 0 : 4;
        const score = scoreGuardTile({
          terrainDefence,
          fortress,
          nearFriendlyCity: nearestCity <= 2,
          beachDistance,
          threatened: atWar,
        });
        if (score > bestScore) {
          bestScore = score;
          best = { col, row };
        }
      }
    }
    return best;
  }

  /** Whether a fortified unit sits on its island guard post (keep entrenched). */
  private isOnIslandGuardPost(unit: Unit): boolean {
    if (!unit.isFortified) return false;
    const hold = (unit as { _aiHoldPost?: { col: number; row: number } })._aiHoldPost;
    if (hold && hold.col === unit.col && hold.row === unit.row) return true;
    const guard = this.findIslandGuardPost(unit);
    return !!guard && guard.col === unit.col && guard.row === unit.row;
  }

  /**
   * Should a fortified garrison stay entrenched for another turn?
   *
   * "Adjacent to a friendly city" is only a POSITION, not a need. Treating it
   * as a need froze the AI's army permanently: once units garrisonsed a city
   * they were never offered to the turn queue again, so an AI-vs-AI run ended
   * with 9 units sitting fortified while its civ was at war — 1,916 hold
   * actions and no attack. A garrison now only holds when the city actually
   * needs defending; at war with a reachable enemy the unit is released.
   */
  private shouldKeepGarrisonFortified(unit: Unit, storage: PlayerTurnStorage): boolean {
    const civId = unit.civilizationId;
    if (!this.gameEngine.isCivAtWar?.(civId)) return true; // peace: entrench

    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;

    // The city this unit guards is under attack — stay, whatever else happens.
    const threatened = this.identifyThreatenedCities(civId, storage, roundNumber);
    if (threatened.some((t) => t.city.col === unit.col && t.city.row === unit.row)) return true;

    // An offensive plan explicitly wants this unit.
    if (this.getOffensivePlanTarget(unit, storage)) return false;

    // At war with an enemy we can actually march to: mobilise, even from a city.
    // SEA-only threats do not strip a garrison: an island guard released for a
    // war across water walks to the shore and stalls there (no ferry sails on
    // a garrison order), while its city stands empty. The invasion mission —
    // with its reserved troops and ferry — is how overseas wars are fought.
    if (this.hasLandConnectedEnemyTarget(civId, unit)) return false;

    return true;
  }

  /**
   * True when a hostile city or combat unit shares the unit's landmass: a war
   * the garrison can march to (and must be released for). Sea-reachable
   * enemies alone keep island garrisons entrenched — see above.
   */
  private hasLandConnectedEnemyTarget(civilizationId: number, unit: Unit): boolean {
    const enemies = new Set(
      (this.gameEngine.diplomacyManager?.getEnemies?.(civilizationId) ?? []).map(Number),
    );
    if (enemies.size === 0) return false;
    const hostile = (civId: unknown) => enemies.has(Number(civId));
    return (
      this.gameEngine.cities.some(
        (c) => hostile(c.civilizationId) && this.areLandConnected(unit.col, unit.row, c.col, c.row),
      ) ||
      this.gameEngine.units.some(
        (u) =>
          hostile(u.civilizationId) &&
          !u.isDefeated &&
          this.areLandConnected(unit.col, unit.row, u.col, u.row),
      )
    );
  }

  /** Midpoint of a civ's cities, used as "where this civ is" for reachability. */
  private civCentroid(civilizationId: number): { col: number; row: number } {
    const owned = this.gameEngine.cities.filter((c) => c.civilizationId === civilizationId);
    if (owned.length === 0) {
      const unit = this.gameEngine.units.find((u) => u.civilizationId === civilizationId);
      return { col: unit?.col ?? 0, row: unit?.row ?? 0 };
    }
    const sum = owned.reduce((acc, c) => ({ col: acc.col + c.col, row: acc.row + c.row }), { col: 0, row: 0 });
    return { col: Math.round(sum.col / owned.length), row: Math.round(sum.row / owned.length) };
  }

  /**
   * True if a reachable enemy city or combat unit exists for this civ.
   * `onlyEnemyCivId` narrows the check to one opponent (used before declaring a
   * war on a specific civ).
   *
   * Land connectivity is the usual answer, but an enemy across a strait counts
   * too once the civ can put a hull in the water: the invasion mission ferries
   * a unit over and marches on the city. Without that the two sides simply
   * never meet (a 465-round AI-vs-AI run: 17 declarations, 3 attacks).
   */
  private hasReachableEnemyTarget(civilizationId: number, unit: Unit, onlyEnemyCivId?: number): boolean {
    const enemies = new Set(
      (this.gameEngine.diplomacyManager?.getEnemies?.(civilizationId) ?? []).map(Number),
    );
    if (onlyEnemyCivId !== undefined) {
      enemies.clear();
      enemies.add(onlyEnemyCivId);
    }
    if (enemies.size === 0) return false;
    const hostile = (civId: unknown) => enemies.has(Number(civId));
    if (
      this.gameEngine.cities.some(
        (c) => hostile(c.civilizationId) && this.areLandConnected(unit.col, unit.row, c.col, c.row),
      ) ||
      this.gameEngine.units.some(
        (u) =>
          hostile(u.civilizationId) &&
          !u.isDefeated &&
          this.areLandConnected(unit.col, unit.row, u.col, u.row),
      )
    ) {
      return true;
    }
    return this.hasSeaInvasionTarget(civilizationId, onlyEnemyCivId);
  }

  /**
   * The civ-wide preconditions for any sea invasion: it can put a hull in the
   * water, owns a coastal city to sail from, and that city has a landmass.
   * Returns null when those fail. Everything here is independent of the target,
   * so callers test many targets against one context instead of recomputing it.
   */
  private buildSeaInvasionContext(civilizationId: number): SeaInvasionContext | null {
    if (!this.engineCanBuildShips(civilizationId)) return null;
    const ownCities = this.gameEngine.cities.filter((c: City) => c.civilizationId === civilizationId);
    if (ownCities.length === 0) return null;
    if (!ownCities.some((c) => this.gameEngine.findAdjacentOcean?.(c.col, c.row))) return null;
    const homeLandmass = this.gameEngine.getLandmassId?.(ownCities[0].col, ownCities[0].row) ?? -1;
    if (homeLandmass < 0) return null;
    return { homeLandmass };
  }

  /**
   * True if this particular known enemy position could be attacked from the
   * sea: it sits on another landmass and has a beach a ferry can reach. Land
   * positions are never 'sea' reachable — a walker is always better.
   */
  private isSeaInvasionTarget(
    loc: { col: number; row: number },
    context: SeaInvasionContext | null,
  ): boolean {
    if (!context) return false;
    const targetLandmass = this.gameEngine.getLandmassId?.(loc.col, loc.row) ?? -1;
    if (targetLandmass < 0 || targetLandmass === context.homeLandmass) return false;
    // A ferry can only put troops ashore where a land tile touches water.
    return this.gameEngine.findAdjacentOcean?.(loc.col, loc.row) != null;
  }

  /**
   * True if a hostile city sits on another landmass that a ferry could reach.
   * Public: `AutoProduction` asks it for the naval doctrine's
   * `seaInvasionTargets` input (it is the only place that knows which
   * landmasses actually have a beach).
   *
   * With no explicit target the question is "could we land on ANYbody we are
   * at war with" — a peaceful neighbour's island is not an invasion, and the
   * old unfiltered version answered yes to exactly that.
   */
  hasSeaInvasionTarget(civilizationId: number, onlyEnemyCivId?: number): boolean {
    return this.countSeaInvasionTargets(civilizationId, onlyEnemyCivId) > 0;
  }

  /**
   * How many enemy cities sit on landmasses a ferry could reach (beachable).
   * Count, not boolean: two beaches want two waves. Used by AutoProduction's
   * naval doctrine (`seaInvasionTargets`) to size the sealift + escort.
   */
  countSeaInvasionTargets(civilizationId: number, onlyEnemyCivId?: number): number {
    const context = this.buildSeaInvasionContext(civilizationId);
    if (!context) return 0;
    const targets = onlyEnemyCivId !== undefined
      ? new Set([onlyEnemyCivId])
      : new Set(
        (this.gameEngine.diplomacyManager?.getEnemies?.(civilizationId) ?? []).map(Number),
      );
    if (targets.size === 0) return 0;
    let n = 0;
    for (const c of this.gameEngine.cities) {
      if ((c as City).civilizationId === civilizationId) continue;
      if (!targets.has((c as City).civilizationId)) continue;
      if (this.isSeaInvasionTarget(c as { col: number; row: number }, context)) n++;
    }
    return n;
  }

  /**
   * The civ's strategic branch this turn: endgame arm, total war, island
   * spread, or steady routine. Computed once per turn, stored on turnData for
   * production/research/spending, and used immediately for mission planning.
   * Pure conditions — see AIStrategyBranches for the priority order.
   */
  private computeStrategyBranch(civilizationId: number, storage?: PlayerTurnStorage): StrategyBranch {
    const civ = this.gameEngine.civilizations?.[civilizationId];
    const dm = this.gameEngine.diplomacyManager;
    const year = this.gameEngine.currentYear ?? -4000;
    let atWar = false;
    try {
      atWar = this.gameEngine.isCivAtWar?.(civilizationId) === true
        || (dm?.getEnemies?.(civilizationId) ?? []).length > 0;
    } catch { atWar = false; }
    const techs = civ?.technologies;
    const fissionKnown = techs instanceof Set
      ? techs.has('nuclear_fission')
      : Array.isArray(techs) && techs.includes('nuclear_fission');
    const manhattanBuilt = this.isManhattanBuilt();
    const nukeStock = this.gameEngine.units.filter(
      (u: Unit) => u.civilizationId === civilizationId && u.type === 'nuclear' && !u.isDefeated,
    ).length;
    const enemies = new Set<number>();
    try {
      for (const id of dm?.getEnemies?.(civilizationId) ?? []) enemies.add(Number(id));
    } catch { /* no diplomacy on stubs */ }
    let enemyCities = 0;
    let walledTargetKnown = false;
    for (const c of this.gameEngine.cities ?? []) {
      if ((c as City).civilizationId === civilizationId || !enemies.has((c as City).civilizationId)) continue;
      enemyCities++;
      if (((c as City).buildings ?? []).includes('city_walls')) walledTargetKnown = true;
    }
    try {
      const remembered = storage?.enemyLocations;
      if (remembered) {
        for (const [owner, locs] of remembered) {
          if (owner === civilizationId || enemies.has(owner)) {
            for (const loc of locs) if (loc.type === 'city') enemyCities++;
          }
        }
      }
    } catch { /* intel optional */ }
    const plan = storage?.turnData?.offensivePlan as { target?: unknown } | undefined;
    let seaWorld = false;
    let islandsOpen = 0;
    try {
      const landmasses = this.gameEngine.getLandmassCount?.() ?? 1;
      const coastal = typeof this.gameEngine.civHasCoastalCity === 'function'
        && this.gameEngine.civHasCoastalCity(civilizationId);
      seaWorld = landmasses > 1 && coastal;
      islandsOpen = typeof this.gameEngine.getColonizableIslands === 'function'
        ? this.gameEngine.getColonizableIslands(civilizationId)?.length ?? 0
        : 0;
    } catch { seaWorld = false; }
    const ownCities = (this.gameEngine.cities ?? []).filter(
      (c: City) => c.civilizationId === civilizationId,
    ).length;
    return selectStrategyBranch({
      atWar,
      year,
      fissionKnown,
      manhattanBuilt,
      nukeStock,
      enemyCities,
      hasOffensivePlan: !!plan?.target,
      walledTargetKnown,
      seaWorld,
      islandsOpen,
      ownCities,
    });
  }

  /** Record a sunk fisher boat against the assailant's raid station. */
  private noteFishingRaidKill(attacker: Unit, victim: Unit): void {
    // `combatUnit` marks a sunken hull `isDefeated` immediately but leaves it
    // in `engine.units` until the death animation removes it. Testing array
    // membership here silently dropped every kill in a real game.
    if (victim?.type !== 'fisher_boat' || victim.isDefeated !== true) return;
    try {
      const memory = this.navalMemoryFor(attacker.civilizationId);
      const station = memory.fishingRaidStationForShip(attacker.id);
      if (!station) return;
      memory.noteFishingRaid(station.id);
      this.gameEngine.log?.('ai', `Fishing raid — ${attacker.type} sank a fisher boat at (${victim.col},${victim.row})`, {
        civilizationId: attacker.civilizationId,
        action: 'fishing_raid_kill',
        unitId: attacker.id,
        unitType: attacker.type,
        targetId: victim.id,
        col: victim.col,
        row: victim.row,
      });
    } catch { /* kill bookkeeping is advisory */ }
  }

  /**
   * Anti-fishing raid stations: turn a spotted fishing FLEET into a standing
   * mission.
   *
   * The density scan itself lives in `NavalDoctrine` (pure, unit-testable);
   * this is its engine-facing half. It reads only hostile hulls we can see,
   * asks the scan for 10x10 bays with >1 fisher boat and no major escort, and
   * opens one persistent station per bay in the civ's naval memory. A suitable
   * frigate-class hull already afloat is assigned to it; if none exists the
   * doctrine's build trigger orders one (see `AutoProduction.pickNavalHull`).
   *
   * Cheap and idempotent: repeating a sighting refreshes the station instead
   * of opening another, and assigning a hull to a new station releases it
   * from the old one. Never blocks the turn.
   */
  private updateFishingRaidStations(civId: number, storage?: PlayerTurnStorage): void {
    try {
      const boats: FishingBoatSighting[] = [];
      const warships: NavalEscortSighting[] = [];
      for (const u of this.gameEngine.units) {
        if (u.isDefeated || u.civilizationId === civId) continue;
        if (!this.isHostileTo(civId, u.civilizationId)) continue;
        if (u.type === 'fisher_boat') {
          boats.push({ col: u.col, row: u.row, civId: u.civilizationId, id: u.id });
        } else if (this.isNavalUnitType(u.type) && (u.attack ?? UNIT_PROPS[u.type]?.attack ?? 0) > 0) {
          warships.push({
            col: u.col,
            row: u.row,
            civId: u.civilizationId,
            type: u.type,
            attack: u.attack ?? UNIT_PROPS[u.type]?.attack ?? 0,
          });
        }
      }
      const clusters = scanFishingRaidClusters(boats, warships);
      if (clusters.length === 0) return;
      const cluster = clusters[0];
      const round = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
      const memory = this.navalMemoryFor(civId);
      const station = memory.openFishingRaidStation(cluster, round);

      // A hull already watching this bay keeps it — the point of a station is
      // that the SAME ship comes back when the boats spawn again.
      if (station.shipId) {
        const current = this.gameEngine.units.find(
          (u: Unit) => u.id === station.shipId && u.civilizationId === civId && !u.isDefeated,
        );
        if (current && isFishingRaiderHull(current.type)) return;
        memory.releaseFishingRaider(station.shipId);
      }
      const claimed = new Set(
        memory.activeFishingRaidStations(round).map((s) => s.shipId).filter((id): id is string => !!id),
      );
      const invasion = this.getInvasionMission(storage);
      const nuke = this.getNukeMission(storage);
      const colony = this.getColonyMissions(storage);
      const escorts = new Set<string>();
      try {
        const fleets = (storage?.turnData as Record<string, unknown> | undefined)?.navalFleets as
          | Array<{ shipIds: string[]; mission: string }> | undefined;
        for (const fleet of fleets ?? []) {
          if (fleet.mission === 'escort') for (const id of fleet.shipIds) escorts.add(id);
        }
      } catch { /* fleet grouping is advisory */ }
      const raider = this.gameEngine.units.find((u: Unit) =>
        u.civilizationId === civId && !u.isDefeated && !u.embarkedOn
        && isFishingRaiderHull(u.type)
        && (u.attack ?? UNIT_PROPS[u.type]?.attack ?? 0) > 0
        && !claimed.has(u.id) && !escorts.has(u.id)
        && u.id !== invasion?.ferryId && u.id !== nuke?.subId
        && !colony.some((m) => m.ferryId === u.id),
      );
      if (!raider) return;
      if (!memory.assignFishingRaider(station.id, raider.id, round)) return;
      this.gameEngine.log?.('ai', `Fishing raid — ${raider.type} assigned to a bay with ${cluster.fisherBoats} enemy fisher boats`, {
        civilizationId: civId,
        action: 'fishing_raid_station',
        unitId: raider.id,
        unitType: raider.type,
        enemyCivId: cluster.enemyCivId,
        fisherBoats: cluster.fisherBoats,
        col: station.col,
        row: station.row,
      });
    } catch { /* raid stations are advisory, never a reason to lose a turn */ }
  }

  /**
   * Naval-governor activation: ensure the sea war has a fleet even when no
   * mission, no group and no doctrine choice was preset.
   *
   * Called once per civ per turn after the colony/invasion planners. It reads
   * the sea situation, asks `AICoordinator.ensureNavalActivation` what is
   * missing, forms fleet groups for the hulls that exist, and logs the demand
   * so AutoProduction's bootstrap (which reads the same sea facts) builds the
   * hulls. Pure coordination — no hulls are teleported, only planned.
   */
  private ensureNavalGovernorActive(civ: Civilization, storage?: PlayerTurnStorage): void {
    if (!storage) return;
    try {
      const civId = civ.id;
      // Fishing raids first: a dense enemy fishing fleet claims a frigate before
      // the generic activation logic forms escort groups with it.
      this.updateFishingRaidStations(civId, storage);
      const isTransport = (u: Unit): boolean => isSealiftHull(u.type, UNIT_PROPS[u.type]);
      const isWarship = (u: Unit): boolean =>
        isWarshipHull(UNIT_PROPS[u.type], u.type) && (u.attack ?? UNIT_PROPS[u.type]?.attack ?? 0) > 0.5 && UNIT_PROPS[u.type]?.naval === true;
      const ownNaval = this.gameEngine.units.filter(
        (u: Unit) => u.civilizationId === civId && !u.isDefeated && UNIT_PROPS[u.type]?.naval === true,
      );
      const ownTransports = ownNaval.filter(isTransport);
      const ownWarships = ownNaval.filter(isWarship);
      const ownCities = this.gameEngine.cities.filter((c: City) => c.civilizationId === civId);
      const coastalCityIds = new Set<string>();
      for (const c of ownCities) {
        try {
          if (this.gameEngine.tileHasNavalAccess?.(c.col, c.row)) coastalCityIds.add(c.id);
          else if (this.gameEngine.findAdjacentOcean?.(c.col, c.row)) coastalCityIds.add(c.id);
        } catch { /* stub */ }
      }
      let landmassCount = 1;
      try {
        landmassCount = this.gameEngine.getLandmassCount?.() ?? 1;
      } catch { landmassCount = 1; }
      let needsNavy = false;
      try {
        needsNavy = typeof this.gameEngine.civNeedsNavy === 'function' && this.gameEngine.civNeedsNavy(civId);
      } catch { needsNavy = landmassCount > 1 && coastalCityIds.size > 0; }
      const canBuildShips = this.engineCanBuildShips(civId);
      const colonyMissions = this.getColonyMissions(storage);
      const invasionMission = this.getInvasionMission(storage);
      let islands = 0;
      try {
        islands = typeof this.gameEngine.getColonizableIslands === 'function'
          ? this.gameEngine.getColonizableIslands(civId)?.length ?? 0
          : 0;
      } catch { islands = 0; }
      const seaTargets = this.countSeaInvasionTargets(civId);
      // Unexplored water share (sampled; drives scout activation).
      let unexploredWaterShare = 0;
      try {
        const explored = this.gameEngine.getPlayerStorage?.(civId)?.explored as boolean[] | Uint8Array | undefined;
        const map = (this.gameEngine as unknown as { map?: { tiles: Array<{ type?: string }> } }).map;
        if (explored && map && map.tiles.length === explored.length) {
          let water = 0;
          let dark = 0;
          for (let i = 0; i < map.tiles.length; i++) {
            const t = String(map.tiles[i]?.type ?? '').toLowerCase();
            if (t === 'ocean' || t === 'river') {
              water++;
              if (!explored[i]) dark++;
            }
          }
          if (water > 0) unexploredWaterShare = dark / water;
        }
      } catch { unexploredWaterShare = 0; }
      const enemies = this.gameEngine.diplomacyManager?.getEnemies?.(civId) ?? [];
      const troopsAvailable = this.gameEngine.units.some(
        (u: Unit) => u.civilizationId === civId && !u.isDefeated && !u.embarkedOn
          && (u.attack ?? 0) > 0.5 && !UNIT_PROPS[u.type]?.naval,
      );
      const activation = AICoordinator.ensureNavalActivation({
        needsNavy,
        landmassCount,
        ownCoastalCities: coastalCityIds.size,
        ownTransports: ownTransports.length,
        ownWarships: ownWarships.length,
        canBuildShips,
        hasColonyMission: colonyMissions.length > 0,
        hasInvasionMission: !!invasionMission,
        colonisableIslands: islands,
        seaInvasionTargets: seaTargets,
        unexploredWaterShare,
        atWar: enemies.length > 0,
        troopsAvailable,
      });
      // Form fleet groups for the hulls that exist (escort pairs + hunters).
      // Stored on turnData so warship targeting can read it next turn; the
      // per-turn chooseWarshipTarget already hunts, this only ADDS cohesion.
      try {
        const distFn = (c1: number, r1: number, c2: number, r2: number) =>
          this.gameEngine.squareGrid?.squareDistance(c1, r1, c2, r2) ?? Infinity;
        const enemyFleets: Array<{ col: number; row: number; strength: number }> = [];
        for (const u of this.gameEngine.units) {
          if (u.isDefeated || u.civilizationId === civId) continue;
          if (!UNIT_PROPS[u.type]?.naval) continue;
          if (!this.isHostileTo(civId, u.civilizationId)) continue;
          enemyFleets.push({ col: u.col, row: u.row, strength: (u.attack ?? 1) + (u.defense ?? 0) * 0.5 });
        }
        const enemyCoastal: Array<{ col: number; row: number }> = [];
        for (const c of this.gameEngine.cities) {
          if ((c as City).civilizationId === civId) continue;
          if (!this.isHostileTo(civId, (c as City).civilizationId)) continue;
          try {
            if (this.gameEngine.tileHasNavalAccess?.((c as City).col, (c as City).row)) {
              enemyCoastal.push({ col: (c as City).col, row: (c as City).row });
            }
          } catch { /* stub */ }
        }
        // Hulls on a fishing raid are not escort material: screening a ferry
        // would pull them off the bay the station was opened to watch, and the
        // escort branch of `chooseWarshipTarget` outranks ordinary hunting.
        const raidRound = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
        const raiders = new Set(
          this.navalMemoryFor(civId).activeFishingRaidStations(raidRound)
            .map((s) => s.shipId).filter((id): id is string => !!id),
        );
        const escortPairs = AICoordinator.assignNavalEscorts({
          transportIds: ownTransports.map((u) => u.id),
          warshipIds: ownWarships.filter((u) => !raiders.has(u.id)).map((u) => u.id),
        });
        const existing = (storage.turnData as Record<string, unknown>).navalFleets as
          | import('./AICoordinator').NavalFleetGroup[] | undefined;
        const fleets = AICoordinator.formNavalGroups({
          transports: ownTransports.map((u) => ({ id: u.id, col: u.col, row: u.row })),
          warships: ownWarships.map((u) => ({ id: u.id, col: u.col, row: u.row, attack: u.attack })),
          enemyFleets: enemyFleets.slice(0, 4),
          enemyCoastalCities: enemyCoastal.slice(0, 4),
          escortPairs,
          existingGroups: existing ?? [],
          distanceFn: distFn,
        });
        (storage.turnData as Record<string, unknown>).navalFleets = fleets;
      } catch { /* fleet grouping is advisory */ }
      if (activation.activate) {
        this.gameEngine.log?.('ai', `Naval activation — ${civ.name}: ${activation.reason}`, {
          civilizationId: civId,
          action: 'naval_activation',
          needsTransport: activation.needsTransport,
          needsEscort: activation.needsEscort,
          needsScout: activation.needsScout,
          transports: ownTransports.length,
          warships: ownWarships.length,
          islands,
          seaTargets,
        });
        debugLog(`[AI] Naval activation for ${civ.name}: ${activation.reason}`);
      }
    } catch { /* activation never blocks the turn */ }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Final war: "when no enemy is left on the map anymore"
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Declare active war on the next civilisation once every war this civ was
   * fighting is over, and set the war record that keeps the rest of the turn
   * (offensive plan, invasion mission, naval production) pointed at it.
   *
   * The trigger is deliberately narrow — see `shouldDeclareFinalWar`:
   *  - nobody is at war with us right now, i.e. all previous enemies are gone;
   *  - this civ HAS fought before, so a game that starts at peace does not
   *    become a world war the first time two scouts meet;
   *  - there is a living, met, non-allied civ we can reach on foot or by sea.
   *
   * Reachability is what splits the TODO in two: a land target is marched on by
   * the normal army pipeline, an overseas target makes the civ build a navy
   * (transport + warships) and sail an invasion mission at it.
   */
  private maybeDeclareFinalWar(
    civ: Civilization,
    storage: PlayerTurnStorage | undefined,
    roundNumber: number,
  ): void {
    const dm = this.gameEngine.diplomacyManager;
    if (!dm || !storage) return;
    storage.turnData = storage.turnData || {};

    if ((dm.getEnemies?.(civ.id) ?? []).length > 0) {
      // Enemies are still on the map — but remember that this civ fights, so
      // the trigger can fire once they are gone "anymore".
      storage.turnData.everAtWar = true;
      return;
    }

    // Any previous war record is stale now (peace, or the target was
    // annihilated). Drop it so production and the aggression override stop
    // reporting a war that no longer exists.
    if (storage.turnData.finalWar) delete storage.turnData.finalWar;
    if (!this.hasFoughtBefore(dm, civ.id, storage)) return;

    const ownCities = this.gameEngine.cities.filter((c: City) => c.civilizationId === civ.id);
    if (ownCities.length === 0) return;
    const ownLandmasses = new Set(
      ownCities.map((c) => this.gameEngine.getLandmassId?.(c.col, c.row) ?? -1),
    );

    // Beaches are scanned at most once per declaration attempt, and only if
    // some candidate is not walkable — an all-land map never pays for it.
    let beachLandmasses: Set<number> | null = null;
    const candidates: FinalWarCandidate[] = [];

    // Check if this is an AI vs AI scenario and only barbarians + this AI are left
    const isAuto = isAutoScenario(this.gameEngine.gameSettings?.mapType);
    const otherAliveCivs = (this.gameEngine.civilizations ?? []).filter(
      (other) => other.id !== civ.id && other.id !== BARBARIAN_CIV_ID && other.isAlive !== false && this.isCivStillInGame(other.id),
    );
    const onlyBarbariansLeft = isAuto && otherAliveCivs.length === 0;

    for (const other of this.gameEngine.civilizations ?? []) {
      if (other.id === civ.id) continue;
      
      // Skip barbarians unless it's an AI vs AI game and only barbarians are left
      if (other.id === BARBARIAN_CIV_ID) {
        if (!onlyBarbariansLeft) continue;
        // Check if barbarians are still in the game (have units or cities)
        if (!this.isCivStillInGame(BARBARIAN_CIV_ID)) continue;
      }
      
      if (other.isAlive === false) continue;
      if (!dm.hasContacted?.(civ.id, other.id)) continue;
      if ((dm.getAllies?.(civ.id) ?? []).includes(other.id)) continue;
      if (!this.isCivStillInGame(other.id)) continue;
      // Same 8-round cooldown the diplomacy policy applies to its own
      // declarations — otherwise this hook re-declares the war the AI just
      // agreed to end, on the very next turn.
      if (this.peaceTooYoungToBreak(dm, civ.id, other.id, roundNumber)) continue;
      const reachableBy = this.classifyFinalWarReach(civ.id, other.id, ownLandmasses, () => {
        beachLandmasses ??= this.computeBeachLandmasses();
        return beachLandmasses;
      });
      if (!reachableBy) continue;
      candidates.push({
        civId: other.id,
        strength: dm.estimateTeamStrength?.(other.id)
          ?? dm.estimateMilitaryStrength?.(other.id) ?? 0,
        reachableBy,
      });
    }

    if (!shouldDeclareFinalWar({
      enemyCount: 0,
      candidateCount: candidates.length,
      everFought: this.hasFoughtBefore(dm, civ.id, storage),
    })) return;

    const decision = chooseFinalWarTarget(candidates);
    if (!decision) return;

    const targetName =
      this.gameEngine.civilizations?.[decision.targetCivId]?.name ?? String(decision.targetCivId);

    dm.declareWar(civ.id, decision.targetCivId);
    storage.turnData.finalWar = {
      targetCivId: decision.targetCivId,
      reachableBy: decision.reachableBy,
      declaredRound: roundNumber,
    } satisfies FinalWarRecord;
    storage.turnData.everAtWar = true;
    this.seedFinalWarIntel(storage, decision.targetCivId, roundNumber);

    debugLog(
      `[AI] ${civ.name} has no enemy left — turns on ${targetName} (${decision.reachableBy}-reachable)`,
    );
    this.gameEngine.log?.(
      'ai',
      `War declaration — ${civ.name} turns on ${targetName} (${decision.reachableBy})`,
      {
        civilizationId: civ.id,
        action: 'final_war',
        target: decision.targetCivId,
        reachableBy: decision.reachableBy,
        candidateCount: candidates.length,
      },
    );
  }

  /** True while the war started by the final-war trigger is still running. */
  private hasActiveFinalWar(storage: PlayerTurnStorage | undefined): boolean {
    const record = storage?.turnData?.finalWar as FinalWarRecord | undefined;
    if (!record) return false;
    return this.gameEngine.diplomacyManager?.isAtWar?.(
      storage?.civilizationId ?? -1,
      record.targetCivId,
    ) ?? false;
  }

  /**
   * Whether a signed peace with `otherId` is still too fresh to throw away.
   *
   * The diplomacy policy already applies an 8-round cooldown
   * (`mayDeclareWar` → "peace is too young to abandon"). The two MILITARY-side
   * declaration paths — the aggression rush and the final war — had none, so
   * an AI that had just agreed to end a war re-declared it on its very next
   * turn. A 56-round test game logged seven war/peace flips between two civs
   * that never took a city off each other.
   */
  private peaceTooYoungToBreak(
    dm: {
      getRelationsForCiv?: (
        civId: number,
      ) => Array<{ otherCivId: number; peaceSignedAt?: number }>;
    },
    civId: number,
    otherId: number,
    roundNumber: number,
    cooldown = 8,
  ): boolean {
    const rel = dm.getRelationsForCiv?.(civId)?.find((r) => r.otherCivId === otherId);
    if (!rel || rel.peaceSignedAt === undefined) return false;
    return roundNumber - rel.peaceSignedAt < cooldown;
  }

  /**
   * Has this civ ever been at war? Two independent sources, because either one
   * alone can miss a war:
   *  - `everAtWar` is observed on every AI turn, so it catches a war that ended
   *    by the enemy being annihilated (no peace treaty was ever signed);
   *  - `peaceSignedAt` on any relation is persisted with the save game and
   *    catches a war that was declared and settled between two of this civ's
   *    turns.
   */
  private hasFoughtBefore(
    dm: { getRelationsForCiv?: (civId: number) => Array<{ peaceSignedAt?: number }> },
    civId: number,
    storage: PlayerTurnStorage,
  ): boolean {
    if (storage.turnData?.everAtWar === true) return true;
    return (dm.getRelationsForCiv?.(civId) ?? []).some(
      (rel) => typeof rel.peaceSignedAt === 'number',
    );
  }

  /** Whether two civilizations are locked teammates (fixed alliances). */
  private isTeammate(civA: number, civB: number): boolean {
    return this.gameEngine.teamManager?.isTeammate(civA, civB) ?? false;
  }

  /** Whether a civ still owns anything on the map. */
  private isCivStillInGame(civId: number): boolean {
    return this.gameEngine.cities.some((c: City) => c.civilizationId === civId)
      || this.gameEngine.units.some((u: Unit) => u.civilizationId === civId && !u.isDefeated);
  }

  /**
   * How a final war on `targetCivId` would be prosecuted, or null when it
   * could not be prosecuted at all (and therefore must not be declared).
   *
   * Land wins outright. Otherwise the target must sit on a landmass we can
   * land on — a different landmass from every city of ours that has a beach.
   * That is looser than `isSeaInvasionTarget`, which insists the city itself
   * touch the ocean: `planInvasionMission` puts the force down anywhere on the
   * enemy's continent and marches it inland from there.
   */
  private classifyFinalWarReach(
    ownCivId: number,
    targetCivId: number,
    ownLandmasses: Set<number>,
    beaches: () => Set<number>,
  ): FinalWarReach | null {
    const targets: Array<{ col: number; row: number }> = [
      ...this.gameEngine.cities.filter((c: City) => c.civilizationId === targetCivId),
      ...this.gameEngine.units.filter((u: Unit) => u.civilizationId === targetCivId && !u.isDefeated),
    ];
    if (targets.length === 0) return null;
    if (targets.some((t) => this.engineTileReachableByLand(ownCivId, t.col, t.row))) return 'land';

    // Sea: we can put a hull in the water at all…
    if (!this.buildSeaInvasionContext(ownCivId)) return null;
    // …and the target lives on a landmass with a beach we do not already own.
    const beachy = beaches();
    const landing = this.gameEngine.cities.some((c: City) => {
      if (c.civilizationId !== targetCivId) return false;
      const landmassId = this.gameEngine.getLandmassId?.(c.col, c.row) ?? -1;
      return landmassId >= 0 && !ownLandmasses.has(landmassId) && beachy.has(landmassId);
    });
    return landing ? 'sea' : null;
  }

  /**
   * Landmass ids that contain at least one tile a ferry can actually beach on
   * (land touching ocean within one step — the same rule `findInvasionBeach`
   * enforces, so a "reachable" landmass is one the invasion mission can use).
   */
  private computeBeachLandmasses(): Set<number> {
    const map = this.gameEngine.map;
    const grid = this.gameEngine.squareGrid;
    const out = new Set<number>();
    if (!map || !grid) return out;
    for (let row = 0; row < (map.height ?? 0); row++) {
      for (let col = 0; col < (map.width ?? 0); col++) {
        const landmassId = this.gameEngine.getLandmassId?.(col, row) ?? -1;
        if (landmassId < 0 || out.has(landmassId)) continue;
        const water = this.gameEngine.findAdjacentOcean?.(col, row);
        if (!water) continue;
        if (grid.chebyshevDistance(water.col, water.row, col, row) > 1) continue;
        out.add(landmassId);
      }
    }
    return out;
  }

  /**
   * A declared war of conquest needs something to march on. The AI only knows
   * where an opponent lives from accidental sightings, which `collectKnownTargets`
   * and `planBulkAttack` throw away after 40 rounds — a war declared because
   * everything else had been destroyed would start with an empty target list,
   * no offensive plan and no army group, i.e. the declaration would be pure
   * upkeep with no attacks. Cities do not move, so recording them is
   * remembered fact rather than clairvoyance.
   */
  private seedFinalWarIntel(
    storage: PlayerTurnStorage,
    targetCivId: number,
    roundNumber: number,
  ): void {
    const list = storage.enemyLocations.get(targetCivId) ?? [];
    for (const city of this.gameEngine.cities) {
      if (city.civilizationId !== targetCivId) continue;
      const existing = list.find(
        (loc) => loc.type === 'city' && loc.col === city.col && loc.row === city.row,
      );
      if (existing) {
        existing.lastSeenRound = roundNumber;
        continue;
      }
      list.push({
        col: city.col,
        row: city.row,
        type: 'city',
        id: city.id,
        discoveredRound: roundNumber,
        lastSeenRound: roundNumber,
      });
    }
    if (list.length > 30) {
      list.sort((a, b) => b.lastSeenRound - a.lastSeenRound);
      list.length = 30;
    }
    storage.enemyLocations.set(targetCivId, list);
  }

  private selectStrategicTarget(unit: Unit): { col: number; row: number } | null {
    if (!this.gameEngine.squareGrid) {
      return null;
    }

    const storage = this.gameEngine.getPlayerStorage(unit.civilizationId);
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;

    // Keep one combat unit assigned to each city unless that city is under
    // immediate threat. Reserve units do not join offensive plans or patrol
    // away from the city network.
    const reserveTarget = this.getCityDefenseReserveTarget(unit, storage, roundNumber);
    if (reserveTarget) {
      return reserveTarget;
    }

    // The explicit offensive plan (a deliberate siege decision, already gated
    // on army strength and NOT when a city is critically threatened) takes
    // priority over generic defensive shuffling. Previously defense ran first,
    // so minor border pressure permanently pulled units away from the attack
    // and the AI sat in an AI-vs-AI stalemate, never besieging enemy cities.
    const offensivePlanTarget = this.getOffensivePlanTarget(unit, storage);
    if (offensivePlanTarget) {
      return offensivePlanTarget;
    }

    const defensiveTarget = this.findDefensiveAssignment(unit, storage, roundNumber);
    if (defensiveTarget) {
      return defensiveTarget;
    }

    // Blockade: starving a city beats marching at a remembered sighting, and
    // costs one unit instead of an assault the AI may not survive.
    const blockadeTarget = this.findBlockadeAssignment(unit);
    if (blockadeTarget) {
      return blockadeTarget;
    }

    const offensiveTarget = this.findOffensiveAssignment(unit, storage, roundNumber);
    if (offensiveTarget) {
      return offensiveTarget;
    }

    return null;
  }

  private updateOffensivePlan(civilizationId: number, storage: PlayerTurnStorage, roundNumber: number): void {
    if (!storage) {
      return;
    }

    storage.turnData = storage.turnData || {};

    const threatenedCities = this.identifyThreatenedCities(civilizationId, storage, roundNumber);
    // A genuinely besieged city (garrison clearly overwhelmed) takes priority
    // over any offense — the civ must hold before it can push. Minor border
    // pressure alone must NOT permanently cancel the offensive plan (that left
    // AI-vs-AI stuck in a defensive stalemate where neither side attacked).
    const criticalThreats = threatenedCities.filter((t) => (t.assessment?.netThreat ?? 0) >= 2.5);
    if (criticalThreats.length > 0) {
      if (storage.turnData.offensivePlan) {
        debugLog(`[AI] Bulk attack withdrawn — civ ${civilizationId} has ${criticalThreats.length} critical threat(s)`);
      }
      storage.turnData.offensivePlan = null;
      return;
    }

    // Keep a committed, still-valid plan instead of re-planning (and wiping
    // the unit assignments) every single turn. The old churn cleared the
    // assault mid-march, so the bulk attack never reached the target.
    const existingPlan = storage.turnData.offensivePlan as AIState['offensivePlan'] | undefined;
    if (
      existingPlan?.target &&
      this.isOffensivePlanTargetValid(existingPlan) &&
      roundNumber - (existingPlan.roundPrepared ?? roundNumber) < OFFENSIVE_PLAN_MAX_AGE_ROUNDS
    ) {
      // Team focus (fixed alliances): a valid personal plan is normally kept,
      // but NOT when the team's joint primary points somewhere else AND this
      // member can actually get there — falling through re-plans this turn
      // and the focus bonus then picks it. An unreachable focus never causes
      // churn: the member keeps sieging its local target instead.
      const teamFocus = this.gameEngine.teamCoordinator?.teamFocusFor(civilizationId) ?? null;
      const sameAsFocus = teamFocus != null
        && existingPlan.target.col === teamFocus.col
        && existingPlan.target.row === teamFocus.row;
      const focusReachable = teamFocus != null && (
        this.engineTileReachableByLand(civilizationId, teamFocus.col, teamFocus.row)
        || this.isSeaInvasionTarget(teamFocus, this.buildSeaInvasionContext(civilizationId))
      );
      if (!teamFocus || sameAsFocus || !focusReachable) return;
    }

    // Situational aggression: how much this civ should push right now. Without
    // an aggression read the AI only ever defended, so it never started wars.
    const aggression = this.getAggressionState(civilizationId, storage, roundNumber);
    // A final war is a war of conquest the civ chose the moment it had nothing
    // left to fight: it is on the attack by definition, whatever a cautious
    // personality says about the last war. Without this a turtle runs out of
    // enemies, declares the war, and then never plans an assault on it.
    const aggressive = aggression.posture === 'aggressive' || this.hasActiveFinalWar(storage);

    const combatUnits = this.gameEngine.units.filter(
      (unit: Unit) => unit.civilizationId === civilizationId && this.isCombatUnit(unit),
    );
    const reserveIds = this.getCityDefenseReserveIds(civilizationId, combatUnits);
    const offensiveUnits = combatUnits.filter((unit: Unit) => !reserveIds.has(unit.id));
    const availableStrength = this.calculateAvailableArmyStrength(civilizationId);

    // Bulk attack: a coordinated assault on a single city (or, failing that,
    // an enemy unit). Gated on the aggression posture AND on target strength —
    // the AI must not trigger an assault it cannot win, and it withdraws an
    // existing one when the target grows too strong.
    const knownTargets = this.collectKnownTargets(civilizationId, storage, roundNumber);
    // Team coordination (fixed alliances): the team's primary target is
    // shared knowledge. A member that never personally saw the city still
    // gets it as a bulk-attack candidate, reachability checked like any
    // other sighting (land first, ferry second).
    const teamFocus = this.gameEngine.teamCoordinator?.teamFocusFor(civilizationId) ?? null;
    if (teamFocus && !knownTargets.some((t) => t.col === teamFocus.col && t.row === teamFocus.row)) {
      const reachableByLand = this.engineTileReachableByLand(civilizationId, teamFocus.col, teamFocus.row);
      let focusReach: 'land' | 'sea' | null = reachableByLand ? 'land' : null;
      if (!focusReach) {
        const seaContext = this.buildSeaInvasionContext(civilizationId);
        if (this.isSeaInvasionTarget(teamFocus, seaContext)) focusReach = 'sea';
      }
      if (focusReach) {
        knownTargets.push({
          col: teamFocus.col,
          row: teamFocus.row,
          type: 'city',
          id: `team-focus-${teamFocus.civId}-${teamFocus.col}-${teamFocus.row}`,
          civId: teamFocus.civId,
          reachableBy: focusReach,
          lastSeenRound: roundNumber,
          discoveredRound: roundNumber,
        });
      }
    }
    // Retaliation: within the window, prefer the civ that took our city.
    const lostRound = storage.turnData.lastCityLostRound as number | undefined;
    const lostTo = storage.turnData.lastCityLostTo as number | undefined;
    const preferredCivId = typeof lostRound === 'number'
      && typeof lostTo === 'number'
      && roundNumber - lostRound <= RETALIATION_WINDOW_ROUNDS
      ? lostTo
      : undefined;
    const bulkPlan = planBulkAttack(
      this.gameEngine,
      civilizationId,
      knownTargets,
      availableStrength,
      offensiveUnits.length,
      roundNumber,
      aggressive,
      preferredCivId,
      teamFocus ?? undefined,
    );

    if (!bulkPlan) {
      if (storage.turnData.offensivePlan) {
        debugLog(`[AI] Bulk attack withdrawn — civ ${civilizationId} (${aggression.posture}, score ${aggression.score})`);
        this.gameEngine.log?.('ai', `Bulk attack withdrawn — civ ${civilizationId}`, {
          civilizationId, action: 'withdraw', score: aggression.score, posture: aggression.posture,
        });
      }
      storage.turnData.offensivePlan = null;
      return;
    }

    const personality = this.gameEngine.civilizations?.[civilizationId]?.personality;
    const personalityAggression = personality?.aggression ?? 5;
    // Aggressive civilizations commit earlier, cautious ones keep forming up.
    const requiredStrength = this.estimateRequiredStrength(bulkPlan.targetType) *
      (personalityAggression >= 8 ? 0.8 : personalityAggression <= 3 ? 1.15 : 1);

    if (availableStrength < requiredStrength) {
      storage.turnData.offensivePlan = null;
      return;
    }

    storage.turnData.offensivePlan = {
      target: { col: bulkPlan.target.col, row: bulkPlan.target.row },
      targetType: bulkPlan.targetType,
      score: bulkPlan.targetDefense,
      requiredUnits: bulkPlan.requiredUnits,
      assignedUnitIds: [] as string[],
      roundPrepared: roundNumber,
      targetDefense: bulkPlan.targetDefense,
      targetCivId: bulkPlan.targetCivId,
      reachableBy: bulkPlan.reachableBy ?? 'land',
    };

    this.gameEngine.log?.('ai', `Bulk attack — ${this.gameEngine.civilizations?.[civilizationId]?.name ?? civilizationId} assaults (${bulkPlan.target.col},${bulkPlan.target.row})`, {
      civilizationId, action: 'bulk_attack', targetCol: bulkPlan.target.col, targetRow: bulkPlan.target.row,
      targetType: bulkPlan.targetType, targetDefense: bulkPlan.targetDefense, requiredUnits: bulkPlan.requiredUnits,
      score: aggression.score, reasons: aggression.reasons,
    });
  }

  /** Refresh (and cache) the civ's situational aggression posture. */
  private getAggressionState(civilizationId: number, storage: PlayerTurnStorage, roundNumber: number): AggressionState {
    const aiState: AIState = (storage?.turnData?.aiState as AIState) ?? createDefaultAIState();
    const cached = aiState.aggression;
    // Re-evaluate a few times per turn so captures/threats flip the posture
    // reasonably quickly without per-unit overhead.
    if (cached && roundNumber - (cached.lastEvaluation ?? 0) < 3) {
      return cached;
    }
    const gameState = this.buildGameState(civilizationId);
    const assessment = this.evaluateAggression(civilizationId, gameState);
    const state: AggressionState = {
      score: assessment.score,
      posture: assessment.aggressive ? 'aggressive' : 'defensive',
      reasons: assessment.reasons,
      lastEvaluation: roundNumber,
    };
    if (storage?.turnData) {
      aiState.aggression = state;
      storage.turnData.aiState = aiState;
    }
    return state;
  }

  /** Situational aggression score from the current game snapshot. */
  private evaluateAggression(civilizationId: number, gameState: { ownMilitaryStrength: number; averageEnemyStrength: number; criticalThreatsCount: number; threatenedCitiesCount: number; numOwnCities: number; isAtWar: boolean; currentYear: number }): AggressionAssessment {
    const personality = this.gameEngine.civilizations?.[civilizationId]?.personality;
    const storage = this.gameEngine.getPlayerStorage?.(civilizationId);
    // Retaliation window: a city lost recently makes the civ fight back.
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const lostRound = storage?.turnData?.lastCityLostRound as number | undefined;
    const recentlyLostCity = typeof lostRound === 'number' && roundNumber - lostRound <= RETALIATION_WINDOW_ROUNDS;

    let knownEnemyCities = 0;
    if (storage?.enemyLocations) {
      for (const enemies of storage.enemyLocations.values()) {
        for (const e of enemies) {
          if (e.type === 'city') knownEnemyCities++;
        }
      }
    }

    return computeAggression({
      personalityAggression: personality?.aggression ?? 5,
      ownArmyStrength: gameState.ownMilitaryStrength,
      enemyArmyStrength: gameState.averageEnemyStrength,
      criticalThreats: gameState.criticalThreatsCount,
      threatenedCities: gameState.threatenedCitiesCount,
      knownEnemyCities,
      numOwnCities: gameState.numOwnCities,
      numEnemyCities: knownEnemyCities,
      isAtWar: gameState.isAtWar,
      currentYear: gameState.currentYear,
      recentlyLostCity,
    }, this.gameEngine.rng);
  }

  /** Flatten stored enemy intelligence into the known-target list for bulk planning. */
  private collectKnownTargets(civilizationId: number, storage: PlayerTurnStorage, roundNumber: number): KnownTarget[] {
    const targets: KnownTarget[] = [];
    if (!storage?.enemyLocations) return targets;
    // Land targets feed the land army plan. Sea targets are kept, but marked:
    // an enemy city across the water is a perfectly good reason to go to WAR
    // (the invasion mission ferries troops over), and dropping it here is why
    // an archipelago game never saw a single declaration — the plan had no
    // target, so there was no `targetCivId` to declare against.
    //
    // The sea-invasion preconditions are target-independent, so they are built
    // once on the first unreachable location and reused for the whole list.
    let seaContext: SeaInvasionContext | null | undefined;
    for (const [enemyCivId, enemyList] of storage.enemyLocations) {
      for (const loc of enemyList) {
        const age = roundNumber - (loc.lastSeenRound ?? loc.discoveredRound ?? roundNumber);
        // Same 40-round window as planBulkAttack: intel that is not ancient
        // still feeds the war plan even if the two fronts are apart.
        if (age > 40) continue;
        const reachableByLand = this.engineTileReachableByLand(civilizationId, loc.col, loc.row);
        let reachableBySea = false;
        if (!reachableByLand) {
          seaContext ??= this.buildSeaInvasionContext(civilizationId);
          reachableBySea = this.isSeaInvasionTarget(loc, seaContext);
        }
        if (!reachableByLand && !reachableBySea) continue;
        targets.push({
          col: loc.col,
          row: loc.row,
          type: loc.type,
          id: loc.id,
          lastSeenRound: loc.lastSeenRound,
          discoveredRound: loc.discoveredRound,
          civId: enemyCivId,
          reachableBy: reachableByLand ? 'land' : 'sea',
        });
      }
    }
    return targets;
  }

  /**
   * Whether a committed offensive plan's target still exists and belongs to
   * the enemy it was planned against (a captured city / killed unit makes the
   * plan stale).
   */
  private isOffensivePlanTargetValid(plan: NonNullable<AIState['offensivePlan']>): boolean {
    if (!plan.target) return false;
    if (plan.targetType === 'city') {
      const city = this.gameEngine.getCityAt(plan.target.col, plan.target.row);
      if (!city) return false;
      return plan.targetCivId == null || city.civilizationId === plan.targetCivId;
    }
    const enemy = this.gameEngine.getUnitAt(plan.target.col, plan.target.row);
    if (!enemy) return false;
    return plan.targetCivId == null || enemy.civilizationId === plan.targetCivId;
  }

  private getOffensivePlanTarget(unit: Unit, storage: PlayerTurnStorage): { col: number; row: number } | null {
    const plan = storage?.turnData?.offensivePlan as AIState['offensivePlan'] | undefined;
    if (!plan || !plan.target) {
      return null;
    }

    if (this.getCityDefenseReserveIds(unit.civilizationId).has(unit.id)) {
      return null;
    }

    // A plan aimed at an enemy island is a REASON TO GO TO WAR, not a marching
    // order: the invasion mission ferries one unit at a time across. A land
    // unit sent at it would walk to the shoreline and hold there every turn
    // (the "Already at target" treadmill), so it gets no target from this plan
    // and falls through to its normal assignment.
    if (plan.reachableBy === 'sea') {
      return null;
    }

    // Island troops stay on island duty: a unit that cannot walk to a LAND
    // plan's target is not part of that assault (it would stall at the coast
    // while its island city stands empty). Sea plans are handled above.
    if (!this.areLandConnected(unit.col, unit.row, plan.target.col, plan.target.row)) {
      return null;
    }

    // Prune dead/removed units from the assignment list — stale ids used to
    // occupy the required-unit slots forever, so the plan silently stopped
    // assigning attackers.
    plan.assignedUnitIds = (plan.assignedUnitIds ?? []).filter((id) => {
      const assigned = this.gameEngine.units.find((u: Unit) => u.id === id);
      return !!assigned && !assigned.isDefeated;
    });

    // The target may have been captured or killed since the plan was made —
    // drop the plan instead of marching at an empty tile.
    if (plan.targetType === 'city') {
      const targetCity = this.gameEngine.getCityAt(plan.target.col, plan.target.row);
      if (!targetCity || targetCity.civilizationId === unit.civilizationId) {
        storage.turnData.offensivePlan = null;
        return null;
      }
    }

    // Withdraw: if the target has become too strong since the plan was made,
    // units fall back to defensive/other assignments instead of suiciding into
    // the assault. (The plan itself is cleared on the next re-plan.)
    if (typeof plan.targetDefense === 'number') {
      const availableStrength = this.calculateAvailableArmyStrength(unit.civilizationId);
      if (availableStrength < plan.targetDefense * BULK_ATTACK_STRENGTH_RATIO) {
        return null;
      }
    }

    if (plan.assignedUnitIds.includes(unit.id)) {
      return plan.target;
    }

    // The plan is a COMMITTED assault: every non-reserve combat unit supports
    // it. `requiredUnits` is the minimum force needed to win, not a cap — the
    // old cap left most of a big army with no offensive assignment, so those
    // units fell through to picket/patrol and idled at home while three units
    // besieged. The army now moves as one fist.
    plan.assignedUnitIds.push(unit.id);
    return plan.target;
  }

  /**
   * The AI's quick pre-attack calculation (Civ1 guide: *"always keep the odds
   * in your head — do not attack without a quick calculation"*). Combines the
   * CombatSystem replay of the duel with the discipline rules: the odds floor
   * (lowered by friendly focus fire) and the siege field rule.
   */
  private evaluateAttackOdds(unit: Unit, defender: Unit): AiAttackDecision {
    const defenderTile = this.gameEngine.getTileAt(defender.col, defender.row);
    const defenderInCity = this.gameEngine.getCityAt(defender.col, defender.row) !== null
      || defenderTile?.nomadTent === true
      || defenderTile?.nomadSettlement === true;
    return decideAiAttack(unit, defender, {
      defenderTile: defenderTile as { type?: string; improvement?: string | null } | null,
      defenderInCity,
      support: this.countAttackSupport(unit, defender.col, defender.row),
    });
  }

  /** Live friendly combat units standing next to the defender's tile. */
  private countAttackSupport(attacker: Unit, defenderCol: number, defenderRow: number): number {
    const grid = this.gameEngine.squareGrid;
    if (!grid) return 0;
    let support = 0;
    for (const cell of grid.getNeighbors(defenderCol, defenderRow)) {
      const mate = this.gameEngine.getUnitAt(cell.col, cell.row);
      if (
        mate
        && mate.id !== attacker.id
        && mate.civilizationId === attacker.civilizationId
        && this.isCombatUnit(mate)
      ) {
        support++;
      }
    }
    return support;
  }

  /**
   * Decline the attack: log the estimate, then dig in — fortify when the unit
   * is on/next to its own city (the +50 % fortification is exactly what makes
   * a defender strong), otherwise skip the turn. Holding next to a strong
   * defender is still the better half of the trade: the defender must come to
   * us, onto our tile, without its own fortification.
   */
  private holdInsteadOfAttacking(unit: Unit, civ: Civilization, defender: Unit, decision: AiAttackDecision): void {
    const percent = Math.round(decision.chance * 100);
    debugLog(`[AI] Unit ${unit.id} holds against ${defender.type} at (${defender.col},${defender.row}) — ${percent}% estimated win chance (${decision.reason})`);
    this.gameEngine.log('ai', `Hold — ${civ.name} ${unit.type}(${unit.id}) declines attack on ${defender.type} (${percent}% est., ${decision.reason})`, {
      civilizationId: unit.civilizationId,
      action: 'hold',
      unitId: unit.id,
      unitType: unit.type,
      targetType: defender.type,
      targetCol: defender.col,
      targetRow: defender.row,
      reason: decision.reason,
    });
    if (this.shouldFortifyForDefense(unit)) {
      this.gameEngine.unitFortify(unit.id);
    } else {
      this.gameEngine.skipUnit(unit.id);
    }
  }

  /**
   * Civs whose units may be shot on sight: everyone we are at war with, plus
   * barbarians (no diplomacy entries, always hostile). Shared by guard
   * assignment and the settler hold check so both read the same threat.
   */
  private hostileCivIdsFor(civilizationId: number): Set<number> {
    const hostile = new Set<number>([BARBARIAN_CIV_ID]);
    const dm = this.gameEngine.diplomacyManager;
    for (const civ of this.gameEngine.civilizations ?? []) {
      if (civ.id === civilizationId) continue;
      try {
        if (dm?.isAtWar?.(civilizationId, civ.id)) hostile.add(civ.id);
      } catch { /* diplomacy shape varies in tests */ }
    }
    return hostile;
  }

  /**
   * Drop guard links whose walker or guard is gone, returning the live
   * settlerId -> guardId pairs. A guard whose settler founded, joined or
   * died — or a settler whose guard died — must not keep pointing at a
   * ghost, or the pairing jams: the guard follows nothing and the settler
   * reads as guarded while walking alone.
   */
  private pruneSettlerGuardLinks(civilizationId: number): Map<string, string> {
    const pairs = new Map<string, string>();
    const byId = new Map<string, Unit>();
    for (const u of this.gameEngine.units ?? []) {
      if (u.civilizationId === civilizationId && !u.isDefeated) byId.set(u.id, u);
    }
    for (const u of byId.values()) {
      if (!u._aiGuardFor) continue;
      const settler = byId.get(u._aiGuardFor);
      if (settler && settler.type === 'settler' && settler._aiSettlement != null) {
        pairs.set(settler.id, u.id);
      } else {
        u._aiGuardFor = null;
      }
    }
    // A settler pointing at a dead or released guard walks guarded on paper
    // only — clear it so the guard pass re-tasks the walker.
    const pairedGuardIds = new Set(pairs.values());
    for (const u of byId.values()) {
      if (u.type === 'settler' && u._aiGuardId && !pairedGuardIds.has(u._aiGuardId)) {
        u._aiGuardId = null;
      }
    }
    return pairs;
  }

  /**
   * Pair exposed settler-walkers with bodyguards. Only walkers under real
   * threat request one (see `SETTLER_GUARD_REQUEST_THREAT`); a walker whose
   * threat cleared releases its guard back to the army instead of loitering
   * under escort forever. Guards are drawn from combat units that nothing
   * else owns — never city-defense reserves, sealift troops, or army-group
   * members — and never from a fortified garrison holding its city.
   */
  private assignSettlerGuardsForCiv(
    civilizationId: number,
    aiState: AIState,
    reserveIds: Set<string>,
    navalReservedIds: Set<string>,
    distFn: (c1: number, r1: number, c2: number, r2: number) => number,
  ): void {
    const units = this.gameEngine.units ?? [];
    // Missioned walkers: settlers with a cached found site from the movement
    // loop (sticky across turns, so last turn's target still guides).
    const settlers = units.filter((u) =>
      u.civilizationId === civilizationId && !u.isDefeated && u.type === 'settler'
      && u._aiSettlement != null && !navalReservedIds.has(u.id));
    if (settlers.length === 0) return;

    const groupMemberIds = new Set(aiState.armyGroups.flatMap((g) => g.unitIds));
    const candidates = units.filter((u) =>
      u.civilizationId === civilizationId && !u.isDefeated && this.isCombatUnit(u)
      && !groupMemberIds.has(u.id) && !reserveIds.has(u.id) && !navalReservedIds.has(u.id)
      && !(u.isFortified && this.isAtOrAdjacentToFriendlyCity(u)));
    const liveIds = new Set(units.filter((u) => !u.isDefeated).map((u) => u.id));
    const hostileCivIds = this.hostileCivIdsFor(civilizationId);

    // Only the threatened ask; the safe release. A guard whose walker is
    // safe again is freed here (its link is cleared below) instead of
    // escorting a milk run while the war wants bodies.
    const requesters: Unit[] = [];
    for (const s of settlers) {
      const exposure = AICoordinator.scoreSettlerExposure({
        settler: s,
        destination: s._aiSettlement,
        units,
        civilizationId,
        hostileCivIds,
        distanceFn: distFn,
      });
      if (exposure.threat >= AICoordinator.SETTLER_GUARD_REQUEST_THREAT) {
        requesters.push(s);
      } else if (s._aiGuardId) {
        const guard = units.find((u) => u.id === s._aiGuardId);
        if (guard) guard._aiGuardFor = null;
        s._aiGuardId = null;
        debugLog(`[AI-ESCORT] Guard released — ${s.id} threat ${exposure.threat}, walking safe`);
      }
    }
    if (requesters.length === 0) return;

    // Keep pairings whose guard is still an eligible candidate — a reserve
    // drafted this turn defends its city instead of walking guard.
    const candidateIds = new Set(candidates.map((u) => u.id));
    const existingPairs = new Map<string, string>();
    for (const s of requesters) {
      if (s._aiGuardId && candidateIds.has(s._aiGuardId)) existingPairs.set(s.id, s._aiGuardId);
    }
    const pairs = AICoordinator.assignSettlerGuards({
      settlers: requesters,
      guards: candidates,
      existingPairs,
      liveSettlerIds: liveIds,
      liveGuardIds: liveIds,
      distanceFn: distFn,
    });
    for (const [settlerId, guardId] of pairs) {
      const settler = units.find((u) => u.id === settlerId);
      if (!guardId) {
        if (settler) settler._aiGuardId = null;
        continue;
      }
      const guard = units.find((u) => u.id === guardId);
      if (!settler || !guard) continue;
      if (settler._aiGuardId !== guardId) {
        debugLog(`[AI-ESCORT] Guard assigned — ${guard.id} walks with settler ${settler.id}`);
        this.gameEngine.log?.('ai', `Settler guard — ${guard.id} escorts settler ${settler.id}`, {
          civilizationId, action: 'settler_guard', unitId: guard.id, troopId: settler.id,
        });
      }
      settler._aiGuardId = guardId;
      guard._aiGuardFor = settlerId;
    }
  }

  /** Choose one strong/nearby combat unit to remain with each own city. */
  private getCityDefenseReserveIds(civilizationId: number, combatUnits?: Unit[]): Set<string> {
    const navalReserved = this.getNavalReservedUnitIds(this.gameEngine.getPlayerStorage?.(civilizationId));
    const units = (combatUnits ?? this.gameEngine.units.filter(
      (unit: Unit) => unit.civilizationId === civilizationId && this.isCombatUnit(unit)
    )).filter((u) => !navalReserved.has(u.id));
    const cities = this.gameEngine.cities
      .filter((city: City) => city.civilizationId === civilizationId);
    const reserves = new Set<string>();

    // Keep at least a MIN_GROUP_SIZE (3) force free for offense. A full
    // one-unit-per-city garrison is only affordable when the army is larger
    // than cities + 3; otherwise reserving every unit left the AI with no
    // offensive units at all, so army groups never formed ("groups never
    // attack"). Once the army reaches 4 units, every city gets at least 1
    // defender regardless. Past the very early game (year >= -2000), every
    // city always gets at least 1 defender regardless of army size.
    const currentYear = this.gameEngine.currentYear ?? -4000;
    const isEarlyGame = currentYear < -2000;
    const maxReserves = units.length >= cities.length + 3
      ? cities.length
      : units.length >= 4
        ? cities.length
        : !isEarlyGame
          ? cities.length
          : Math.max(0, units.length - 3);

    for (const city of cities) {
      if (reserves.size >= maxReserves) break;
      const candidates = units
        .filter((unit: Unit) => !reserves.has(unit.id))
        .map((unit: Unit) => ({
          unit,
          distance: this.gameEngine.squareGrid?.squareDistance(unit.col, unit.row, city.col, city.row) ?? Infinity,
        }))
        .sort((a, b) => {
          const aInGarrisonRange = a.distance <= 2 ? 0 : 1;
          const bInGarrisonRange = b.distance <= 2 ? 0 : 1;
          if (aInGarrisonRange !== bInGarrisonRange) return aInGarrisonRange - bInGarrisonRange;
          if (a.distance !== b.distance) return a.distance - b.distance;
          // Civ1 guide: "Don't use an expensive, mobile attack unit where a
          // Phalanx would do adequately." Among equally close units the
          // garrison prefers a defensive role (defense >= attack), so tanks,
          // knights and catapults stay free for the war; within a role the
          // higher defense still wins.
          const aRole = (a.unit.defense ?? 0) >= (a.unit.attack ?? 0) ? 0 : 1;
          const bRole = (b.unit.defense ?? 0) >= (b.unit.attack ?? 0) ? 0 : 1;
          if (aRole !== bRole) return aRole - bRole;
          const aDefense = a.unit.defense ?? 0;
          const bDefense = b.unit.defense ?? 0;
          return bDefense - aDefense;
        });

      if (candidates[0]) {
        reserves.add(candidates[0].unit.id);
      }
    }
    return reserves;
  }

  /**
   * Units the navy owns right now: invasion troops (waiting, embarked or
   * ashore) plus the colony settler. Land army groups and city garrisons must
   * not draft them — they are already committed to a crossing. Without this
   * the invasion force was repeatedly re-tasked as city guards, and the ferry
   * waited at the rendezvous forever for troops that never came.
   */
  private getNavalReservedUnitIds(storage?: PlayerTurnStorage): Set<string> {
    const reserved = new Set<string>();
    try {
      const invasion = this.getInvasionMission(storage);
      for (const id of invasion?.troopIds ?? []) reserved.add(id);
      for (const id of invasion?.landedIds ?? []) reserved.add(id);
      for (const colony of this.getColonyMissions(storage)) {
        if (colony?.settlerId) reserved.add(colony.settlerId);
      }
    } catch { /* storage shape varies in tests */ }
    return reserved;
  }

  /**
   * Keep one reserve unit in/near a city when it is answering a threat.
   * The reserve comes home ONLY when its city is actually threatened — it is
   * never recalled for distance alone. A distance-based recall ("come back if
   * you're more than 2 tiles away") combined with outward probing made units
   * oscillate: recalled home, then sent back out by the probe, then recalled
   * again — walking up and down every turn. With a single defender that also
   * trapped the civ at home forever, never exploring or finding the enemy.
   */
  private getCityDefenseReserveTarget(
    unit: Unit,
    storage: PlayerTurnStorage,
    roundNumber: number,
  ): { col: number; row: number } | null {
    if (!this.getCityDefenseReserveIds(unit.civilizationId).has(unit.id)) {
      return null;
    }

    const cities = this.gameEngine.cities
      .filter((city: City) => city.civilizationId === unit.civilizationId)
      .sort((a: City, b: City) => {
        const da = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, a.col, a.row);
        const db = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, b.col, b.row);
        return da - db;
      });
    const city = cities[0];
    if (!city) return null;

    // A real threat is handled by the normal defensive assignment below.
    const threatened = this.findDefensiveAssignment(unit, storage, roundNumber);
    if (threatened) return threatened;

    // A spare defender guards its home city while the rest of the force pushes.
    // Only park a reserve at home when a real offensive force exists (>=3 other
    // combat units) — a lone defender must stay mobile (probe/picket) or the
    // civ is trapped at home and never makes contact (see oscillation notes).
    const ownCombat = this.gameEngine.units.filter(
      (u: Unit) => u.civilizationId === unit.civilizationId && this.isCombatUnit(u),
    );
    const reserveIds = this.getCityDefenseReserveIds(unit.civilizationId, ownCombat);
    const nonReserveCount = ownCombat.filter((u: Unit) => !reserveIds.has(u.id)).length;
    if (nonReserveCount >= 3) {
      return { col: city.col, row: city.row };
    }

    return null;
  }

  private calculateAvailableArmyStrength(civilizationId: number): number {
    const combatUnits = this.gameEngine.units
      .filter((unit: Unit) => unit.civilizationId === civilizationId && this.isCombatUnit(unit));
    const reserveIds = this.getCityDefenseReserveIds(civilizationId, combatUnits);
    return combatUnits
      .filter((unit: Unit) => !reserveIds.has(unit.id))
      .reduce((total: number, unit: Unit) => {
        const attackStrength = Math.max(1, unit.attack || 0);
        const defenseSupport = Math.max(0, (unit.defense || 0) * 0.5); // count half of defensive stat for offensive push
        return total + attackStrength + defenseSupport;
      }, 0);
  }

  private estimateRequiredStrength(targetType: 'city' | 'unit' | undefined): number {
    // A sizeable but not overwhelming force: ~3 units can mount a siege.
    // (The old base of 10 needed ~4+ units AND a completely calm border, so
    // the AI almost never attacked — it sat in a defensive stalemate.)
    const base = targetType === 'city' ? 7 : 5;
    const difficulty = this.gameEngine.gameSettings?.difficulty ?? 'PRINCE';
    const modifiers: Record<string, number> = {
      CHIEFTAIN: 1.1,
      WARLORD: 1.05,
      PRINCE: 1,
      KING: 0.9,
      EMPEROR: 0.85
    };
    const modifier = modifiers[difficulty.toUpperCase()] ?? 1;
    return base * modifier;
  }

  private findOffensiveAssignment(unit: Unit, storage: PlayerTurnStorage, roundNumber: number): { col: number; row: number } | null {
    if (!storage || !storage.enemyLocations || storage.enemyLocations.size === 0) {
      return null;
    }

    // Before a coordinated force exists, keep combat units defensive instead
    // of sending isolated attackers toward a known enemy position.
    const combatUnits = this.gameEngine.units
      .filter((candidate: Unit) => candidate.civilizationId === unit.civilizationId && this.isCombatUnit(candidate));
    const reserveIds = this.getCityDefenseReserveIds(unit.civilizationId, combatUnits);
    if (combatUnits.filter((candidate: Unit) => !reserveIds.has(candidate.id)).length < 3) {
      return null;
    }

    let bestTarget: { col: number; row: number; score: number } | null = null;
    const canBuildShips = this.engineCanBuildShips(unit.civilizationId);

    for (const enemyList of storage.enemyLocations.values()) {
      for (const location of enemyList) {
        // Unreachable over land and no fleet yet → not a valid assignment.
        if (!canBuildShips && !this.engineTileReachableByLand(unit.civilizationId, location.col, location.row)) {
          continue;
        }
        const distance = this.gameEngine.squareGrid!.squareDistance(unit.col, unit.row, location.col, location.row);
        const isVisible = typeof this.gameEngine.isVisibleToPlayer === 'function'
          ? this.gameEngine.isVisibleToPlayer(unit.civilizationId, location.col, location.row)
          : false;

        // Count allied combat units near the target to favor convergence
        const nearbyAllied = this.gameEngine.units.filter(
          (u: Unit) => u.civilizationId === unit.civilizationId && u.id !== unit.id && this.isCombatUnit(u)
            && this.gameEngine.squareGrid!.squareDistance(u.col, u.row, location.col, location.row) <= 5
        ).length;

        const personality = this.gameEngine.civilizations?.[unit.civilizationId]?.personality;
        const { score } = scoreEnemyTarget({
          location,
          distance,
          currentRound: roundNumber,
          isCurrentlyVisible: isVisible,
          nearbyAlliedUnits: nearbyAllied,
          strategicValue: Math.max(0, (personality?.aggression ?? 5) - 5) * 3,
        });

        if (score < 10) {
          continue;
        }

        if (!bestTarget || score > bestTarget.score) {
          bestTarget = { col: location.col, row: location.row, score };
        }
      }
    }

    return bestTarget ? { col: bestTarget.col, row: bestTarget.row } : null;
  }

  /**
   * Starve an enemy city instead of storming it.
   *
   * A unit standing on one of a city's worked tiles takes that tile out of
   * production for as long as it stays there (`EconomicManager.
   * isTileOccupiedByForeignUnit`), so a single defender parked on a field cuts
   * the city's food every turn. The city eats `citizenFoodDemand(population)`
   * — which rises 0.2 per head per size above 5 — so the bigger the city, the
   * faster it bleeds. Blockading is also the cheap alternative to a siege: it
   * costs one unit and never risks losing it in an assault the AI cannot win.
   *
   * This runs after defence and after any committed offensive plan, but BEFORE
   * generic offensive scouting, because sitting on an enemy's food supply is a
   * surer way to hurt them than walking toward a remembered sighting.
   */
  private findBlockadeAssignment(unit: Unit): { col: number; row: number } | null {
    const grid = this.gameEngine.squareGrid;
    if (!grid || !this.gameEngine.isCivAtWar?.(unit.civilizationId)) return null;

    const dm = this.gameEngine.diplomacyManager;
    const atWarWith = (otherId: number): boolean =>
      dm?.isAtWar?.(unit.civilizationId, otherId)
      ?? ((this.gameEngine.civilizations?.[unit.civilizationId]?.warWith as Set<number> | undefined)
        ?.has(otherId) ?? false);

    const units = this.gameEngine.units ?? [];
    const enemyCities = (this.gameEngine.cities ?? []).filter(
      (c: City) => c.civilizationId !== unit.civilizationId
        && c.civilizationId >= 0
        && atWarWith(c.civilizationId),
    );
    if (enemyCities.length === 0) return null;

    let best: { col: number; row: number; score: number } | null = null;

    for (const city of enemyCities) {
      // How many of our units are already sitting on this city's tiles? One
      // blocker strips the tiles he stands on; piling a dozen onto the same
      // fields wastes the army, so only un-blockaded (or lightly blockaded)
      // cities are worth walking to.
      const blockers = units.filter(
        (u: Unit) => u.civilizationId === unit.civilizationId
          && !u.isDefeated
          && grid.squareDistance(u.col, u.row, city.col, city.row) <= 3,
      ).length;
      if (blockers >= BLOCKADE_UNITS_PER_CITY) continue;

      const food = city.yields?.food ?? 0;
      const distance = grid.squareDistance(unit.col, unit.row, city.col, city.row);
      // A distant, low-food city is not worth the march; a close, hungry one
      // is. Food dominates, distance only breaks ties.
      if (food < BLOCKADE_MIN_FOOD) continue;
      const score = food * 10 - distance;
      if (score <= 0) continue;
      if (best && score <= best.score) continue;

      const tile = this.findBlockadeTile(city, unit);
      if (!tile) continue;
      best = { col: tile.col, row: tile.row, score };
    }

    if (best) {
      debugLog(`[AI] Unit ${unit.id} blockades an enemy city to starve it (score ${best.score.toFixed(1)})`);
    }
    return best ? { col: best.col, row: best.row } : null;
  }

  /**
   * Which tile of this city to squat on: the richest field it works, so the
   * blockade takes away as much food as possible rather than a worthless one.
   */
  private findBlockadeTile(city: City, unit: Unit): { col: number; row: number } | null {
    const econ = this.gameEngine.economicManager;
    const center = `${city.col},${city.row}`;
    const fields = Array.from((city.workingTiles ?? new Set<string>()).values())
      .filter((key) => key !== center);
    if (fields.length === 0) return null;

    let best: { col: number; row: number; food: number } | null = null;
    for (const key of fields) {
      const sep = key.indexOf(',');
      if (sep === -1) continue;
      const col = Number(key.slice(0, sep));
      const row = Number(key.slice(sep + 1));
      if (Number.isNaN(col) || Number.isNaN(row)) continue;
      // Our own units already standing there are doing this city's blockade.
      const occupant = this.gameEngine.getUnitAt?.(col, row);
      if (occupant && occupant.civilizationId === unit.civilizationId && !occupant.isDefeated) continue;
      // Only land a unit can actually walk to.
      if (!this.engineTileReachableByLand(unit.civilizationId, col, row)) continue;

      const food = econ?.cityTileYields?.(this.gameEngine.getTileAt(col, row))?.food ?? 0;
      if (!best || food > best.food) best = { col, row, food };
    }
    return best;
  }

  /**
   * A teammate's threatened city this unit should help defend (fixed
   * alliances, Phase 3). The TeamCoordinator assigns each threatened
   * teammate city to its nearest land-reachable member; here the unit takes
   * the closest such job it can actually walk to. Land-only on purpose: a
   * helper separated by water must not churn against the coastline — sea
   * help rides the existing ferry missions instead.
   */
  private findTeammateDefenseAssignment(unit: Unit): { col: number; row: number } | null {
    const coordinator = this.gameEngine.teamCoordinator;
    if (!coordinator?.enabled) return null;
    // The city reserve stays home whatever a teammate needs.
    if (this.getCityDefenseReserveIds(unit.civilizationId).has(unit.id)) return null;

    const directives = coordinator.defenseDirectivesFor(unit.civilizationId);
    if (directives.length === 0) return null;

    const grid = this.gameEngine.squareGrid;
    let best: { col: number; row: number } | null = null;
    let bestDistance = Infinity;
    for (const directive of directives) {
      if (!this.engineTileReachableByLand(unit.civilizationId, directive.col, directive.row)) continue;
      const distance = grid?.squareDistance?.(unit.col, unit.row, directive.col, directive.row)
        ?? Math.max(Math.abs(unit.col - directive.col), Math.abs(unit.row - directive.row));
      if (distance < bestDistance) {
        bestDistance = distance;
        best = { col: directive.col, row: directive.row };
      }
    }
    if (best) {
      debugLog(`[AI-TEAM] ${unit.id} marches to defend a teammate city at (${best.col},${best.row})`);
    }
    return best;
  }

  private findDefensiveAssignment(unit: Unit, storage: PlayerTurnStorage, roundNumber: number): { col: number; row: number } | null {
    const threatenedCities = this.identifyThreatenedCities(unit.civilizationId, storage, roundNumber);
    if (threatenedCities.length === 0) {
      // Team coordination (fixed alliances): with no own city under pressure,
      // this member's mobile surplus helps a THREATENED TEAMMATE city. Own
      // threats, committed offensives and the city reserve all rank above
      // this in the decision chain, so helper duty never strips the home
      // front — and a reserve unit never leaves home for it.
      return this.findTeammateDefenseAssignment(unit);
    }

    const ranked = threatenedCities
      .map(entry => ({
        ...entry,
        distance: this.gameEngine.squareGrid!.squareDistance(unit.col, unit.row, entry.city.col, entry.city.row)
      }))
      .sort((a, b) => {
        if (b.assessment.netThreat !== a.assessment.netThreat) {
          return b.assessment.netThreat - a.assessment.netThreat;
        }
        return a.distance - b.distance;
      });

    const best = ranked[0];
    if (!best) {
      return null;
    }

    if (best.assessment.closestSample && typeof best.assessment.closestSample.col === 'number' && typeof best.assessment.closestSample.row === 'number') {
      return { col: best.assessment.closestSample.col, row: best.assessment.closestSample.row };
    }

    return { col: best.city.col, row: best.city.row };
  }

  /**
   * How many of a civ's own cities are currently under threat. Used by the
   * naval doctrine as its "defend our coast" term: a civ with enemy ships in
   * its harbours has a reason to buy a warship even with no enemy cities in
   * sight.
   */
  countThreatenedCities(civilizationId: number): number {
    const storage = this.gameEngine.getPlayerStorage?.(civilizationId);
    if (!storage) return 0;
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    return this.identifyThreatenedCities(civilizationId, storage, roundNumber).length;
  }

  private identifyThreatenedCities(civilizationId: number, storage: PlayerTurnStorage, roundNumber: number): Array<{ city: City; assessment: CityThreatAssessment }> {
    if (!this.gameEngine.squareGrid) {
      return [];
    }

    const threatened: Array<{ city: City; assessment: CityThreatAssessment }> = [];
    const friendlyCities = this.gameEngine.cities.filter(city => city.civilizationId === civilizationId);

    const currentYear = this.gameEngine.currentYear ?? -4000;
    const difficulty = this.gameEngine.gameSettings?.difficulty ?? 'PRINCE';
    const dynamicThreshold = calculateDangerThreshold(currentYear, difficulty);

    for (const city of friendlyCities) {
      const garrisonStrength = computeCityGarrisonStrength(this.gameEngine, city, civilizationId);
      const samples = collectCityThreatSamples(this.gameEngine, city, civilizationId, storage, roundNumber);
      if (samples.length === 0) {
        continue;
      }

      const assessment = assessCityThreat({
        city: { id: city.id, col: city.col, row: city.row },
        samples,
        garrisonStrength,
        defensiveBonus: 0,
        dangerThreshold: dynamicThreshold
      });

      if (assessment.needsDefense) {
        threatened.push({ city, assessment });
      }
    }

    return threatened;
  }
  /**
   * Emit event for AI target highlighting
   */
  private highlightAITarget(col: number, row: number, color: string = 'rgba(255,0,0,0.4)') {
    // Emit event for UI layer to handle highlighting
    if (this.gameEngine.onStateChange) {
      this.gameEngine.onStateChange('AI_TARGET_HIGHLIGHT', { col, row, color });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // New integrated helpers
  // ──────────────────────────────────────────────────────────────────────

  /** Build a snapshot of game state for strategy/research evaluation */
  private buildGameState(civilizationId: number): {
    currentYear: number;
    roundNumber: number;
    numCities: number;
    numOwnCities: number;
    totalPopulation: number;
    numMilitaryUnits: number;
    numOwnMilitaryUnits: number;
    numOwnCivilianUnits: number;
    averageEnemyStrength: number;
    ownMilitaryStrength: number;
    numTechnologies: number;
    isAtWar: boolean;
    knownEnemyCities: number;
    numEnemyCitiesKnown: number;
    threatenedCitiesCount: number;
    criticalThreatsCount: number;
    hasLibrary: boolean;
    totalScience: number;
    hasWaterAccess: boolean;
    /**
     * 0 on a single-continent world; grows with the number of other
     * landmasses and jumps when a known enemy city sits on one of them.
     * AIResearch uses it to decide whether the naval branch is worth opening.
     */
    navalRelevance?: number;
    /** True when the civ's start tile was on an island (known from turn one). */
    startsOnIsland?: boolean;
    /**
     * 0 = no island expansion pending; 1 = islands visible, needs Sailing;
     * 2 = the same with 1-2 cities (expansion blocked until it sails).
     * Fed to AIResearch so Sailing wins the tech race on an archipelago.
     */
    islandExpansionUrgency?: number;
    /**
     * 0 = no nuclear interest; 1 = wartime fission interest; 2 = late endgame;
     * 3 = Manhattan stands but Fission is missing (race to arm). Fed to
     * AIResearch so the atomic branch is researched before it is needed.
     */
    nuclearRelevance?: number;
    /**
     * 0 = nothing to strike or too early to matter; up to 4 when hostile cities
     * are known and the calendar is late enough that Flight can pay for itself
     * before the game ends. Fed to AIResearch so the combustion→flight chain is
     * climbed on PURPOSE instead of the air branch staying dead forever (the
     * audit found no civ ever researched Flight in 140 rounds).
     */
    airRelevance?: number;
    /** >0 when a coastal city has a fishing ground the FisherEconomics equation approves. */
    fishingRelevance?: number;
    /** Real turns to finish a tech, from the engine's research model. */
    turnsToResearch?: (techId: string) => number;
    /** How worthwhile the Caravan line is to this civ right now. */
    caravanRelevance?: number;
  } {
    const cities = this.gameEngine.cities?.filter((c: City) => c.civilizationId === civilizationId) || [];
    const civ = this.gameEngine.civilizations?.[civilizationId];
    const storage = this.gameEngine.getPlayerStorage?.(civilizationId);

    let knownEnemyCities = 0;
    if (storage?.enemyLocations) {
      for (const enemies of storage.enemyLocations.values()) {
        knownEnemyCities += enemies.filter((e) => e.type === 'city').length;
      }
    }

    const militaryUnits = this.gameEngine.units?.filter(
      (u: Unit) => u.civilizationId === civilizationId && this.isCombatUnit(u)
    ) ?? [];
    const civilianUnits = this.gameEngine.units?.filter(
      (u: Unit) => u.civilizationId === civilizationId && !this.isCombatUnit(u)
    ) ?? [];
    const ownStrength = militaryUnits.reduce(
      (sum: number, u: Unit) => sum + Math.max(1, u.attack || 0) + (u.defense || 0) * 0.5, 0
    );

    // Estimate average enemy military strength from known info
    const enemyUnits = this.gameEngine.units?.filter(
      (u: Unit) => u.civilizationId !== civilizationId && this.isCombatUnit(u)
    ) ?? [];
    const enemyCivIds = new Set(enemyUnits.map((u: Unit) => u.civilizationId));
    const avgEnemyStrength = enemyCivIds.size > 0
      ? enemyUnits.reduce((sum: number, u: Unit) => sum + Math.max(1, u.attack || 0) + (u.defense || 0) * 0.5, 0) / enemyCivIds.size
      : 0;

    // Count threatened cities
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const threatened = this.identifyThreatenedCities(civilizationId, storage, roundNumber);
    const criticalThreatsCount = threatened.filter(
      (t) => (t.assessment?.netThreat ?? 0) >= 2.5,
    ).length;

    // Check for library in any city
    const hasLibrary = cities.some((c: City) => c.buildings?.includes('library'));
    const totalScience = cities.reduce((sum: number, c: City) => sum + (c.science || 0), 0);
    const hasWaterAccess = cities.some((city: City) => this.cityHasDirectWaterAccess(city));

    // How naval is this world for us? More than one SEA landmass plus a coastal
    // city means there is somewhere to sail to; a known enemy city on another
    // shore means there is no other way to reach it. Zero on an ordinary land
    // map, so land games research exactly as before.
    //
    // The landmass here is the SEA landmass: a lake or a wide river in the
    // middle of the continent does not make a naval power, it makes a bridge
    // problem. Counting those split the land into two "continents" and the AI
    // opened the naval branch (Sailing, Map Making, Navigation) for a pond.
    const landmassCount = this.gameEngine.getSeaLandmassCount?.() ?? this.gameEngine.getLandmassCount?.() ?? 1;
    const homeLandmass =
      cities.length > 0 ? (this.gameEngine.getSeaLandmassId?.(cities[0].col, cities[0].row) ?? -1) : -1;
    let enemyCitiesOffShore = 0;
    if (homeLandmass >= 0 && storage?.enemyLocations) {
      for (const enemies of storage.enemyLocations.values()) {
        enemyCitiesOffShore += enemies.filter(
          (e) =>
            e.type === 'city' &&
            (this.gameEngine.getSeaLandmassId?.(e.col, e.row) ?? -1) !== homeLandmass,
        ).length;
      }
    }
    const startsOnIsland = civ?.startsOnIsland === true;
    // Island opportunity: colonisable islands the civ can SEE but cannot reach
    // without Sailing. The old relevance counted only offshore ENEMY cities, so
    // a civ staring at 10 empty islands with zero contact scored naval=2 and
    // researched land techs for 60 rounds (seed-19: 4 civs, 0 Sailing). Islands
    // are expansion targets exactly like enemy cities are war targets.
    let islandCount = 0;
    let hasSailing = false;
    try {
      const techs = civ?.technologies;
      hasSailing = techs instanceof Set
        ? techs.has('sailing')
        : Array.isArray(techs) && (techs as string[]).includes('sailing');
    } catch { hasSailing = false; }
    try {
      islandCount = typeof this.gameEngine.getColonizableIslands === 'function'
        ? this.gameEngine.getColonizableIslands(civilizationId)?.length ?? 0
        : 0;
    } catch { islandCount = 0; }
    const islandExpansionUrgency = !hasSailing && islandCount > 0 && hasWaterAccess
      ? (cities.length <= 2 ? 2 : 1)
      : 0;
    // The empire is split by water a HULL can cross (a wide river, the sea) —
    // but there is no open sea worth a fleet. One point of relevance: enough
    // for Sailing, so the civ can build the boat it needs to move its own
    // troops, and NOT enough to open the warship ladder.
    let hullSplit = false;
    for (let i = 0; i < cities.length && !hullSplit; i++) {
      for (let j = i + 1; j < cities.length; j++) {
        const a = cities[i];
        const b = cities[j];
        if (this.gameEngine.areLandConnected?.(a.col, a.row, b.col, b.row)) continue;
        if (this.gameEngine.areBoatConnected?.(a.col, a.row, b.col, b.row)) { hullSplit = true; break; }
      }
    }
    const navalRelevance = Math.min(7,
      ((hasWaterAccess || startsOnIsland) ? Math.min(2, Math.max(0, landmassCount - 1)) : 0) +
      (enemyCitiesOffShore > 0 ? 3 : 0) +
      (islandCount > 0 ? 2 : 0) +
      // A river-split empire wants a BOAT, not a fleet: relevance 1, which
      // buys Sailing and nothing else.
      (landmassCount <= 1 && hullSplit ? 1 : 0));

    // How worthwhile is a Fisher Boat right now? A coastal city without a
    // Harbor whose best ground passes the FisherEconomics equation turns this
    // on; AIResearch then values the Harbor's prerequisite (Masonry) so the
    // civ actually unlocks the boat instead of never researching it.
    const fishingRelevance = fishingRelevanceForCiv(this.gameEngine, civilizationId);

    // How worthwhile is the Caravan line right now? A city with free route slots
    // and a population worth trading from is all it takes — a single-city civ's
    // routes are foreign ones, which are the valuable kind and exactly the reason
    // to research the tech. This is the same hook fishing uses for Masonry.
    const caravanRelevance = caravanRelevanceForCiv(
      this.gameEngine.cities ?? [],
      civilizationId,
      this.gameEngine.isCivAtWar?.(civilizationId) !== true,
    );

    // How worthwhile is the nuclear arm right now? Manhattan standing without
    // Fission at home is a race to arm (3); a late endgame with enemies left
    // is interest (2); a mid-game war past 1500 is early interest (1). Zero
    // otherwise — and always zero once Fission is known (the arm is unlocked,
    // production takes it from there).
    let nuclearRelevance = 0;
    {
      const techs = civ?.technologies;
      const fissionKnown = techs instanceof Set
        ? techs.has('nuclear_fission')
        : Array.isArray(techs) && techs.includes('nuclear_fission');
      if (!fissionKnown) {
        if (this.isManhattanBuilt()) nuclearRelevance = 3;
        else if ((this.gameEngine.currentYear ?? -4000) >= 1900 && knownEnemyCities > 0) nuclearRelevance = 2;
        else {
          let wartime = false;
          try {
            wartime = this.gameEngine.isCivAtWar?.(civilizationId) === true;
          } catch { wartime = false; }
          if (wartime && (this.gameEngine.currentYear ?? -4000) >= 1500) nuclearRelevance = 1;
        }
      }
    }

    // How worthwhile is the AIR arm right now? The audit found the air branch
    // completely dead — Flight ~1135 beakers deep and never once chosen in 140
    // rounds — so nobody could even ask "should we build bombers". Interest
    // needs something to STRIKE (known enemy cities) and calendar time for the
    // combustion→flight chain to pay: it ramps from 1200 AD and holds at full
    // interest from 1700. At-war adds a step: bomber strikes are for wars.
    let airRelevance = 0;
    {
      const knownEnemies = knownEnemyCities > 0;
      const year = this.gameEngine.currentYear ?? -4000;
      const techCount = civ?.technologies instanceof Set
        ? civ.technologies.size
        : (civ?.technologies?.length ?? 0);
      if (knownEnemies) {
        if (this.isManhattanBuilt()) {
          airRelevance = 3;
        } else if (techCount >= 8 || year >= 1700) {
          airRelevance = 3;
        } else if (techCount >= 4 || year >= 1200) {
          airRelevance = 2;
        } else if (techCount >= 2) {
          airRelevance = 1;
        }
        try {
          if (this.gameEngine.isCivAtWar?.(civilizationId) === true) airRelevance += 1;
        } catch { /* not at war — interest stays as computed */ }
      }
    }

    // Real turns per technology, straight from the research model: the effective
    // cost (map size × difficulty × how far ahead this civ is) and the beakers
    // that survive the known-civ / prerequisite modifiers. `estimatedTurns`
    // clamps to the engine's 4-turn minimum, so a cheap tech never scores as
    // "instant" and a moon programme never scores as a quick win.
    const researchManager = this.gameEngine.researchManager;
    const techById = new Map(TECHNOLOGIES_DATA.map((t) => [t.id, t]));
    const turnsToResearch = researchManager && typeof researchManager.estimatedTurns === 'function'
      ? (techId: string): number => {
        const tech = techById.get(techId);
        if (!tech || !civ) return Number.POSITIVE_INFINITY;
        return researchManager.estimatedTurns(civ, tech, totalScience);
      }
      : undefined;

    return {
      currentYear: this.gameEngine.currentYear ?? -4000,
      roundNumber,
      numCities: cities.length,
      numOwnCities: cities.length,
      totalPopulation: cities.reduce((sum: number, c: City) => sum + (c.population || 1), 0),
      numMilitaryUnits: militaryUnits.length,
      numOwnMilitaryUnits: militaryUnits.length,
      numOwnCivilianUnits: civilianUnits.length,
      averageEnemyStrength: avgEnemyStrength,
      ownMilitaryStrength: ownStrength,
      numTechnologies: civ?.technologies?.length ?? 0,
      // `isCivAtWar` is the source of truth; the fallback keeps partial
      // test doubles working.
      isAtWar: this.gameEngine.isCivAtWar?.(civ?.id ?? 0) ?? ((civ?.warWith?.size ?? 0) > 0),
      knownEnemyCities,
      numEnemyCitiesKnown: knownEnemyCities,
      threatenedCitiesCount: threatened.length,
      criticalThreatsCount,
      hasLibrary,
      totalScience,
      hasWaterAccess,
      navalRelevance,
      fishingRelevance,
      startsOnIsland,
      islandExpansionUrgency,
      nuclearRelevance,
      airRelevance,
      turnsToResearch,
      caravanRelevance,
    };
  }

  /** A city has direct water access only when an adjacent tile is ocean/sea. */
  private cityHasDirectWaterAccess(city: City): boolean {
    for (let dCol = -1; dCol <= 1; dCol++) {
      for (let dRow = -1; dRow <= 1; dRow++) {
        if (dCol === 0 && dRow === 0) continue;
        const tile = this.gameEngine.getTileAt?.(city.col + dCol, city.row + dRow);
        if (tile?.type === 'ocean' || tile?.type === 'sea' || tile?.type === 'river') return true;
      }
    }
    return false;
  }

  /** Estimate total enemy combat strength in 4-tile radius around a unit.
   *  Closer enemies contribute more to the threat estimate. */
  private estimateLocalEnemyStrength(unit: Unit): number {
    if (!this.gameEngine.squareGrid) return 0;

    const radius = 4;
    let enemyStrength = 0;
    const dm = this.gameEngine.diplomacyManager;

    for (const other of this.gameEngine.units) {
      if (other.civilizationId === unit.civilizationId) continue;
      // Only count units from civs we're at war with
      if (dm && !dm.isAtWar(unit.civilizationId, other.civilizationId)) continue;
      const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, other.col, other.row);
      if (dist <= radius) {
        const raw = Math.max(1, other.attack || 0) + (other.defense || 0) * 0.5;
        // Weight by proximity: adjacent enemies count full, distant ones less
        const proximityWeight = 1 - (dist - 1) / (radius + 1);
        enemyStrength += raw * proximityWeight;
      }
    }

    return enemyStrength;
  }

  /** Resolve the owning civId from a scan result (unit or city) */
  private getOwnerCivId(scanResult: { type: 'unit' | 'city'; id: string }): number | undefined {
    if (scanResult.type === 'unit') {
      return this.gameEngine.units?.find((u: Unit) => u.id === scanResult.id)?.civilizationId;
    }
    return this.gameEngine.cities?.find((c: City) => c.id === scanResult.id)?.civilizationId;
  }

  /** Get known enemy targets from player storage for army group formation */
  private getKnownEnemyTargets(
    civilizationId: number,
    storage: PlayerTurnStorage
  ): Array<{ col: number; row: number; type: 'city' | 'unit'; estimatedStrength: number }> {
    const targets: Array<{ col: number; row: number; type: 'city' | 'unit'; estimatedStrength: number }> = [];
    if (!storage?.enemyLocations) return targets;
    // Army groups are land formations: only targets the army can actually
    // march to. Cross-water enemies are handled by the navy/colony pipeline.
    for (const enemyList of storage.enemyLocations.values()) {
      for (const loc of enemyList) {
        if (!this.engineTileReachableByLand(civilizationId, loc.col, loc.row)) {
          continue;
        }
        // Estimate strength: cities have higher estimated defense
        const estimatedStrength = loc.type === 'city' ? 8 : 3;
        targets.push({
          col: loc.col,
          row: loc.row,
          type: loc.type,
          estimatedStrength,
        });
      }
    }

    // Sort: prioritize cities over units
    return targets.sort((a, b) => {
      if (a.type === 'city' && b.type !== 'city') return -1;
      if (a.type !== 'city' && b.type === 'city') return 1;
      return b.estimatedStrength - a.estimatedStrength;
    });
  }

  /** Map strategy to settlement evaluation weights */
  private getSettlementWeightsForStrategy(strategy: StrategyProfile) {
    switch (strategy) {
      case 'military_expansion':
        return SettlementEvaluator.productionPowerhouseWeights();
      case 'science_focus':
      case 'wonder_rush':
        return SettlementEvaluator.tradeCommerceWeights();
      case 'early_expansion':
        return SettlementEvaluator.balancedGrowthWeights();
      case 'defensive_turtle':
        return SettlementEvaluator.productionPowerhouseWeights();
      case 'balanced_growth':
      default:
        return SettlementEvaluator.balancedGrowthWeights();
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Threat alert system — rally nearby combat units to detected threats
  // ──────────────────────────────────────────────────────────────────────

  /** Store a threat alert in player storage so other units can respond */
  private broadcastThreatAlert(_civilizationId: number, col: number, row: number, enemyStrength: number, storage: PlayerTurnStorage): void {
    if (!storage) return;
    storage.turnData = storage.turnData || {};
    if (!storage.turnData.threatAlerts) {
      storage.turnData.threatAlerts = [];
    }
    const alerts: ThreatAlert[] = storage.turnData.threatAlerts as ThreatAlert[];
    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;

    // Don't duplicate alerts at the same location this round
    const existing = alerts.find((a: ThreatAlert) => a.col === col && a.row === row && a.round === roundNumber);
    if (existing) {
      existing.enemyStrength = Math.max(existing.enemyStrength, enemyStrength);
      return;
    }

    alerts.push({ col, row, enemyStrength, round: roundNumber });

    // Keep only recent alerts (last 3 rounds)
    storage.turnData.threatAlerts = alerts.filter((a: ThreatAlert) => roundNumber - a.round <= 3);
    debugLog(`[AI] Threat alert broadcast at (${col},${row}), strength=${enemyStrength.toFixed(1)}`);
  }

  /** Find the closest active threat alert this unit should respond to */
  private getActiveAlertTarget(unit: Unit, storage: PlayerTurnStorage): { col: number; row: number } | null {
    if (!storage?.turnData?.threatAlerts || !this.gameEngine.squareGrid) return null;

    const roundNumber = this.gameEngine.roundManager?.getRoundNumber?.() ?? 0;
    const alerts: ThreatAlert[] = storage.turnData.threatAlerts as ThreatAlert[];
    const ALERT_RESPONSE_RADIUS = 8;

    let bestAlert: ThreatAlert | null = null;
    let bestScore = -Infinity;

    for (const alert of alerts) {
      if (roundNumber - alert.round > 2) continue; // Skip stale alerts

      const dist = this.gameEngine.squareGrid.squareDistance(unit.col, unit.row, alert.col, alert.row);
      if (dist > ALERT_RESPONSE_RADIUS || dist === 0) continue;

      // Score = urgency (enemy strength) minus distance cost
      const score = alert.enemyStrength * 2 - dist;
      if (score > bestScore) {
        bestScore = score;
        bestAlert = alert;
      }
    }

    if (bestAlert) {
      return { col: bestAlert.col, row: bestAlert.row };
    }
    return null;
  }
}
