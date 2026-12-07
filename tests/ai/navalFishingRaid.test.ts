/**
 * Anti-fishing-boat raider mission.
 *
 * Three pieces are pinned here:
 *   1. the pure 10x10 density scan (＞1 enemy fisher boats, no major escort),
 *   2. the doctrine build trigger (ONE frigate-class hunter, not a fleet of them),
 *   3. the recurring raid station in AIManager (assign a hull, hunt the bay,
 *      return to it when the boats vanish, re-arm when they come back).
 *
 * The test engine mirrors `aiNavalTargeting.test.ts`: a 30x30 ocean board so a
 * full 10x10 window fits, two hostile civs, and a hand-written diplomacy stub.
 */
import { describe, it, expect } from 'vitest';
import GameEngine from '@shared/game/engine/GameEngine';
import { SquareGrid } from '@shared/game/SquareGrid';
import {
  FISHING_RAID_WINDOW,
  fleetMix,
  isFishingRaiderHull,
  navalDoctrine,
  pickFishingRaider,
  scanFishingRaidClusters,
  type AvailableShip,
  type NavalDoctrineInput,
} from '@shared/game/engine/AI/NavalDoctrine';
import { NavalPatrolMemory } from '@shared/game/engine/AI/NavalPatrolMemory';
import { AutoProduction } from '@shared/game/engine/AutoProduction';
import type { Unit } from '@shared/types/game';

const W = 30;
const H = 30;

function makeEngine() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const e = new GameEngine(null) as any;
  e.units = [];
  e.cities = [];
  e.onStateChange = null;
  e.isPaused = true;
  e.activePlayer = 0;
  e.squareGrid = new SquareGrid(W, H);
  e.map = {
    width: W,
    height: H,
    tiles: Array.from({ length: W * H }, (_, i) => {
      const col = i % W;
      const row = Math.floor(i / W);
      return {
        id: `${col},${row}`, col, row,
        type: 'ocean', terrain: 'ocean', movement: 99, defense: 1,
        resource: null, visible: true, explored: true,
      };
    }),
  };
  e.civilizations = [
    { id: 0, name: 'Raiders', isHuman: false, isAlive: true, technologies: ['sailing'], resources: { gold: 500 } },
    { id: 1, name: 'Fishermen', isHuman: false, isAlive: true, technologies: ['sailing'], resources: { gold: 500 } },
    { id: 2, name: 'Neutrals', isHuman: false, isAlive: true, technologies: ['sailing'], resources: { gold: 500 } },
  ];
  const enemies = new Map<string, number[]>();
  e.diplomacyManager = {
    getEnemies: (civId: number) => enemies.get(String(civId)) ?? [],
    isAtWar: (a: number, b: number) => (enemies.get(String(a)) ?? []).includes(b),
    declareWar: (a: number, b: number) => {
      const list = enemies.get(String(a)) ?? [];
      if (!list.includes(b)) list.push(b);
      enemies.set(String(a), list);
      const back = enemies.get(String(b)) ?? [];
      if (!back.includes(a)) back.push(a);
      enemies.set(String(b), back);
    },
  };
  for (const id of [0, 1, 2]) e.initializePlayerStorage(id);
  return e as GameEngine & { declareWarForTest(a: number, b: number): void };
}

function addUnit(
  engine: ReturnType<typeof makeEngine>,
  opts: Partial<Unit> & { id: string; col: number; row: number; type: string },
) {
  const unit = {
    civilizationId: 0,
    health: 100,
    movesRemaining: 4,
    isDefeated: false,
    attack: 1,
    defense: 1,
    hitPoints: 2,
    maxHitPoints: 2,
    movement: 4,
    maxMoves: 4,
    ...opts,
  };
  engine.units.push(unit as never);
  return unit as Unit;
}

const FISHER = { type: 'fisher_boat', attack: 0, defense: 1 } as const;
const FRIGATE = { type: 'frigate', attack: 4, defense: 2 } as const;
const managerOf = (engine: ReturnType<typeof makeEngine>) => engine.aiManager as any;

const FRIGATE_SHIP: AvailableShip = {
  type: 'frigate', cost: 80, maintenance: 2, attack: 4, defense: 2, transportCapacity: 0,
};
const DESTROYER_SHIP: AvailableShip = {
  type: 'destroyer', cost: 160, maintenance: 4, attack: 8, defense: 6, transportCapacity: 0,
};
const SAIL_SHIP: AvailableShip = {
  type: 'sail', cost: 40, maintenance: 1, attack: 1, defense: 1, transportCapacity: 0,
};
const FERRY_SHIP: AvailableShip = {
  type: 'ferry', cost: 30, maintenance: 1, attack: 0, defense: 0, transportCapacity: 3,
};

