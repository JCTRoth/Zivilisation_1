import { Unit } from '../../types/game';
import type { TurnMarker } from '../../types/game';
import { computeMovementPreview } from '../../utils/MovementPreview';
import GameEngine, { type MapTile } from './GameEngine';
import type { TurnManager } from './TurnManager';
import { BASE_GLIDE_DURATION_MS } from '../../ports/runtime';
import { findNewlySightedEnemies, getVisibleEnemyUnitIds } from './EnemySighting';
import { HUMAN_PLAYER_ID } from '../../utils/PlayerConstants';
import { debugLog } from '../../utils/DevLog';

/**
 * GoToManager - Manages unit "Go To" movement commands
 * Handles pathfinding, path execution, and automatic movement along calculated routes
 */
export class GoToManager {
  private gameEngine: GameEngine;
  private roundManager: TurnManager;
  private unitPaths: Map<string, Array<{ col: number; row: number }>>;

  constructor(gameEngine: GameEngine, roundManager: TurnManager) {
    this.gameEngine = gameEngine;
    this.roundManager = roundManager;
    this.unitPaths = new Map();
    debugLog('[GoToManager] Initialized');
  }

  /**
   * Calculate path for a unit to a destination
   */
  calculatePath(
    unit: Unit,
    targetCol: number,
    targetRow: number,
    getTileAt: (col: number, row: number) => MapTile | null,
    mapWidth: number,
    mapHeight: number
  ): {
    success: boolean;
    path: Array<{ col: number; row: number }>;
    turnMarkers: TurnMarker[];
    isAttack: boolean;
    attackStepIndex: number;
  } {
    debugLog(`[GoToManager] Calculating path for unit ${unit.id} from (${unit.col},${unit.row}) to (${targetCol},${targetRow})`);

    try {
      // ONE shared computation for the GoTo order and the hover preview, so the
      // line the player sees and the route the engine walks always match.
      // Friendly units are passable (stacking), enemy cities are attacked on
      // the way by military units, and the first enemy on the path marks the
      // attack that will end the order.
      const preview = computeMovementPreview(
        unit,
        targetCol,
        targetRow,
        getTileAt,
        mapWidth,
        mapHeight,
        (col, row) => this.gameEngine.getUnitAt?.(col, row) ?? null,
        (col, row) => this.gameEngine.getCityAt?.(col, row) ?? null,
      );

      if (!preview || preview.steps.length === 0) {
        debugLog(`[GoToManager] No valid path found for unit ${unit.id}`);
        return { success: false, path: [], turnMarkers: [], isAttack: false, attackStepIndex: -1 };
      }

      debugLog(`[GoToManager] Path calculated for unit ${unit.id}, ${preview.steps.length} steps`);
      return {
        success: true,
        path: preview.steps,
        turnMarkers: preview.turnMarkers,
        isAttack: preview.isAttack,
        attackStepIndex: preview.attackStepIndex,
      };
    } catch (error) {
      console.error(`[GoToManager] Pathfinding error for unit ${unit.id}:`, error);
      return { success: false, path: [], turnMarkers: [], isAttack: false, attackStepIndex: -1 };
    }
  }

  /**
   * Set a Go To path for a unit
   */
  setUnitPath(unitId: string, path: Array<{ col: number; row: number }>): void {
    debugLog(`[GoToManager] Setting path for unit ${unitId}, ${path.length} steps`);
    this.unitPaths.set(unitId, path);
    
    // Also sync with RoundManager if available
    if (this.roundManager && typeof this.roundManager.setUnitPath === 'function') {
      this.roundManager.setUnitPath(unitId, path);
    }
  }

  /**
   * Get the path for a unit
   */
  getUnitPath(unitId: string): Array<{ col: number; row: number }> | undefined {
    return this.unitPaths.get(unitId);
  }

  /** Drop every path (new game / load). The TurnManager is reset separately. */
  reset(): void {
    this.unitPaths.clear();
  }

  /**
   * Clear the path for a unit
   */
  clearUnitPath(unitId: string): void {
    debugLog(`[GoToManager] Clearing path for unit ${unitId}`);
    this.unitPaths.delete(unitId);
    
    // Also clear from RoundManager
    if (this.roundManager && typeof this.roundManager.clearUnitPath === 'function') {
      this.roundManager.clearUnitPath(unitId);
    }
  }

