import { useGameStore } from '../stores/GameStore';
import { CombatSystem, type CombatEventKind } from '@shared/game/engine/CombatSystem';
import { UNIT_RANK_INFO, getUnitRank } from '@shared/game/engine/UnitRankSystem';
import { firstUnresearchedInPath } from './ResearchPath';
import { awaitCameraGlide, isCameraGliding } from '../game/rendering/CameraGlideGate';
import { HUMAN_PLAYER_ID } from '@shared/utils/PlayerConstants';
import { BARBARIAN_CIV_ID } from '@shared/data/VillageConstants';
import { humanOrFirst, notify } from './NotificationUtils';
import type GameEngine from '@shared/game/engine/GameEngine';
import { isNomadStance } from '@shared/game/engine/nomad/NomadAI';
import type { Technology, Unit, City, Civilization, VillageOutcome, AudienceNotice, AudienceChoice } from '@shared/types/game';
import { trackAIAnimation } from '../game/rendering/GlideAnimation';
import { getWonder } from '@shared/data/WonderData';
import { debugLog } from '@shared/utils/DevLog';
import { recordAiTarget, clearAiTargetMarkers } from './DevOverlayState';
import { playSfx, type SfxCue } from './Sfx';
import { unitAttackCue, cityAssaultCue } from './SoundEngine';
import { t } from '@shared/i18n/index';
import type { TranslationKey } from '@shared/i18n/index';
import { tBuildingName, tTechName } from '@shared/i18n/dataNames';
import { TECHNOLOGIES_DATA } from '@shared/data/TechnologyData';
import { UNIT_PROPERTIES, UNIT_TYPES } from '@shared/data/UnitConstants';
import { BUILDING_PROPERTIES, BUILDING_TYPES } from '@shared/data/BuildingConstants';
import { TILE_SIZE } from '@shared/data/TerrainData';
import { getGameViewport } from './CameraUtils';

/**
 * The year a captured city starts playing the *modern* entry march instead of
 * the classical one. By 1900 the tech tree is recognisably contemporary —
 * combustion, flight and tanks are all reachable — so the fanfare changes with
 * the century the player is actually playing in.
 */
const MODERN_ERA_YEAR = 1900;

/**
 * Which capture march a conquest year earns. Pure — and the single place the
 * era split lives — so the CityEventModal plays exactly what the old
 * event-time fanfare played, and tests pin it without rendering anything.
 */
export function captureCueForYear(currentYear: number): SfxCue {
  return currentYear >= MODERN_ERA_YEAR ? 'cityCapturedModern' : 'cityCapturedClassic';
}

/**
 * How long the nuclear flash takes to fade out. 320 ms is the sweet spot:
 * long enough to read as an explosion rather than a cursor blink, short
 * enough that the player has not stopped reading what the toast says.
 */
const NUCLEAR_FLASH_MS = 320;

/**
 * Peak shake amplitude, in pixels, baked into the CSS keyframes by the
 * `game-canvas-shake` animation. Carried on the effect so the renderer can
 * decide whether the map moves at all, and so a future quieter effect (a
 * volcano, an SDI intercept) does not have to reuse the nuke's numbers.
 */
const NUCLEAR_SHAKE_PX = 7;

/**
 * How close a blast has to land to one of the player's own cities for the
 * flash to be about them. Deliberately wider than the blast radius: the
 * mushroom cloud is what a nearby civ sees, and the flash is supposed to sell
 * that.
 */
const NUCLEAR_BLAST_RADIUS_HOME = 6;

/**
 * Localized line for a toast this router composes itself. Kept as a thin
 * wrapper so the call sites read as prose and so a missing key still falls
 * back to English rather than throwing mid-event.
 */
const tEspionage = (key: string, params?: Record<string, string | number>): string =>
  t(key as Parameters<typeof t>[0], params);

/** English fallback when a key is somehow absent. */
const tEspionageFallback = (fallback: string): string => fallback;

/** English tech name for an id, used as `tTechName`'s fallback. */
const techNameFor = (techId: string): string =>
  TECHNOLOGIES_DATA.find((tech) => tech.id === techId)?.name ?? techId;

export class EngineEventRouter {
  private gameEngine: GameEngine;
  private actions = useGameStore.getState().actions;
  private lastQueueLengths: Map<number, number> = new Map();
  private endTurnPromptShown: Set<number> = new Set();
  /** Set once the auto-end check asked the player to pick a research, so the
   *  "no research selected" prompt is not repeated on every check. Cleared as
   *  soon as a research is selected (or nothing is left to research). */
  private researchPromptedForGap = false;
  /**
   * Cities the auto-end check already pointed out as having nothing in
   * production this turn, so the city details modal is only forced open once.
   */
  private idleCityPrompted: Set<string> = new Set();
  /**
   * Game turn a per-turn movement cue last fired in, keyed by `cue:unitId`.
   * A unit crossing several tiles emits one `UNIT_MOVED` per tile, and a tank
   * should rumble once per drive, not once per tile.
   */
  private lastMovementCueTurn: Map<string, number> = new Map();

  constructor(gameEngine: GameEngine) {
    this.gameEngine = gameEngine;
  }

  /** True in AI-vs-AI mode (every civilization is AI-controlled). */
  private get isAIVsAI(): boolean {
    const civs = this.gameEngine?.civilizations ?? [];
    return civs.length > 0 && civs.every((c) => !c.isHuman);
  }

  handle(eventType: string, eventData: Record<string, unknown>) {
    switch (eventType) {
      case 'TURN_START':
        this.onTurnStart(eventData);
        break;
      case 'PHASE_CHANGE':
        this.onPhaseChange(eventData);
        break;
      case 'NEW_GAME':
        this.onNewGame(eventData);
        break;
      case 'UNIT_MOVED':
        this.onUnitMoved(eventData);
        break;
      case 'COMBAT_VICTORY':
      case 'COMBAT_DEFEAT':
      case 'COMBAT_HIT':
        this.onCombat(eventType, eventData);
        break;
      case 'COMBAT_SPLASH':
        this.onSplash(eventData);
        break;
      case 'UNIT_PROMOTED':
        this.onUnitPromoted(eventData);
        break;
      case 'CITY_ATTACKED':
        this.onCityAttacked(eventData);
        break;
      case 'UNIT_PRODUCED':
      case 'UNIT_PURCHASED':
        this.onUnitCreated(eventData);
        break;
      case 'CITY_FOUNDED':
        this.onCityFounded(eventData);
        break;
      case 'CITY_CAPTURED':
      case 'CITY_DESTROYED':
      case 'CITY_JOINED':
        this.onCityOwnership(eventType, eventData);
        break;
      case 'CIVILIZATION_ELIMINATED':
        this.onCivilizationEliminated(eventData);
        break;
      case 'CITY_PRODUCTION_CHANGED':
        this.onCityProductionChanged(eventData);
        break;
      case 'CITY_QUEUE_UPDATED':
        this.onCityProductionChanged(eventData);
        break;
      case 'TURN_PROCESSED':
        this.onTurnProcessed();
        break;
      case 'AI_FINISHED':
        this.onAIFinished();
        break;
      case 'IMPROVEMENT_BUILT':
        this.onImprovementBuilt(eventData);
        break;
      case 'FISH_DELIVERED':
        this.onFishDelivered(eventData);
        break;
      case 'TRADE_SHIP_ROUTE_ESTABLISHED':
        this.onTradeShipRouteEstablished(eventData);
        break;
      case 'TRADE_SHIP_ARRIVAL':
        this.onTradeShipArrival(eventData);
        break;
      case 'TRADE_SHIP_SUNK':
        this.onTradeShipSunk(eventData);
        break;
      case 'AUTO_END_TURN':
        this.onAutoEndTurn(eventData);
        break;
      case 'CHECK_AUTO_END_TURN':
        this.onCheckAutoEndTurn();
        break;
      case 'CITY_PRODUCTION_IDLE':
        this.onCityProductionIdle(eventData);
        break;
      case 'CITY_STARVED':
        this.onCityStarved(eventData);
        break;
      case 'CITY_DISORDER':
        this.onCityDisorder(eventData);
        break;
      case 'CITY_DISASTER':
        this.onCityDisaster(eventData);
        break;
      case 'RESEARCH_AUTO_SELECTED':
        this.onResearchAutoSelected(eventData);
        break;
      case 'TURN_END_CONFIRMATION_NEEDED':
        this.onTurnEndConfirmationNeeded();
        break;
      case 'TURN_END':
        this.onTurnEnd(eventData);
        break;
      case 'AI_CLEAR_HIGHLIGHTS':
        this.onAIClearHighlights(eventData);
        break;
      case 'CITY_PRODUCTION_PHASE':
        this.onCityProductionPhase(eventData);
        break;
      case 'RESEARCH_PHASE':
        this.onResearchPhase(eventData);
        break;
      case 'TECH_RESEARCHED':
        this.onTechResearched(eventData);
        break;
      case 'PLAYER_REGISTERED':
        this.onPlayerRegistered(eventData);
        break;
      case 'UNIT_SKIPPED':
        this.onUnitSkipped(eventData);
        break;
      case 'UNIT_SLEPT':
      case 'UNIT_FORTIFIED':
      case 'UNIT_UNFORTIFIED':
      case 'UNIT_WOKE':
        this.releaseSpentUserSelection();
        break;
      case 'UNIT_DEFEATED':
        this.releaseSpentUserSelection();
        // The statistics screen reports how many units a civ has lost, so the
        // engine has to be told here rather than deriving it later: by the time
        // the screen opens the dead unit is already out of `engine.units`.
        this.gameEngine?.recordUnitDefeated?.(
          eventData?.unit as { id?: string; civilizationId?: number },
        );
        break;
      case 'AI_TARGET_HIGHLIGHT':
        this.onAITargetHighlight(eventData);
        break;
      case 'UNIT_QUEUE_INIT':
        this.onUnitQueueInit(eventData);
        break;
      case 'UNIT_QUEUE_ADVANCE':
        this.onUnitQueueAdvance(eventData);
        break;
      case 'UNIT_QUEUE_CHANGE':
        this.onUnitQueueChange(eventData);
        break;
      case 'SELECT_QUEUE_UNIT':
        this.onSelectQueueUnit(eventData);
        break;
      case 'WAR_DECLARED':
        this.onWarDeclared(eventData);
        break;
      case 'PEACE_MADE':
        this.onPeaceMade(eventData);
        break;
      case 'DIPLOMACY_EVENT':
        this.onDiplomacyEvent(eventData);
        break;
      case 'ALLIANCE_BROKEN':
        this.onAllianceBroken(eventData);
        break;
      case 'CEASEFIRE_SIGNED':
        this.onCeasefireSigned(eventData);
        break;
      case 'ALLIANCE_FORMED':
        this.onAllianceFormed(eventData);
        break;
      case 'UNIT_BRIBED':
        this.onUnitBribed(eventData);
        break;
      case 'BRIBE_REPORTED':
        this.onBribeReported(eventData);
        break;
      case 'BRIBE_REFUSED':
        this.onBribeRefused(eventData);
        break;
      case 'AI_DIPLOMACY_OFFER':
        this.onAIDiplomacyOffer(eventData);
        break;
      case 'TEAM_PLAN_CHANGED':
        this.onTeamPlanChanged(eventData);
        break;
      case 'NOMAD_SIGHTED':
        // The strangers are on the map and in the store — say so once.
        if (!this.isAIVsAI) notify('info', t('nomad.sighted'));
        this.syncState();
        break;
      case 'NOMAD_PARLEY':
        this.onNomadParley(eventData);
        break;
      case 'NOMAD_CITY_OFFER':
        // The nomad market tables its offer — same audience machinery as the
        // parley (clan speaker, lead line, doors), so route it identically.
        this.onNomadParley(eventData);
        break;
      case 'NOMAD_GROUP_HIRED':
        // A court bought ONE GROUP off the tribe — news worth a MODAL, not
        // a toast: the player has to see their problem change uniform. It
        // rides the same audience machinery as the parley, as a greeting:
        // nothing to decide, one button to read it and close it.
        this.onNomadParley(eventData);
        break;
      case 'NOMAD_DEPARTED': {
        // Only a departure FROM YOUR COURT is news to you — the tribe
        // riding on from a rival's gate is their business (the store syncs
        // either way: the units really did move).
        const from = Number((eventData as { from?: unknown })?.from);
        const humanId = this.gameEngine.gameSettings?.humanPlayerIds?.[0];
        const yours = !Number.isFinite(from) || from === humanId;
        if (!this.isAIVsAI && yours) notify('info', t('nomad.departed'));
        this.syncState();
        break;
      }
      case 'NOMAD_RESOLVED':
        // The player answered the parley: gold, techs and (on a hire) unit
        // owners changed — push it all into the store.
        this.syncState();
        break;
      case 'NOMAD_ANGRY':
        // First blood was drawn: the camp wakes and starts making trouble.
        if (!this.isAIVsAI) notify('warning', t('nomad.angry'));
        this.syncState();
        break;
      case 'NOMAD_RAID':
        // Plunder is too big for a toast: a BLOCKING card at the city that
        // was hit, with the camera taken there first.
        this.onNomadRaid(eventData);
        this.syncState();
        break;
      case 'NOMAD_RETURN_GIFT':
        if (!this.isAIVsAI) notify('success', t('nomad.return.gift'));
        this.syncState();
        break;
      case 'NOMAD_SPLIT':
        // The camp outgrew its fire and divided: one tribe, two tents — the
        // world just got busier, so the store re-syncs.
          notify('info', t('nomad.split', {
            count: Number((eventData as { count?: unknown })?.count ?? 0),
          }));
        this.syncState();
        break;
      case 'NOMAD_BRIBE':
        // One of the player's troops took the nomads' gold — ownership and
        // the treasury both moved, so push everything into the store.
        if (!this.isAIVsAI) {
          notify('warning', t('nomad.bribe', {
            gold: Number((eventData as { gold?: unknown })?.gold ?? 0),
          }));
        }
        this.syncState();
        break;
      case 'NOMAD_ROUTE':
        // A bazaar arrived (or the friends opened a route): the unit is
        // spent and the route starts paying.
        if (!this.isAIVsAI) {
          notify('info', t('nomad.route', {
            city: String((eventData as { city?: unknown })?.city ?? ''),
            routes: Number((eventData as { routes?: unknown })?.routes ?? 0),
            limit: Number((eventData as { limit?: unknown })?.limit ?? 0),
          }));
        }
        this.syncState();
        break;
      case 'NOMAD_STRATEGY': {
        // The tribe changed its mind — announce WHICH way it turned, so the
        // player gets to watch the nomads strategize over time.
        const stance = String((eventData as { stance?: unknown })?.stance ?? '');
        if (!this.isAIVsAI && isNomadStance(stance)) {
          notify('info', t(`nomad.strategy.${stance}`));
        }
        this.syncState();
        break;
      }
      case 'NOMAD_KNOWLEDGE':
        // The brokered sale moved a tech, the buyer's gold and the chest.
        if (!this.isAIVsAI) {
          notify('info', t('nomad.knowledge', {
            tech: String((eventData as { tech?: unknown })?.tech ?? ''),
            civ: String((eventData as { civ?: unknown })?.civ ?? ''),
            gold: Number((eventData as { gold?: unknown })?.gold ?? 0),
          }));
        }
        this.syncState();
        break;
      case 'NOMAD_MIGRATED':
        // The camp struck tents and joined the barbarians' new city — a
        // huge illustrated chronicle card, not a passing toast.
        if (!this.isAIVsAI) {
          this.actions.queueStory({
            storyId: 'nomadMigration',
            params: { city: String((eventData as { city?: unknown })?.city ?? '') },
          });
        }
        this.syncState();
        break;
      case 'NOMAD_MONEY_REQUEST':
        // A broke tribe's plea — same audience machinery as the parley.
        this.onNomadParley(eventData);
        break;
      case 'EMBASSY_ESTABLISHED':
        this.onEmbassyEstablished(eventData);
        break;
      case 'ESPIONAGE_RESULT':
        this.onEspionageResult(eventData);
        break;
      case 'VILLAGE_RESULT':
        this.onVillageResult(eventData);
        break;
      case 'UNIT_REMOVED':
        this.onUnitRemoved();
        break;
      case 'UNIT_DISBANDED':
        this.onUnitDisbanded(eventData);
        break;
      case 'NUCLEAR_STRIKE':
        this.onNuclearStrike(eventData);
        break;
      case 'NUCLEAR_INTERCEPTED':
        this.onNuclearIntercepted(eventData);
        break;
      case 'NUCLEAR_MELTDOWN':
        this.onNuclearMeltdown(eventData);
        break;
      case 'TRADE_ROUTE_ESTABLISHED':
        this.onTradeRouteEstablished(eventData);
        break;
      case 'BUILDING_COMPLETED':
      case 'BUILDING_PURCHASED':
        this.onBuildingCompleted(eventData);
        break;
      case 'WONDER_COMPLETED':
        this.onWonderCompleted(eventData);
        break;
      case 'WONDER_PRODUCTION_CONFLICT':
        this.onWonderProductionConflict(eventData);
        break;
      case 'GAME_LOG':
        debugLog('[EngineEventRouter] GAME_LOG:', eventData);
        break;
      case 'HANDOFF':
        this.onHandoff(eventData);
        break;
        default:
        debugLog('Unhandled game engine event:', eventType, eventData);
    }
  }