function doctrineInput(over: Partial<NavalDoctrineInput> = {}): NavalDoctrineInput {
  return {
    treasury: 500,
    incomePerTurn: 40,
    upkeepPerTurn: 10,
    reservePerTurn: 10,
    ownTransports: 1,
    ownWarships: 0,
    ownCities: 2,
    ownCoastalCities: 1,
    threatenedOwnCoastalCities: 0,
    colonisableIslands: 0,
    seaInvasionTargets: 0,
    troopsAvailable: true,
    atWar: true,
    enemyTransports: 0,
    enemyWarships: 0,
    enemyCoastalCities: 0,
    bestAvailableShip: FRIGATE_SHIP,
    cheapestAvailableShip: FERRY_SHIP,
    warshipOptions: [SAIL_SHIP, FRIGATE_SHIP, DESTROYER_SHIP],
    ...over,
  };
}

describe('fishing-fleet density scan', () => {
  it('finds a cluster of two boats in a 10x10 window', () => {
    const clusters = scanFishingRaidClusters([
      { col: 2, row: 2, civId: 1 },
      { col: 9, row: 7, civId: 1 },
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].fisherBoats).toBe(2);
    expect(clusters[0].col).toBe(2);
    expect(clusters[0].row).toBe(2);
    expect(clusters[0].centerCol).toBeGreaterThanOrEqual(2);
    expect(clusters[0].centerCol).toBeLessThanOrEqual(11);
  });

  it('ignores a lone boat and boats too far apart to share a window', () => {
    expect(scanFishingRaidClusters([{ col: 5, row: 5, civId: 1 }])).toEqual([]);
    // (0,0) and (11,11) cannot both fit in a 10x10 square.
    expect(scanFishingRaidClusters([
      { col: 0, row: 0, civId: 1 },
      { col: 11, row: 11, civId: 1 },
    ])).toEqual([]);
  });

  it('allows minor warships but vetoes a bay guarded by a major one', () => {
    const boats = [
      { col: 3, row: 3, civId: 1 },
      { col: 6, row: 5, civId: 1 },
    ];
    const minor = scanFishingRaidClusters(boats, [
      { col: 4, row: 4, civId: 1, type: 'sail', attack: 1 },
      { col: 5, row: 6, civId: 1, type: 'trireme', attack: 3 },
    ]);
    expect(minor).toHaveLength(1);
    expect(minor[0].minorWarships).toBe(2);
    for (const type of ['ironclad', 'destroyer', 'battleship', 'carrier']) {
      expect(scanFishingRaidClusters(boats, [
        { col: 4, row: 4, civId: 1, type, attack: type === 'carrier' ? 1 : 8 },
      ])).toEqual([]);
    }
  });

  it('picks the densest bay once when two overlap', () => {
    const clusters = scanFishingRaidClusters([
      { col: 0, row: 0, civId: 1 }, { col: 2, row: 2, civId: 1 }, { col: 4, row: 4, civId: 1 },
      { col: 20, row: 20, civId: 1 }, { col: 22, row: 22, civId: 1 },
    ]);
    expect(clusters).toHaveLength(2);
    expect(clusters[0].fisherBoats).toBeGreaterThanOrEqual(3);
  });

  it('does not mix fishing fleets of different civs into one cluster', () => {
    expect(scanFishingRaidClusters([
      { col: 2, row: 2, civId: 1 },
      { col: 3, row: 3, civId: 2 },
    ])).toEqual([]);
  });

  it('uses a 10x10 window', () => {
    expect(FISHING_RAID_WINDOW).toBe(10);
  });
});