  /**
   * Execute first step of unit's Go To path
   * Returns true if move was successful, false otherwise
   */
  executeFirstStep(unitId: string): { success: boolean; reason?: string; remainingPath: Array<{ col: number; row: number }> } {
    const path = this.unitPaths.get(unitId);
    
    if (!path || path.length === 0) {
      return { success: false, reason: 'no_path', remainingPath: [] };
    }

    const unit = this.gameEngine.units.find((u: Unit) => u.id === unitId);
    if (!unit) {
      return { success: false, reason: 'unit_not_found', remainingPath: [] };
    }

    if ((unit.movesRemaining || 0) <= 0) {
      return { success: false, reason: 'no_moves', remainingPath: path };
    }

    const nextPos = path[0];
    debugLog(`[GoToManager] Executing first step for unit ${unitId} to (${nextPos.col}, ${nextPos.row})`);

    // An enemy city on the path is an attack, not a wall: `moveUnit` resolves
    // combat when a unit lands on an enemy city, so let it through instead of
    // silently clearing the path (Civ1: moving units over enemy cities attacks
    // them rather than stopping).

    try {
      const moveResult = this.gameEngine.moveUnit(unitId, nextPos.col, nextPos.row);
      
      if (moveResult && moveResult.success) {
        // A fight ends the automated order. Combat zeroes the unit's moves and
        // the rest of the route is dropped — the unit must never auto-attack
        // next turn just because the ordered destination was beyond the enemy.
        const wasCombat = moveResult.combat === true;
        if (wasCombat) {
          this.clearUnitPath(unitId);
          debugLog(`[GoToManager] Unit ${unitId} fought at (${nextPos.col}, ${nextPos.row}) — order complete`);
          return { success: true, reason: 'combat', remainingPath: [] };
        }

        // Remove completed step from path
        const remainingPath = path.slice(1);
        this.setUnitPath(unitId, remainingPath);
        
        debugLog(`[GoToManager] Unit ${unitId} moved successfully, ${remainingPath.length} steps remaining`);
        
        // Clear path if complete
        if (remainingPath.length === 0) {
          this.clearUnitPath(unitId);
        }
        
        return { success: true, remainingPath };
      } else {
        debugLog(`[GoToManager] Move failed for unit ${unitId}, reason:`, moveResult?.reason);
        // Clear the path on failure so it doesn't persist to the next turn
        // (e.g. attack blocked by enemy, friendly unit in the way).
        this.clearUnitPath(unitId);
        return { success: false, reason: moveResult?.reason || 'move_failed', remainingPath: [] };
      }
    } catch (error) {
      console.error(`[GoToManager] Error executing move for unit ${unitId}:`, error);
      return { success: false, reason: 'exception', remainingPath: path };
    }
  }