  /**
   * Hotseat handoff: show the "pass the device" overlay so the next human
   * player can take the seat without screen-peeking.
   */
  private onHandoff(eventData: Record<string, unknown>): void {
    const actions = this.gameEngine?.storeActions;
    if (actions?.updateUIState) {
      actions.updateUIState({
        hotseatHandoff: {
          playerId: Number(eventData.playerId ?? 0),
          playerName: String(eventData.playerName ?? ''),
          leader: String(eventData.leader ?? ''),
          color: String(eventData.color ?? '#888'),
        },
      });
    }
  }

  /**
   * A village (goody hut) was encountered. Always refresh the store from the
   * engine (units, cities, civs, techs, gold may all have changed regardless
   * of who triggered it), and open the village-result modal only for the
   * human player. AI hut outcomes now visibly take effect in the UI.
   */
  private onVillageResult(eventData: Record<string, unknown>): void {
    // Always refresh — the engine applied the outcome (gold, tech, units,
    // cities) and the store must reflect it even when an AI triggered the hut.
    this.actions.updateMap?.(this.gameEngine.map);
    this.actions.updateUnits?.(this.gameEngine.getAllUnits());
    this.actions.updateCities?.(this.gameEngine.getAllCities());
    this.actions.updateCivilizations?.(this.gameEngine.civilizations);
    this.actions.updateTechnologies?.(this.gameEngine.technologies);

    // The result modal only opens for the human player's own encounters.
    if (this.isAIVsAI) return;
    if (eventData.civId !== HUMAN_PLAYER_ID) return;

    const d = eventData as {
      outcome: VillageOutcome;
      civId: number;
      col: number;
      row: number;
      cityName: string;
      techId: string;
      techName: string;
      goldAmount: number;
      unitType: string;
      unitName: string;
      barbarianCount: number;
      destroyed: boolean;
    };

    this.actions.showVillageResult?.({
      outcome: d.outcome,
      civId: d.civId,
      col: d.col,
      row: d.row,
      cityName: d.cityName,
      techId: d.techId,
      techName: d.techName,
      goldAmount: d.goldAmount,
      unitType: d.unitType,
      unitName: d.unitName,
      barbarianCount: d.barbarianCount,
      destroyed: d.destroyed,
    });
  }

  private onTurnStart(_eventData: Record<string, unknown>) {
    const active = this.gameEngine.activePlayer;
    const civ = this.gameEngine.civilizations?.[active];
    debugLog('[EngineEventRouter] TURN_START for player', active, civ?.name);

    // Trigger top-bar flash animation on every turn start
    this.actions.incrementTurnFlash();
    
    const tm = this.gameEngine.roundManager;
    const tmWithRegister = tm as { registerPlayer?: (id: number) => void };
    
    if (civ?.isHuman) {
      if (tmWithRegister && typeof tmWithRegister.registerPlayer === 'function') {
        debugLog('[EngineEventRouter] Registering human player', active);
        tmWithRegister.registerPlayer(active);
      } else {
        console.warn('[EngineEventRouter] TurnManager not found or registerPlayer not available');
      }
    }

    // Re-enable the end turn button at the start of each turn
    this.actions.setTurnButtonDisabled(false);
    this.lastQueueLengths.delete(active);
    this.endTurnPromptShown.delete(active);
    // A new turn may legitimately look at every city's production again.
    if (civ?.isHuman) this.idleCityPrompted.clear();

    // Sync the store's active player / turn with the engine. Without this the
    // store kept whatever it was initialized with (usually the human), so
    // turn-dependent UI (movement mode, fog, auto-end) ran for the wrong
    // player during AI turns.
    this.actions.updateGameState({
      activePlayer: active,
      currentTurn: this.gameEngine.currentTurn,
      currentYear: this.gameEngine.currentYear,
    });

    // Refresh visibility for the current player so the minimap and main view
    // reflect the correct per-player fog of war on turn start
    this.actions.updateVisibility();

    // Move the camera to the active player's first actionable unit (or capital).
    // In hotseat mode this is critical: without it the camera stays wherever the
    // previous player left it, often on a tile that is now black (fogged for the
    // new player). focusOnNextUnit uses the same visibility rule so it never
    // lands the camera on a tile the current player cannot see.
    if (civ?.isHuman) {
      this.actions.focusOnNextUnit();
    }

    // A selection preserved across the turn boundary must not survive its unit:
    // if the unit died during the AI turns, clear the (user-held) selection.
    const selectedId = useGameStore.getState().gameState.selectedUnit;
    if (selectedId && !this.gameEngine.units.some((u) => u.id === selectedId && u.isDefeated !== true)) {
      debugLog(`[SELECTION] Clearing preserved selection ${selectedId} — unit no longer exists`);
      this.actions.selectUnit(null, 'user');
    }
  }