describe('fishing raider hull choice and build trigger', () => {
  it('only sends frigate-class hulls, never a sail or a ferry', () => {
    expect(isFishingRaiderHull('frigate')).toBe(true);
    expect(isFishingRaiderHull('ironclad')).toBe(true);
    expect(isFishingRaiderHull('destroyer')).toBe(true);
    expect(isFishingRaiderHull('carrier')).toBe(true);
    expect(isFishingRaiderHull('galleon')).toBe(true);
    expect(isFishingRaiderHull('sail')).toBe(false);
    expect(isFishingRaiderHull('trireme')).toBe(false);
    expect(isFishingRaiderHull('ferry')).toBe(false);
    expect(pickFishingRaider([SAIL_SHIP, FERRY_SHIP])).toBeNull();
  });

  it('prefers the strongest fit, and only hulls the civ can feed', () => {
    expect(pickFishingRaider([SAIL_SHIP, FRIGATE_SHIP, DESTROYER_SHIP])?.type).toBe('destroyer');
    expect(pickFishingRaider([FRIGATE_SHIP, DESTROYER_SHIP], (s) => s.cost <= 80)?.type).toBe('frigate');
  });

  it('reserves one raider hull in the mix while a fishing fleet is spotted', () => {
    const plain = fleetMix(4, doctrineInput());
    const raiding = fleetMix(4, doctrineInput({
      fishingRaidClusters: [{ col: 2, row: 2, centerCol: 6, centerRow: 6, enemyCivId: 1, fisherBoats: 3, minorWarships: 0 }],
    }));
    expect(raiding.raiders).toBe(plain.raiders + 1);
    expect(raiding.scouts + raiding.screens + raiding.heavies + raiding.raiders + raiding.carriers).toBeLessThanOrEqual(4);
  });

  it('orders a frigate-class hull, and stops once one raider is afloat', () => {
    const cluster = {
      col: 2, row: 2, centerCol: 6, centerRow: 6, enemyCivId: 1, fisherBoats: 2, minorWarships: 1,
    };
    const d = navalDoctrine(doctrineInput({ fishingRaidClusters: [cluster] }));
    expect(d.choice?.type).toBe('destroyer');
    expect(d.fishingRaid).toEqual(cluster);
    expect(d.reason).toMatch(/fishing raid/);

    const satisfied = navalDoctrine(doctrineInput({
      fishingRaidClusters: [cluster], ownFishingRaiders: 1,
    }));
    expect(satisfied.choice?.type).not.toBe('destroyer');
    expect(satisfied.choice?.type).not.toBe('frigate');
  });

  it('still builds ordinary warships when no frigate-class hull is available', () => {
    // A raid sighting must not suppress the whole navy: before Frigate tech
    // the civ still needs its cheap screen, and `shouldBuildNavy` reads this
    // very `choice` as its build gate.
    const cluster = {
      col: 2, row: 2, centerCol: 6, centerRow: 6, enemyCivId: 1, fisherBoats: 2, minorWarships: 0,
    };
    const d = navalDoctrine(doctrineInput({
      fishingRaidClusters: [cluster], bestAvailableShip: SAIL_SHIP, warshipOptions: [SAIL_SHIP],
    }));
    expect(d.choice?.type).toBe('sail');
    expect(d.reason).toMatch(/fleet pressure/);
    expect(d.reason).toMatch(/no frigate-class hull available/);

    // Same when a frigate-class hull exists but the economy cannot feed it.
    const tooDear = navalDoctrine(doctrineInput({
      fishingRaidClusters: [cluster],
      warshipOptions: [SAIL_SHIP, DESTROYER_SHIP],
      treasury: 100, incomePerTurn: 12, upkeepPerTurn: 5, reservePerTurn: 2,
    }));
    expect(tooDear.choice).not.toBeNull();
    expect(tooDear.reason).toMatch(/no raider hull affordable/);
  });

  it('does not reserve a raider slot for a raider the civ cannot afford', () => {
    const cluster = {
      col: 2, row: 2, centerCol: 6, centerRow: 6, enemyCivId: 1, fisherBoats: 2, minorWarships: 0,
    };
    const poor = {
      warshipOptions: [SAIL_SHIP, DESTROYER_SHIP],
      // Destroyer: surplus 5 at upkeep 4 is sustainable, but 100 gold cannot
      // buy one; the sail can be bought and fed.
      treasury: 100, incomePerTurn: 12, upkeepPerTurn: 5, reservePerTurn: 2,
    };
    const plain = fleetMix(4, doctrineInput(poor));
    const raiding = fleetMix(4, doctrineInput({ ...poor, fishingRaidClusters: [cluster] }));
    // The raid is unaffordable, so the mix must not carry a phantom raider gap.
    expect(raiding.raiders).toBe(plain.raiders);
    expect(raiding.screens).toBe(plain.screens);

    // When the raider IS affordable the reservation still happens.
    const rich = fleetMix(4, doctrineInput({ fishingRaidClusters: [cluster] }));
    expect(rich.raiders).toBe(fleetMix(4, doctrineInput()).raiders + 1);
  });

  it('production does not force a raider the doctrine did not choose', () => {
    const cluster = {
      col: 2, row: 2, centerCol: 6, centerRow: 6, enemyCivId: 1, fisherBoats: 2, minorWarships: 0,
    };
    const input = doctrineInput({ fishingRaidClusters: [cluster] });
    // No role shortfall, and the verdict deliberately chose a cheap hull: the
    // raid must not override that with its own "best raider" pick (which used
    // to queue an unaffordable destroyer).
    const verdict = {
      ...input,
      ...navalDoctrine(input),
      ownTransports: 1,
      ownWarships: 1,
      wantWarships: 1,
      mix: { scouts: 0, screens: 0, heavies: 0, raiders: 0, carriers: 0 },
      choice: SAIL_SHIP,
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const production = new AutoProduction({ civilizations: [{
      id: 0,
      technologies: new Set(['sailing', 'map_making', 'navigation', 'steel', 'combustion', 'flight']),
    }] } as never) as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hull = production.pickNavalHull(verdict, { id: 'port', civilizationId: 0 } as any);
    expect(hull).toBeNull();
  });

  it('adds raid pressure but respects the fleet cap and bankruptcy', () => {
    const cluster = {
      col: 2, row: 2, centerCol: 6, centerRow: 6, enemyCivId: 1, fisherBoats: 2, minorWarships: 0,
    };
    // Give the civ one warship so the "undefended sealift" pressure floor
    // (which would mask a +1 term) does not apply.
    const plain = navalDoctrine(doctrineInput({ ownWarships: 1 }));
    const raid = navalDoctrine(doctrineInput({ ownWarships: 1, fishingRaidClusters: [cluster] }));
    expect(raid.pressure).toBeGreaterThan(plain.pressure);
    expect(raid.pressure).toBeLessThanOrEqual(5);
    const broke = navalDoctrine(doctrineInput({
      fishingRaidClusters: [cluster], treasury: 0, incomePerTurn: 10, upkeepPerTurn: 20, reservePerTurn: 5,
    }));
    expect(broke.choice).toBeNull();
  });
});

describe('recurring fishing raid station', () => {
  /** Two enemy fisher boats in the corner, plus our frigate nearby. */
  function raidSetup() {
    const engine = makeEngine();
    engine.diplomacyManager.declareWar(0, 1);
    const frigate = addUnit(engine, { id: 'our-frigate', ...FRIGATE, col: 0, row: 0 });
    const fisherA = addUnit(engine, { id: 'fish-a', ...FISHER, civilizationId: 1, col: 4, row: 4 });
    const fisherB = addUnit(engine, { id: 'fish-b', ...FISHER, civilizationId: 1, col: 7, row: 6 });
    const storage = engine.getPlayerStorage(0)!;
    const manager = managerOf(engine);
    return { engine, manager, storage, frigate, fisherA, fisherB };
  }

  it('opens one station, assigns a frigate and hunts the bay', () => {
    const { manager, storage, frigate, fisherA } = raidSetup();
    manager.updateFishingRaidStations(0, storage);
    const memory = manager.navalMemoryFor(0);
    const stations = memory.activeFishingRaidStations();
    expect(stations).toHaveLength(1);
    expect(stations[0].shipId).toBe(frigate.id);
    expect(stations[0].enemyCivId).toBe(1);

    // Repeating the sighting must not open a second station.
    manager.updateFishingRaidStations(0, storage);
    expect(memory.activeFishingRaidStations()).toHaveLength(1);

    const target = manager.chooseNavalTarget(frigate);
    expect(target).toEqual({ col: fisherA.col, row: fisherA.row });
  });

  it('returns to the bay when the boats are gone, and re-arms when they return', () => {
    const { engine, manager, storage, frigate, fisherA, fisherB } = raidSetup();
    manager.updateFishingRaidStations(0, storage);
    const memory = manager.navalMemoryFor(0);
    const station = memory.activeFishingRaidStations()[0];
    expect(station.shipId).toBe(frigate.id);

    engine.units = engine.units.filter((u: Unit) => u.id !== fisherA.id && u.id !== fisherB.id);
    expect(manager.chooseNavalTarget(frigate)).toEqual({ col: station.col, row: station.row });

    // A new crop in the same bay refreshes the SAME station and sends the same hull.
    addUnit(engine, { id: 'fish-c', ...FISHER, civilizationId: 1, col: 5, row: 5 });
    manager.updateFishingRaidStations(0, storage);
    expect(memory.activeFishingRaidStations()).toHaveLength(1);
    expect(memory.activeFishingRaidStations()[0].shipId).toBe(frigate.id);
    expect(manager.chooseNavalTarget(frigate)).toEqual({ col: 5, row: 5 });
  });

  it('holds station over an empty bay instead of being retargeted as stalled', () => {
    const { engine, manager, storage, frigate, fisherA, fisherB } = raidSetup();
    manager.updateFishingRaidStations(0, storage);
    const memory = manager.navalMemoryFor(0);
    const station = memory.activeFishingRaidStations()[0];
    engine.units = engine.units.filter((u: Unit) => u.id !== fisherA.id && u.id !== fisherB.id);

    // More than NAVAL_STALL_TURNS of holding the same water: the generic stall
    // detector used to fire here and send the hull 12+ tiles away.
    for (let turn = 0; turn < 5; turn++) {
      expect(manager.chooseNavalTarget(frigate)).toEqual({ col: station.col, row: station.row });
    }
    expect(memory.intentFor(frigate.id)?.stalled).toBe(0);
  });

  it('counts a sunk boat while the corpse is still in the unit list', () => {
    const { engine, manager, storage, frigate, fisherA } = raidSetup();
    manager.updateFishingRaidStations(0, storage);
    const memory = manager.navalMemoryFor(0);
    const station = memory.activeFishingRaidStations()[0];

    // combatUnit() marks the victim defeated immediately but defers removal
    // until the death animation; the AI hook runs in between.
    manager.noteFishingRaidKill(frigate, fisherA);
    expect(station.kills).toBe(0);
    fisherA.isDefeated = true;
    expect(engine.units).toContain(fisherA);
    manager.noteFishingRaidKill(frigate, fisherA);
    expect(station.kills).toBe(1);
    expect(station.lastRaidTurn).not.toBeNull();
  });

  it('forgets a bay after the TTL so the hull goes back to normal hunting', () => {
    const { engine, manager, storage, frigate, fisherA, fisherB } = raidSetup();
    let round = 3;
    engine.roundManager = { getRoundNumber: () => round } as never;
    manager.updateFishingRaidStations(0, storage);
    const memory = manager.navalMemoryFor(0);
    expect(memory.activeFishingRaidStations(round)).toHaveLength(1);
    engine.units = engine.units.filter((u: Unit) => u.id !== fisherA.id && u.id !== fisherB.id);

    round += 17;
    memory.recordTurn(round);
    expect(memory.activeFishingRaidStations(round)).toHaveLength(0);
    const target = manager.chooseNavalTarget(frigate);
    expect(target).not.toEqual({ col: 4, row: 4 });
  });

  it('ignores neutral fishermen and never steals an escort or a ferry', () => {
    const engine = makeEngine();
    const frigate = addUnit(engine, { id: 'our-frigate', ...FRIGATE, col: 0, row: 0 });
    addUnit(engine, { id: 'neutral-a', ...FISHER, civilizationId: 2, col: 4, row: 4 });
    addUnit(engine, { id: 'neutral-b', ...FISHER, civilizationId: 2, col: 6, row: 6 });
    const storage = engine.getPlayerStorage(0)!;
    const manager = managerOf(engine);
    manager.updateFishingRaidStations(0, storage);
    expect(manager.navalMemoryFor(0).activeFishingRaidStations()).toHaveLength(0);

    engine.diplomacyManager.declareWar(0, 2);
    // A frigate that is already screening a sealift is not pulled off it.
    (storage.turnData as Record<string, unknown>).navalFleets = [
      { shipIds: [frigate.id], mission: 'escort', targetLocation: { col: 0, row: 0 } },
    ];
    manager.updateFishingRaidStations(0, storage);
    expect(manager.navalMemoryFor(0).activeFishingRaidStations()[0].shipId).toBeNull();
  });
});

describe('fishing station memory', () => {
  it('round-trips through the save snapshot', () => {
    const memory = new NavalPatrolMemory();
    const station = memory.openFishingRaidStation(
      { centerCol: 6, centerRow: 6, enemyCivId: 1 }, 4,
    );
    memory.assignFishingRaider(station.id, 'ship-1', 4);
    memory.noteFishingRaid(station.id, 5);
    const restored = new NavalPatrolMemory();
    restored.restoreState(memory.exportState());
    expect(restored.activeFishingRaidStations(5)).toHaveLength(1);
    expect(restored.activeFishingRaidStations(5)[0].shipId).toBe('ship-1');
    expect(restored.activeFishingRaidStations(5)[0].kills).toBe(1);
    expect(restored.getLedger().raidStations).toBe(1);
  });

  it('releases a hull that is no longer afloat', () => {
    const memory = new NavalPatrolMemory();
    const station = memory.openFishingRaidStation(
      { centerCol: 6, centerRow: 6, enemyCivId: 1 }, 1,
    );
    memory.assignFishingRaider(station.id, 'dead-ship', 1);
    memory.pruneFishingRaidStations([], 1);
    expect(memory.activeFishingRaidStations(1)[0].shipId).toBeNull();
  });
});
