/**
 * TurnManager - Manages phased turn execution for all civilizations.
 * 
 * TERMINOLOGY:
 * - Round: A round is finished when all active (alive) players have completed their turns.
 *          The game year advances at the end of each round using era-based increments.
 * - Turn: Each player has one turn per round if they are active (not eliminated).
 *         Each turn has phases: START -> UNIT_MOVEMENT -> CITY_PRODUCTION -> RESEARCH -> END
 * - Move: Each unit has available moves (movesRemaining) they can use during their owner's turn.
 *         Units cannot move more than their movesRemaining allows.
 * 
 * Phases: START -> UNIT_MOVEMENT -> CITY_PRODUCTION -> RESEARCH -> END
 * Emits events via GameEngine.onStateChange callback for UI / hooks.
 */
export enum TurnPhase {
  START = 'START',
  UNIT_MOVEMENT = 'UNIT_MOVEMENT',
  CITY_PRODUCTION = 'CITY_PRODUCTION',
  RESEARCH = 'RESEARCH',
  END = 'END'
}

import { AIResearch } from './AI/AIResearch';
import { AIUtility } from './AI/AIUtility';
import { CombatSystem } from './CombatSystem';
import { createDefaultAIState, resolveAICivStrategy } from './AI/AITypes';
import { fishingRelevanceForCiv } from './FisherEconomics';
import { serializeCities } from '../../utils/CitySnapshots';
import { BARBARIAN_CIV_ID } from '../../data/VillageConstants';
import { NOMAD_CIV_ID } from '../../data/NomadConstants';
import { CARAVAN_CITY_MOVE_BONUS, CARAVAN_CITY_MOVE_RADIUS } from '../../data/GameConstants';
import { isWonderId, wonderGroupMembers } from '../../data/WonderData';
import { UNIT_UPGRADE_PATHS } from '../../data/UnitConstants';
import { startingRankForCity, isCombatUnitClass } from './UnitRankSystem';
import { cityBuildingEffects, hasBuildingEffect, isPalaceBuilding } from './BuildingEffects';
import { citizenFoodDemand, AQUEDUCT_HOUSING_CAP, type ProcessTurnResult } from './EconomicManager';
import type { City, Civilization, Technology, Unit } from '../../types/game';
import GameEngine from './GameEngine';
import { aiTurnTimeoutMs, gameSpeedTimeoutFactor } from '../../data/GameConstants';
import { debugLog } from '../../utils/DevLog';

export class TurnManager {
  private gameEngine: GameEngine;
  private unitPaths: Map<string, Array<{ col: number; row: number }>>;
  /**
   * Timeout for the AI movement phase of one civ, in ms. Scaled by map area:
   * the budget was tuned for the 40x40 AI duel, but the 96x60 archipelago does
   * an order of magnitude more pathfinding per turn, and a force-ended turn
   * silently skips every unit that had not been processed — which is
   * indistinguishable from a broken AI when you are watching a demo.
   */
  private get aiTurnTimeoutMs(): number {
    const map = this.gameEngine.map;
    const tiles = map ? map.width * map.height : 0;
    // A deliberately slowed game waits between units on purpose. Without this
    // the watchdog would read that patience as a hung AI and force-end the turn
    // halfway through, which skips every unit it had not reached yet.
    return Math.round(aiTurnTimeoutMs(tiles) * gameSpeedTimeoutFactor(this.gameEngine.getGameSpeedStep()));
  }
  private isProcessingGoToPaths = false; // Prevents auto-end while GoTo is executing
  private aiTurnInProgress = false; // Prevents auto-end / re-entrant phase advances while the AI turn is running

  /**
   * A turn start that was dropped because the game was paused, and the turn
   * advance that was dropped for the same reason.
   *
   * Both entry points used to bail out and simply forget the request, so a
   * pause landing between two phases stopped the cycle for good: the game
   * resumed to a frozen board and nothing ever drove it again. Remembering what
   * was skipped is what lets `onGameResumed` put the cycle back in motion.
   */
  private deferredStartCivId: number | null = null;
  private deferredAdvance = false;

  private currentPlayer: number | null = null;
  private currentPhase: TurnPhase | null = null;
  private playerRegistered = false;
  private roundNumber = 0; // Tracks complete rounds (all players have played)

  constructor(gameEngine: GameEngine) {
    this.gameEngine = gameEngine;
    this.unitPaths = new Map();
    debugLog('[TurnManager] Initialized');
  }

  // --- Public accessors ---
  getPhase(): TurnPhase | null { return this.currentPhase; }
  getCurrentPlayer(): number | null { return this.currentPlayer; }
  getRoundNumber(): number { return this.roundNumber; }
  isProcessingGoTo(): boolean { return this.isProcessingGoToPaths; }
  isAITurnInProgress(): boolean { return this.aiTurnInProgress; }

