/**
 * Save format v6 — the state the old round-trip tests left out.
 *
 * Each case here corresponds to a concrete failure found in the audit:
 * Sets that JSON turned into `{}`, a capital reference that stayed detached,
 * id counters that restarted and reused dead suffixes, fog arrays sized for
 * the wrong map, corpses with no removal timer, a finished game resurrected
 * as playable, and AI/team/nomad memory that leaked across a load.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import GameEngine from '@shared/game/engine/GameEngine';
import { AIManager } from '@shared/game/engine/AI/AIManager';
import type { GameActions, GameResult } from '@shared/types/game';
import { CURRENT_SAVE_VERSION } from '@shared/types/saves';
import { NOMAD_CIV_ID } from '@shared/data/NomadConstants';
import { makeEngine, world } from './helpers/world';

const memory = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => { memory.set(key, value); },
  removeItem: (key: string) => { memory.delete(key); },
  clear: () => memory.clear(),
  key: (index: number) => [...memory.keys()][index] ?? null,
  get length() { return memory.size; },
} as Storage;

async function roundTrip(engine: GameEngine): Promise<GameEngine> {
  const json = engine.getSaveJSON();
  expect(json).toBeTruthy();
  memory.set('civ1_savegame', json as string);
  const loaded = new GameEngine(null);
  (loaded as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
  expect(await loaded.loadGame()).toBe(true);
  return loaded;
}

function normalized(json: string): Record<string, unknown> {
  const parsed = JSON.parse(json) as Record<string, unknown>;
  delete parsed.timestamp;
  return parsed;
}

afterEach(() => {
  vi.restoreAllMocks();
  memory.clear();
});

describe('save v6: normalisation', () => {
  it('rehydrates every Set and relinks the capital by identity', async () => {
    const { engine } = await makeEngine({ seed: 601, mapType: 'MANY_CITIES' });
    const w = world(engine);
    const city = w.settle('Capital', 6, 6, 0, 4);
    engine.governmentManager.designateCapital(0, city);
    const unit = w.spawnUnit({ id: 'set-unit', col: 7, row: 7, type: 'warrior' });
    unit._blockedSettlementTargets = new Set(['1,2', '3,4']);
    unit._blockedScoutTargets = new Set(['5,6']);
    city.supportedUnitIds = new Set(['set-unit']);
    engine.diplomacyManager.declareWar(0, 1);

    const loaded = await roundTrip(engine);
    const loadedCity = loaded.cities.find((c) => c.id === city.id)!;
    const loadedUnit = loaded.units.find((u) => u.id === unit.id)!;

    expect(loaded.civilizations[0].capital).toBe(loadedCity);
    expect(loaded.civilizations[0].warWith instanceof Set).toBe(true);
    expect([...loaded.civilizations[0].warWith!]).toEqual([1]);
    expect(loadedUnit._blockedSettlementTargets instanceof Set).toBe(true);
    expect([...loadedUnit._blockedSettlementTargets!].sort()).toEqual(['1,2', '3,4']);
    expect([...loadedUnit._blockedScoutTargets!]).toEqual(['5,6']);
    expect(loadedCity.supportedUnitIds instanceof Set).toBe(true);
    expect([...loadedCity.supportedUnitIds!]).toEqual(['set-unit']);
  });

  it('loads a v5 blob with safe defaults and round-trips v6 exactly', async () => {
    const { engine } = await makeEngine({ seed: 602, mapType: 'MANY_CITIES', rngSeed: 12 });
    const json = engine.getSaveJSON()!;

    const v5 = JSON.parse(json) as Record<string, unknown>;
    v5.version = 5;
    for (const key of [
      'devMode', 'warExhaustion', 'proposalSequence', 'idCounters', 'victory',
      'ai', 'autoProduction', 'aiEconomic', 'teamCoordinator', 'nomads',
    ]) {
      delete v5[key];
    }
    memory.set('civ1_savegame', JSON.stringify(v5));
    const migrated = new GameEngine(null);
    (migrated as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
    expect(await migrated.loadGame()).toBe(true);
    expect(migrated.devMode).toBe(false);
    expect(migrated.victoryManager.getResult()).toBeNull();
    expect(migrated.isGameOver).toBe(false);
    expect(migrated.diplomacyManager.getWarExhaustion(0)).toBe(0);
    expect(migrated.diplomacyManager.getProposalSequence()).toBe(0);

    // A v6 save must survive load → save unchanged (timestamp excluded).
    const first = engine.getSaveJSON()!;
    const loaded = await roundTrip(engine);
    expect(normalized(loaded.getSaveJSON()!)).toEqual(normalized(first));
  });

  it('drops defeated corpses instead of restoring them without a timer', async () => {
    const { engine } = await makeEngine({ seed: 603, mapType: 'MANY_CITIES' });
    const w = world(engine);
    const corpse = w.spawnUnit({ id: 'corpse', col: 8, row: 8, type: 'warrior' });
    corpse.isDefeated = true;

    const loaded = await roundTrip(engine);
    expect(loaded.units.some((u) => u.id === 'corpse')).toBe(false);
  });

  it('restores a finished game as finished and paused', async () => {
    const { engine } = await makeEngine({ seed: 604, mapType: 'MANY_CITIES' });
    const result = {
      outcome: 'victory',
      civilizationId: 0,
      civName: engine.civilizations[0].name,
      reason: 'elimination',
      isHuman: true,
      timestamp: 123456,
    } as GameResult;
    (engine.victoryManager as unknown as { finalizeResult(r: GameResult): void }).finalizeResult(result);
    expect(engine.isGameOver).toBe(true);

    const loaded = await roundTrip(engine);
    expect(loaded.isGameOver).toBe(true);
    expect(loaded.isPaused).toBe(true);
    expect(loaded.victoryManager.getResult()?.outcome).toBe('victory');
    expect(loaded.victoryManager.getResult()?.civName).toBe(result.civName);
    expect(loaded.victoryManager.getResult()?.timestamp).toBe(123456);
  });
});

describe('save v6: ids, fog and diplomacy', () => {
  it('never reuses a dead unit or city suffix after load', async () => {
    const { engine } = await makeEngine({ seed: 605, mapType: 'MANY_CITIES' });
    const w = world(engine);
    const privateEngine = engine as unknown as {
      nextUnitId(civId: number, type: string): string;
      nextCityId(civId: number): string;
      nextId(prefix: string): string;
    };

    const deadUnitId = privateEngine.nextUnitId(0, 'warrior');
    w.spawnUnit({ id: deadUnitId, col: 9, row: 9, type: 'warrior' });
    engine.units = engine.units.filter((u) => u.id !== deadUnitId);

    const deadCityId = privateEngine.nextCityId(0);
    const doomedCity = w.settle('Doomed', 10, 10, 0, 1);
    doomedCity.id = deadCityId;
    engine.cities = engine.cities.filter((c) => c.id !== deadCityId);

    privateEngine.nextId('token');
    privateEngine.nextId('token');

    const loaded = await roundTrip(engine);
    const after = loaded as unknown as typeof privateEngine;
    expect(after.nextUnitId(0, 'warrior')).not.toBe(deadUnitId);
    expect(after.nextCityId(0)).not.toBe(deadCityId);
    expect(after.nextId('token')).toBe('token_3');
  });

  it('sizes fog arrays for the real map and keeps a far-corner cell', async () => {
    const { engine } = await makeEngine({
      seed: 606,
      mapType: 'NORMAL_SKIRMISH',
      mapWidth: 45,
      mapHeight: 30,
    });
    const width = engine.map!.width;
    const height = engine.map!.height;
    const size = width * height;
    expect(size).not.toBe(80 * 50);

    const storage = engine.getPlayerStorage(0)!;
    storage.visibility[size - 1] = true;
    storage.explored[size - 1] = true;

    const loaded = await roundTrip(engine);
    expect(loaded.getPlayerStorage(0)!.visibility).toHaveLength(size);
    expect(loaded.getPlayerStorage(0)!.explored).toHaveLength(size);
    expect(loaded.getPlayerStorage(0)!.visibility[size - 1]).toBe(true);
    expect(loaded.map!.visibility).toHaveLength(size);
    expect(loaded.map!.revealed).toHaveLength(size);
    expect(loaded.map!.revealed![size - 1]).toBe(true);
  });

  it('restores war exhaustion and the proposal sequence', async () => {
    const { engine } = await makeEngine({ seed: 607, mapType: 'MANY_CITIES' });
    (engine.diplomacyManager as unknown as {
      warExhaustion: Map<number, number>;
      proposalSequence: number;
    }).warExhaustion.set(0, 7);
    (engine.diplomacyManager as unknown as { proposalSequence: number }).proposalSequence = 11;

    const loaded = await roundTrip(engine);
    expect(loaded.diplomacyManager.getWarExhaustion(0)).toBe(7);
    expect(loaded.diplomacyManager.getProposalSequence()).toBe(11);
  });

  it('rebuilds the warWith fallback from the authoritative relations', async () => {
    const { engine } = await makeEngine({ seed: 608, mapType: 'MANY_CITIES' });
    engine.diplomacyManager.declareWar(0, 1);

    const loaded = await roundTrip(engine);
    expect(loaded.civilizations[0].warWith?.has(1)).toBe(true);
    expect(loaded.civilizations[1].warWith?.has(0)).toBe(true);
  });

  it('rejects a malformed versioned save without touching the running game', async () => {
    const { engine } = await makeEngine({ seed: 609, mapType: 'MANY_CITIES' });
    const originalUnitCount = engine.units.length;
    const broken = JSON.parse(engine.getSaveJSON()!) as Record<string, unknown>;
    delete broken.units;
    memory.set('civ1_savegame', JSON.stringify(broken));

    expect(await engine.loadGame()).toBe(false);
    expect(engine.getLastLoadError()).toContain('missing-field');
    expect(engine.isInitialized).toBe(true);
    expect(engine.units).toHaveLength(originalUnitCount);
  });

  it('restores devMode, human seats and a running game unpaused', async () => {
    const { engine } = await makeEngine({
      seed: 610,
      mapType: 'MANY_CITIES',
      humanPlayerIds: [0, 1],
    });
    engine.devMode = true;
    engine.isPaused = true;

    const loaded = await roundTrip(engine);
    expect(loaded.devMode).toBe(true);
    expect(loaded.gameSettings.humanPlayerIds).toEqual([0, 1]);
    expect(loaded.isPaused).toBe(false);
  });

  it('points a hotseat load at the active human seat', async () => {
    const { engine } = await makeEngine({
      seed: 614,
      mapType: 'MANY_CITIES',
      humanPlayerIds: [0, 1],
    });
    engine.activePlayer = 1;
    const json = engine.getSaveJSON()!;

    const updates: Array<Record<string, unknown>> = [];
    const actions = {
      clearGameResult: vi.fn(),
      setGameResult: vi.fn(),
      updateMap: vi.fn(),
      updateUnits: vi.fn(),
      updateCities: vi.fn(),
      updateCivilizations: vi.fn(),
      updateTechnologies: vi.fn(),
      updateSettings: vi.fn(),
      updateVisibility: vi.fn(),
      setGamePaused: vi.fn(),
      updateGameState: (patch: Record<string, unknown>) => { updates.push(patch); },
    } as unknown as GameActions;
    const loaded = new GameEngine(actions);
    (loaded as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
    expect(await loaded.loadGameJSON(json)).toBe(true);

    expect(updates).toHaveLength(1);
    expect(updates[0].activePlayer).toBe(1);
    expect(updates[0].humanPlayerIds).toEqual([0, 1]);
    expect(updates[0].viewPlayer).toBe(1);
  });
});

describe('fresh game reset', () => {
  it('clears AI memories and id counters before generating a new game', async () => {
    const { engine } = await makeEngine({ seed: 615, mapType: 'MANY_CITIES' });
    engine.aiManager.navalMemoryFor(0).recordSweep(1, 1, 5);
    (engine.autoProduction as unknown as {
      settlerGovernor: { getMemory(): { recordSite(input: Record<string, unknown>): void; getSite(id: string): unknown } };
    }).settlerGovernor.getMemory().recordSite({
      siteId: '2,2', col: 2, row: 2, yieldScore: 50, threatScore: 0,
      distanceFromCapital: 1, status: 'open',
    });
    const privateEngine = engine as unknown as { nextId(prefix: string): string };
    expect(privateEngine.nextId('token')).toBe('token_1');

    engine.isPaused = true;
    await engine.initialize({ ...engine.gameSettings });

    expect(engine.aiManager.navalMemoryFor(0).lastSweptTurn(1, 1)).toBeNull();
    expect((engine.autoProduction as unknown as {
      settlerGovernor: { getMemory(): { getSite(id: string): unknown } };
    }).settlerGovernor.getMemory().getSite('2,2')).toBeNull();
    expect(privateEngine.nextId('token')).toBe('token_1');
    expect(engine.roundManager.getRoundNumber()).toBe(0);
  });
});

describe('save v6: load epoch', () => {
  it('aborts an AI turn whose world was replaced by a load', async () => {
    let epoch = 0;
    let releaseSleep: (() => void) | null = null;
    let storageReads = 0;
    const fake = {
      civilizations: [{ id: 0 }, { id: 1, name: 'AI', isHuman: false }],
      activePlayer: 1,
      isPaused: false,
      getLoadEpoch: () => epoch,
      getAITurnStartDelay: () => 10,
      sleep: () => new Promise<void>((resolve) => { releaseSleep = resolve; }),
      log: () => undefined,
      getPlayerStorage: () => {
        storageReads += 1;
        return undefined;
      },
    } as unknown as GameEngine;
    const ai = new AIManager(fake);
    const turn = (ai as unknown as { runAITurn(civId: number): Promise<void> }).runAITurn(1);
    expect(releaseSleep).toBeTypeOf('function');

    // The load starts while the AI is in its start delay.
    epoch = 1;
    releaseSleep!();
    await turn;

    expect(storageReads).toBe(0);
  });
});

describe('save v6: manager memories', () => {
  it('restores caravan, naval and settler memories and prunes dead units', async () => {
    const { engine } = await makeEngine({ seed: 611, mapType: 'MANY_CITIES' });
    const w = world(engine);
    const caravan = w.spawnUnit({ id: 'caravan-memory', col: 11, row: 11, type: 'caravan' });

    const governor = (engine.aiManager as unknown as {
      caravanGovernor: {
        assignTarget(unitId: string, col: number, row: number, round: number): void;
        getMission(unitId: string): { targetCol: number; targetRow: number } | undefined;
      };
    }).caravanGovernor;
    const target = { col: 13, row: 12 };
    governor.assignTarget(caravan.id, target.col, target.row, 3);

    engine.aiManager.navalMemoryFor(0).recordSweep(4, 5, 7);
    (engine.autoProduction as unknown as {
      settlerGovernor: { getMemory(): { recordSite(input: Record<string, unknown>): void; getSite(id: string): unknown } };
    }).settlerGovernor.getMemory().recordSite({
      siteId: '8,9', col: 8, row: 9, yieldScore: 70, threatScore: 5,
      distanceFromCapital: 4, status: 'open',
    });

    const loaded = await roundTrip(engine);
    const loadedGovernor = (loaded.aiManager as unknown as {
      caravanGovernor: { getMission(unitId: string): { targetCol: number; targetRow: number } | undefined };
    }).caravanGovernor;
    expect(loadedGovernor.getMission(caravan.id)).toMatchObject({
      targetCol: target.col,
      targetRow: target.row,
    });
    expect(loaded.aiManager.navalMemoryFor(0).lastSweptTurn(4, 5)).toBe(7);
    expect((loaded.autoProduction as unknown as {
      settlerGovernor: { getMemory(): { getSite(id: string): unknown } };
    }).settlerGovernor.getMemory().getSite('8,9')).toBeTruthy();

    // A mission whose unit is gone must not attach to a future unit id.
    engine.units = engine.units.filter((u) => u.id !== caravan.id);
    const pruned = await roundTrip(engine);
    expect((pruned.aiManager as unknown as {
      caravanGovernor: { getMission(unitId: string): unknown };
    }).caravanGovernor.getMission(caravan.id)).toBeUndefined();
  });

  it('restores team war plans and player pins', async () => {
    const { engine } = await makeEngine({
      seed: 612,
      mapType: 'MANY_CITIES',
      numberOfCivilizations: 3,
      fixedAlliances: true,
      teamAssignments: [0, 0, 1],
    });
    const w = world(engine);
    w.settle('EnemyTarget', 12, 7, 2, 2);
    const coordinator = engine.teamCoordinator as unknown as {
      warPlanByTeam: Map<number, { primary: { col: number; row: number; civId: number }; assignedRound: number }>;
      pinnedPrimaryByTeam: Map<number, { col: number; row: number; civId: number }>;
    };
    coordinator.warPlanByTeam.set(0, {
      primary: { col: 12, row: 7, civId: 2 },
      assignedRound: 4,
    });
    coordinator.pinnedPrimaryByTeam.set(0, { col: 12, row: 7, civId: 2 });

    const loaded = await roundTrip(engine);
    expect(loaded.teamCoordinator.getTeamWarPlan(0)).toEqual({
      primary: { col: 12, row: 7, civId: 2 },
      assignedRound: 4,
    });
    expect((loaded.teamCoordinator as unknown as {
      pinnedPrimaryByTeam: Map<number, { col: number; row: number; civId: number }>;
    }).pinnedPrimaryByTeam.get(0)).toEqual({ col: 12, row: 7, civId: 2 });
  });
});

describe('save v6: browser write failures', () => {
  it('makes a failed localStorage write observable', async () => {
    const { createBrowserSaveStore } = await import('../packages/web/src/pwa/browserSaveStore');
    const failing = {
      getItem: () => null,
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      get length() { return 0; },
    } as unknown as Storage;
    const store = createBrowserSaveStore({ factory: null, storage: failing, flushDelayMs: 0 });
    await store.hydrate();
    await expect(store.writeCampaign('manual', JSON.stringify({ version: CURRENT_SAVE_VERSION })))
      .rejects.toThrow(/persist/i);
  });
});

describe('save v6: nomad reference sanitation', () => {
  it('drops a camp rider that is not on the loaded board', async () => {
    const { engine } = await makeEngine({ seed: 613, mapType: 'MANY_CITIES' });
    engine.nomadManager.processRound(4);
    const rider = engine.units.find((u) => u.civilizationId === NOMAD_CIV_ID)!;
    expect(rider).toBeTruthy();
    engine.units = engine.units.filter((u) => u.id !== rider.id);

    const loaded = await roundTrip(engine);
    expect(loaded.units.some((u) => u.id === rider.id)).toBe(false);
    // The manager must not keep a dangling id in its own camp records.
    expect(loaded.nomadManager.visits).toBe(engine.nomadManager.visits);
  });
});