  private onPhaseChange(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] PHASE_CHANGE:', eventData);
    this.actions.updateGameState({ currentTurn: useGameStore.getState().gameState.currentTurn });
  }

  private onNewGame(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] NEW_GAME: Updating map and initial visibility');
    this.lastQueueLengths.clear();
    this.endTurnPromptShown.clear();
    this.lastMovementCueTurn.clear();
    // A fresh game starts with a clean dev overlay — markers from the last
    // run must not bleed onto the new map.
    clearAiTargetMarkers();
    (eventData.civilizations as Civilization[]).forEach((civ: Civilization, index: number) => {
      if (!civ.capital) {
        const firstCity = (eventData.cities as City[]).find((c: City) => c.civilizationId === index);
        if (firstCity) civ.capital = firstCity;
      }
    });
    this.actions.updateCivilizations(eventData.civilizations as Civilization[]);
    this.actions.updateMap(eventData.map);
    this.actions.updateUnits(eventData.units as Unit[]);
    this.actions.updateCities(eventData.cities as City[]);
    this.actions.updateTechnologies(eventData.technologies as Technology[]);
    this.actions.updateVisibility();
    this.actions.startGame();
  }

  private onUnitMoved(eventData: Record<string, unknown>) {
    const moved = (eventData && eventData.unit ? eventData.unit : null) as Unit | null;
    // Capture the unit's tile BEFORE the store updates, so a visible AI move can
    // be glided from its previous tile to the new one (human units are animated
    // by MoveAnimator and don't need this).
    const prevStoreUnit = moved ? useGameStore.getState().units.find(u => u.id === moved.id) : undefined;
    const fromCol = prevStoreUnit?.col ?? moved?.col ?? 0;
    const fromRow = prevStoreUnit?.row ?? moved?.row ?? 0;

    // The player's own armour and aircraft announce themselves. This runs
    // before the store refresh on purpose: `fromCol`/`fromRow` are still the
    // tile the unit left, which is what decides whether an aircraft was
    // launching from a base.
    this.playMovementCue(moved, fromCol, fromRow);

    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateVisibility();
    // In AI-vs-AI mode don't follow AI moves — no auto-selection or camera
    // centering between players (the board still updates above).
    if (this.isAIVsAI) return;
    if (moved) {
      const movesLeft = moved.movesRemaining || 0;
      // Follow a visible enemy action: pan the camera to it first. The glide
      // below waits for the camera (CameraGlideGate), so the unit does not
      // start moving before the player can actually see the tile.
      const isEnemyAction =
        moved.civilizationId !== HUMAN_PLAYER_ID
        && this.isUnitVisibleToHuman(moved)
        && this.isTileVisibleToHuman(fromCol, fromRow);
      if (isEnemyAction) {
        // Camera follows the enemy action itself. `focusOnNextUnit` is skipped
        // below so the camera does not immediately swing to a different unit
        // while this one animates.
        this.actions.focusCameraOnTile(moved.col, moved.row);
      }
      if (movesLeft > 0) {
        // Only auto-select the moved unit when it is the human player's own
        // unit, or an enemy/AI unit the human can currently see. Hidden enemy
        // movement must not be revealed through the selection panel.
        if (this.isUnitVisibleToHuman(moved)) {
          this.actions.selectUnit(moved.id);
        }
      } else if (!isEnemyAction) {
        // The moved unit is done: release a spent hand-made selection so the
        // auto turn manager (queue focus / next-unit selection) resumes.
        this.releaseSpentUserSelection();
        // focusOnNextUnit applies the same visibility rule before moving the camera.
        this.actions.focusOnNextUnit();
      }
      // Glide any AI unit the human can currently see (human units are handled by MoveAnimator).
      this.glideVisibleAIMove(moved, fromCol, fromRow);
    }
  }

  /**
   * The movement cues: a tank's tracks, mech. Inf. grinding along beside it,
   * an aircraft rolling off a runway.
   *
   * The player's own units only. The AI drives tanks, walks mech. Inf. and
   * flies sorties all turn long, and its bookkeeping is not sound design — the
   * same rule `unitDisbanded` follows. All three cues are rate-limited to once
   * per unit per turn by {@link playOncePerTurn}.
   */
  private playMovementCue(unit: Unit | null, fromCol: number, fromRow: number): void {
    if (!unit || unit.isDefeated) return;
    if (unit.civilizationId !== HUMAN_PLAYER_ID) return;

    if (unit.type === UNIT_TYPES.CHARIOT || unit.type === UNIT_TYPES.KNIGHTS || unit.type === UNIT_TYPES.CAVALRY) {
      this.playOncePerTurn('horseUnitMoves', unit.id);
      return;
    }

    if (unit.type === UNIT_TYPES.TANK) {
      this.playOncePerTurn('tankMove', unit.id);
      return;
    }

    // Mech. Inf. gets its own voice rather than borrowing the tank's: the two
    // ride side by side in the same column, and one rumble for both would make
    // a player field of armour sound like a single vehicle.
    if (unit.type === UNIT_TYPES.MECH_INF) {
      this.playOncePerTurn('mechInfMove', unit.id);
      return;
    }

    // An aircraft only "launches" when it leaves a base it was sitting on. A
    // takeoff cue on each of a fighter's ten sortie tiles would be absurd.
    if (UNIT_PROPERTIES[unit.type]?.type !== 'air') return;
    if (!this.isAirBaseTile(unit, fromCol, fromRow)) return;
    this.playOncePerTurn('airUnitLaunch', unit.id);
  }

  /**
   * Whether a tile can base one of `unit`'s aircraft: one of its own cities,
   * or one of its own carriers.
   *
   * A carrier is checked even though the hull cannot stow an aircraft yet
   * (`canLoadFerry` only lifts a Nuclear warhead onto a Submarine) — the
   * carrier is the other half of Civ1's basing rule, and a jet that starts a
   * turn on a carrier tile should take off from it the moment that lands.
   */
  private isAirBaseTile(unit: Unit, col: number, row: number): boolean {
    const city = this.gameEngine.getCityAt?.(col, row);
    if (city && city.civilizationId === unit.civilizationId) return true;
    return (this.gameEngine.units ?? []).some((other) => (
      !other.isDefeated
      && other.civilizationId === unit.civilizationId
      && other.type === UNIT_TYPES.CARRIER
      && other.col === col
      && other.row === row
    ));
  }

  /**
   * Play `cue` for `unitId` at most once per game turn.
   *
   * Movement arrives as one event per tile crossed, so without this a
   * three-tile tank drive would play its rumble three times over itself.
   */
  private playOncePerTurn(cue: SfxCue, unitId: string): void {
    const turn = useGameStore.getState().gameState.currentTurn;
    const key = `${cue}:${unitId}`;
    if (this.lastMovementCueTurn.get(key) === turn) return;
    this.lastMovementCueTurn.set(key, turn);
    playSfx(cue);
  }

  /**
   * Release a hand-made selection once the selected unit can no longer act
   * (no moves, sleeping, fortified, skipped, done, dead or gone). The
   * user-selection lock exists so the engine never steals a selection the
   * player made by hand — but while it is held the automatic next-unit focus
   * and the end-turn flow are suppressed. A spent unit must therefore let the
   * lock go so the auto turn manager keeps running. During another player's
   * turn the lock is kept (the human's unit will get its moves back).
   */
  private releaseSpentUserSelection(): void {
    const state = useGameStore.getState();
    if ((state.gameState.selectionOrigin ?? null) !== 'user') return;
    const selectedId = state.gameState.selectedUnit;
    if (!selectedId) {
      // A dangling user lock without a unit: release it.
      this.actions.updateGameState({ selectionOrigin: null });
      return;
    }
    const unit = this.gameEngine?.units?.find((u) => u.id === selectedId);
    const activeIsHuman = this.gameEngine?.activePlayer === HUMAN_PLAYER_ID;
    const spent = !unit
      || unit.isDefeated === true
      || (activeIsHuman && (
        (unit.movesRemaining || 0) <= 0
        || unit.isSleeping === true
        || unit.isFortified === true
        || unit.isSkipped === true
        || unit.areTurnsDone === true
      ));
    if (spent) {
      debugLog(`[SELECTION] Releasing spent user selection ${selectedId} (${unit?.type ?? 'gone'}) — auto turn manager resumes`);
      this.actions.updateGameState({ selectionOrigin: null });
    }
  }

  /**
   * Whether a unit should be revealed/followed by the UI: either the human
   * player's own unit, or an enemy/AI unit whose tile the human can currently
   * see (fog of war). Dev mode reveals everything.
   */
  private isUnitVisibleToHuman(unit: { civilizationId: number; col: number; row: number }): boolean {
    const state = useGameStore.getState();
    if (state.settings?.devMode) return true;
    if (unit.civilizationId === HUMAN_PLAYER_ID) return true;
    return this.isTileVisibleToHuman(unit.col, unit.row);
  }

  /** Civilization colour used for a unit's damage popup. */
  private civColor(civId?: number): string | undefined {
    if (civId == null) return undefined;
    return this.gameEngine.civilizations?.[civId]?.color;
  }

  /** Whether a tile is currently within the human player's field of view. */
  private isTileVisibleToHuman(col: number, row: number): boolean {
    const state = useGameStore.getState();
    if (state.settings?.devMode) return true;
    const mapWidth = state.map?.width ?? 0;
    if (!mapWidth) return false;
    const index = row * mapWidth + col;
    return !!state.map?.visibility?.[index];
  }

  /**
   * Whether a civilization fights on the human's side: the human player
   * themselves, or a locked teammate (fixed alliances). Combat toasts, battle
   * reports and attack sounds key off this so the player is alerted when their
   * *team* is attacked, not only when civ 0 is literally in the fight.
   */
  private isHumanSide(civId?: number): boolean {
    if (civId == null) return false;
    if (civId === HUMAN_PLAYER_ID) return true;
    return this.gameEngine.teamManager?.isTeammate(HUMAN_PLAYER_ID, civId) ?? false;
  }

  /**
   * True while the player holds a selection they made by hand (a city they
   * opened, a unit they clicked). Engine-driven selection and camera focus must
   * not steal it — that is what made a unit appear right after a city click.
   */
  private isUserSelectionActive(): boolean {
    return (useGameStore.getState().gameState.selectionOrigin ?? null) === 'user';
  }

  /**
   * Resolve a movement-animation duration for AI moves (0 = instant).
   *
   * Uses `enemyAnimationSpeed` so enemy movement can be tuned independently of
   * the player's own animation speed. Always 0 in AI-vs-AI mode (nobody is
   * watching) so simulated turns stay fast.
   */
  private aiAnimationDuration(base: number): number {
    const settings = useGameStore.getState().settings;
    if (this.isAIVsAI) return 0;
    if (!settings.enableAnimations || settings.enemyAnimationSpeed <= 0) return 0;
    return Math.round(base * settings.enemyAnimationSpeed);
  }

  /** Glide a visible AI unit from its previous tile to its committed tile. */
  private glideVisibleAIMove(unit: Unit, fromCol: number, fromRow: number): void {
    if (unit.civilizationId === HUMAN_PLAYER_ID) return;
    if (!this.isUnitVisibleToHuman(unit)) return;
    // Only animate a move the player could already see: gliding in from a
    // fogged tile would draw the unit on top of unexplored/remembered terrain.
    if (!this.isTileVisibleToHuman(fromCol, fromRow)) return;
    const duration = this.aiAnimationDuration(250);
    if (duration <= 0) return;

    // Wait for the camera to reach the unit, then animate. Tracking the whole
    // chain lets the AI turn's `awaitPendingAnimations()` wait for both.
    const run = async () => {
      if (isCameraGliding()) await awaitCameraGlide();
      const id = `ai-move-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      this.actions.addMovementAnimation({
        id, unitId: unit.id, fromCol, fromRow,
        toCol: unit.col, toRow: unit.row,
        startTime: performance.now(), duration,
      });
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          this.actions.removeMovementAnimation(id);
          resolve();
        }, duration + 60);
      });
    };
    trackAIAnimation(run());
  }

  /** Lunge a visible AI attacker toward the defender; recoil if it didn't advance. */
  private animateAIAttacker(attacker: Unit, defender: Unit, fromCol: number, fromRow: number): void {
    if (attacker.civilizationId === HUMAN_PLAYER_ID) return;
    if (!this.isUnitVisibleToHuman(attacker)) return;
    // Same rule as movement: never animate a fighter the player cannot see.
    if (!this.isTileVisibleToHuman(fromCol, fromRow)) return;
    const lungeDuration = this.aiAnimationDuration(300);
    if (lungeDuration <= 0) return;

    const advanced = attacker.col === defender.col && attacker.row === defender.row;
    const run = async () => {
      if (isCameraGliding()) await awaitCameraGlide();
      const lungeId = `ai-lunge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      this.actions.addMovementAnimation({
        id: lungeId, unitId: attacker.id, fromCol, fromRow,
        toCol: defender.col, toRow: defender.row,
        startTime: performance.now(), duration: lungeDuration,
      });

      // When the lunge finishes, remove it and, if the attacker didn't advance
      // (it was repelled / lost), recoil it back to its actual tile.
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          this.actions.removeMovementAnimation(lungeId);
          if (advanced || (attacker as Unit).isDefeated) {
            resolve();
            return;
          }
          const recoilDuration = this.aiAnimationDuration(250);
          if (recoilDuration <= 0) {
            resolve();
            return;
          }
          const recoilId = `ai-recoil-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          this.actions.addMovementAnimation({
            id: recoilId, unitId: attacker.id,
            fromCol: defender.col, fromRow: defender.row,
            toCol: attacker.col, toRow: attacker.row,
            startTime: performance.now(), duration: recoilDuration,
          });
          setTimeout(() => {
            this.actions.removeMovementAnimation(recoilId);
            resolve();
          }, recoilDuration + 60);
        }, lungeDuration + 10);
      });
    };
    trackAIAnimation(run());
  }

  private onCombat(eventType: string, eventData: Record<string, unknown>) {
    const attacker = eventData?.attacker as Unit | undefined;
    const defender = eventData?.defender as Unit | undefined;

    // Capture pre-combat health from the store (before updateUnits) so the HP
    // bar can tween from its old value to the new one.
    const preStore = useGameStore.getState().units;
    const preAttacker = attacker ? preStore.find(u => u.id === attacker.id) : undefined;
    const preDefender = defender ? preStore.find(u => u.id === defender.id) : undefined;

    // Damage is part of the combat event payload (the engine resolved the
    // round through CombatSystem). Fall back to the pre-store health delta for
    // older event sources.
    const attackerHealthBefore = preAttacker?.health ?? attacker?.health ?? 100;
    const attackerHealthAfter = attacker?.health ?? 100;
    const defenderHealthBefore = preDefender?.health ?? defender?.health ?? 100;
    const defenderHealthAfter = defender?.health ?? 100;
    const attackerDamage = (eventData.attackerDamage as number | undefined)
      ?? Math.max(0, attackerHealthBefore - attackerHealthAfter);
    const defenderDamage = (eventData.defenderDamage as number | undefined)
      ?? Math.max(0, defenderHealthBefore - defenderHealthAfter);

    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateVisibility();
    // Only toast fights that involve the human player (or a fight of another
    // civ's units — e.g. an AI battle) should be suppressed. The message is
    // built by the same CombatSystem that resolved the round, so the numbers
    // always match what happened.
    const attackerHumanSide = this.isHumanSide(attacker?.civilizationId);
    const defenderHumanSide = this.isHumanSide(defender?.civilizationId);
    // Route the toast to the human whenever their own side (them or a locked
    // teammate) is in the fight, so an ally's battle is announced too. A fight
    // between two other civs still falls back to the old "first party" routing
    // (which addNotification then filters away from the human).
    const combatCivId = (attackerHumanSide || defenderHumanSide)
      ? HUMAN_PLAYER_ID
      : humanOrFirst(attacker?.civilizationId, defender?.civilizationId);
    const combatKind: CombatEventKind = eventType === 'COMBAT_VICTORY'
      ? 'victory'
      : eventType === 'COMBAT_HIT' ? 'hit' : 'defeat';
    const combatType = combatKind === 'victory' ? 'success' : combatKind === 'hit' ? 'info' : 'warning';
    const attackerName = attacker?.name || attacker?.type || 'Attacker';
    const defenderName = defender?.name || defender?.type || 'Defender';
    notify(
      combatType,
      CombatSystem.describeUnitRound(combatKind, attackerName, defenderName, {
        attackerDamage,
        defenderDamage,
      }),
      combatCivId,
    );

    // A decisive round (a unit was destroyed) that the human player was part
    // of also gets a full battle report. Non-lethal rounds and AI-only fights
    // stay toasts — the modal would be noise there.
    const defenderDestroyed = eventType === 'COMBAT_VICTORY';
    const attackerDestroyed = eventType !== 'COMBAT_VICTORY' && (attacker?.health ?? 1) <= 0;
    const humanAttacker = attackerHumanSide;
    const humanInvolved = attackerHumanSide || defenderHumanSide;

    // The blow, or the death that followed it. Gated on the human being in
    // the fight for the same reason the toasts are: two AI armies clashing
    // off-screen must not fill a quiet turn with noise, and an AI-vs-AI
    // spectator run would otherwise play every round of every war.
    if (humanInvolved) {
      const destroyed = defenderDestroyed || attackerDestroyed;
      // The blow follows the attacker, not a ladder: torpedoes for submarines,
      // naval guns for surface warships, an attack run for aircraft, a machine
      // gun burst for Mech. Inf., and a plain impact for everything else. The
      // mapping lives in one tested helper (`unitAttackCue`) instead of an
      // if/else chain at every call site.
      const attackerProps = (attacker?.type ? UNIT_PROPERTIES[attacker.type] : undefined) as
        | { naval?: boolean; type?: string }
        | undefined;
      const isTorpedo = attacker?.type === UNIT_TYPES.SUBMARINE;
      const blow = unitAttackCue(
        isTorpedo,
        attackerProps?.naval === true && !isTorpedo,
        attackerProps?.type === 'air',
        // The machine-gun recording is Mech. Inf.'s alone. Handing it to any
        // other attacker would put a burst of automatic fire in a legion's
        // hands, so this test is asked of the unit type and nothing else.
        attacker?.type === UNIT_TYPES.MECH_INF,
      );
      if (isTorpedo) playSfx('torpedoAttack');
      if (destroyed) playSfx('unitDefeated');
      else if (!isTorpedo) playSfx(blow);
    }
    if (!this.isAIVsAI && humanInvolved && (defenderDestroyed || attackerDestroyed)) {
      const fightCity = defender ? this.gameEngine.getCityAt(defender.col, defender.row) : undefined;
      const battleCol = defender?.col ?? attacker?.col ?? 0;
      const battleRow = defender?.row ?? attacker?.row ?? 0;
      // The full battle report is only useful when the player did NOT witness
      // the fight: an on-screen, un-fogged tile already showed the combat
      // animation, so popping a modal there is noise. In that case a short
      // toast is enough and the modal is skipped entirely.
      const storage = this.gameEngine.getPlayerStorage(HUMAN_PLAYER_ID);
      const fogIndex = battleRow * (this.gameEngine.map?.width ?? 0) + battleCol;
      const fogged = !storage || storage.visibility[fogIndex] !== true;
      const camera = useGameStore.getState().camera;
      const viewport = getGameViewport();
      const screenX = ((battleCol + 0.5) * TILE_SIZE - camera.x) * camera.zoom;
      const screenY = ((battleRow + 0.5) * TILE_SIZE - camera.y) * camera.zoom;
      const onScreen = screenX >= 0 && screenX <= viewport.width && screenY >= 0 && screenY <= viewport.height;
      const witnessed = onScreen && !fogged;
      if (witnessed) {
        const attackerLabel = attackerName || attacker?.type || 'unit';
        const defenderLabel = defenderName || defender?.type || 'unit';
        const citySuffix = fightCity ? ` (${fightCity.name})` : '';
        const outcome = defenderDestroyed || attackerDestroyed ? 'destroyed' : 'damaged';
        notify('warning', `${attackerLabel} vs ${defenderLabel}${citySuffix} — ${outcome}`, HUMAN_PLAYER_ID);
      } else {
      this.actions.queueCombatReport({
        kind: humanAttacker ? (defenderDestroyed ? 'victory' : 'defeat') : (attackerDestroyed ? 'victory' : 'defeat'),
        attackerName,
        attackerType: attacker?.type ?? 'unit',
        attackerCivId: attacker?.civilizationId ?? -1,
        defenderName,
        defenderType: defender?.type ?? 'unit',
        defenderCivId: defender?.civilizationId ?? -1,
        attackerHealthAfter,
        defenderHealthAfter,
        attackerDamage,
        defenderDamage,
        attackerSurvived: !!eventData.attackerSurvived,
        defenderSurvived: !!eventData.defenderSurvived,
        col: defender?.col ?? attacker?.col ?? 0,
        row: defender?.row ?? attacker?.row ?? 0,
        cityName: fightCity?.name,
      });
      }
    }

    // Record a combat animation: a cloud appears at the defender's tile, the
    // HP bars tween, the damage numbers float up, and the survivor fades back
    // in (2 seconds total).
    if (attacker && defender) {
      const id = `combat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const animation = {
        id,
        attackerId: attacker.id,
        defenderId: defender.id,
        attackerCol: (eventData.attackerFromCol as number) ?? attacker.col,
        attackerRow: (eventData.attackerFromRow as number) ?? attacker.row,
        defenderCol: defender.col,
        defenderRow: defender.row,
        attackerSurvived: !!eventData.attackerSurvived,
        defenderSurvived: !!eventData.defenderSurvived,
        startTime: performance.now(),
        duration: 800, // Cloud blinks for 0.8s
        deathFadeDuration: 450, // the destroyed unit fades out fast
        attackerHealthBefore,
        attackerHealthAfter,
        defenderHealthBefore,
        defenderHealthAfter,
        attackerDamage,
        defenderDamage,
        // Popup colours: each side's damage number is drawn in its civ colour.
        attackerColor: this.civColor(attacker.civilizationId),
        defenderColor: this.civColor(defender.civilizationId),
      };
      // Where should the camera go for this fight? The player's own defender
      // always, or a visible AI attacker. Hidden fights get no camera move (that
      // would reveal fog).
      const isHumanDefender = this.isHumanSide(defender.civilizationId);
      const isVisibleEnemyAction =
        attacker.civilizationId !== HUMAN_PLAYER_ID
        && this.isUnitVisibleToHuman(attacker)
        && this.isTileVisibleToHuman(animation.attackerCol, animation.attackerRow);
      const focusTile = isHumanDefender || isVisibleEnemyAction
        ? { col: defender.col, row: defender.row }
        : null;
      if (focusTile) {
        this.actions.focusCameraOnTile(focusTile.col, focusTile.row);
      }

      // Wait for the camera to arrive before the fight plays out. The whole
      // chain is tracked so the AI turn waits for the camera (not just the
      // lunge), while the removal timer below keeps its usual timing.
      const startCombatVisuals = async () => {
        if (isCameraGliding()) await awaitCameraGlide();
        this.actions.addCombatAnimation(animation);
        // Animate a visible AI attacker's lunge (and recoil if it didn't advance).
        this.animateAIAttacker(attacker, defender, animation.attackerCol, animation.attackerRow);
        // Remove the animation once it has fully played out (cloud + fade).
        setTimeout(() => {
          this.actions.removeCombatAnimation(id);
          if (this.gameEngine && typeof this.gameEngine.checkAndEndTurnIfNoMoves === 'function') {
            this.gameEngine.checkAndEndTurnIfNoMoves('combat-animation-ended');
          }
        }, animation.duration + animation.deathFadeDuration + 120);
      };
      trackAIAnimation(startCombatVisuals());
    }
  }

  /**
   * Secondary splash victims of an open-ground stack hit. The engine already
   * applied the damage and emits UNIT_DEFEATED/UNIT_REMOVED for kills, so this
   * only syncs the store and toasts fights the human is part of — no modal,
   * no camera move, no extra sound (the blow cue already played).
   */
  private onSplash(eventData: Record<string, unknown>) {
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateVisibility();
    const attacker = eventData?.attacker as Unit | undefined;
    const defender = eventData?.defender as Unit | undefined;
    const splashed = (eventData?.splashed as Array<{ unitId: string; damage: number; destroyed: boolean }>) ?? [];
    if (splashed.length === 0) return;
    const byId = new Map((this.gameEngine.units ?? []).map((u) => [u.id, u]));
    const humanInvolved = this.isHumanSide(attacker?.civilizationId)
      || this.isHumanSide(defender?.civilizationId)
      || splashed.some((s) => this.isHumanSide(byId.get(s.unitId)?.civilizationId));
    if (!humanInvolved) return;
    const perVictim = splashed[0]?.damage ?? 0;
    const killed = splashed.filter((s) => s.destroyed).length;
    const killedSuffix = killed > 0 ? ` (${killed} destroyed)` : '';
    notify(
      'info',
      `💥 Splash damage: ${splashed.length} stacked unit(s) take ${perVictim} each${killedSuffix}`,
      // `humanInvolved` already guarantees the human's side is in the blast.
      HUMAN_PLAYER_ID,
    );
  }

  /**
   * A unit crossed a rank threshold (Rookie → Trained → Seasoned →
   * Battle-Hardened). Syncs the store, toasts the promotion for the human
   * player's perspective and — for the player's own units — plays a short
   * gold flourish on the map (expanding ring + floating rank name, drawn by
   * the MapRenderer).
   */
  private onUnitPromoted(eventData: Record<string, unknown>) {
    const unit = eventData?.unit as Unit | undefined;
    if (!unit) return;

    this.actions.updateUnits(this.gameEngine.getAllUnits());

    const rankName = UNIT_RANK_INFO[getUnitRank(unit)]?.name ?? 'Seasoned';
    const unitName = unit.name || unit.type || 'Unit';
    notify(
      'success',
      `★ ${unitName} promoted to ${rankName}!`,
      humanOrFirst(unit.civilizationId),
    );

    // The flourish is a player-facing reward — only the human's own units get
    // one, so AI-vs-AI promotions never light up the whole map.
    if (unit.civilizationId !== HUMAN_PLAYER_ID) return;
    // …and only the human's own promotions are heard. The AI promotes units
    // constantly through a long war, which is exactly the bookkeeping this
    // whole layer stays out of.
    this.playNewsCue('unitPromoted', unit.civilizationId);

    const effectId = `promo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.actions.addPromotionEffect({
      id: effectId,
      unitId: unit.id,
      col: unit.col,
      row: unit.row,
      rank: getUnitRank(unit),
      rankName,
      startTime: performance.now(),
      duration: 1400,
      color: this.civColor(unit.civilizationId),
    });
    setTimeout(() => {
      this.actions.removePromotionEffect(effectId);
    }, 1400 + 120);
  }

  private onUnitRemoved() {
    // A unit was removed from the engine after a delayed combat removal —
    // refresh the store so the dead unit actually disappears (the renderer
    // only hides it via isDefeated until this sync lands).
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateVisibility();
  }

  private onUnitDisbanded(eventData: Record<string, unknown>) {
    // The disbanded unit is already gone from the engine — keep the store in sync.
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    // A unit walking away is a cost the player should hear — but only their
    // own. The AI disbands constantly, and its bookkeeping is not sound design.
    const unit = eventData?.unit as Unit | undefined;
    if (unit?.civilizationId === HUMAN_PLAYER_ID) {
      playSfx('unitDisbanded');
    }
    // Disbanded units are not battle losses, and the screen says so: a civ
    // that is starving its army apart from one that is losing it are two very
    // different pictures.
    if (unit) this.gameEngine?.recordUnitDisbanded?.(unit);
    // Only surface a modal for the human player, and only for the upkeep
    // (bankruptcy) disband — manual disbands are player-initiated and need no
    // reminder.
    if (eventData?.reason !== 'upkeep_deficit') return;
    if (!unit) return;
    const civ = this.gameEngine?.civilizations?.[unit.civilizationId];
    if (civ?.isHuman !== true) return;
    this.actions.showUpkeepDisbanded({
      civId: unit.civilizationId,
      unitType: unit.type,
      unitName: unit.name || unit.type,
    });
  }

  /**
   * A warhead went off. Units, cities and (when a city was razed) the whole
   * civ list all moved, so the store is refreshed; the human gets one line
   * telling them what was hit. Deliberately does NOT move the camera — an AI
   * strike during its own turn must not yank the player off wherever they are
   * looking.
   *
   * The flash and the shake are gated exactly like the sound: only when the
   * player is the one who fired, or when the blast landed close enough to home
   * to be their problem. An AI-vs-AI detonation on the far side of the world is
   * news for the log, not a light show for the spectator, and a screen that
   * strobes every time somebody else presses the button teaches the player to
   * ignore it.
   */
  private onNuclearStrike(eventData: Record<string, unknown>) {
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateCities(this.gameEngine.getAllCities());
    this.actions.updateCivilizations(this.gameEngine.civilizations);
    this.actions.updateMap?.(this.gameEngine.map);

    const fromCivId = eventData?.fromCivId as number;
    const fromCiv = this.gameEngine.civilizations?.[fromCivId];
    const col = eventData?.col as number;
    const row = eventData?.row as number;
    const killed = (eventData?.destroyedUnitIds as string[] | undefined)?.length ?? 0;
    const razed = (eventData?.razedCityIds as string[] | undefined)?.length ?? 0;

    if (this.isNuclearStrikeNearHome(fromCivId, col, row)) {
      // The launch whistle first, then the great explosion: requested in
      // order, the SoundEngine serializes them so the boom never steps on
      // the launch. A strike nobody can see stays a log line.
      playSfx('missileLaunch');
      playSfx('nuclearStrike');
      this.actions.addVisualEffect({
        id: `nuclear-${fromCivId}-${col},${row}-${Date.now()}`,
        kind: 'nuclear-flash',
        col,
        row,
        duration: NUCLEAR_FLASH_MS,
        shake: NUCLEAR_SHAKE_PX,
      });
    }

    notify(
      'warning',
      `☢ Nuclear strike on ${col},${row}${fromCiv ? ` by ${fromCiv.name}` : ''} — `
        + `${killed} unit(s) destroyed${razed > 0 ? `, ${razed} city razed` : ''}`,
    );
  }

  /**
   * Whether a detonation is close enough to the human player's world to be
   * worth the full light-and-sound treatment.
   *
   * Two cases, mirroring each other: the player fired it themselves (a nuke
   * you launched is always your business), or the blast landed near their own
   * cities (a wall of fire on your border is also your business). Anything
   * else — the standard case in an AI-vs-AI run, where nobody is the player —
   * stays a line in the log, so the screen never strobes for a war between two
   * civilizations the human cannot act on.
   */
  private isNuclearStrikeNearHome(fromCivId: number, col: number, row: number): boolean {
    if (!Number.isFinite(col) || !Number.isFinite(row)) return false;
    if (fromCivId === HUMAN_PLAYER_ID) return true;

    const grid = this.gameEngine.squareGrid;
    // A generous margin past the blast itself: the flash is a whole-screen
    // effect, so "near" here means close enough to have seen the mushroom
    // cloud, not close enough to have been hit by it.
    const nearRadius = NUCLEAR_BLAST_RADIUS_HOME;
    for (const city of this.gameEngine.cities) {
      if (city.civilizationId !== HUMAN_PLAYER_ID) continue;
      const d = grid?.chebyshevDistance(city.col, city.row, col, row) ?? Infinity;
      if (d <= nearRadius) return true;
    }
    return false;
  }

  /**
   * A nuclear power plant went up.
   *
   * The engine has emitted `NUCLEAR_MELTDOWN` since the plants gained a
   * meltdown chance, and nothing listened: the player's own city could
   * detonate, poison every tile around it, and produce no toast, no sound and
   * no flash. The tiles do turn black with "P" labels, but that is a tile
   * indicator, not news — and it looks exactly like ordinary industrial
   * pollution. So this is where the meltdown becomes an event: a line naming
   * the city, and — because it is a nuclear explosion, and it is the player's
   * own — the same flash and rumble a warhead gets.
   */
  /**
   * An SDI battery killed an incoming warhead mid-air: the scramble, not the
   * boom. Told to the player on either side of the laser — the shield's owner
   * hears their city is safe, the firer hears their warhead is gone.
   */
  private onNuclearIntercepted(eventData: Record<string, unknown>) {
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    const fromCivId = eventData?.fromCivId as number;
    const interceptorCivId = eventData?.interceptorCivId as number;
    const cityName = (eventData?.cityName as string) ?? 'Unknown';
    if (fromCivId === HUMAN_PLAYER_ID || interceptorCivId === HUMAN_PLAYER_ID) {
      playSfx('sdiIntercept');
      const fromName = this.gameEngine.civilizations?.[fromCivId]?.name ?? 'Unknown';
      notify(
        'info',
        `🛡️ SDI intercept over ${cityName} — ${fromName}'s warhead destroyed mid-air`,
        humanOrFirst(interceptorCivId, fromCivId),
      );
    }
    this.syncState();
  }

  private onNuclearMeltdown(eventData: Record<string, unknown>) {
    this.actions.updateCities(this.gameEngine.getAllCities());
    this.actions.updateMap?.(this.gameEngine.map);

    const cityName = (eventData?.cityName as string) ?? 'Unknown';
    const col = eventData?.col as number;
    const row = eventData?.row as number;
    const civId = eventData?.civilizationId as number;
    const radius = Number(eventData?.radius ?? 3);

    // Only the human's own reactor melting down is their business — an AI's
    // power station blowing up is a line in the chronicle at most.
    if (civId === HUMAN_PLAYER_ID) {
      playSfx('nuclearStrike');
      this.actions.addVisualEffect({
        id: `meltdown-${cityName}-${Date.now()}`,
        kind: 'nuclear-flash',
        col,
        row,
        // A meltdown is a smaller, quicker fire than a warhead: half the
        // flash and half the shake, so the two are not mistaken for each other.
        duration: Math.round(NUCLEAR_FLASH_MS * 0.6),
        shake: Math.max(1, Math.round(NUCLEAR_SHAKE_PX * 0.5)),
      });
      notify(
        'error',
        t('event.nuclearMeltdown', { city: cityName, radius }) as string,
      );
    } else if (this.isNuclearStrikeNearHome(civId, col, row)) {
      notify(
        'warning',
        t('event.nuclearMeltdownAi', { city: cityName }) as string,
      );
    }
  }

  private onTradeRouteEstablished(eventData: Record<string, unknown>) {
    // The caravan is consumed and the cities got a new route — refresh the store.
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateCities(this.gameEngine.getAllCities());
    this.actions.updateVisibility();

    const home = eventData?.homeCity as { name: string } | undefined;
    const dest = eventData?.destCity as { name: string; civilizationId: number } | undefined;
    const caravan = eventData?.caravan as Unit | undefined;
    if (!home || !dest) return;

    const gold = Number(eventData?.gold ?? 0);
    const science = Number(eventData?.science ?? 0);
    notify('success', `Trade route: ${home.name} → ${dest.name} (+${gold} gold, +${science} science)`, humanOrFirst(caravan?.civilizationId, dest.civilizationId));
    // Only the player's own caravans are heard arriving. AI trade routes open
    // and close constantly and are pure bookkeeping.
    this.playNewsCue('tradeRouteEstablished', caravan?.civilizationId);

    const civ = caravan ? this.gameEngine?.civilizations?.[caravan.civilizationId] : undefined;

    // Feed the delivery outcome into the AI's route memory, so proven (fast)
    // partners are preferred on the next caravan and hopeless ones are
    // blacklisted. Only AI caravans feed the AI's memory; a human's delivery
    // is already the player's own feedback.
    if (caravan && this.gameEngine?.aiManager?.recordCaravanDelivery && civ?.isHuman !== true) {
      const foundHome = home ? this.gameEngine.cities.find((c) => c.id === (home as { id?: string })?.id) : undefined;
      const foundDest = dest ? this.gameEngine.cities.find((c) => c.id === (dest as { id?: string })?.id) : undefined;
      if (foundHome && foundDest) {
        const transitTurns = caravan
          ? (this.gameEngine.aiManager.getCaravanMissionTransitTurns?.(caravan.id) ?? 0)
          : 0;
        this.gameEngine.aiManager.recordCaravanDelivery(
          foundHome.id,
          foundDest.id,
          foundDest.civilizationId,
          gold,
          science,
          Math.max(1, transitTurns || Number(eventData?.distance ?? 0) || 1),
        );
        // The mission is finished; the governor prunes it on the next turn
        // (pruneMissing) once the unit is no longer in the engine's roster.
      }
    }

    // Only surface the payout modal for the human player.
    if (civ?.isHuman !== true) return;
    this.actions.showTradeRouteResult({
      homeCityName: home.name,
      destCityName: dest.name,
      destCivId: dest.civilizationId,
      gold,
      science,
      foreign: !!eventData?.foreign,
      intercontinental: !!eventData?.intercontinental,
      distance: Number(eventData?.distance ?? 0),
    });
  }

  private onCityAttacked(eventData: Record<string, unknown>) {
    const city = eventData?.city as City | undefined;
    const attacker = eventData?.attacker as Unit | undefined;
    // Capture pre-combat city HP before the store updates.
    const preCity = city ? useGameStore.getState().cities.find(c => c.id === city.id) : undefined;

    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateVisibility();
    this.actions.updateCities(this.gameEngine.getAllCities());

    // Show a 💥 combat cloud at the city tile (2 seconds, same as unit-vs-unit).
    if (city) {
      const id = `city-combat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const cityHealthBefore = (preCity?.hitPoints ?? preCity?.population) ?? 1;
      const cityHealthAfter = (city.hitPoints ?? city.population) ?? 1;
      const attackerDamage = (eventData.attackerDamage as number | undefined) ?? 0;
      const defenderDamage = (eventData.defenderDamage as number | undefined) ?? 0;
      // Human-facing toast only (AI-only city fights are filtered by civId).
      const attackerName = attacker?.name || attacker?.type || 'An enemy';
      // Alert the human when their own side (them or a locked teammate) is in
      // the siege — as attacker or as the city's owner.
      const cityHumanSide = this.isHumanSide(attacker?.civilizationId)
        || this.isHumanSide(city.civilizationId);
      const involvedCiv = cityHumanSide
        ? HUMAN_PLAYER_ID
        : humanOrFirst(attacker?.civilizationId, city.civilizationId);
      if (defenderDamage > 0) {
        notify('warning', `${attackerName} defeated a defender in ${city.name}`, involvedCiv);
      } else if (attackerDamage > 0) {
        notify('info', `${city.name} repelled ${attackerName}`, involvedCiv);
      }
      // The assault itself, for a fight the player's side is part of — as the
      // attacking general or as the city's owner (their own or a teammate's).
      // A rival-vs-rival siege stays silent, for the same reason an off-screen
      // AI battle does.
      const humanAssault = cityHumanSide;
      // …and only for an attacker that actually bombards walls. The cue is a
      // gunpowder assault, so it starts at the Musketeer; a tank, an aircraft
      // or a ship plays nothing here and is left to its own weapon cue.
      if (humanAssault && cityAssaultCue(attacker?.type)) playSfx('cityAttacked');
      const animation = {
        id,
        attackerId: attacker?.id ?? '',
        defenderId: '', // cities don't move or get killed
        attackerCol: attacker?.col ?? city.col,
        attackerRow: attacker?.row ?? city.row,
        defenderCol: city.col,
        defenderRow: city.row,
        attackerSurvived: true,
        defenderSurvived: true,
        startTime: performance.now(),
        duration: 800, // Cloud blinks for 0.8s
        deathFadeDuration: 450, // no unit dies in a city fight — the cloud just fades
        cityAttack: true,
        cityId: city.id,
        cityHealthBefore,
        cityHealthAfter,
        // A failed assault damages the attacker; a won round kills one
        // garrison unit (its remaining HP is the damage shown).
        attackerDamage,
        defenderDamage,
        attackerColor: this.civColor(attacker?.civilizationId),
        defenderColor: this.civColor(city.civilizationId),
      };
      this.actions.addCombatAnimation(animation);

      // When the player's own city is attacked, smoothly pan the camera to it.
      if (city.civilizationId === HUMAN_PLAYER_ID) {
        this.actions.focusCameraOnTile(city.col, city.row);
      }

      setTimeout(() => {
        this.actions.removeCombatAnimation(id);
        if (this.gameEngine && typeof this.gameEngine.checkAndEndTurnIfNoMoves === 'function') {
          this.gameEngine.checkAndEndTurnIfNoMoves('combat-animation-ended');
        }
      }, animation.duration + animation.deathFadeDuration + 100);
    }
  }

  private onUnitCreated(eventData: Record<string, unknown>) {
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateVisibility();
    const unit = eventData.unit as Unit | undefined;
    if (eventData && unit) {
      // Don't auto-open the unit panel for AI-produced units in AI-vs-AI mode.
      if (!this.isAIVsAI) {
        this.actions.selectUnit(unit.id);
      }
      // A unit rolling out of a player's city no longer carries the
      // generic production-completed sound: `production-complete-1.ogg` is
      // reserved for the moment a city is electrified. It gets its own voice
      // instead — a unit finishing is the player's own news. Caravans are the
      // exception: they are built, not manufactured, and they have their own
      // trade-route cue waiting.
      if (unit.type === 'caravan') {
        notify('info', 'Caravan built! Move it to another city to establish a trade route.', unit.civilizationId);
      } else {
        this.playNewsCue('unitProduced', unit.civilizationId);
        notify('success', `${unit.type} ready to move!`, unit.civilizationId);
      }
    }
  }

  private onCityFounded(eventData: Record<string, unknown>) {
    const city = eventData.city as City;
    const civId = city.civilizationId;
    const civ = this.gameEngine.civilizations[civId];
    if (civ && !civ.capital) {
      const firstCity = this.gameEngine.getAllCities().find(c => c.civilizationId === civId);
      if (firstCity) civ.capital = firstCity;
    }
    this.actions.updateCities(this.gameEngine.getAllCities());
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateCivilizations(this.gameEngine.civilizations);
    this.actions.updateVisibility();
    // Don't auto-open the city panel in AI-vs-AI mode (nobody is managing it).
    if (!this.isAIVsAI && city.civilizationId === 0) this.actions.selectCity(city.id);
    notify('info', `${city.name} founded!`, city.civilizationId);

    // A city the HUMAN founds gets the "founded" notice — unless it grew out
    // of a village, which already has its own encounter dialog.
    const fromVillage = eventData.source === 'village';
    if (!this.isAIVsAI && !fromVillage && city.civilizationId === HUMAN_PLAYER_ID) {
      this.actions.queueCityEvent({
        kind: 'founded',
        cityId: city.id,
        cityName: city.name,
        col: city.col,
        row: city.row,
        population: city.population ?? 1,
        byCivId: HUMAN_PLAYER_ID,
      });
    }

    // The cheer only fires for the player's own city. Note this is NOT gated on
    // `fromVillage` the way the dialog above is: a city grown out of a village
    // is still a city the player founded, and the village encounter is a
    // different beat (an ambush, a donation) that says nothing about the walls
    // going up. AI-vs-AI runs stay silent for the same reason as every other
    // cue — nobody is the player.
    if (!this.isAIVsAI && city.civilizationId === HUMAN_PLAYER_ID) {
      playSfx('cityFounded');
    }
  }

  /**
   * A city changed hands: captured in war, razed to the ground, or joined a
   * civilisation of its own accord. Only battles the human player is part of
   * produce a dialog — rival-on-rival wars stay silent (and AI-vs-AI is
   * spectated without dialogs at all). Starvation razing is filtered out: the
   * famine dialog already tells that story.
   */
  private onCityOwnership(eventType: string, eventData: Record<string, unknown>) {
    const city = eventData?.city as City | undefined;
    if (!city || this.isAIVsAI) return;
    if (eventType === 'CITY_DESTROYED' && eventData.reason === 'starvation') return;

    const byCivId = (eventData.capturedBy as number | undefined)
      ?? (eventData.attacker as Unit | undefined)?.civilizationId
      ?? (eventData.settler as Unit | undefined)?.civilizationId
      ?? (eventType === 'CITY_DESTROYED' ? city.civilizationId : undefined);
    const fromCivId = (eventData.originalCiv as number | undefined) ?? city.civilizationId;
    const playerInvolved =
      byCivId === HUMAN_PLAYER_ID || fromCivId === HUMAN_PLAYER_ID || city.civilizationId === HUMAN_PLAYER_ID;
    // A barbarian conquest is world news even when no player is part of it —
    // the CityEventModal only speaks for the player's own cities, so the
    // horde taking somebody else's city gets the chronicle's big card.
    if (
      eventType === 'CITY_CAPTURED'
      && byCivId === BARBARIAN_CIV_ID
      && fromCivId !== HUMAN_PLAYER_ID
    ) {
      this.actions.queueStory({
        storyId: 'hordeConquest',
        params: { city: city.name },
      });
    }
    if (!playerInvolved) return;

    // Only a city the player TOOK is a triumph worth the fanfare. Losing one
    // plays the same event, and a victory jingle over your own fall would be
    // the wrong news twice over — so the loss gets `cityLost` instead, a fall
    // in a minor with nothing triumphant anywhere in it.
    if (eventType === 'CITY_CAPTURED' && byCivId === HUMAN_PLAYER_ID) {
      // Two entry marches. Which one is the game's own clock talking: the
      // classical fanfare carries most of history and the modern one takes
      // over once the world has caught up with the century the player is in.
      playSfx(
        (this.gameEngine.currentYear ?? 0) >= MODERN_ERA_YEAR
          ? 'cityCapturedModern'
          : 'cityCapturedClassic',
      );
    } else if (eventType === 'CITY_CAPTURED' && fromCivId === HUMAN_PLAYER_ID) {
      this.playNewsCue('cityLost', fromCivId);
    }

    this.actions.queueCityEvent({
      kind: eventType === 'CITY_JOINED' ? 'joined' : eventType === 'CITY_DESTROYED' ? 'razed' : 'captured',
      cityId: city.id,
      cityName: city.name,
      col: city.col,
      row: city.row,
      population: city.population ?? 1,
      byCivId,
      fromCivId,
      // Spoils of war, if the conqueror's scientists found anything to read in
      // the libraries (a razed city never carries any).
      techId: eventData.techId as string | undefined,
      techName: eventData.techName as string | undefined,
    });
  }

  /**
   * A diplomat founded an embassy. The negotiation screen keeps its own mirror
   * of that list (the engine stays the source of truth) so the locked buttons
   * unlock the moment the diplomat reports success.
   */
  private onEmbassyEstablished(eventData: Record<string, unknown>) {
    const civA = eventData?.civA as number | undefined;
    const civB = eventData?.civB as number | undefined;
    if (civA === undefined || civB === undefined) return;
    if (civA !== HUMAN_PLAYER_ID && civB !== HUMAN_PLAYER_ID) return;
    const dm = this.gameEngine?.diplomacyManager;
    if (!dm?.getEmbassyCivs) return;
    this.actions.setEmbassyCivIds(dm.getEmbassyCivs(HUMAN_PLAYER_ID));
  }

  /**
   * An infiltration resolved somewhere in the world.
   *
   * The operative's own side already has the outcome — it is the return value
   * of `executeDiplomatAction`, which the human's UI turns into its report
   * window. So this handler speaks only to the VICTIM: an AI diplomat that
   * stole from the player, sabotaged the player's city or founded an embassy
   * in it would otherwise be a silent event, noticed only via the war
   * declaration that follows.
   */
  private onEspionageResult(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const operativeCivId = eventData?.operativeCivId as number | undefined;
    const targetCivId = eventData?.targetCivId as number | undefined;
    const outcome = String(eventData?.outcome ?? '');
    if (operativeCivId === undefined || targetCivId === undefined) return;
    // Only the victim is told here; the operative's own report is elsewhere.
    if (targetCivId !== HUMAN_PLAYER_ID) return;

    const spyName = this.gameEngine?.civilizations?.[operativeCivId]?.name
      ?? tEspionageFallback('A rival');
    const cityName = (eventData?.cityName as string | undefined) ?? '';

    switch (outcome) {
      case 'stolen': {
        const techId = eventData?.techId as string | undefined;
        const techName = techId
          ? tTechName(techId, techNameFor(techId))
          : tEspionageFallback('a technology');
        notify('error', tEspionage('espionage.victim.stolen', { civ: spyName, tech: techName }), HUMAN_PLAYER_ID);
        break;
      }
      case 'caught_stealing':
        notify('success', tEspionage('espionage.victim.caught', { civ: spyName }), HUMAN_PLAYER_ID);
        break;
      case 'sabotaged':
        notify('error', tEspionage('espionage.victim.sabotaged', { civ: spyName, city: cityName }), HUMAN_PLAYER_ID);
        break;
      case 'caught_sabotaging':
        notify('success', tEspionage('espionage.victim.caughtSabotage', { civ: spyName, city: cityName }), HUMAN_PLAYER_ID);
        break;
      case 'city_investigated':
        notify('warning', tEspionage('espionage.victim.investigated', { civ: spyName, city: cityName }), HUMAN_PLAYER_ID);
        break;
      case 'city_revolted':
        notify('error', tEspionage('espionage.victim.revolted', { civ: spyName, city: cityName }), HUMAN_PLAYER_ID);
        break;
      case 'caught_inciting':
        notify('success', tEspionage('espionage.victim.caughtInciting', { civ: spyName, city: cityName }), HUMAN_PLAYER_ID);
        break;
      case 'embassy_established':
        // Deliberately silent: the target does not learn that an embassy
        // exists from the embassy itself. The negotiation screen shows it.
        break;
      default:
        break;
    }
  }

  /**
   * A civilization lost its last city while it still had a non-settler unit on
   * the board — the engine wiped it out (see `applyLastCityRule`). Say so in a
   * toast: as the conqueror, as the victim, or as a witness to a rival's end.
   *
   * Toasts only — the city itself already produced its own `city-lost` /
   * `city-founded` dialog, and this is the footnote to it.
   */
  private onCivilizationEliminated(eventData: Record<string, unknown>) {
    const civId = eventData?.civilizationId as number | undefined;
    if (civId === undefined || this.isAIVsAI) return;

    const attackerCivId = eventData?.attackerCivId as number | undefined;
    const unitsDestroyed = (eventData?.unitsDestroyed as number | undefined) ?? 0;
    const civName = this.gameEngine?.civilizations?.[civId]?.name ?? 'A civilization';
    const attackerName = attackerCivId !== undefined
      ? this.gameEngine?.civilizations?.[attackerCivId]?.name
      : undefined;

    if (civId === HUMAN_PLAYER_ID) {
      notify('error', `${civName} is no more — your last city has fallen, and your scattered units are destroyed with it.`, HUMAN_PLAYER_ID);
      // Your own civilisation ending is the last note the game plays. It fires
      // on either side of the player's involvement: wiped out by a rival, or
      // wiped out BY the player, which is the other kind of triumph.
      this.playNewsCue('civEliminated', civId, attackerCivId);
      return;
    }
    if (attackerCivId === HUMAN_PLAYER_ID) {
      notify('success', `${civName} has been destroyed — its last city is yours, and its remaining units (${unitsDestroyed}) are no more.`, HUMAN_PLAYER_ID);
      this.playNewsCue('civEliminated', civId, attackerCivId);
      return;
    }
    notify(
      'info',
      `${civName} has been destroyed${attackerName ? ` by ${attackerName}` : ''} — its last city fell, and its remaining units were destroyed.`,
      humanOrFirst(attackerCivId, civId),
    );
  }

  private onCityProductionChanged(eventData: Record<string, unknown>) {
    this.actions.updateCities(this.gameEngine.getAllCities());
    const item = eventData.item as { name?: string; itemType?: string } | undefined;
    if (eventData && item) {
      // AI cities report their production too — only toast the human's.
      const prodCityId = eventData?.cityId as string | undefined;
      const cityForProd = prodCityId
        ? this.gameEngine.cities.find((c) => c.id === prodCityId)
        : undefined;
      const prodCivId = cityForProd?.civilizationId
        ?? (eventData?.civilizationId as number | undefined);
      const name = item.name || item.itemType || 'Production';
      notify('success', eventData.queued ? `Queued ${name}` : `Started production: ${name}`, prodCivId);
    }
    // The city is no longer idle — allow a future prompt for it.
    const changedCityId = eventData?.cityId as string | undefined;
    if (changedCityId) this.idleCityPrompted.delete(changedCityId);
  }

  /**
   * A building finished — or was bought — in one of the civilisations' cities.
   *
   * Only the player's own completions speak: auto-production already reacts
   * to this event and the city panel is the player's own feedback. The
   * barracks keeps its own fanfare; `production-complete-1.ogg` is reserved
   * for the moment a city is electrified (a power plant, hydro plant or
   * nuclear plant coming online). Every other building completes silently.
   */
  private onBuildingCompleted(eventData: Record<string, unknown>): void {
    const buildingType = String(eventData?.buildingType ?? '');
    const cityId = String(eventData?.cityId ?? '');
    const city = this.gameEngine?.getAllCities?.().find((c) => c.id === cityId);
    if (city?.civilizationId !== HUMAN_PLAYER_ID) return;
    if (buildingType === BUILDING_TYPES.BARRACKS) {
      playSfx('barracksBuilt');
      return;
    }
    // A city gets "electified" only when a power plant of any kind comes
    // online; that is the only time the production-complete fanfare plays.
    const electrifies = buildingType === BUILDING_TYPES.POWER_PLANT
      || buildingType === BUILDING_TYPES.HYDRO_PLANT
      || buildingType === BUILDING_TYPES.NUCLEAR_PLANT;
    if (electrifies) playSfx('productionComplete');
  }

  /**
   * The engine refused to auto-end the turn because a (manually managed) city
   * has nothing in production but could still build something. Point the player
   * at it: warn, select + focus the city, and open its details screen the first
   * time so production is never silently skipped.
   */
  /**
   * A world wonder was completed somewhere in the world.
   *
   * Always refreshes the store (the wonder landed in a city's buildings — the
   * wonders overview, city screen and production lists must all see it), then
   * queues the celebratory completion screen. AI completions get the screen
   * too (Civ1 shows them all), except in AI-vs-AI runs where nobody would
   * ever press Continue.
   */
  private onWonderCompleted(eventData: Record<string, unknown>) {
    this.actions.updateCities?.(this.gameEngine.getAllCities());
    if (this.isAIVsAI) return;

    const wonderId = String(eventData?.wonderId ?? '');
    const wonder = getWonder(wonderId);
    const civId = Number(eventData?.civilizationId);
    const civ = this.gameEngine.civilizations?.[civId];
    if (!wonder || !Number.isFinite(civId)) return;

    // A rival finishing a Wonder is the AI's bookkeeping. The player's is the
    // biggest single thing that can happen in a game, and it fires once.
    this.playNewsCue('wonderCompleted', civId);

    this.actions.queueWonderDialog?.({
      kind: 'completed',
      wonderId,
      wonderName: wonder.name,
      cityId: String(eventData?.cityId ?? ''),
      cityName: String(eventData?.cityName ?? ''),
      civId,
      civName: String(eventData?.civName ?? civ?.name ?? ''),
      isHuman: civ?.isHuman === true,
    });
  }

  /**
   * A human city finished a wonder somebody else already completed: the Civ1
   * rule wastes the shields and leaves the city idle. The modal offers "Go to
   * City" (inspect the idle city) and "Close". Conflicts in AI cities are
   * engine-only — no dialog.
   */
  private onWonderProductionConflict(eventData: Record<string, unknown>) {
    this.actions.updateCities?.(this.gameEngine.getAllCities());

    const civId = Number(eventData?.civilizationId);
    const civ = this.gameEngine.civilizations?.[civId];
    if (!civ?.isHuman) return;
    if (this.isAIVsAI) return;

    const wonderId = String(eventData?.wonderId ?? '');
    const wonder = getWonder(wonderId);
    if (!wonder) return;

    // Group loss: name the wonder that actually won, so the dialog doesn't
    // claim the attempted wonder itself was completed.
    const blockedByWonderId = String(eventData?.blockedByWonderId ?? wonderId);
    const blockedByWonder = getWonder(blockedByWonderId) ?? wonder;

    this.actions.queueWonderDialog?.({
      kind: 'conflict',
      wonderId,
      wonderName: wonder.name,
      blockedByWonderId: blockedByWonder.id,
      blockedByWonderName: blockedByWonder.name,
      cityId: String(eventData?.cityId ?? ''),
      cityName: String(eventData?.cityName ?? ''),
      ownerCityId: String(eventData?.ownerCityId ?? ''),
      ownerCityName: String(eventData?.ownerCityName ?? ''),
      ownerCivId: Number(eventData?.ownerCivId ?? -1),
      ownerCivName: String(eventData?.ownerCivName ?? ''),
    });
  }

  private onCityProductionIdle(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const cityIds = Array.isArray(eventData?.cityIds) ? (eventData.cityIds as string[]) : [];
    const cityId = cityIds[0];
    if (!cityId) return;
    const city = this.gameEngine.cities.find((c) => c.id === cityId);
    if (!city) return;

    notify('warning', `${city.name} has nothing in production!`);

    const firstTime = !this.idleCityPrompted.has(cityId);
    if (firstTime) this.idleCityPrompted.add(cityId);

    // Never steal a selection the player made by hand (e.g. another city).
    if (!this.isUserSelectionActive()) {
      this.actions.selectCity(cityId, firstTime ? 'user' : 'auto');
      this.actions.focusCameraOnTile(city.col, city.row);
    }
    if (firstTime) {
      this.actions.showDialog('city-details');
    }
  }

  private onCityStarved(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const city = eventData?.city as City | undefined;
    if (!city) return;

    // Only the player's own city starving is bad news they can act on; a
    // famine across the map is the AI's economy, and it happens a lot.
    const civ = this.gameEngine?.civilizations?.[city.civilizationId];
    if (civ?.isHuman !== true) return;
    this.playNewsCue('cityStarved', city.civilizationId);
    this.actions.showCityStarved({
      cityId: city.id,
      cityName: city.name,
      newPopulation: (eventData.newPopulation as number) ?? city.population,
    });
  }

  private onCityDisorder(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const city = eventData?.city as City | undefined;
    if (!city) return;

    // city.disorder reflects the NEW state (true = entering disorder,
    // false = disorder ended).  The event fires on transitions only.
    const enteringDisorder = city.disorder === true;

    // Only the human player's own cities get a modal — a rival's unrest is
    // the AI's problem, and popping a dialog for it blocks the player's turn.
    const civ = this.gameEngine?.civilizations?.[city.civilizationId];
    if (civ?.isHuman !== true) return;

    // Only the ONSET sounds. `city.disorder` carries the new state, so the
    // event also fires when unrest *ends* — and relief getting the same alarm
    // as the uprising would train the player to ignore it.
    if (enteringDisorder) this.playNewsCue('cityDisorder', city.civilizationId);

    this.actions.showCityDisorder({
      cityId: city.id,
      cityName: city.name,
      newPopulation: city.population,
      enteringDisorder,
    });
  }

  /**
   * A Civ1 disaster struck one of the player's cities — famine, flood, fire,
   * plague, pirates, a volcano or an earthquake. Rare by design (see
   * DisasterManager), but announced when they land: a city that lost a third
   * of its people and its aqueduct should never be discovered only by opening
   * the city screen and wondering what happened.
   *
   * The toast names the city and what was lost, the `cityDisaster` cue plays
   * for the player's own cities only, and the stores are refreshed before the
   * turn ends so the city screen shows the new reality immediately.
   */
  private onCityDisaster(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const city = eventData?.city as City | undefined;
    if (!city) return;

    const kind = String(eventData?.kind ?? '');
    if (!kind) return;
    const lost = Math.max(0, Number(eventData?.lostPopulation ?? 0));
    const gold = Math.max(0, Number(eventData?.goldStolen ?? 0));
    const buildingId = typeof eventData?.destroyedBuilding === 'string' ? eventData.destroyedBuilding : '';
    const building = buildingId
      ? tBuildingName(buildingId, BUILDING_PROPERTIES[buildingId]?.name ?? buildingId)
      : '';

    // The volcano has two tellings: with a building burnt and without.
    const key = (kind === 'volcano' && building
      ? 'event.disaster.volcanoBuilding'
      : `event.disaster.${kind}`) as TranslationKey;
    const message = t(key, { city: city.name, lost, gold, building });

    notify('warning', message, city.civilizationId);
    this.playNewsCue('cityDisaster', city.civilizationId);
    this.syncState();
  }

  private onTurnProcessed() {
    this.actions.updateCivilizations(this.gameEngine.civilizations);
    this.actions.updateCities(this.gameEngine.getAllCities());
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    this.actions.updateTechnologies(this.gameEngine.technologies);
    this.actions.updateVisibility();
    this.actions.focusOnNextUnit();
  }

  private onAIFinished() {
    this.actions.updateUnits(this.gameEngine.getAllUnits());
    // this.actions.addNotification({ type: 'info', message: 'AI finished its turn' });
  }

  /**
   * Fisher Boat unloaded its catch into a city. Only the owning human gets a
   * toast (AI-vs-AI stays quiet).
   */
  private onFishDelivered(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const city = eventData?.city as City | undefined;
    if (!city) return;
    const food = (eventData.food as number) ?? 0;
    const stored = (eventData.stored as number) ?? 0;
    const overflow = eventData.overflow === true;
    const message = overflow
      ? `${city.name}: Fisher Boat unloaded ${stored} food (storage full, +2 next round)`
      : `${city.name}: Fisher Boat unloaded ${food} food`;
    notify('success', message, city.civilizationId);
  }

  /** The Trade Ship's route went live — tell the owner (foreign routes speak
   *  out too, so the player knows their hull now sails for another civ). */
  private onTradeShipRouteEstablished(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const ship = eventData?.ship as Unit | undefined;
    const home = eventData?.homeCity as City | undefined;
    const dest = eventData?.destCity as City | undefined;
    if (!ship || !home || !dest) return;
    const foreign = dest.civilizationId !== ship.civilizationId;
    const message = foreign
      ? `Trade Ship route ${home.name} ↔ ${this.civName(dest.civilizationId)}'s ${dest.name} (foreign bonus)`
      : `Trade Ship route ${home.name} ↔ ${dest.name}`;
    notify('info', message, ship.civilizationId);
  }

  /** A leg paid out: the owner keeps 80%, the arrival city's owner 20%. Both
   *  sides only hear about their own share. */
  private onTradeShipArrival(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const ship = eventData?.ship as Unit | undefined;
    const city = eventData?.city as City | undefined;
    const destCity = eventData?.otherCity as City | undefined;
    if (!ship || !city) return;
    const ownerShare = (eventData.ownerShare as number) ?? 0;
    const destShare = (eventData.destShare as number) ?? 0;
    notify('success', `Trade Ship delivered ${ownerShare + destShare} gold to ${city.name} — you earn ${ownerShare}`, ship.civilizationId);
    if (city.civilizationId !== ship.civilizationId) {
      const from = destCity ? ` from ${destCity.name}` : '';
      notify('success', `Trade from ${this.civName(ship.civilizationId)} paid ${city.name}${from}: +${destShare} gold`, city.civilizationId);
    }
  }

  /** A Trade Ship was sunk: the sinker pockets the whole prize, the owner
   *  loses both the hull and the run. */
  private onTradeShipSunk(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const ship = eventData?.ship as Unit | undefined;
    const sinker = eventData?.sinker as Unit | undefined;
    if (!ship) return;
    const gold = (eventData.gold as number) ?? 0;
    notify('error', `Your Trade Ship was sunk${sinker ? ' by an enemy warship' : ''} — ${gold} gold prize lost`, ship.civilizationId);
    if (sinker && sinker.civilizationId !== ship.civilizationId) {
      notify('success', `Warship sunk an enemy Trade Ship — ${gold} gold prize taken`, sinker.civilizationId);
    }
  }

  /** Human-readable civ name for composed toast lines, falling back to the
   *  raw id when a civ is missing (mid-elimination races). */
  private civName(civId: number): string {
    return this.gameEngine.civilizations?.[civId]?.name ?? `civ ${civId}`;
  }

  private onImprovementBuilt(eventData: Record<string, unknown>) {
    try {
      debugLog('[EngineEventRouter] IMPROVEMENT_BUILT', eventData);
      this.actions.updateUnits(this.gameEngine.getAllUnits());
      this.actions.updateMap(this.gameEngine.map);
      this.actions.updateVisibility();
      if (eventData && eventData.improvementType) {
        notify('success', `${eventData.improvementType} built`, (eventData?.unit as Unit | undefined)?.civilizationId);
      } else {
        notify('info', 'Improvement built');
      }
    } catch (e) {
      console.warn('[EngineEventRouter] Error handling IMPROVEMENT_BUILT', e);
    }
  }

  private onAutoEndTurn(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] AUTO_END_TURN for civ', eventData?.civilizationId);
    // Pure UI updates only - no game logic. The selection is NOT cleared here:
    // `nextTurn` preserves a hand-made unit selection across the turn boundary.
    this.actions.nextTurn();
    // Note: TurnManager now handles turn advancement internally
  }

  /**
   * The engine auto-picked a technology because the human player ended a turn
   * without selecting one (the auto-end gate only prompts — this fallback
   * guarantees research never sits idle). Sync the store + inform the player.
   */
  private onResearchAutoSelected(eventData: Record<string, unknown>) {
    const civilizationId = eventData?.civilizationId as number;
    const tech = eventData?.tech as Technology | undefined;
    this.actions.updateCivilizations([...(this.gameEngine.civilizations || [])]);
    if (civilizationId !== HUMAN_PLAYER_ID || !tech?.name) return;
    notify('info', `No research selected — now researching ${tech.name}.`);
  }

  private onCheckAutoEndTurn() {
    // A selection the player made is never a reason to keep the turn open: if
    // the selected unit is spent, release the lock first.
    this.releaseSpentUserSelection();
    const state = useGameStore.getState();
    const settings = state.settings;
    const activePlayer = this.gameEngine?.activePlayer ?? '?';
    debugLog(`[AUTO-END] CHECK_AUTO_END_TURN received (activePlayer: ${activePlayer}, autoEndTurn: ${settings.autoEndTurn}, skipConfirm: ${settings.skipEndTurnConfirmation})`);

    if (!settings.autoEndTurn) {
      debugLog('[AUTO-END] Auto end turn disabled, waiting for manual turn end');
      return;
    }

    // Never auto-end the turn while the player still has no technology
    // selected: the turn would be thrown away with research sitting idle.
    // Research only starts after the opening rounds though — before that an
    // empty research slot is expected and must NOT defer the auto-end. Once per
    // "no research" gap an informational modal points this out (the player
    // decides there whether to open the tech tree or keep playing) — they may
    // still end the turn manually, and the engine then auto-selects a random
    // available tech (see GameEngine.autoSelectResearch /
    // TurnManager.endHumanTurn).
    const researchUnlocked = typeof this.gameEngine?.isResearchUnlocked === 'function'
      ? this.gameEngine.isResearchUnlocked()
      : true;
    const human = (this.gameEngine?.civilizations ?? []).find((c: Civilization) => c.isHuman);
    const needsResearch = researchUnlocked
      && !!human
      && !human.currentResearch
      && typeof this.gameEngine?.hasResearchableTech === 'function'
      && this.gameEngine.hasResearchableTech(human.id);
    if (needsResearch) {
      if (!this.researchPromptedForGap) {
        this.researchPromptedForGap = true;
        debugLog('[AUTO-END] Auto end turn deferred — no research selected');
        notify('warning', 'Choose a technology to research first.');
        // Inform (do not decide for the player): "No Research Selected" modal.
        this.actions.showDialog('research-required');
      }
      return;
    }
    // Research is selected (or nothing is left to research) — allow the next
    // gap to prompt again.
    this.researchPromptedForGap = false;

    // Do not auto-end the turn while the player is in a screen where they
    // might still make a decision: city management (details / production /
    // purchase / citizens), diplomacy (a leader may be awaiting a response),
    // a village result message, or while paused — or while a combat animation
    // is still playing. The check is re-run when one of those screens closes
    // (see GameModals.handleCloseDialog) or the combat animation ends (see
    // onCombat). Other dialogs (WORLD menu, tech tree, help, hex details) do
    // not block auto-end.
    const decisionScreenOpen = this.isDecisionScreenOpen(state.uiState?.activeDialog ?? null);
    const combatActive = (state.combatAnimations ?? []).length > 0;
    if (decisionScreenOpen || combatActive) {
      debugLog(`[AUTO-END] Auto end turn DEFERRED (dialog: ${state.uiState?.activeDialog ?? 'none'}, combat: ${combatActive}) — will re-check when it closes`);
      return;
    }

    debugLog('[AUTO-END] Auto-end reached — asking player to confirm via End Turn dialog');
    // Ask the player to confirm instead of ending instantly, so they get a
    // chance to cancel (wake a unit, adjust a city, …). The App shows the
    // "All Your Units Have Moved!" modal; with skipEndTurnConfirmation enabled
    // the App ends the turn immediately (truly automatic).
    this.onTurnEndConfirmationNeeded();
  }

  /**
   * Whether a decision screen is open that should defer the auto-end prompt:
   * city management, diplomacy, a village result message, … (everything
   * except the non-blocking tech tree and help).
   */
  private isDecisionScreenOpen(activeDialog: string | null): boolean {
    return activeDialog !== null &&
      activeDialog !== 'help' &&
      activeDialog !== 'tech';
  }

  private onTurnEndConfirmationNeeded() {
    if (typeof window !== 'undefined' && window.dispatchEvent) {
      window.dispatchEvent(new CustomEvent('showEndTurnConfirmation'));
    }
  }

  private onTurnEnd(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] TURN_END: Clearing UI state, civ:', eventData?.civilizationId);
    // Pure UI cleanup only — but keep the unit the human is watching selected
    // across the turn boundary (the auto turn manager must not deselect it).
    this.keepHumanUnitSelection();
    
    // Flash the top bar when the human player's turn ends (auto and manual)
    const civId = eventData?.civilizationId as number | undefined;
    if (civId != null) {
      const civ = this.gameEngine.civilizations?.[civId];
      if (civ?.isHuman) {
        this.actions.incrementTurnFlash();
      }
    }
  }

  private onAIClearHighlights(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] AI_CLEAR_HIGHLIGHTS for civ', eventData?.civilizationId);
    // Clear UI highlights when an AI finishes its turn — but keep a unit the
    // human is watching selected.
    this.keepHumanUnitSelection();
  }

  /**
   * Turn-boundary selection handling: the human's own, still-alive unit stays
   * selected (re-asserted as a hand-made selection so nothing steals it), while
   * anything else clears as before. This is what stops the auto turn manager
   * from deselecting the unit the player is looking at when the turn rolls.
   */
  private keepHumanUnitSelection(): void {
    // A pending multi-unit group order does not survive the turn boundary:
    // movement points are reset and the destination click belongs to this turn.
    this.actions.setSelectedUnitIds?.([]);
    const state = useGameStore.getState();
    const id = state.gameState.selectedUnit;
    if (!id) {
      this.actions.selectUnit(null);
      return;
    }
    const unit = this.gameEngine?.units?.find((u) => u.id === id);
    if (unit && unit.civilizationId === HUMAN_PLAYER_ID && unit.isDefeated !== true) {
      this.actions.selectUnit(id, 'user');
      return;
    }
    this.actions.selectUnit(null);
  }

  private onCityProductionPhase(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] CITY_PRODUCTION_PHASE for civ', eventData?.civilizationId);
    // Update UI to show city production phase
    this.actions.updateGameState({ currentTurn: useGameStore.getState().gameState.currentTurn });
  }

  private onResearchPhase(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] RESEARCH_PHASE for civ', eventData?.civilizationId);
    // Update UI to show research phase
    this.actions.updateGameState({ currentTurn: useGameStore.getState().gameState.currentTurn });
  }

  private onTechResearched(eventData: Record<string, unknown>) {
    const civilizationId = eventData.civilizationId as number;
    const techId = eventData.techId as string;
    const tech = this.gameEngine.technologies?.find((t: Technology) => t.id === techId);
    if (!tech) return;

    // A completed tech starts a new "needs a research decision" gap: allow the
    // auto-end gate to prompt again if no follow-up research is selected.
    this.researchPromptedForGap = false;

    // Keep the UI copies of techs/civs in sync with the engine (researched
    // flags + currentResearch may have changed).
    this.actions.updateTechnologies([...(this.gameEngine.technologies || [])]);
    this.actions.updateCivilizations([...(this.gameEngine.civilizations || [])]);

    // The research-complete notification is for the human player. In a
    // self-playing AI-vs-AI run nobody is there to read it, and civilization 0
    // still carries the human player id even though it is AI-controlled — so
    // the id test alone let the modal pop up over the running duel and block
    // the very game that is supposed to play itself. Checking the run's
    // structure as well is what actually stops it.
    if (this.isAIVsAI) return;
    if (civilizationId !== HUMAN_PLAYER_ID) return;
    this.actions.notifyTechResearched({ ...tech } as Technology);

    // Auto-advance along the player's selected research path.
    this.advanceResearchPath(civilizationId);
  }

  /** After a tech completes, continue with the next available tech in the path. */
  private advanceResearchPath(civId: number) {
    const state = useGameStore.getState();
    const path = state.researchPath;
    if (!path || path.length === 0) return;
    // Gate on THIS civ's own techs only — the shared tree's `researched` flag
    // is the union across all civs (used for coloring) and would otherwise
    // stop the player's path as soon as an AI discovered the next tech.
    const civ = this.gameEngine.civilizations?.[civId];
    const civTechs = new Set<string>((civ?.technologies ?? []).map(String));
    const nextId = firstUnresearchedInPath(this.gameEngine.technologies || [], path, civTechs);
    if (!nextId || !this.gameEngine.setResearch) return;
    // Restore the tech's saved progress (progress is kept across switches).
    // This is event-driven engine automation, not a player command: `civId`
    // can be an AI seat, so routing it through the seat-bound session would
    // reject it as NOT_YOUR_TURN. On a server this handler belongs to the
    // authority, not the client projection.
    this.gameEngine.setResearch(civId, nextId, state.techProgress[nextId] ?? 0);
    this.actions.updateCivilizations([...(this.gameEngine.civilizations || [])]);
  }

  private onPlayerRegistered(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] PLAYER_REGISTERED for civ', eventData?.civilizationId);
    // Player registration is handled - update UI state
    this.actions.updateGameState({ currentTurn: useGameStore.getState().gameState.currentTurn });
  }

  private onUnitSkipped(eventData: Record<string, unknown>) {
    const unit = eventData?.unit as { id?: string; type?: string } | undefined;
    debugLog('[EngineEventRouter] UNIT_SKIPPED:', unit?.id, unit?.type);
    // Unit was skipped - update unit state in UI
    if (this.actions?.updateUnits) {
      this.actions.updateUnits(this.gameEngine.getAllUnits());
    }
    // A skipped unit cannot act again this turn — let the auto turn manager go.
    this.releaseSpentUserSelection();
  }

  private onAITargetHighlight(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] AI_TARGET_HIGHLIGHT:', eventData);
    // Dev-mode overlay ("AI targets" checkbox): remember the tile so the
    // canvas can flash it. Kept out of the React store — the AI fires this
    // once per unit per round, which would re-render the app per event.
    const col = Number(eventData?.col);
    const row = Number(eventData?.row);
    if (Number.isFinite(col) && Number.isFinite(row)) {
      recordAiTarget(
        col,
        row,
        typeof eventData?.color === 'string' ? eventData.color : 'rgba(255,0,0,0.4)',
      );
    }
    // Optionally, highlight the target tile in the UI (red overlay, etc.)
    // For now, just log and update visibility
    this.actions.updateVisibility();
  }

  private onUnitQueueInit(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] UNIT_QUEUE_INIT:', eventData);
    const unitId = (eventData?.unitId as string) || null;
    this.actions.setCurrentQueueUnitId(unitId);
    
    // Auto-select and focus on the first unit in the queue (for human players)
    const activePlayer = this.gameEngine.activePlayer;
    const civ = this.gameEngine.civilizations?.[activePlayer];
    if (civ?.isHuman && unitId) {
      this.actions.selectUnit(unitId);
      // Find unit and focus camera on it
      const unit = this.gameEngine.getAllUnits().find(u => u.id === unitId);
      if (unit) {
        this.actions.focusCameraOnTile(unit.col, unit.row);
      }
    }
  }

  private onUnitQueueAdvance(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] UNIT_QUEUE_ADVANCE:', eventData);
    const unitId = (eventData?.unitId as string) || null;
    this.actions.setCurrentQueueUnitId(unitId);
    
    // Auto-select and focus on the next unit (for human players)
    const activePlayer = this.gameEngine.activePlayer;
    const civ = this.gameEngine.civilizations?.[activePlayer];
    if (civ?.isHuman && unitId) {
      this.actions.selectUnit(unitId);
      // Find unit and focus camera on it
      const unit = this.gameEngine.getAllUnits().find(u => u.id === unitId);
      if (unit) {
        this.actions.focusCameraOnTile(unit.col, unit.row);
      }
    }
  }

  private onUnitQueueChange(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] UNIT_QUEUE_CHANGE:', eventData);
    const unitId = (eventData?.currentUnitId as string) || null;
    const civilizationId = eventData?.civilizationId as number;
    
    // Only update for the active player
    const activePlayer = this.gameEngine.activePlayer;
    if (civilizationId !== activePlayer) return;
    
    this.actions.setCurrentQueueUnitId(unitId);
    
    // Auto-select and focus on the current unit (for human players)
    const civ = this.gameEngine.civilizations?.[activePlayer];
    if (civ?.isHuman && unitId) {
      this.actions.selectUnit(unitId);
      // Find unit and focus camera on it using the same logic as focusOnNextUnit
      const unit = this.gameEngine.getAllUnits().find(u => u.id === unitId);
      if (unit && !this.isUserSelectionActive()) {
        this.focusOnUnit(unit);
      }
    } else if (civ?.isHuman && !unitId) {
      // Queue is empty for the human player. Do NOT throw away a living unit
      // the player is watching: TURN_END / AI_CLEAR_HIGHLIGHTS re-assert a
      // human-owned selection across the turn boundary (see
      // keepHumanUnitSelection), so it must survive the queue clearing at the
      // END phase. Only clear when the stale selection is not the human's own
      // unit (a user-held selection is also protected by selectUnit's origin
      // rule).
      const selectedId = useGameStore.getState().gameState.selectedUnit;
      const watched = selectedId
        ? this.gameEngine?.units?.find((u) => u.id === selectedId)
        : undefined;
      const keepWatched = !!watched
        && watched.civilizationId === HUMAN_PLAYER_ID
        && watched.isDefeated !== true;
      if (!keepWatched) this.actions.selectUnit(null);
    }

    const queueLength = typeof eventData?.queueLength === 'number'
      ? (eventData.queueLength as number)
      : Array.isArray(eventData?.queue)
        ? (eventData.queue as unknown[]).length
        : 0;
    const previousLength = this.lastQueueLengths.get(civilizationId);
    this.lastQueueLengths.set(civilizationId, queueLength);

    if (queueLength > 0) {
      this.endTurnPromptShown.delete(civilizationId);
    }

    const settings = useGameStore.getState().settings;
    const queueEmptied = typeof previousLength === 'number' && previousLength > 0 && queueLength === 0;

    // Only auto-prompt "All Your Units Have Moved!" while the human is in their
    // UNIT_MOVEMENT phase. The queue is also cleared during END-phase turn
    // processing (endHumanTurn -> clearQueue), which would otherwise spuriously
    // re-open the End Turn modal while the AI is still processing.
    const tm = this.gameEngine.roundManager;
    const phase = tm?.getPhase?.() ?? null;
    const inUnitMovement = phase === 'UNIT_MOVEMENT';
    // Defer while a decision screen is open (city management, diplomacy, a
    // village result message, …) so the prompt never covers it. When the screen
    // closes, handleCloseDialog re-checks auto-end (autoEndTurn on) or the next
    // queue change re-triggers this prompt.
    const decisionScreenOpen = this.isDecisionScreenOpen(useGameStore.getState().uiState?.activeDialog ?? null);
    const shouldPrompt = civ?.isHuman && !settings.autoEndTurn && queueEmptied && !decisionScreenOpen && !this.endTurnPromptShown.has(civilizationId) && inUnitMovement;

    if (shouldPrompt && typeof window !== 'undefined') {
      this.endTurnPromptShown.add(civilizationId);
      window.dispatchEvent(new CustomEvent('showEndTurnConfirmation'));
    }
  }

  private onSelectQueueUnit(eventData: Record<string, unknown>) {
    debugLog('[EngineEventRouter] SELECT_QUEUE_UNIT:', eventData);
    const unit = eventData?.unit as Unit | undefined;
    if (unit) {
      this.actions.setCurrentQueueUnitId(unit.id);
      // In AI-vs-AI mode the queue unit is an AI unit — don't select it or
      // swing the camera to it.
      if (this.isAIVsAI) return;
      // Leave a hand-made selection (e.g. an open city) alone.
      if (this.isUserSelectionActive()) return;
      this.actions.selectUnit(unit.id);
      this.focusOnUnit(unit);
    }
  }

  /**
   * Focus camera on a specific unit, preserving the current zoom and clamping
   * to the map bounds so the view never lands on empty black space.
   */
  private focusOnUnit(unit: Unit): void {
    // Smoothly pan the camera to the unit (GameCanvas eases camera.x/y toward the
    // centered target). Selection is handled by the caller.
    this.actions.focusCameraOnTile(unit.col, unit.row);
  }

  /**
   * The ten "news" cues: the moments that decide a game but are not combat.
   *
   * Every one of them is gated the same way the rest of the sound layer is —
   * the player's own affairs speak, everybody else's bookkeeping does not.
   * A war between two AI civs, a rival's Wonder, an AI city starving and an
   * AI unit earning a promotion are all things that happen constantly in a
   * long game, and all of them are noise from where the player is sitting.
   *
   * `isAIVsAI` is checked explicitly on each: in a self-playing run nobody is
   * there to hear any of it, and civilization 0 still carries the human player
   * id even though the AI drives it — so the id test alone is not enough.
   */
  private playNewsCue(
    cue: SfxCue,
    ...involvedCivIds: Array<unknown>
  ): void {
    if (this.isAIVsAI) return;
    if (!involvedCivIds.some((id) => id === HUMAN_PLAYER_ID)) return;
    playSfx(cue);
  }

  private onWarDeclared(eventData: Record<string, unknown>) {
    const civs = this.gameEngine.civilizations || [];
    const aggressor = civs.find((c: Civilization) => c.id === (eventData?.aggressorId as number));
    const target = civs.find((c: Civilization) => c.id === (eventData?.targetId as number));
    const msg = `${aggressor?.name ?? 'Unknown'} declared war on ${target?.name ?? 'Unknown'}!`;
    debugLog('[EngineEventRouter] WAR_DECLARED:', msg);
    notify('warning', msg, humanOrFirst(aggressor?.id, target?.id));
    // Only a war the player is dragged into. A rival declaring on a third
    // rival is the AI's bookkeeping, and there can be several a game.
    this.playNewsCue('warDeclared', eventData?.aggressorId, eventData?.targetId);
    this.syncState();
  }

  private onPeaceMade(eventData: Record<string, unknown>) {
    const civs = this.gameEngine.civilizations || [];
    const civA = civs.find((c: Civilization) => c.id === (eventData?.civA as number));
    const civB = civs.find((c: Civilization) => c.id === (eventData?.civB as number));
    const msg = `Peace between ${civA?.name ?? 'Unknown'} and ${civB?.name ?? 'Unknown'}!`;
    debugLog('[EngineEventRouter] PEACE_MADE:', msg);
    notify('success', msg, humanOrFirst(civA?.id, civB?.id));
    this.playNewsCue('peaceMade', eventData?.civA, eventData?.civB);
    this.syncState();
  }

  private onDiplomacyEvent(eventData: Record<string, unknown>) {
    if (!eventData?.message) return;
    const fromId = eventData.fromCivId as number | undefined;
    const toId = eventData.toCivId as number | undefined;
    // Events that name the two parties (e.g. first contact) are routed so
    // AI-vs-AI chatter is filtered out by NotificationCenter. Older emissions
    // without ids keep their always-show behaviour.
    const routeId =
      typeof fromId === 'number' || typeof toId === 'number'
        ? humanOrFirst(fromId, toId)
        : undefined;
    notify('info', eventData.message as string, routeId);
    // First contact and similar events change what the diplomacy screen may
    // show (the met-civ list is read live from the engine), so refresh.
    this.syncState();
  }

  private onAllianceBroken(eventData: Record<string, unknown>) {
    const civs = this.gameEngine.civilizations || [];
    const civA = civs.find((c: Civilization) => c.id === (eventData?.civA as number));
    const civB = civs.find((c: Civilization) => c.id === (eventData?.civB as number));
    const msg = `💔 Alliance broken: ${civA?.name ?? 'Unknown'} declared war on ${civB?.name ?? 'Unknown'}!`;
    debugLog('[EngineEventRouter] ALLIANCE_BROKEN:', msg);
    notify('warning', msg, humanOrFirst(civA?.id, civB?.id));
    this.syncState();
  }

  private onCeasefireSigned(eventData: Record<string, unknown>) {
    const civs = this.gameEngine.civilizations || [];
    const civA = civs.find((c: Civilization) => c.id === (eventData?.civA as number));
    const civB = civs.find((c: Civilization) => c.id === (eventData?.civB as number));
    const msg = `🏳️ Ceasefire agreed: ${civA?.name ?? 'Unknown'} and ${civB?.name ?? 'Unknown'}`;
    debugLog('[EngineEventRouter] CEASEFIRE_SIGNED:', msg);
    notify('success', msg, humanOrFirst(civA?.id, civB?.id));
    // A ceasefire is "the fighting stopped" wearing a different hat, so it
    // takes `peaceMade` — one voice, one purpose.
    this.playNewsCue('peaceMade', eventData?.civA, eventData?.civB);
    this.syncState();
  }

  private onAllianceFormed(eventData: Record<string, unknown>) {
    const civs = this.gameEngine.civilizations || [];
    const civA = civs.find((c: Civilization) => c.id === (eventData?.civA as number));
    const civB = civs.find((c: Civilization) => c.id === (eventData?.civB as number));
    const msg = `🤝 Alliance formed: ${civA?.name ?? 'Unknown'} and ${civB?.name ?? 'Unknown'}`;
    debugLog('[EngineEventRouter] ALLIANCE_FORMED:', msg);
    notify('success', msg, humanOrFirst(civA?.id, civB?.id));
    this.syncState();
  }

  /**
   * A unit changed hands via bribery. Routed here rather than at the diplomat
   * call site so the toast fires exactly once and also reaches the player when
   * an AI buys one of THEIR units.
   */
  private onUnitBribed(eventData: Record<string, unknown>) {
    const civs = this.gameEngine.civilizations || [];
    const briber = civs.find((c: Civilization) => c.id === (eventData?.diplomatCivId as number));
    const owner = civs.find((c: Civilization) => c.id === (eventData?.originalCivId as number));
   const cost = Number(eventData?.cost ?? 0);
   const unitType = (eventData?.unitType as string | undefined) ?? 'unit';
   const rulerName = owner?.leaderName ?? owner?.leader ?? owner?.name ?? 'the ruler';
   const notice = {
     kind: 'defected' as const,
     briberCivId: briber?.id ?? Number(eventData?.diplomatCivId ?? 0),
     targetCivId: owner?.id ?? Number(eventData?.originalCivId ?? 0),
     unitType,
     gold: cost,
     rulerName,
     message: `The ${unitType} takes the purse, laughs at the bargain, and swears fealty to ${briber?.name ?? 'the briber'} — a treacherous little coup for the coin.`,
     effect: 'Diplomatic effect: the former owner declares war and the relationship takes a fierce, lasting hit.',
   };
   const msg = `🎭 ${briber?.name ?? 'Unknown'} bribed a unit from ${owner?.name ?? 'Unknown'}${cost ? ` (${cost} gold)` : ''}`;
   debugLog('[EngineEventRouter] UNIT_BRIBED:', msg);
   notify('warning', msg, humanOrFirst(briber?.id, owner?.id));
   if (!this.isAIVsAI && (briber?.id === HUMAN_PLAYER_ID || owner?.id === HUMAN_PLAYER_ID)) {
     playSfx('bribe');
     this.actions.showBribeResult?.(notice);
   }
   this.syncState();
  }

  /**
   * A bribe attempt was caught red-handed: the commander kept the gold and
   * reported the offer. No unit changed hands, so the failure would otherwise
   * be invisible — the player is told who tried, what it cost, and that the
   * insult is on the ledger.
   */
  private onBribeReported(eventData: Record<string, unknown>) {
   const civs = this.gameEngine.civilizations || [];
   const briber = civs.find((c: Civilization) => c.id === (eventData?.diplomatCivId as number));
   const owner = civs.find((c: Civilization) => c.id === (eventData?.originalCivId as number));
   const cost = Number(eventData?.cost ?? 0);
   const unitType = (eventData?.unitType as string | undefined) ?? 'unit';
   const rulerName = owner?.leaderName ?? owner?.leader ?? owner?.name ?? 'the ruler';
   const notice = {
     kind: 'reported' as const,
     briberCivId: briber?.id ?? Number(eventData?.diplomatCivId ?? 0),
     targetCivId: owner?.id ?? Number(eventData?.originalCivId ?? 0),
     unitType,
     gold: cost,
     rulerName,
     message: `The commander of the ${unitType} pockets the gold, grins like a villain in a bad opera, and declares loyalty to ${rulerName}.`,
     effect: 'Diplomatic effect: the attempt is reported and the target civ\'s opinion of the briber falls sharply.',
   };
   const msg = `🎭 ${briber?.name ?? 'Unknown'} tried to bribe your ${unitType} — its commander took ${cost ?? 0} gold and reported the offer`;
   debugLog('[EngineEventRouter] BRIBE_REPORTED:', msg);
   notify('warning', msg, humanOrFirst(briber?.id, owner?.id));
   if (!this.isAIVsAI && (briber?.id === HUMAN_PLAYER_ID || owner?.id === HUMAN_PLAYER_ID)) {
     playSfx('bribe');
     this.actions.showBribeResult?.(notice);
   }
   this.syncState();
  }

  private onBribeRefused(eventData: Record<string, unknown>) {
   const civs = this.gameEngine.civilizations || [];
   const briber = civs.find((c: Civilization) => c.id === (eventData?.diplomatCivId as number));
   const owner = civs.find((c: Civilization) => c.id === (eventData?.originalCivId as number));
   const cost = Number(eventData?.cost ?? 0);
   const unitType = (eventData?.unitType as string | undefined) ?? 'unit';
   const rulerName = owner?.leaderName ?? owner?.leader ?? owner?.name ?? 'the ruler';
   const notice = {
     kind: 'refused' as const,
     briberCivId: briber?.id ?? Number(eventData?.diplomatCivId ?? 0),
     targetCivId: owner?.id ?? Number(eventData?.originalCivId ?? 0),
     unitType,
     gold: cost,
     rulerName,
     message: `The commander of the ${unitType} refuses the purse with theatrical contempt. No word reaches ${rulerName}; the insult dies in the dust.`,
     effect: 'Diplomatic effect: none. The refusal was silent, never reported, and leaves no ledger stain.',
   };
   const msg = `🎭 ${briber?.name ?? 'Unknown'} offered a bribe to ${owner?.name ?? 'Unknown'}'s ${unitType}, but it was refused without a report`;
   debugLog('[EngineEventRouter] BRIBE_REFUSED:', msg);
   notify('info', msg, humanOrFirst(briber?.id, owner?.id));
   if (!this.isAIVsAI && (briber?.id === HUMAN_PLAYER_ID || owner?.id === HUMAN_PLAYER_ID)) {
     playSfx('bribe');
     this.actions.showBribeResult?.(notice);
   }
   this.syncState();
  }

  /**
   * An AI civilization made a negotiable proposal to the human player. It is
   * put to the player as a leader AUDIENCE — the rival speaks its line and the
   * player answers Yes/No — instead of being auto-resolved. In AI-vs-AI games
   * there is no human, so offers are never routed here.
   */
  private onAIDiplomacyOffer(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    if (typeof eventData?.fromCivId !== 'number') return;

    const civs = this.gameEngine.civilizations || [];
    const from = civs.find((c: Civilization) => c.id === (eventData.fromCivId as number));
    debugLog('[EngineEventRouter] AI_DIPLOMACY_OFFER from', from?.name ?? eventData.fromCivId, '→', eventData.action);

    this.actions.openAudience?.({
      civId: eventData.fromCivId as number,
      mode: 'offer',
      action: (eventData.action as string) ?? 'propose_peace',
      goldAmount: eventData.goldAmount as number,
      techOffered: typeof eventData.techOffered === 'string' ? eventData.techOffered : undefined,
      techRequested: typeof eventData.techRequested === 'string' ? eventData.techRequested : undefined,
      embargoTargetId: typeof eventData.embargoTargetId === 'number' ? eventData.embargoTargetId : undefined,
      inPerson: eventData.inPerson === true ? true : undefined,
      message: eventData.message as string,
    });
    this.syncState();
  }

  /**
   * The human's team changed its war aim: a toast naming the new target, so
   * a redirected war is never silent (the diplomacy panel also shows the plan,
   * but a change is news).
   */
  private onTeamPlanChanged(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const col = eventData?.col as number;
    const row = eventData?.row as number;
    if (typeof col !== 'number' || typeof row !== 'number') return;
    const city = this.gameEngine.cities.find((c) => c.col === col && c.row === row);
    notify(
      'info',
      t('team.planChanged', { city: city?.name ?? `${col},${row}` }),
    );
  }

  /**
   * Raiders got into the treasury: announce it as a BLOCKING greeting card
   * (no doors to answer, just the one thing to read) and take the viewer to
   * the city that was hit. The story-focus flag makes the pan happen even
   * when the player's auto-camera is off — the map part of the news is the
   * point, not a decoration behind a modal.
   */
  private onNomadRaid(eventData: Record<string, unknown>): void {
    if (this.isAIVsAI) return;
    const col = Number(eventData.col);
    const row = Number(eventData.row);
    if (Number.isFinite(col) && Number.isFinite(row)) {
      this.actions.focusCameraOnTile?.(col, row, false, true);
    }
    const notice: AudienceNotice = {
      civId: -1, // no rival civ stands behind a nomad raid
      mode: 'greeting',
      message: t('nomad.raid', {
        city: String((eventData as { city?: unknown })?.city ?? ''),
        gold: Number((eventData as { gold?: unknown })?.gold ?? 0),
      }),
      kind: 'nomad',
      speaker: {
        id: typeof eventData.clan === 'string' ? eventData.clan : undefined,
        nameKey: 'nomad.chieftain',
        icon: '🐎',
      },
    };
    this.actions.openAudience?.(notice);
  }

  /**
   * The nomad envoy stands at the gate: open the audience with the parley's
   * own speaker and doors. Resolved later through
   * `GameEngine.nomadManager.resolveParley(choiceId)` (see
   * GameModals.handleAudienceChoice) — the engine event only PRESENTS it.
   */
  private async onNomadParley(eventData: Record<string, unknown>) {
    if (this.isAIVsAI) return;
    const choices = Array.isArray(eventData?.choices)
      ? (eventData.choices as AudienceChoice[])
      : [];
    // No doors at all, but a line to say? Then it is an ANNOUNCEMENT (the
    // riders a rival court just bought), which is read rather than answered.
    const greeting = choices.length === 0 && typeof eventData?.leadKey === 'string';
    if (choices.length === 0 && !greeting) return;

    // The clan's identity travels as a nested `speaker` object (name,
    // epithet, icon, big art); the flat legacy keys are still accepted.
    const raw = (eventData.speaker ?? {}) as Record<string, unknown>;
    const nameKey = typeof raw.nameKey === 'string'
      ? raw.nameKey
      : String(eventData.speakerNameKey ?? 'nomad.chieftain');
    const notice: AudienceNotice = {
      civId: -1, // no rival civ stands behind this audience
      mode: greeting ? 'greeting' : 'offer',
      message: '',
      kind: 'nomad',
      speaker: {
        id: typeof raw.id === 'string' ? raw.id : undefined,
        nameKey,
        icon: typeof raw.icon === 'string' ? raw.icon : String(eventData.speakerIcon ?? '🐎'),
        subKey: typeof raw.subKey === 'string' ? raw.subKey : undefined,
        image: typeof raw.image === 'string' ? raw.image : undefined,
      },
      leadKey: typeof eventData.leadKey === 'string' ? eventData.leadKey : undefined,
      eyebrowKey: typeof eventData.eyebrowKey === 'string' ? eventData.eyebrowKey : undefined,
      choices,
      techOffered: typeof eventData.techOffered === 'string' ? eventData.techOffered : undefined,
      goldAmount: typeof eventData.goldAmount === 'number' ? eventData.goldAmount : undefined,
    };
    // The audience is ABOUT a place — take the viewer there (the meeting
    // at the gate, the camp for the market and the plea), and zoom in on
    // the arriving caravan before the audience covers the map. This story
    // focus is part of the blocking audience, even when normal auto-camera
    // is disabled. No coordinates = no pan.
    const col = Number(eventData.col);
    const row = Number(eventData.row);
    const hasFocusTile = Number.isFinite(col) && Number.isFinite(row);
    if (hasFocusTile) this.actions.focusCameraOnTile?.(col, row, false, true);
    this.syncState();
    // Let the camera arrive first so the player sees the caravan and camp
    // before the blocking audience opens. Headless runs and disabled camera
    // animation resolve immediately (or use CameraGlideGate's short timeout).
    if (hasFocusTile && isCameraGliding()) await awaitCameraGlide();
    this.actions.openAudience?.(notice);
  }

  private syncState() {
    if (this.gameEngine.units) this.actions.updateUnits([...this.gameEngine.units]);
    if (this.gameEngine.civilizations) this.actions.updateCivilizations([...this.gameEngine.civilizations]);
    if (this.gameEngine.cities) this.actions.updateCities([...this.gameEngine.cities]);
  }
}