  /**
   * Wait until no AI turn or GoTo execution is mutating the engine.
   *
   * `loadGame` pauses the engine and then needs the in-flight work to unwind
   * before it replaces the world. The wait is bounded: a wedged AI turn must
   * not make loading impossible, and the load-epoch guard in `AIManager`
   * stops any straggler from mutating the new state afterwards.
   */
  async waitForIdle(timeoutMs = 2500): Promise<boolean> {
    const started = Date.now();
    while (this.aiTurnInProgress || this.isProcessingGoToPaths) {
      if (Date.now() - started >= timeoutMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return true;
  }

  /**
   * Restore turn state after loading a save: the round counter, whose turn it
   * is and which phase they are in. Without this the manager stayed at
   * round 0 / no player after a load and turn processing misbehaved.
   */
  restoreState(state: {
    roundNumber?: number;
    currentPlayer?: number | null;
    currentPhase?: TurnPhase | null;
  }): void {
    if (typeof state.roundNumber === 'number') this.roundNumber = state.roundNumber;
    if (state.currentPlayer !== undefined) this.currentPlayer = state.currentPlayer;
    if (state.currentPhase !== undefined) this.currentPhase = state.currentPhase;
    // The deferred flags and the in-flight guards describe the PREVIOUS
    // session's call stack. They must not be replayed against the loaded world:
    // `onGameResumed` would otherwise start a turn or advance a turn that the
    // old game had queued. Paths are restored separately after this call.
    this.playerRegistered = false;
    this.deferredStartCivId = null;
    this.deferredAdvance = false;
    this.aiTurnInProgress = false;
    this.isProcessingGoToPaths = false;
    debugLog(`[TurnManager] Restored state — round ${this.roundNumber}, player ${this.currentPlayer}, phase ${this.currentPhase}`);
  }

  /** Reset all turn manager state for a new game. */
  reset(): void {
    this.unitPaths.clear();
    this.currentPlayer = null;
    this.currentPhase = null;
    this.playerRegistered = false;
    this.roundNumber = 0;
    this.aiTurnInProgress = false;
    this.isProcessingGoToPaths = false;
    this.deferredStartCivId = null;
    this.deferredAdvance = false;
  }

  // --- Event helper ---
  private emit(eventType: string, data: Record<string, unknown> = {}) {
    if (this.gameEngine && typeof this.gameEngine.onStateChange === 'function') {
      this.gameEngine.onStateChange(eventType, data);
    }
  }

  /**
   * Format year for display (handles BC/AD notation)
   */
  private formatYear(year: number): string {
    if (year < 0) {
      return `${Math.abs(year)} BC`;
    } else if (year === 0) {
      return '1 BC';
    } else {
      return `${year} AD`;
    }
  }

  /**
   * Calculate year increment based on era.
   * Era-based progression:
   * - Before 1000 AD: +20 years/round
   * - 1000-1499 AD: +10 years/round  
   * - 1500-1749 AD: +5 years/round
   * - 1750-1849 AD: +2 years/round
   * - 1850+ AD: +1 year/round
   */
  private getYearIncrement(currentYear: number): number {
    if (currentYear < 1000) {
      return 20;
    } else if (currentYear < 1500) {
      return 10;
    } else if (currentYear < 1750) {
      return 5;
    } else if (currentYear < 1850) {
      return 2;
    } else {
      return 1;
    }
  }

  /**
   * Advance the game year using era-based progression.
   * Skips year 0 (there is no year 0 - goes from 1 BC to 1 AD).
   */
  private advanceYear(): void {
    const currentYear = this.gameEngine.currentYear || -4000;
    const increment = this.getYearIncrement(currentYear);
    let newYear = currentYear + increment;
    
    // Skip year 0 (1 BC -> 1 AD)
    if (currentYear < 0 && newYear >= 0) {
      newYear = newYear === 0 ? 1 : newYear;
    }
    
    this.gameEngine.currentYear = newYear;
    debugLog(`[TurnManager] Year advanced: ${this.formatYear(currentYear)} -> ${this.formatYear(newYear)} (+${increment})`);
  }

  // --- Unit path management (compatibility with previous RoundManager) ---
  setUnitPath(unitId: string, path: Array<{ col: number; row: number }>): void {
    debugLog(`[TurnManager] Setting path for unit ${unitId}:`, path);
    this.unitPaths.set(unitId, path);
  }
  getUnitPath(unitId: string): Array<{ col: number; row: number }> | undefined {
    return this.unitPaths.get(unitId);
  }
  clearUnitPath(unitId: string): void {
    debugLog(`[TurnManager] Clearing path for unit ${unitId}`);
    this.unitPaths.delete(unitId);
  }
  getAllUnitPaths(): Map<string, Array<{ col: number; row: number }>> {
    return new Map(this.unitPaths);
  }
  cleanupDestroyedUnits(existingUnitIds: string[]): void {
    for (const id of Array.from(this.unitPaths.keys())) {
      if (!existingUnitIds.includes(id)) {
        debugLog(`[TurnManager] Cleaning path for destroyed unit ${id}`);
        this.unitPaths.delete(id);
      }
    }
  }

  // --- Turn lifecycle ---

  /**
   * Re-drive the turn cycle after a pause released it.
   *
   * A pause that lands between two phases leaves the chain mid-flight: the
   * pending `startTurn`/`advanceTurn` was skipped, and nothing else ever calls
   * them, so the board stays frozen forever. Replaying exactly the step that
   * was dropped puts the cycle back in motion — and replaying it as the *same*
   * call means the game continues exactly where it stopped, rather than
   * restarting a turn and replaying work that already happened.
   *
   * Called by `GameEngine.setPaused(false)`; a no-op when the pause did not
   * interrupt anything.
   */
  onGameResumed(): void {
    const startCivId = this.deferredStartCivId;
    const advanceDeferred = this.deferredAdvance;
    if (startCivId == null && !advanceDeferred) return;

    // Clear first: both calls can cascade into more of the chain, and a pause
    // landing again mid-cascade must be recorded by the fresh call, not by a
    // stale flag left over from this one.
    this.deferredStartCivId = null;
    this.deferredAdvance = false;

    // A turn that never started takes priority: the advance was queued behind
    // it, and running the advance first would skip the civilization entirely.
    if (startCivId != null) {
      debugLog(`[TurnManager] onGameResumed: replaying deferred startTurn for civ ${startCivId}`);
      this.startTurn(startCivId);
      return;
    }
    debugLog('[TurnManager] onGameResumed: replaying deferred advanceTurn');
    this.advanceTurn();
  }

  startTurn(civilizationId: number): void {
    // Don't start a new turn while the game is paused — otherwise the AI would
    // keep playing through paused turns (e.g. AI-vs-AI auto mode). The request
    // is remembered so `onGameResumed` can replay it instead of dropping the
    // turn on the floor.
    if (this.gameEngine.isPaused) {
      console.warn(`[TurnManager] startTurn: Game paused — deferring turn start for civ ${civilizationId}`);
      this.deferredStartCivId = civilizationId;
      return;
    }
    this.deferredStartCivId = null;
    this.currentPlayer = civilizationId;
    this.currentPhase = TurnPhase.START;
    this.playerRegistered = false;
    // "At the start of the owner's turn every unit is fresh." The reset used
    // to live only in `advanceTurn`, which is the ONE path that calls it —
    // so a harness that drives `startTurn(civ)` for every civ (as
    // `tests/helpers/world.ts` and `scripts/run-ai-batch.mjs` do) reset only
    // whichever single player `advanceTurn` happened to select. Every other
    // civ's units kept `movesRemaining = 0` and `isSkipped = true` from the
    // last time they acted, the AI loop filtered them out (`moves > 0`), and
    // they produced no log at all: 97 of the 205 "idle settler" turns in the
    // pinned measurement were exactly this, and those settlers never got the
    // chance to walk to the site `findBestSettlementForSettler` had already
    // picked for them.
    this.resetUnitsForPlayer(civilizationId);
    
    // Format year for display
    const currentYear = this.gameEngine.currentYear || -4000;
    const yearDisplay = this.formatYear(currentYear);
    
    debugLog(`[TurnManager] Starting turn for civ ${civilizationId} | Round: ${this.roundNumber} | Year: ${yearDisplay}`);
    this.emit('TURN_START', {
      civilizationId,
      roundNumber: this.roundNumber,
      // Full city JSONs of the active player so the game log regularly
      // contains the complete per-player city state.
      cities: serializeCities(
        this.gameEngine?.getAllCities?.()?.filter((c) => c?.civilizationId === civilizationId) ?? [],
      ),
    });

    const civ = this.gameEngine.civilizations?.[civilizationId];
    if (civ?.isAI) {
      // AI auto-registration
      this.registerPlayer(civilizationId);
    } else {
      debugLog('[TurnManager] Awaiting human registration (call turnManager.registerPlayer(civId))');
      setTimeout(() => {
        if (!this.playerRegistered && this.currentPlayer === civilizationId) {
          debugLog('[TurnManager] Reminder: human not registered yet for this turn');
        }
      }, 3000);
    }
  }

  async registerPlayer(civilizationId: number): Promise<boolean> {
    if (this.currentPlayer !== civilizationId) {
      console.warn(`[TurnManager] registerPlayer mismatch expected ${this.currentPlayer} got ${civilizationId}`);
      return false;
    }
    if (this.playerRegistered) {
      debugLog('[TurnManager] Player already registered');
      return true;
    }
    this.playerRegistered = true;
    debugLog(`[TurnManager] Player ${civilizationId} registered`);
    this.emit('PLAYER_REGISTERED', { civilizationId });
    // Move to first actionable phase
    await this.advanceToPhase(TurnPhase.UNIT_MOVEMENT);
    return true;
  }

  async nextPhase(): Promise<void> {
    if (this.currentPlayer == null || this.currentPhase == null) return;
    switch (this.currentPhase) {
      case TurnPhase.START:
        await this.advanceToPhase(TurnPhase.UNIT_MOVEMENT); break;
      case TurnPhase.UNIT_MOVEMENT:
        await this.advanceToPhase(TurnPhase.CITY_PRODUCTION); break;
      case TurnPhase.CITY_PRODUCTION:
        await this.advanceToPhase(TurnPhase.RESEARCH); break;
      case TurnPhase.RESEARCH:
        await this.advanceToPhase(TurnPhase.END); break;
      case TurnPhase.END:
        debugLog('[TurnManager] nextPhase: At END phase, not advancing further (finalization happens via advanceToPhase)');
        break;
    }
  }

  /**
   * End the current human player's turn properly by advancing through all remaining phases.
   * This ensures CITY_PRODUCTION, RESEARCH, and END phases are processed before moving to the next player.
   * Should be called when:
   * - Human clicks "End Turn" button
   * - Auto-end turn triggers (all units done)
   */
  async endHumanTurn(): Promise<void> {
    const civId = this.currentPlayer;
    if (civId == null) {
      console.warn('[TurnManager] endHumanTurn: No current player');
      return;
    }
    
    const civ = this.gameEngine.civilizations?.[civId];
    if (!civ?.isHuman) {
      console.warn(`[TurnManager] endHumanTurn: Player ${civId} is not human, ignoring`);
      return;
    }

    // Research must never sit idle — but the opening rounds intentionally run
    // without a target: the engine itself refuses every research selection
    // before RESEARCH_UNLOCK_ROUND (GameEngine.setResearch), so this
    // auto-assignment is a no-op there and the science is banked instead.
    if (!civ.currentResearch && typeof this.gameEngine.autoSelectResearch === 'function') {
      const autoPicked = this.gameEngine.autoSelectResearch(civId);
      if (autoPicked) {
        debugLog(`[TurnManager] No research selected — auto-selected '${autoPicked}' for ${civ.name}`);
      }
    }
    
    debugLog(`[TurnManager] endHumanTurn: Ending turn for human player ${civId}, current phase: ${this.currentPhase}`);
    
    // Advance through remaining phases. advanceToPhase handles END phase finalization.
    if (this.currentPhase === TurnPhase.UNIT_MOVEMENT) {
      await this.advanceToPhase(TurnPhase.CITY_PRODUCTION);
    }
    if (this.currentPhase === TurnPhase.CITY_PRODUCTION) {
      await this.advanceToPhase(TurnPhase.RESEARCH);
    }
    if (this.currentPhase === TurnPhase.RESEARCH) {
      await this.advanceToPhase(TurnPhase.END);
    }
    
    debugLog(`[TurnManager] endHumanTurn: Human player ${civId} turn completed`);
  }

  private async advanceToPhase(phase: TurnPhase): Promise<void> {
    if (this.currentPlayer == null) return;
    this.currentPhase = phase;
    debugLog(`[TurnManager] Phase -> ${phase} for civ ${this.currentPlayer}`);
    this.emit('PHASE_CHANGE', { civilizationId: this.currentPlayer, phase });

    switch (phase) {
      case TurnPhase.UNIT_MOVEMENT:
        await this.processAutomatedMovements(this.currentPlayer);
        
        // Initialize the unit turn queue for this player
        if (this.gameEngine.unitTurnQueue) {
          this.gameEngine.unitTurnQueue.initializeQueue(this.currentPlayer);
        }
        
        // Human movement waits for UI. AI movement triggered asynchronously below.
        {
          const civ = this.gameEngine.civilizations?.[this.currentPlayer];
          if (civ?.isAI) {
            this.runAIUnitMovementPhase(this.currentPlayer);
          } else if (civ?.isHuman) {
            // For human players, auto-select and focus on the first unit in the queue
            this.selectCurrentQueueUnit(this.currentPlayer);
          }
        }

        // After GoTo paths are processed and queue is initialized, check if turn should auto-end
        // (GoTo movements may have consumed all unit moves, leaving nothing for the player to do)
        if (this.gameEngine.checkAndEndTurnIfNoMoves) {
          this.gameEngine.checkAndEndTurnIfNoMoves('turn-start');
        }
        break;
      case TurnPhase.CITY_PRODUCTION:
        this.handleCityProduction(this.currentPlayer);
        break;
      case TurnPhase.RESEARCH:
        this.handleResearch(this.currentPlayer);
        break;
      case TurnPhase.END:
        // Clear the unit queue at end of turn
        if (this.gameEngine.unitTurnQueue) {
          this.gameEngine.unitTurnQueue.clearQueue(this.currentPlayer);
        }
        this.finalizeEndPhase(this.currentPlayer);
        break;
      case TurnPhase.START:
        // Should not be re-entered via advanceToPhase
        break;
    }
  }

  /**
   * Select and focus on the current unit in the queue for human players.
   * This auto-selects the unit and centers the camera on it.
   */
  private selectCurrentQueueUnit(civilizationId: number): void {
    const queue = this.gameEngine.unitTurnQueue;
    if (!queue) return;
    
    const currentUnit = queue.getCurrentUnit(civilizationId);
    if (currentUnit) {
      debugLog(`[TurnManager] Auto-selecting queue unit: ${currentUnit.id} (${currentUnit.type}) at (${currentUnit.col}, ${currentUnit.row})`);
      
      // Emit event to select and focus on this unit
      this.emit('SELECT_QUEUE_UNIT', { 
        unit: currentUnit,
        civilizationId 
      });
      
      // Also update store directly if available
      if (this.gameEngine.storeActions) {
        this.gameEngine.storeActions.selectUnit(currentUnit.id);
      }
    } else {
      debugLog(`[TurnManager] No units in queue for civ ${civilizationId}`);
    }
  }

  // --- Phase handlers ---
  private runAIUnitMovementPhase(civilizationId: number) {
    debugLog(`[TurnManager] AI movement phase for civ ${civilizationId}`);
    if (!this.gameEngine.processAITurn) {
      this.nextPhase();
      return;
    }
    // Flag that an AI turn is in flight so checkAndEndTurnIfNoMoves cannot
    // re-entrantly advance the phase chain while the AI is still processing
    // (that used to start the NEXT player's turn mid-AI-turn, leaving a stale
    // AI turn running on the wrong player which froze all unit movement).
    this.aiTurnInProgress = true;
    const promise = this.gameEngine.processAITurn(civilizationId);
    if (!promise || typeof promise.then !== 'function') {
      console.warn('[TurnManager] AI processAITurn not promise-based; skipping to production');
      this.aiTurnInProgress = false;
      this.nextPhase(); // CITY_PRODUCTION
      return;
    }
    let finished = false;
    const onTimeout = () => {
      if (!finished && this.currentPlayer === civilizationId) {
        console.warn(
          `[TurnManager] ⏰ AI movement timeout for civ ${civilizationId} `
          + `(budget ${this.aiTurnTimeoutMs}ms)`,
        );
        this.forceEndAITurn(civilizationId, 'timeout');
      }
    };
    // Browser: wall-clock safety net. Server: a deadline on the simulation
    // clock, so the watchdog fires after the same number of ticks on every
    // room regardless of host speed.
    const tickCancel = this.gameEngine.usesTickClock
      ? this.gameEngine.scheduleTickDeadline(
        this.gameEngine.ticksFor(this.aiTurnTimeoutMs), onTimeout,
      )
      : null;
    const timeoutHandle = tickCancel ? null : setTimeout(onTimeout, this.aiTurnTimeoutMs);
    const clearWatchdog = () => {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
      tickCancel?.();
    };

      promise.then(() => {
      if (finished) return;
      finished = true; clearWatchdog();
      if (this.currentPlayer !== civilizationId) {
        console.warn(`[TurnManager] Stale AI turn for civ ${civilizationId} resolved on civ ${this.currentPlayer}'s turn — not advancing phases`);
        return;
      }
      this.aiTurnInProgress = false;
      // Phase transitions fire as synchronous microtasks. The test harness
      // (or the engine's own endHumanTurn path) also calls nextPhase, which
      // can double-advance the turn. We rely on the test guard (see
      // aiAggression.test.ts) and the isAITurnInProgress check in
      // checkAndEndTurnIfNoMoves to prevent this. If this.chached var is
      // stale (the test already called nextPhase), the currentPlayer check
      // catches it and returns early.
      this.nextPhase(); // CITY_PRODUCTION
      this.nextPhase(); // RESEARCH
      this.nextPhase(); // END
    }).catch(err => {
      if (finished) return;
      finished = true; clearWatchdog();
      console.error('[TurnManager] AI movement error:', err);
      if (this.currentPlayer === civilizationId) {
        this.forceEndAITurn(civilizationId, 'error');
      } else {
        // Stale turn errored on another player's turn — leave their state alone.
        console.warn(`[TurnManager] Stale AI turn for civ ${civilizationId} errored on civ ${this.currentPlayer}'s turn`);
      }
    });
  }

  private handleCityProduction(civilizationId: number) {
    debugLog(`[TurnManager] City production phase for civ ${civilizationId}`);
    try {
      const civ = this.gameEngine.civilizations?.[civilizationId];
      // Runs for human cities too: the CITY GOVERNOR (who works the tiles) runs
      // for every city, while building automation only touches the cities that
      // have Auto Production enabled.
      if (civ && this.gameEngine.autoProduction) {
        this.gameEngine.autoProduction.processAutoProductionForCivilization(civilizationId);
      }
      this.emit('CITY_PRODUCTION_PHASE', { civilizationId });
    } catch (e) {
      console.warn('[TurnManager] City production error', e);
    }
  }

  private handleResearch(civilizationId: number) {
    debugLog(`[TurnManager] Research phase for civ ${civilizationId}`);
    
    // If AI has no current research, select one via AIResearch
    const civ = this.gameEngine.civilizations?.[civilizationId];
    if (civ && !civ.isHuman && !civ.currentResearch && typeof this.gameEngine.setResearch === 'function') {
      try {
        const storage = this.gameEngine.getPlayerStorage?.(civilizationId);
        const aiState = storage?.turnData?.aiState ?? createDefaultAIState();
        const strategy = resolveAICivStrategy(civ, aiState);

        const cities = this.gameEngine.cities?.filter((c) => c.civilizationId === civilizationId) ?? [];
        const gameState = {
          currentYear: this.gameEngine.currentYear ?? -4000,
          roundNumber: this.roundNumber,
          numCities: cities.length,
          numEnemyCitiesKnown: 0,
          isAtWar: this.atWar(civilizationId),
          hasLibrary: cities.some((c) => c.buildings?.includes('library')),
            totalScience: this.gameEngine.cities?.reduce((s: number, c: City) => s + (c.science || 0), 0) ?? 0,
          hasWaterAccess: cities.some((city) => this.cityHasDirectWaterAccess(city)),
          // The Harbor (Fisher Boat) prerequisite is scored by AIResearch from
          // this; without it the naval branch never unlocked the boat.
          fishingRelevance: fishingRelevanceForCiv(this.gameEngine, civilizationId),
        };

        const techChoice = AIResearch.selectResearch(civ, strategy, gameState);
        if (techChoice) {
          this.gameEngine.setResearch(civilizationId, techChoice);
          debugLog(`[TurnManager] AI ${civ.name} selected research: ${techChoice}`);
        }
      } catch (err) {
        console.warn('[TurnManager] Failed to select AI research in handleResearch', err);
      }
    }

    this.emit('RESEARCH_PHASE', { civilizationId });
  }

  private cityHasDirectWaterAccess(city: { col: number; row: number }): boolean {
    for (let dCol = -1; dCol <= 1; dCol++) {
      for (let dRow = -1; dRow <= 1; dRow++) {
        if (dCol === 0 && dRow === 0) continue;
        const tile = this.gameEngine.getTileAt?.(city.col + dCol, city.row + dRow);
        if (tile?.type === 'ocean' || tile?.type === 'sea' || tile?.type === 'river') return true;
      }
    }
    return false;
  }

  private finalizeEndPhase(civilizationId: number) {
    debugLog(`[TurnManager] Finalizing end phase for civ ${civilizationId}`);
    
    // Emit event for UI to clear highlights and selection; include the active
    // player's full city JSONs so the game log carries them on every turn end.
    this.emit('TURN_END', {
      civilizationId,
      roundNumber: this.roundNumber,
      cities: serializeCities(
        this.gameEngine?.getAllCities?.()?.filter((c) => c?.civilizationId === civilizationId) ?? [],
      ),
    });
    
    // Advance to the next player's turn
    this.advanceTurn();
  }

  /**
   * Advance to the next player's turn.
   * When all active players have had their turn, a new round begins and the year advances.
   * This is the core turn management logic - no external calls needed.
   */
  advanceTurn(): void {
    debugLog('[TurnManager] advanceTurn: Advancing from player', this.currentPlayer);
    
    // Do not advance to the next player while paused — this freezes the whole
    // turn cycle (human AND AI) so nothing continues behind the pause screen.
    // Remembered so `onGameResumed` can pick the cycle back up.
    if (this.gameEngine.isPaused) {
      console.warn('[TurnManager] advanceTurn: Game paused — deferring turn advance');
      this.deferredAdvance = true;
      return;
    }
    this.deferredAdvance = false;
    
    const previousPlayer = this.currentPlayer;
    
    // Get only active (alive) civilizations. The barbarian faction (if it has
    // been promoted to a real faction by capturing a city) is EXCLUDED from the
    // normal turn rotation — its units and cities are driven by the dedicated
    // BarbarianManager once per round instead.
    const activeCivs = this.gameEngine.civilizations?.filter((civ) => civ.isAlive !== false && civ.id !== BARBARIAN_CIV_ID) || [];
    const numActiveCivs = activeCivs.length;
    
    if (numActiveCivs === 0) {
      console.error('[TurnManager] advanceTurn: No active civilizations found');
      return;
    }
    
    // Find current player's index in active civs and move to next
    const currentActiveIndex = activeCivs.findIndex((civ) => civ.id === previousPlayer);
    const nextActiveIndex = (currentActiveIndex + 1) % numActiveCivs;
    const nextCiv = activeCivs[nextActiveIndex];
    const nextPlayer = nextCiv?.id ?? 0;
    
    if (!nextCiv) {
      console.error('[TurnManager] advanceTurn: Next civilization not found');
      return;
    }
    
    // Check if a new round is starting (wrapped back to first active player)
    const isNewRound = nextActiveIndex === 0 && currentActiveIndex !== -1;
    
    if (isNewRound) {
      this.roundNumber += 1;
      // Advance year using era-based progression
      this.advanceYear();
      // Also sync to GameEngine.currentTurn for consistency
      this.gameEngine.currentTurn = this.roundNumber;
      
      // Phase 3.1: Update scout memory with new round and prune old discoveries
      this.gameEngine.scoutMemory.setCurrentRound(this.roundNumber);

      // Barbarians act once per round — their own dedicated AI (hunt cities,
      // and captured cities pump out raiders). Runs before any civ moves so
      // the horde's actions are visible within the round.
      this.gameEngine.barbarianManager?.processBarbarians();

      debugLog(`[TurnManager] ═══════════════════════════════════════════════`);
      debugLog(`[TurnManager] NEW ROUND ${this.roundNumber} | Year: ${this.formatYear(this.gameEngine.currentYear)}`);
      debugLog(`[TurnManager] ═══════════════════════════════════════════════`);
      this.gameEngine.log?.('turn', `ROUND ${this.roundNumber} | Year: ${this.formatYear(this.gameEngine.currentYear)}`);
      
      // Sync turn and year to the store
      if (this.gameEngine.storeActions) {
        this.gameEngine.storeActions.updateGameState({
          currentTurn: this.roundNumber,
          currentYear: this.gameEngine.currentYear
        });
      }

      // Process diplomacy turn (reputation recovery, ceasefire timers)
      if (this.gameEngine.diplomacyManager) {
        this.gameEngine.diplomacyManager.processTurn(this.roundNumber);
      }

      // Team coordination (fixed alliances): recompute per-team directives
      // (scout region claims, POI pruning, later war plans) once per round,
      // before any member takes its turn. Free-for-all is a no-op inside.
      this.gameEngine.teamCoordinator?.processRound(this.roundNumber);

      // The nomads: spawn / parley / race / depart, once per round, in
      // single-human games only (no-op elsewhere).
      this.gameEngine.nomadManager?.processRound(this.roundNumber);
    }
    
    // Sync active player to store on every turn change
    if (this.gameEngine.storeActions) {
      this.gameEngine.storeActions.updateGameState({
        activePlayer: nextPlayer
      });
    }
    
    debugLog(`[TurnManager] advanceTurn: Moving from player ${previousPlayer} to ${nextPlayer} (${nextCiv.name}, ${nextCiv.isHuman ? 'human' : 'AI'})`);

    if (this.gameEngine.victoryManager && this.gameEngine.victoryManager.evaluateEndOfTurn()) {
      debugLog('[TurnManager] advanceTurn: VictoryManager reported game end; halting further turn processing.');
      this.currentPlayer = null;
      this.currentPhase = null;
      return;
    }
    
    // Update active player in game engine
    this.gameEngine.activePlayer = nextPlayer;
    
    // Process turn-based game events (production, purchases, research).
    // Unit moves are reset inside `startTurn` — see there.
    this.processTurnEvents(nextPlayer);
    
    // Hotseat handoff: when the next player is a human in hotseat mode, pause
    // and emit a HANDOFF event so the UI can show the "pass the device" screen.
    // The game resumes when the player clicks Ready (via `resumeFromHandoff`).
    const gameMode = this.gameEngine.gameSettings?.gameMode;
    const humanIds = this.gameEngine.gameSettings?.humanPlayerIds ?? [0];
    const skipHandoff = this.gameEngine.runtime.skipHotseatHandoff();
    if (gameMode === 'hotseat' && humanIds.includes(nextPlayer) && !skipHandoff) {
      const civ = this.gameEngine.civilizations?.[nextPlayer];
      this.gameEngine.setPaused(true);
      this.gameEngine.onStateChange?.('HANDOFF', {
        playerId: nextPlayer,
        playerName: civ?.name ?? `Player ${nextPlayer + 1}`,
        leader: civ?.leader ?? '',
        color: civ?.color ?? '#888',
      });
      // Remember to start this player's turn when the handoff is acknowledged.
      this.deferredStartCivId = nextPlayer;
      return;
    } else if (gameMode === 'hotseat' && humanIds.includes(nextPlayer) && skipHandoff) {
      // Skip the handoff overlay — just start the turn directly.
      this.startTurn(nextPlayer);
      return;
    }
    
    // Start the new turn
    this.startTurn(nextPlayer);
  }

  /**
   * Reset units for a player at the start of their turn
   */
    /** Whether a Caravan stands near enough to a city for its move bonus. */
  private caravanNearCity(unit: Unit): boolean {
    const cities = this.gameEngine.cities ?? [];
    const grid = this.gameEngine.squareGrid;
    for (const c of cities) {
      // Chebyshev — 8-way movement across a square grid. `squareDistance` is
      // Manhattan (4 for the two-tile diagonal), which would exclude exactly the
      // diagonal approach that matters most to a unit walking to a city.
      const d = grid?.chebyshevDistance
        ? grid.chebyshevDistance(unit.col, unit.row, c.col, c.row)
        : Math.max(Math.abs(unit.col - c.col), Math.abs(unit.row - c.row));
      if (d <= CARAVAN_CITY_MOVE_RADIUS) return true;
    }
    return false;
  }

  private resetUnitsForPlayer(playerId: number): void {
    // Access UNIT_PROPS from Constants or global scope
    const UNIT_PROPS = (this.gameEngine.constructor as typeof GameEngine).UNIT_PROPS
      || (globalThis as { UNIT_PROPS?: typeof GameEngine['UNIT_PROPS'] }).UNIT_PROPS;
    const units = this.gameEngine.units.filter((u) => u.civilizationId === playerId);

    debugLog(`[TurnManager] Resetting moves for ${units.length} units of player ${playerId}`);

    // Own-city tiles for the healing pass below (one scan, not one per unit).
    const ownCityKeys = new Set(
      (this.gameEngine.cities ?? [])
        .filter((c) => c.civilizationId === playerId)
        .map((c) => `${c.col},${c.row}`),
    );

    units.forEach((unit) => {
      // A unit killed in combat only lingers for its death animation: it must
      // NOT get fresh movement points at the start of a turn (it would come
      // back to life as a zombie until the delayed removal fires).
      if (unit.isDefeated === true) {
        unit.movesRemaining = 0;
        unit.areTurnsDone = true;
        return;
      }
      // City healing: a damaged unit stationed inside one of its own cities
      // recovers 2 HP, up to a lifetime total of 15% of all battle damage it
      // ever took (see CombatSystem.cityHealAmount). Runs before the
      // fortified/sleeping early-returns below on purpose — an entrenched
      // garrison heals exactly like everyone else under the roof.
      if (ownCityKeys.has(`${unit.col},${unit.row}`)) {
        const heal = CombatSystem.cityHealAmount(unit);
        if (heal > 0) {
          unit.health = Math.min(100, (unit.health ?? 100) + heal);
          unit.healedInCityTotal = (unit.healedInCityTotal ?? 0) + heal;
          unit._healedRound = this.getRoundNumber();
        }
      }
      // A passenger aboard a ferry is not a separate actor: it travels with
      // the ship and only acts again after being unloaded.
      if (unit.embarkedOn) {
        unit.movesRemaining = 0;
        unit.areTurnsDone = true;
        return;
      }
      const unitProps = UNIT_PROPS?.[unit.type];

      // A FORTIFIED unit has already chosen to sit this one out: it keeps zero
      // movement and stays out of the turn, so the turn manager never calls it
      // up (a garrison inside a city is not even drawn on the map). It is woken
      // by unfortifying, by an enemy coming into sight, or by an attack.
      if (unit.isFortified) {
        unit.movesRemaining = 0;
        unit.areTurnsDone = true;
        return;
      }

      // A SLEEPING unit keeps its movement (waking it must leave it ready to
      // act) but is likewise not called up — the queue skips it, so it only
      // acts when something wakes it or the player picks it.
      //
      // Lighthouse / Magellan's Expedition: the owner's sea units get +N
      // movement — applied to BOTH maxMoves and the fresh reset so GoTo,
      // pathfinding and the movement preview all see the bonus.
      const baseMoves = unitProps?.movement || 1;
      // A Caravan near a city gets one more move for the turn (see the
      // constants block). The only stat it changes is the effective per-turn
      // movement: `UNIT_PROPS` still says 1, so anything reading the raw table
      // sees the honest plodding camel and only the unit in play is faster.
      // Applied to `maxMoves` too so the preview, GoTo and pathfinding agree.
      const movesPerTurn = (unit.type === 'caravan'
        && this.caravanNearCity(unit)
        && baseMoves < CARAVAN_CITY_MOVE_BONUS)
        ? CARAVAN_CITY_MOVE_BONUS
        : baseMoves;
      if (unitProps?.naval) {
        const navalBonus = this.gameEngine.wonderEffects?.navalMoveBonus(playerId) ?? 0;
        unit.maxMoves = Math.max(movesPerTurn, baseMoves + navalBonus);
        unit.movesRemaining = unit.maxMoves;
      } else {
        unit.maxMoves = movesPerTurn;
        unit.movesRemaining = movesPerTurn;
      }
      // Civ1: at the start of the owner's turn every unit is "fresh" — full
      // movement restored and no action taken yet, so the Minimum-1-Move
      // exception applies to its first move.
      unit.hasMovedThisTurn = false;
      unit.areTurnsDone = unit.isSleeping === true;
      unit.isSkipped = false; // "Skip turn" only applies to the current turn

      // Civ1 multi-turn settler construction: a settler with in-progress
      // improvement work spends this turn on the site. advanceUnitWork
      // decrements the worker-turns and — if still under construction —
      // consumes the moves we just reset; when it completes the settler keeps
      // its fresh moves and can move on.
      if (unit.workTarget) {
        this.gameEngine.advanceUnitWork(unit.id);
      }

      // Fisher Boat: the automatic fishing route is advanced at the start of
      // the turn (collect / sail home / sail back out) with fresh moves.
      if (unit.fishingRoute) {
        this.gameEngine.advanceFishing(unit.id);
      }

      // Trade Ship: the automatic harbour-to-harbour run is advanced at the
      // start of the turn, paying out gold on every arrival, then turning
      // around.
      if (unit.tradeShipRoute) {
        this.gameEngine.advanceTradeShip(unit.id);
      } else if (unit.type === 'trade_ship') {
        // Auto-establish a route for a trade ship at a harbour with no route
        // yet — build it, and it runs. This is the "auto-delivery" the trade
        // ship is meant to provide: no manual click needed to open the first
        // route.
        this.gameEngine.autoEstablishTradeShipRoute(unit.id);
      }
    });
  }

  /**
   * Process turn events: city production, purchases, research
   */
  private processTurnEvents(playerId: number): void {
    debugLog(`[TurnManager] Processing turn events for player ${playerId}`);
    
    // Process purchased items from previous turn
    this.gameEngine.cities?.forEach((city) => {
      if (city.purchasedThisTurn && city.purchasedThisTurn.length > 0) {
        city.purchasedThisTurn.forEach((item) => {
          if (item.type === 'unit') {
            this.createPurchasedUnit(city, item);
          } else if (item.type === 'building') {
            const result = this.addBuildingToCity(city, item.itemType, true);
            if (result === 'conflict') {
              // Another city/civ finished this wonder first — the purchase is
              // void, so hand the gold back instead of silently eating it.
              const owner = this.gameEngine.civilizations?.[city.civilizationId];
              if (owner?.resources && typeof item.cost === 'number') {
                owner.resources.gold = (owner.resources.gold ?? 0) + item.cost;
              }
            }
          }
        });
        city.purchasedThisTurn = [];
      }
      // Reset sell tracking for the new turn
      city.soldBuildingThisTurn = false;
    });

    // Process cities for the active player
    const playerCities = this.gameEngine.cities?.filter((c) => c.civilizationId === playerId) || [];
    const civ = this.gameEngine.civilizations[playerId];

    // Compute real tile-based yields FIRST so production/growth use real
    // food/production, then economic outputs + happiness so disorder is known
    // before production/growth is applied.
    playerCities.forEach((city: City) => {
      this.gameEngine.economicManager?.recomputeCityYields(city);
      this.gameEngine.economicManager?.applyCityOutputs(city, civ);
    });

    playerCities.forEach((city: City) => {
      // Captured-city unrest fades a little each turn (Civ1: resentment
      // subsides once the new owner garrisons and manages the city).
      if (city.capturedTurns && city.capturedTurns > 0) {
        city.capturedTurns -= 1;
        if (city.capturedTurns < 0) city.capturedTurns = 0;
      }
      const inDisorder = city.disorder === true;
      const wasInDisorder = city.disorderLastTurn === true;
      // Emit CITY_DISORDER only on transitions (enter/leave) to avoid spamming.
      if (inDisorder !== wasInDisorder) {
        if (this.gameEngine.onStateChange) {
          this.gameEngine.onStateChange('CITY_DISORDER', { city, civilizationId: playerId });
        }
        // When disorder ends, auto-assign citizens back to their fields so
        // production and food yields resume immediately.
        if (wasInDisorder && !inDisorder && this.gameEngine.map) {
          this.gameEngine.economicManager?.recomputeCityYields(city);
        }
      }
      city.disorderLastTurn = inDisorder;

      // Food is ALWAYS processed — citizens eat during disorder, which
      // decrements foodStored and can trigger starvation.  Only the growth
      // check (population increase) is skipped during disorder.
      this.processCityGrowth(city, inDisorder);
      if (inDisorder) {
        // Disorder halts growth (stability) but NOT production — otherwise a
        // low-commerce economy (trade ~0) would deadlock forever. Commerce is
        // already lost to unrest in EconomicManager.applyCityOutputs.
        debugLog(`[TurnManager] City ${city.name} is in disorder — growth halted`);
      }
      this.processCityProduction(city);

      // Random disasters strike at the very end of the city's turn: growth
      // and production have both landed, so the loss is felt on the turn it
      // arrives. The manager keeps the Civ1 rules and owns the frequency
      // (see DisasterManager).
      this.gameEngine.disasterManager?.processCity(city, civ);
    });

    // Process civilization resources (rate-based income + upkeep) and research
    if (civ) {
      // Advance any revolution (anarchy) countdown so the pending government
      // applies BEFORE the economy is computed for this turn.
      this.gameEngine.governmentManager?.processTurn(civ);
      const econResult = this.processCivilizationResources(civ);
      // Leonardo's Workshop: obsolete units upgrade automatically once their
      // modern replacement's technology is known.
      this.processLeonardoUpgrades(civ);
      if (econResult && (econResult.upkeep > 0 || econResult.disbanded > 0)) {
        this.gameEngine.log('economy',
          `Upkeep −${econResult.upkeep} gold (deficit ${econResult.deficit}, ${econResult.disbanded} unit(s) disbanded)`,
          { upkeep: econResult.upkeep, deficit: econResult.deficit, disbanded: econResult.disbanded, civilizationId: playerId });
      }
      this.processCivilizationResearch(civ);
    }

    // Update store with processed state
    if (this.gameEngine.storeActions) {
      this.gameEngine.storeActions.updateCities([...this.gameEngine.cities]);
      this.gameEngine.storeActions.updateCivilizations([...this.gameEngine.civilizations]);
      this.gameEngine.storeActions.updateUnits([...this.gameEngine.units]);
    }

    // Emit event for UI synchronization
    this.emit('TURN_PROCESSED', { civilizationId: playerId });
  }

  private createPurchasedUnit(city: City, item: { type?: string; itemType?: string; name?: string; cost?: number }): void {
    const unitType = item.itemType;
    // Purchased units do NOT consume population or destroy the city —
    // that only happens for shield-based production (Civ1 rules).
    this.createProducedUnit(city, unitType, 'UNIT_PURCHASED', /* isPurchased */ true);
  }

  private processCityProduction(city: City): void {
    // Start production from queue if needed
    if (!city.currentProduction && city.buildQueue && city.buildQueue.length > 0) {
      const nextItem = city.buildQueue.shift();
      if (nextItem) {
        city.currentProduction = nextItem;
        city.productionProgress = city.carriedOverProgress || 0;
        city.carriedOverProgress = 0;
      }
    }

    // Add production
    if (city.currentProduction) {
      const effects = cityBuildingEffects(city);
      // Barracks' declared `unitProduction` speeds up the city's COMBAT
      // builds only — not wonders, buildings or civilians (its description:
      // "increases the production of military units").
      const itemUnitType = city.currentProduction.type === 'unit'
        ? String(city.currentProduction.itemType ?? '')
        : '';
      const unitProps = itemUnitType
        ? (this.gameEngine.constructor as typeof GameEngine).UNIT_PROPS?.[itemUnitType]
        : undefined;
      const militaryBonus = isCombatUnitClass(unitProps?.type)
        ? effects.unitProduction
        : 0;
      const grossShields = (city.yields?.production ?? 0) + militaryBonus;
      const shieldSupport = this.calculateCityShieldSupport(city);
      city.productionStored += Math.max(0, grossShields - shieldSupport);
      city.productionProgress = city.productionStored;

      if (city.productionStored >= city.currentProduction.cost) {
        this.completeProduction(city);
      }
    }
  }

  /**
   * Civ1-style shield support. A city supports up to its population, capped
   * by the government's per-city allowance; units beyond that allowance
   * consume one shield each. NONE units never enter the calculation.
   */
  private calculateCityShieldSupport(city: City): number {
    const civ = this.gameEngine.civilizations?.[city.civilizationId];
    const government = String(civ?.government ?? 'despotism').toLowerCase();
    
    // Civ1: only settlers cost shields in Republic and Democracy.
    // In Republic: 1 shield per settler. In Democracy: 1 shield per settler.
    // All other governments: settlers cost 0 shields.
    if (government === 'republic' || government === 'democracy') {
      const settlerCount = (this.gameEngine.units ?? []).filter(
        (unit) => unit.type === 'settler'
          && unit.homeCityId === city.id
          && !unit.isNoneUnit,
      ).length;
      return settlerCount; // 1 shield per settler
    }
    
    // Despotism/Monarchy/Communism/Anarchy: no shield support for settlers.
    return 0;
  }

  private completeProduction(city: City): void {
    debugLog(`[TurnManager] City ${city.name} completed production: ${city.currentProduction.type} ${city.currentProduction.itemType}`);
    
    city.productionStored = 0;
    city.productionProgress = 0;

    if (city.currentProduction.type === 'unit') {
      const cityDestroyed = this.createProducedUnit(city, city.currentProduction.itemType);
      if (cityDestroyed) return;
    } else if (city.currentProduction.type === 'building') {
      const result = this.addBuildingToCity(city, city.currentProduction.itemType, false);
      if (result === 'conflict') {
        // Spec rule: only the FIRST city to finish a wonder gets it. Everyone
        // else loses the invested shields and the city goes idle — the queue
        // is kept, but nothing starts automatically this turn.
        city.currentProduction = null;
        city.productionStored = 0;
        city.productionProgress = 0;
        debugLog(`[TurnManager] Wonder conflict cancelled production in ${city.name}`);
        return;
      }
    }

    // Advance queue if present
    if (Array.isArray(city.buildQueue) && city.buildQueue.length > 0) {
      city.currentProduction = city.buildQueue.shift();
      city.productionProgress = 0;
    } else {
      city.currentProduction = null;
      // Queue empty after completion — let auto-production fill it next turn
      if (this.gameEngine.autoProduction && city.autoProduction) {
        this.gameEngine.autoProduction.ensureProductionQueue(city.id);
      }
    }
  }

  private createProducedUnit(city: City, unitType: string, eventType = 'UNIT_PRODUCED', isPurchased = false): boolean {
    const unitProps = ((this.gameEngine.constructor as typeof GameEngine).UNIT_PROPS?.[unitType]
      ?? { movement: 1, attack: 0, defense: 1 }) as {
        movement: number; attack: number; defense: number;
        hitPoints?: number; maintenance?: number; icon?: string;
        type?: 'civilian' | 'military' | 'siege' | 'naval' | 'scout' | 'air';
      };
    const isSettler = unitType === 'settler';
    const isChieftain = String(this.gameEngine.gameSettings?.difficulty ?? '').toUpperCase() === 'CHIEFTAIN';
    const population = Number(city.population ?? 1);
    // Purchased settlers do NOT consume population or destroy the city —
    // only shield-based production triggers the Civ1 settler rule.
    const destroysCity = isSettler && population <= 1 && !isChieftain && !isPurchased;

    if (isSettler && population > 1 && !isPurchased) {
      // Civ1 consumes exactly one citizen when the settler completes.
      city.population = population - 1;
      city.foodNeeded = (city.population + 1) * 10;
      if (typeof city.hitPoints === 'number') city.hitPoints = Math.min(city.hitPoints, city.population);
      // The lost citizen takes a specialist or a worked tile with it, whichever
      // the city can spare. Without this a size-2 city kept 2 specialists after
      // dropping to pop 1 — an impossible city, and the long-run invariant
      // suite failed on it.
      this.gameEngine.economicManager?.fitCityToPopulation(city);
    }

    // Mirror GameEngine.createUnit so produced units have full combat stats
    // (attack/defense/maxMoves). Previously these were missing, which made
    // `attacker.attack` undefined → NaN strength → produced units ALWAYS
    // lost combat.
    // Lighthouse / Magellan: the owner's sea units roll off the ways faster.
    const navalMoveBonus =
      (this.gameEngine.constructor as typeof GameEngine).UNIT_PROPS?.[unitType]?.naval
        ? this.gameEngine.wonderEffects?.navalMoveBonus(city.civilizationId) ?? 0
        : 0;
    const producedMaxMoves = (unitProps.movement || 1) + navalMoveBonus;
    const unit = {
      id: this.gameEngine.nextId('u'),
      type: unitType,
      civilizationId: city.civilizationId,
      col: city.col,
      row: city.row,
      health: 100,
      hitPoints: unitProps.hitPoints ?? 2,
      maxHitPoints: unitProps.hitPoints ?? 2,
      movement: producedMaxMoves,
      movesRemaining: producedMaxMoves,
      maxMoves: producedMaxMoves,
      hasMovedThisTurn: false,
      // Civ1 Barracks: combat units roll off the ways as Seasoned (rank 3
      // of 4); civilians and barracks-less cities start as green Rookies.
      ...startingRankForCity(city, unitProps.type),
      attack: unitProps.attack || 0,
      defense: unitProps.defense || 1,
      maintenance: destroysCity ? 0 : (unitProps.maintenance ?? 0),
      icon: unitProps.icon || '⚔️',
      orders: null,
      homeCityId: destroysCity ? null : city.id,
      isNoneUnit: destroysCity,
      foodSupport: destroysCity ? 0 : (isSettler ? 1 : 0),
      shieldSupport: destroysCity ? 0 : (isSettler ? 1 : 0),
    };

    this.gameEngine.units.push(unit);
    debugLog(`[TurnManager] Created unit ${unit.type} at city ${city.name}`);

    if (destroysCity) {
      this.destroyCityForSettler(city, unit);
      return true;
    }
    
    // Phase 3.2: If a scout was created, reassign zones
    if (unitType === 'scout') {
      this.gameEngine.onScoutCreated(unit);
    }
    
    this.emit(eventType, { cityId: city.id, unit });
    return false;
  }

  /** Apply the Civ1 size-1 settler exception and turn the new unit into NONE. */
  private destroyCityForSettler(city: City, settler: Unit): void {
    const cityId = city.id;
    const cityUnits = this.gameEngine.units.filter((u) => u.homeCityId === cityId);
    for (const unit of cityUnits) {
      unit.homeCityId = null;
      unit.isNoneUnit = true;
      unit.foodSupport = 0;
      unit.shieldSupport = 0;
    }

    this.gameEngine.cities = this.gameEngine.cities.filter((c) => c.id !== cityId);
    this.gameEngine.governmentManager?.ensureCapital?.(city.civilizationId);
    this.gameEngine.onStateChange?.('CITY_DESTROYED', {
      city,
      reason: 'size_one_settler_completion',
      settler,
    });
    debugLog(`[TurnManager] Settler completion destroyed size-1 city ${city.name}; settler is now NONE`);
  }

  /**
   * Add a completed building (or wonder) to a city.
   *
   * Returns `'conflict'` when a WORLD-WONDER was already completed elsewhere —
   * the first completion wins, this city's progress is void (Civ1 rule) and
   * the caller must leave the city idle.
   */
  private addBuildingToCity(
    city: City,
    buildingType: string,
    isPurchased: boolean,
  ): 'added' | 'conflict' | 'duplicate' {
    if (!city.buildings) city.buildings = [];
    // Buildings are one-per-city in Civ1 — never add a duplicate (the AI
    // purchase + production paths could otherwise double-add the same item).
    if (city.buildings.includes(buildingType)) {
      debugLog(`[TurnManager] Skipping duplicate building ${buildingType} in city ${city.name}`);
      return 'duplicate';
    }

    // ── World Wonder: world-unique, first completion wins ────────────────
    // (Mutually exclusive groups work the same way: a completed group member
    // blocks its sisters with the same conflict path.)
    if (isWonderId(buildingType)) {
      const ownerCity =
        this.gameEngine.wonderManager?.findWonderCity(buildingType) ??
        this.gameEngine.wonderManager?.findGroupCity(buildingType);
      if (ownerCity) {
        // Lost the race. The wonder already exists somewhere in the world —
        // this city gets nothing and its shields are wasted.
        debugLog(
          `[TurnManager] Wonder conflict: ${buildingType} already completed by civ ${ownerCity.civilizationId} in ${ownerCity.name}`,
        );
        // For a group loss, name the wonder that actually won so the dialog
        // doesn't claim the attempted wonder itself was completed.
        const groupMembers = wonderGroupMembers(buildingType);
        const blockedByWonderId =
          (ownerCity.buildings ?? []).find(
            (b) => b === buildingType || groupMembers.includes(b),
          ) ?? buildingType;
        this.emit('WONDER_PRODUCTION_CONFLICT', {
          cityId: city.id,
          civilizationId: city.civilizationId,
          cityName: city.name,
          wonderId: buildingType,
          blockedByWonderId,
          ownerCityId: ownerCity.id,
          ownerCityName: ownerCity.name,
          ownerCivId: ownerCity.civilizationId,
          ownerCivName: this.gameEngine.civilizations?.[ownerCity.civilizationId]?.name ?? '',
          isPurchased,
        });
        return 'conflict';
      }

      // Claim it: wonders live in city.buildings (save/capture for free) and
      // in city.wonders for quick per-city lists.
      city.buildings.push(buildingType);
      if (!Array.isArray(city.wonders)) city.wonders = [];
      city.wonders.push(buildingType);

      const civName = this.gameEngine.civilizations?.[city.civilizationId]?.name ?? '';
      debugLog(`[TurnManager] Wonder ${buildingType} completed in ${city.name} by ${civName}`);

      // Keep the AI/auto-production queue fed exactly like a normal building.
      this.emit(isPurchased ? 'BUILDING_PURCHASED' : 'BUILDING_COMPLETED', {
        cityId: city.id,
        buildingType,
      });
      this.emit('WONDER_COMPLETED', {
        cityId: city.id,
        cityName: city.name,
        civilizationId: city.civilizationId,
        civName,
        wonderId: buildingType,
        isPurchased,
      });
      // The Moonshot gate depends on the ISS — re-evaluate tech availability.
      this.gameEngine.updateTechnologyAvailability?.();
      return 'added';
    }

    city.buildings.push(buildingType);

    // Building a Palace moves the seat of government to this city.
    if (isPalaceBuilding(buildingType)) {
      this.gameEngine.governmentManager?.designateCapital(city.civilizationId, city);
    }

    debugLog(`[TurnManager] Added ${isPurchased ? 'purchased' : 'produced'} building ${buildingType} to city ${city.name}`);
    
    this.emit(isPurchased ? 'BUILDING_PURCHASED' : 'BUILDING_COMPLETED', { 
      cityId: city.id, 
      buildingType 
    });
    return 'added';
  }

  /**
   * Leonardo's Workshop: convert the civ's obsolete units to their modern
   * replacement the moment the replacement's technology is available. Runs
   * once per civ per turn; a unit that already moved this turn keeps its
   * (capped) movement so an upgrade can never grant a second action.
   */
  private processLeonardoUpgrades(civ: Civilization): void {
    if (!this.gameEngine.wonderEffects?.autoUpgradeUnits(civ.id)) return;
    const techs = new Set<string>();
    const raw = civ.technologies as string[] | Set<string> | undefined;
    if (Array.isArray(raw)) {
      for (const t of raw) techs.add(String(t));
    } else if (raw instanceof Set) {
      for (const t of raw) techs.add(String(t));
    }

    const UNIT_PROPS = (this.gameEngine.constructor as typeof GameEngine).UNIT_PROPS;
    let upgraded = 0;
    for (const unit of this.gameEngine.units ?? []) {
      if (unit.civilizationId !== civ.id || unit.isDefeated) continue;
      const targetType = UNIT_UPGRADE_PATHS[String(unit.type)];
      if (!targetType) continue;
      const targetProps = UNIT_PROPS?.[targetType];
      if (!targetProps) continue;
      const req = (targetProps as { requires?: string | null }).requires;
      if (req && !techs.has(req)) continue;

      // Leonardo's Workshop upgrade cost: 1.5× the target unit's production cost.
      const from = String(unit.type);
      const targetUnitCost = (targetProps as { cost?: number }).cost ?? 0;
      const upgradeCost = Math.floor(targetUnitCost * 1.5);
      const civGold = civ.resources?.gold ?? 0;
      if (civGold < upgradeCost) {
        debugLog(`[TurnManager] ${civ.name} cannot afford Leonardo upgrade: ${from} → ${targetType} (cost ${upgradeCost}, gold ${civGold})`);
        continue;
      }
      civ.resources.gold = civGold - upgradeCost;
      unit.type = targetType;
      unit.name = targetProps.name || targetType;
      unit.attack = targetProps.attack || 0;
      unit.defense = targetProps.defense || 1;
      unit.icon = targetProps.icon || unit.icon;
      unit.maintenance = targetProps.maintenance ?? unit.maintenance;
      unit.maxHitPoints = targetProps.hitPoints ?? unit.maxHitPoints;
      unit.hitPoints = Math.min(unit.hitPoints ?? unit.maxHitPoints, unit.maxHitPoints);
      const navalBonus =
        targetProps.naval ? this.gameEngine.wonderEffects?.navalMoveBonus(civ.id) ?? 0 : 0;
      unit.maxMoves = (targetProps.movement || 1) + navalBonus;
      unit.movesRemaining = unit.hasMovedThisTurn
        ? Math.min(unit.movesRemaining || 0, unit.maxMoves)
        : unit.maxMoves;
      upgraded++;
      this.gameEngine.log?.('units',
        `🔧 Leonardo's Workshop: ${civ.name} ${from} → ${targetType} (${unit.id})`,
        { civilizationId: civ.id, unitId: unit.id, from, to: targetType });
      this.emit('UNIT_UPGRADED', { unit, from, to: targetType, civilizationId: civ.id });
    }
    if (upgraded > 0) {
      debugLog(`[TurnManager] Leonardo's Workshop upgraded ${upgraded} unit(s) for ${civ.name}`);
    }
  }

  private processCityGrowth(city: City, inDisorder: boolean = false): void {
    const civ = this.gameEngine.civilizations?.[city.civilizationId];

    // Centralized food math: each citizen consumes `citizenFoodDemand(size)`
    // (flat 2 up to size 5, then +0.2 per citizen per size) and owned settlers
    // consume one (two under Republic/Democracy). AI city management uses the
    // same helper so it can never mis-plan famine prevention, and the fallback
    // below charges the same shared rate rather than re-deriving one.
    const balance = this.gameEngine.economicManager?.cityFoodBalance(city, civ);
    const netFood = balance?.surplus
      ?? ((city.yields?.food ?? 0)
        - (city.population ?? 1) * citizenFoodDemand(city.population ?? 1));
    city.foodStored = (city.foodStored ?? 0) + netFood;

    // Growth threshold: (population + 1) × 10 — Civ1: size-1 needs 20 food,
    // size-2 needs 30, etc.  This is the *current* target; it is refreshed
    // after every growth or starvation event.
    city.foodNeeded = (city.population + 1) * 10;

    if (city.foodStored < 0) {
      // Starvation — always reduce population by 1 (Civ1 spec).
      // Disorder does NOT prevent starvation — citizens still eat.
      city.population = Math.max(0, (city.population ?? 1) - 1);
      city.foodStored = 0;
      // A dead citizen frees a tile: keeping the old set would hand the city
      // free food (tiles are counted per tile, consumption per citizen).
      this.gameEngine.economicManager?.fitCityToPopulation(city);

      if (city.population <= 0) {
        // City eliminated — remove it from the map.
        debugLog(`[TurnManager] City ${city.name} destroyed by starvation`);
        this.gameEngine.onStateChange?.('CITY_DESTROYED', { city, reason: 'starvation' });
        this.gameEngine.cities = this.gameEngine.cities.filter(
          (c) => c.id !== city.id,
        );
      } else {
        city.foodNeeded = (city.population + 1) * 10;
        debugLog(`[TurnManager] City ${city.name} starves — population ${city.population}`);
        this.gameEngine.onStateChange?.('CITY_STARVED', {
          city,
          newPopulation: city.population,
          blockingManualTiles: this.manualTilesHoldingBackFood(city),
        });
      }
    } else if (!inDisorder && city.foodStored >= city.foodNeeded) {
      // Growth only happens when the city is NOT in disorder — and only up to
      // the housing the city's buildings allow. A building with the declared
      // `housingCap` effect (the Aqueduct) raises the cap to
      // AQUEDUCT_HOUSING_CAP; without one the city stops there. The food keeps
      // banking so the growth lands the turn the Aqueduct completes, and the
      // player is told why (the side panel shows the cap).
      const cityEffects = cityBuildingEffects(city);
      const liftsHousingCap = hasBuildingEffect(city, 'housingCap');
      const housingCap: number = liftsHousingCap ? Number.POSITIVE_INFINITY : AQUEDUCT_HOUSING_CAP;
      const atHousingCap = (city.population ?? 1) >= housingCap;
      if (atHousingCap) {
        // Keep the box full but stop growing; do not starve either.
        city.foodStored = city.foodNeeded;
        this.gameEngine.onStateChange?.('CITY_GROWTH_BLOCKED', {
          city,
          population: city.population ?? 1,
          housingCap,
          needsAqueduct: !liftsHousingCap,
        });
      } else {
        const storedBeforeGrowth = city.foodStored;
        city.population++;
        // Civ1 granary: the food box is only HALF emptied on growth, declared
        // as `foodStorage: 2` (each point keeps a quarter of the box). The
        // `growthBonus` food is credited back on top, so the next growth is a
        // step ahead as well.
        const kept = cityEffects.foodRetention > 0
          ? Math.floor(storedBeforeGrowth * cityEffects.foodRetention)
          : 0;
        city.foodStored = kept + cityEffects.growthBonusFood;
        city.foodNeeded = (city.population + 1) * 10;
        debugLog(`[TurnManager] City ${city.name} grew to population ${city.population}`);
      }
    }

    // Fisher Boat overflow: a delivered catch that did not fully fit into the
    // food box grants +2 food at this growth step (once).
    if ((city.fishingOverflowBonus ?? 0) > 0) {
      city.foodStored = city.foodStored + city.fishingOverflowBonus;
      city.fishingOverflowBonus = 0;
    }
  }

  /**
   * Manual tile allocations that keep a citizen on worse food than a free tile
   * in the radius. The city governor never moves pinned tiles, so these are
   * what the player has to release to let a starving city rebalance (shown in
   * the starvation modal).
   */
  private manualTilesHoldingBackFood(
    city: City,
  ): Array<{ col: number; row: number; food: number }> {
    try {
      const pins = city.userAssignedTiles;
      if (!(pins instanceof Set) || pins.size === 0) return [];
      const econ = this.gameEngine.economicManager;
      if (!econ) return [];

      const centerKey = `${city.col},${city.row}`;
      const working = city.workingTiles instanceof Set ? city.workingTiles : new Set<string>();
      const foodOf = (col: number, row: number): number | null => {
        const tile = this.gameEngine.getTileAt?.(col, row);
        if (!tile) return null;
        return econ.cityTileYields(tile).food;
      };

      // Best free food tile in the radius (what the governor would move to).
      let bestFree = -1;
      for (let dCol = -2; dCol <= 2; dCol++) {
        for (let dRow = -2; dRow <= 2; dRow++) {
          if (dCol === 0 && dRow === 0) continue;
          const col = city.col + dCol;
          const row = city.row + dRow;
          if (!this.gameEngine.isTileInCityRadius?.(city, col, row)) continue;
          const key = `${col},${row}`;
          if (key === centerKey || working.has(key)) continue;
          const food = foodOf(col, row);
          if (food != null && food > bestFree) bestFree = food;
        }
      }

      const blocking: Array<{ col: number; row: number; food: number }> = [];
      for (const key of pins) {
        if (key === centerKey) continue;
        if (!working.has(key)) continue;
        const sep = key.indexOf(',');
        const col = Number(key.slice(0, sep));
        const row = Number(key.slice(sep + 1));
        const food = foodOf(col, row);
        if (food == null) continue;
        if (food < bestFree) blocking.push({ col, row, food });
      }
      return blocking;
    } catch {
      return [];
    }
  }

  private processCivilizationResources(civ: Civilization): ProcessTurnResult | null {
    try {
      if (civ?.resources && this.gameEngine.economicManager) {
        // AI rate policy runs BEFORE the economy is processed: it sets the
        // Tax/Science/Luxury split that fits the civ's strategy and treasury
        // (a no-op for human players), so the AI never sits on a stale rate.
        this.gameEngine.aiEconomicManager?.preProcessTurn(civ);
        // Rate-based income (tax/science/luxury split) + upkeep + deficit
        // handling. Also resets per-turn resource accumulators, which fixes
        // the research compounding bug (science is now the per-turn amount).
        return this.gameEngine.economicManager.processTurn(civ);
      }
    } catch (e) {
      console.warn('[TurnManager] Error processing civilization resources', e);
    }
    return null;
  }

  /**
   * Whether a civ is at war. `GameEngine.isCivAtWar` is the source of truth
   * (it reads the diplomacy manager); the `warWith` fallback keeps partial
   * test doubles working.
   */
  private atWar(civilizationId: number): boolean {
    const engine = this.gameEngine as unknown as {
      isCivAtWar?: (id: number) => boolean;
      civilizations?: Array<{ id: number; warWith?: Set<number> }>;
    };
    if (typeof engine.isCivAtWar === 'function') return engine.isCivAtWar(civilizationId);
    const civ = engine.civilizations?.[civilizationId];
    return (civ?.warWith?.size ?? 0) > 0;
  }

  private processCivilizationResearch(civ: Civilization): void {
    try {
      if (!civ.currentResearch) return;

      // Civ I research model: beaker modifiers + tech cost scaling + the
      // 4-turn minimum / 32-turn maximum. Even a civ with 0 science makes
      // minimum progress so a tech can never take more than 32 turns.
      const totalScience = civ.resources?.science ?? 0;
      const completedTechId = this.gameEngine.researchManager
        ? this.gameEngine.researchManager.advanceResearch(civ, civ.currentResearch, totalScience)
        : this.legacyAdvanceResearch(civ, civ.currentResearch, totalScience);

      if (!completedTechId) return;

      const completedId = completedTechId;
      // Dedupe: a tech can complete more than once (research switched back,
      // duplicate completion events), and each push used to append a second
      // entry — inflating the tech count and re-running completion effects.
      if (Array.isArray(civ.technologies) && !civ.technologies.includes(completedId)) {
        civ.technologies.push(completedId);
      }
      civ.researchProgress = 0;
      civ.currentResearch = null;

      if (this.gameEngine.updateTechnologyAvailability) {
        this.gameEngine.updateTechnologyAvailability();
      }

      debugLog(`[TurnManager] Civilization ${civ.name} completed research: ${completedId}`);

      // Notify listeners (UI research-complete modal, log, progression…).
      this.emit('TECH_RESEARCHED', { civilizationId: civ.id, techId: completedId });

      // Newly researched techs may unlock units/buildings — refresh the
      // civ's production queues so it can build the newest options.
      this.gameEngine.autoProduction?.processAutoProductionForCivilization(civ.id);

      // AI auto-selects next research via AIResearch module
      if (!civ.isHuman && typeof this.gameEngine.setResearch === 'function') {
        try {
          const storage = this.gameEngine.getPlayerStorage?.(civ.id);
          const aiState = storage?.turnData?.aiState ?? createDefaultAIState();
          const strategy = resolveAICivStrategy(civ, aiState);

          const cities = this.gameEngine.cities?.filter((c) => c.civilizationId === civ.id) ?? [];
          const gameState = {
            currentYear: this.gameEngine.currentYear ?? -4000,
            roundNumber: this.roundNumber,
            numCities: cities.length,
            numEnemyCitiesKnown: 0,
            isAtWar: this.atWar(civ.id),
            hasLibrary: cities.some((c) => c.buildings?.includes('library')),
            totalScience: this.gameEngine.cities?.reduce((s: number, c: City) => s + (c.science || 0), 0) ?? 0,
            hasWaterAccess: cities.some((city) => this.cityHasDirectWaterAccess(city)),
            fishingRelevance: fishingRelevanceForCiv(this.gameEngine, civ.id),
          };

          const techChoice = AIResearch.selectResearch(civ, strategy, gameState);
          if (techChoice) {
            this.gameEngine.setResearch(civ.id, techChoice);
            debugLog(`[TurnManager] AI ${civ.name} auto-selected next research: ${techChoice}`);
          }
        } catch (err) {
          console.warn('[TurnManager] Failed to auto-select AI research', err);
        }
      }
    } catch (e) {
      console.warn('[TurnManager] Error processing research', e);
    }
  }

  /** Fallback when researchManager isn't available (defensive). */
  private legacyAdvanceResearch(civ: Civilization, tech: Technology, totalScience: number): string | null {
    civ.researchProgress = (civ.researchProgress || 0) + (totalScience || 0);
    const techCost = typeof tech === 'object' && tech.cost ? tech.cost : 0;
    if (civ.researchProgress >= techCost && techCost > 0) {
      return tech.id || null;
    }
    return null;
  }

  // --- Automated movement (path following) ---

  /**
   * Does a NEUTRAL nomad camp stand on this unit's next step?
   *
   * An automated walk (an AI's GoTo, or the player's) must never step into
   * the tribe's tile: entering an occupied tile resolves as combat, and
   * first blood turns the tribe angry at whoever drew it — the AI would be
   * starting a war over a path it never chose. The caller drops the order
   * and the unit re-plans; a DELIBERATE attack is a deliberate click and
   * never comes through here.
   */
  private neutralNomadInWay(unit: Unit, path: readonly { col: number; row: number }[]): boolean {
    const step = path[0];
    if (!step) return false;
    const occupant = this.gameEngine.getUnitAt(step.col, step.row);
    if (!occupant || occupant.civilizationId === unit.civilizationId) return false;
    if (occupant.civilizationId !== NOMAD_CIV_ID) return false;
    return !AIUtility.isHostileTo(this.gameEngine, unit.civilizationId, NOMAD_CIV_ID);
  }

  private async processAutomatedMovements(civilizationId: number): Promise<void> {
    const loadEpoch = this.gameEngine.getLoadEpoch?.() ?? 0;
    const loadChanged = () => (this.gameEngine.getLoadEpoch?.() ?? 0) !== loadEpoch;
    const unitsWithPaths = Array.from(this.unitPaths.entries())
      .filter(([unitId]) => {
        const unit = this.gameEngine.units.find((u) => u.id === unitId);
        return unit && unit.civilizationId === civilizationId;
      });
    
    // Flag that we're processing GoTo paths - prevents checkAndEndTurnIfNoMoves from triggering
    this.isProcessingGoToPaths = true;
    
    try {
      debugLog(`[TurnManager] 🚀 Processing automated GoTo paths for civ ${civilizationId}`);
      debugLog(`[TurnManager] Found ${unitsWithPaths.length} units with GoTo paths`);
    
    // Check if this is a human player (for animated movement)
    const civ = this.gameEngine.civilizations.find((c) => c.id === civilizationId);
    const isHumanPlayer = civ?.isHuman || false;
    
    const units = this.gameEngine.units.filter((u) => u.civilizationId === civilizationId && (u.movesRemaining || 0) > 0);
    
    for (const unit of units) {
      if (loadChanged()) {
        debugLog('[TurnManager] A save was loaded — stopping stale GoTo execution');
        return;
      }
      const path = this.unitPaths.get(unit.id);
      if (!path || path.length === 0) continue;
      
      // Safety: skip path entries the unit already passed (stale GoTo from
      // a previous turn where the AI moved the unit mid-turn).  Without
      // this the scout walks backward to its old position first, consuming
      // moves and oscillating every turn.
      while (path.length > 1 &&
             path[0].col === unit.col && path[0].row === unit.row) {
        path.shift(); // already here — skip to the next step
      }
      if (path.length === 0) {
        this.clearUnitPath(unit.id);
        continue;
      }

      // A neutral nomad camp stands on the next step: drop the order rather
      // than walk into it. Entering an occupied tile resolves as combat, and
      // first blood turns the tribe angry at whoever drew it — so an
      // AUTOMATED walk (AI or player) never starts that fight; a deliberate
      // attack is a deliberate click and never comes through here.
      if (this.neutralNomadInWay(unit, path)) {
        debugLog(`[TurnManager] ⛺ ${unit.id} stops: a neutral nomad camp stands on the route`);
        this.clearUnitPath(unit.id);
        continue;
      }
      
      debugLog(`[TurnManager] ➡️ Unit ${unit.id} (${unit.type}) has GoTo path with ${path.length} steps, ${unit.movesRemaining} moves remaining`);
      
      if (isHumanPlayer) {
        // Use animated movement for human players so they can see the unit moving
        debugLog(`[TurnManager] 🎬 Using animated GoTo movement for human player unit ${unit.id}`);
        try {
          const result = await this.gameEngine.goToManager.executePathWithAnimation(unit.id, 200); // 200ms delay between moves
          if (loadChanged()) {
            debugLog('[TurnManager] A save was loaded during an animated GoTo — stopping stale execution');
            return;
          }
          if (result.success) {
            debugLog(`[TurnManager] ✅ Animated path completed for unit ${unit.id}, ${result.stepsCompleted} steps taken`);
            if (this.unitPaths.get(unit.id)?.length === 0) {
              debugLog(`[TurnManager] 🎯 Unit ${unit.id} completed GoTo path - destination reached!`);
              this.clearUnitPath(unit.id);
            }
          } else {
            debugLog(`[TurnManager] ❌ Animated path failed for unit ${unit.id}`);
          }
        } catch (error) {
          console.error(`[TurnManager] Error in animated GoTo for unit ${unit.id}:`, error);
        }
      } else {
        // Use instant movement for AI players
        let safety = 0;
        while ((unit.movesRemaining || 0) > 0 && path.length > 0 && safety < 100) {
          safety++;
          // Re-checked on EVERY step: the camp can wander onto the route
          // between two steps of the same walk.
          if (this.neutralNomadInWay(unit, path)) {
            debugLog(`[TurnManager] ⛺ Unit ${unit.id} stops: a neutral nomad camp stands on the route`);
            this.clearUnitPath(unit.id);
            break;
          }
          const next = path[0];
          const result = this.gameEngine.moveUnit(unit.id, next.col, next.row);
          if (result?.success) {
            // A fight ends the automated order: drop the remaining route so the
            // unit never auto-attacks on a later turn.
            if (result.combat === true) {
              debugLog(`[TurnManager] ⚔️ Unit ${unit.id} fought at (${next.col}, ${next.row}) — clearing GoTo path`);
              this.clearUnitPath(unit.id);
              break;
            }
            path.shift();
            debugLog(`[TurnManager] ✅ Unit ${unit.id} moved to (${next.col}, ${next.row}), ${path.length} steps remaining in path`);
            // Pace automated AI movement so visible enemy moves animate instead
            // of teleporting. No-op (and instant) when animations are disabled.
            await this.gameEngine.runtime.awaitPendingAnimations();
            if (loadChanged()) {
              debugLog('[TurnManager] A save was loaded during GoTo movement — stopping stale execution');
              return;
            }
          } else {
            debugLog(`[TurnManager] ❌ Path step failed for unit ${unit.id}, reason=${result?.reason}`);
            // Only clear path if blocked, not if just out of moves
            if (result?.reason !== 'no_moves' && result?.reason !== 'insufficient_moves') {
              debugLog(`[TurnManager] 🚫 Clearing path due to blocking issue`);
              this.clearUnitPath(unit.id);
            }
            break;
          }
        }
        
        // Only clear path if actually completed (reached destination)
        if (path.length === 0) {
          debugLog(`[TurnManager] 🎯 Unit ${unit.id} completed GoTo path - destination reached!`);
          this.clearUnitPath(unit.id);
        } else {
          debugLog(`[TurnManager] ⏸️ Unit ${unit.id} path incomplete: ${path.length} steps remaining, will continue next turn`);
        }
      }
    }
    
    if (unitsWithPaths.length === 0) {
      debugLog(`[TurnManager] No units with active GoTo paths for civ ${civilizationId}`);
    }
    } finally {
      // Reset the flag after GoTo path processing is complete
      this.isProcessingGoToPaths = false;
    }
  }

  // --- Forced end for AI (timeout/error) ---
  private forceEndAITurn(civilizationId: number, reason: 'timeout' | 'error') {
    this.aiTurnInProgress = false;
    this.gameEngine.units.filter((u) => u.civilizationId === civilizationId && (u.movesRemaining || 0) > 0)
      .forEach((u) => {
        u.movesRemaining = 0;
        u.areTurnsDone = true;
      });
    try {
      if (this.gameEngine.autoProduction?.processAutoProductionForCivilization) {
        this.gameEngine.autoProduction.processAutoProductionForCivilization(civilizationId);
      }
    } catch (e) {
      console.warn('[TurnManager] AutoProduction failed during forced end', e);
    }
    // Emit event for UI to clear highlights
    this.emit('AI_TURN_COMPLETE', { civilizationId, reason });
    debugLog(`[TurnManager] Forced AI turn end for civ ${civilizationId} due to ${reason}`);
    this.finalizeEndPhase(civilizationId);
  }
}