  /**
   * Execute all steps along path while unit has moves
   * Includes delay between steps for animation
   */
  async executePathWithAnimation(
    unitId: string,
    delayMs: number = 300,
    onStepComplete?: (remainingSteps: number) => void
  ): Promise<{ success: boolean; stepsCompleted: number }> {
    debugLog(`[GoToManager] Starting animated path execution for unit ${unitId}`);

    // Before doing the first move, log how many steps the current path has and an
    // estimated number of turns this path will take based on the unit's moves per turn.
    try {
      const unit = this.gameEngine.units.find((u: Unit) => u.id === unitId);
      const path = this.unitPaths.get(unitId) || [];
      const steps = path.length;
      if (unit) {
        // Determine moves per turn (fallback to 1)
        const movesPerTurn = (typeof unit.maxMoves === 'number' ? unit.maxMoves : (unit.movesRemaining || 1));
        // Estimate turns required: account for remaining moves this turn
        const remainingMovesThisTurn = unit.movesRemaining || 0;
        let estimatedTurns = 0;
        if (steps <= remainingMovesThisTurn) {
          estimatedTurns = 1;
        } else if (movesPerTurn <= 0) {
          estimatedTurns = Infinity;
        } else {
          const stepsAfterThisTurn = Math.max(0, steps - remainingMovesThisTurn);
          estimatedTurns = 1 + Math.ceil(stepsAfterThisTurn / movesPerTurn);
        }

        debugLog(`[GoToManager] Pre-move estimate for unit ${unitId}: ${steps} steps, estimated turns: ${isFinite(estimatedTurns) ? estimatedTurns : 'unknown (no movement)'} (moves/turn: ${movesPerTurn}, remaining this turn: ${remainingMovesThisTurn})`);
      } else {
        debugLog(`[GoToManager] Pre-move estimate: unit ${unitId} not found, steps: ${path.length}`);
      }
    } catch (e) {
      console.warn('[GoToManager] Failed to compute pre-move estimate', e);
    }
    
    let stepsCompleted = 0;
    let continueMoving = true;

    // Only the human player's units stop for new enemy sightings (the AI has
    // its own `enemyFound` logic), and only when a human civ actually exists.
    const startUnit = this.gameEngine.units.find((u: Unit) => u.id === unitId);
    const hasHumanCiv = (this.gameEngine.civilizations ?? []).some((c) => c.isHuman);
    const watchesForEnemies = hasHumanCiv && startUnit?.civilizationId === HUMAN_PLAYER_ID;
    let visibleEnemies = watchesForEnemies ? getVisibleEnemyUnitIds(this.gameEngine.runtime) : null;

    while (continueMoving) {
      const unit = this.gameEngine.units.find((u: Unit) => u.id === unitId);
      if (!unit || (unit.movesRemaining || 0) <= 0) {
        debugLog(`[GoToManager] Unit ${unitId} has no more moves`);
        break;
      }

      const path = this.unitPaths.get(unitId);
      if (!path || path.length === 0) {
        debugLog(`[GoToManager] Path complete or not found for unit ${unitId}`);
        break;
      }

      const nextStep = path[0];

      // Glide the unit to the next tile *before* committing the engine move, so
      // the player sees the movement instead of the unit teleporting one tile at
      // a time. When animations are disabled the duration resolves to 0, no glide
      // is registered, and the legacy inter-step delay below keeps the previous
      // (instant) pacing that the `?noanim` e2e runs rely on.
      const glideMs = this.gameEngine.runtime.resolveAnimationDuration(BASE_GLIDE_DURATION_MS);
      let glideId: string | null = null;
      if (
        glideMs > 0 &&
        nextStep &&
        this.gameEngine.canUnitMoveTo(unitId, nextStep.col, nextStep.row)
      ) {
        // Don't start the step until the camera has arrived (no-op when idle).
        if (this.gameEngine.runtime.isCameraGliding()) await this.gameEngine.runtime.awaitCameraGlide();
        glideId = this.gameEngine.runtime.registerGlide({
          unitId,
          fromCol: unit.col,
          fromRow: unit.row,
          toCol: nextStep.col,
          toRow: nextStep.row,
          duration: glideMs,
          idPrefix: 'goto',
        });
        await this.gameEngine.runtime.sleep(glideMs);
      }

      const result = this.executeFirstStep(unitId);
      this.gameEngine.runtime.removeGlide(glideId);
      
      if (result.success) {
        stepsCompleted++;

        // Fog-of-war interrupt: this step revealed an enemy the player had not
        // seen before. The path was plotted blind, so stop and hand control
        // back to the player instead of walking into an ambush.
        if (watchesForEnemies && visibleEnemies) {
          const newlySighted = findNewlySightedEnemies(visibleEnemies, this.gameEngine.runtime);
          if (newlySighted.length > 0) {
            const first = newlySighted[0];
            debugLog(`[GoToManager] Enemy unit sighted at (${first.col},${first.row}) — aborting path for ${unitId}`);
            this.clearUnitPath(unitId);
            this.gameEngine.runtime.notify('warning', 'Enemy unit sighted!');
            // Also drop the caller's local path overlay.
            if (onStepComplete) onStepComplete(0);
            break;
          }
          visibleEnemies = getVisibleEnemyUnitIds(this.gameEngine.runtime);
        }

        if (onStepComplete) {
          onStepComplete(result.remainingPath.length);
        }
        
        if (result.remainingPath.length > 0) {
          // Animated runs are already paced by the glide above; keep the legacy
          // delay only when animations are disabled.
          if (glideMs <= 0) {
            await this.gameEngine.runtime.sleep(delayMs);
          }
        } else {
          continueMoving = false;
        }
      } else {
        debugLog(`[GoToManager] Movement stopped for unit ${unitId}, reason:`, result.reason);
        continueMoving = false;
      }
    }

    debugLog(`[GoToManager] Path execution complete for unit ${unitId}, completed ${stepsCompleted} steps`);
    return { success: stepsCompleted > 0, stepsCompleted };
  }

  /**
   * Get all unit paths
   */
  getAllUnitPaths(): Map<string, Array<{ col: number; row: number }>> {
    return new Map(this.unitPaths);
  }

  /**
   * Check if unit has a Go To path
   */
  hasPath(unitId: string): boolean {
    const path = this.unitPaths.get(unitId);
    return path !== undefined && path.length > 0;
  }

  /**
   * Clean up paths for destroyed units
   */
  cleanupDestroyedUnits(existingUnitIds: string[]): void {
    const pathUnitIds = Array.from(this.unitPaths.keys());
    
    for (const unitId of pathUnitIds) {
      if (!existingUnitIds.includes(unitId)) {
        debugLog(`[GoToManager] Cleaning up path for destroyed unit ${unitId}`);
        this.clearUnitPath(unitId);
      }
    }
  }
}
