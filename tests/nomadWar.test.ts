/**
 * Nomads — war, defence and the consequences of a city storming.
 *
 * The tribe answers an attack with its OWN group: a rider remembers who struck
 * it (and the city the attacker fired from), the camp fights as a pack, a city
 * too strong to storm sends the group after single soldiers, and a group that
 * cannot win withdraws instead of suiciding. A city that falls joins the
 * tribe's tribute ledger, and a bazaar's road is booked on BOTH sides.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeEngine, type TestWorld } from './helpers/world';
import { NOMAD_CIV_ID } from '@shared/data/NomadConstants';

type Engine = TestWorld['engine'];

interface Harness {
  w: TestWorld;
  engine: Engine;
  events: Array<{ type: string; data: any }>;
  nm: any;
}

afterEach(() => vi.restoreAllMocks());

async function world(): Promise<Harness> {
  const w = await makeEngine({ numberOfCivilizations: 3, seed: 4242 });
  const events: Array<{ type: string; data: any }> = [];
  (w.engine as any).onStateChange = (type: string, data: any) => events.push({ type, data });
  const spot = w.landNear(10, 10, 8);
  w.settle('Haven', spot.col, spot.row, 0, 1);
  const nm = w.engine.nomadManager as any;
  nm.processRound(4); // the camp appears
  return { w, engine: w.engine, events, nm };
}

const eventsOf = (events: Harness['events'], type: string) =>
  events.filter((e) => e.type === type);

const horde = (engine: Engine) =>
  engine.units.filter((u) => u.civilizationId === NOMAD_CIV_ID && !u.isDefeated
    && u.type !== 'travelling_bazaar');

const dist = (a: { col: number; row: number }, b: { col: number; row: number }) =>
  Math.max(Math.abs(a.col - b.col), Math.abs(a.row - b.row));

/** A passable, free tile `d` away from `origin`, on its landmass. */
function tileAt(w: TestWorld, origin: { col: number; row: number }, d: number) {
  const land = w.engine.getLandmassId?.(origin.col, origin.row) ?? -1;
  for (let dc = -d; dc <= d; dc++) {
    for (let dr = -d; dr <= d; dr++) {
      if (dist({ col: origin.col + dc, row: origin.row + dr }, origin) !== d) continue;
      const col = origin.col + dc;
      const row = origin.row + dr;
      if (!w.engine.squareGrid.isValidSquare(col, row)) continue;
      if (!w.engine.isTilePassable(col, row)) continue;
      if (w.engine.getUnitAt(col, row) || w.engine.getCityAt(col, row)) continue;
      if (land >= 0 && w.engine.getLandmassId?.(col, row) !== land) continue;
      return { col, row };
    }
  }
  throw new Error(`no free tile at distance ${d} of (${origin.col},${origin.row})`);
}

describe('Nomads — who struck us and from where', () => {
  it('a soldier firing from inside its city makes THAT city the target', async () => {
    const { w, engine, nm } = await world();
    const rider = horde(engine)[0];
    const near = tileAt(w, rider, 2);
    const city = w.settle('Fort', near.col, near.row, 0, 2);
    const shooter = w.spawnUnit({
      id: 'garrison-shooter', type: 'warrior', civilizationId: 0,
      col: city.col, row: city.row, attack: 1, defense: 1,
    });

    engine.combatUnit(shooter, rider);

    const camp = nm.camps[0];
    expect(camp.lastAttackerCivId).toBe(0);
    expect(camp.lastAttackerUnitId).toBe(shooter.id);
    expect(camp.revengeCityId).toBe(city.id);
  });

  it('an attacker in the open is remembered as a unit, not a city', async () => {
    const { w, engine, nm } = await world();
    const rider = horde(engine)[0];
    const near = tileAt(w, rider, 1);
    const shooter = w.spawnUnit({
      id: 'field-shooter', type: 'warrior', civilizationId: 0,
      col: near.col, row: near.row, attack: 1, defense: 1,
    });

    engine.combatUnit(shooter, rider);

    expect(nm.camps[0].revengeCityId).toBeUndefined();
    expect(nm.camps[0].lastAttackerUnitId).toBe(shooter.id);
  });
});

describe('Nomads — group defence', () => {
  it('all riders of the attacked camp answer the attacker in the open', async () => {
    const { w, engine, events, nm } = await world();
    const riders = horde(engine);
    const near = tileAt(w, riders[0], 1);
    const attacker = w.spawnUnit({
      id: 'raider', type: 'warrior', civilizationId: 0,
      col: near.col, row: near.row, attack: 1, defense: 1,
    });

    engine.combatUnit(attacker, riders[0]);
    expect(nm.camps[0].lastAttackerUnitId, 'the strike was recorded').toBe(attacker.id);
    riders[0].health = 60; // guarantee the wound regardless of the combat roll
    nm.treasury = 0; // an broke tribe cannot bribe its own attacker that same round
    const before = horde(engine).map((u) => dist(u, attacker));
    nm.processRound(5); // first blood → anger → the camp answers THIS attacker
    expect(nm.isAngry).toBe(true);
    expect(nm.camps[0].lastAttackerUnitId, 'the camp remembers the attacker').toBe(attacker.id);
    for (let r = 6; r <= 8; r++) nm.processRound(r);
    const after = horde(engine).map((u) => dist(u, attacker));
    expect(after.some((d, i) => d < before[i]), 'the group closed on the attacker').toBe(true);
    expect(
      [...eventsOf(events, 'COMBAT_HIT'), ...eventsOf(events, 'COMBAT_VICTORY')]
        .some((e) => e.data?.attacker?.civilizationId === NOMAD_CIV_ID),
      'riders of the camp actually swung',
    ).toBe(true);
  });

  it('a group that cannot win withdraws from a much stronger attacker', async () => {
    const { w, engine, events, nm } = await world();
    const riders = horde(engine);
    const near = tileAt(w, riders[0], 1);
    const tank = w.spawnUnit({
      id: 'iron-raider', type: 'tank', civilizationId: 0,
      col: near.col, row: near.row, attack: 12, defense: 12,
    });

    engine.combatUnit(tank, riders[0]);
    riders[0].health = 60;

    nm.processRound(5);
    expect(nm.isAngry).toBe(true);
    expect(nm.camps[0].retreatUntilRound, 'the group chose to withdraw').toBeGreaterThan(5);
    expect(
      eventsOf(events, 'COMBAT_HIT').some((e) => e.data?.attacker?.civilizationId === NOMAD_CIV_ID),
      'no rider threw itself at the tank',
    ).toBe(false);
  });
});

describe('Nomads — war objectives', () => {
  it('picks the weakest stormable town', async () => {
    const { w, engine, nm } = await world();
    const camp = nm.campTile!;
    const a = tileAt(w, camp, 3);
    const weak = w.settle('Weak', a.col, a.row, 0, 1);
    const b = tileAt(w, camp, 4);
    const strong = w.settle('Strong', b.col, b.row, 0, 3);
    horde(engine)[0].health = 60; // first blood, no attacker identity needed here
    nm.processRound(5);

    const target = nm.warTargetFor(nm.camps[0], 0, 5);
    expect(target.kind).toBe('city');
    expect(target.city.id).toBe(weak.id);
    expect(target.city.id).not.toBe(strong.id);
  });

  it('hunts single units when every town is too strong', async () => {
    const { w, engine, nm } = await world();
    const camp = nm.campTile!;
    const a = tileAt(w, camp, 3);
    w.settle('Fortress', a.col, a.row, 0, 12);
    // EVERY player town must be too strong: the opening city would otherwise
    // be the weakest stormable one and the tribe would never hunt a unit.
    for (const city of engine.cities.filter((c) => c.civilizationId === 0)) {
      city.population = 12;
      city.buildings = ['city_walls'];
    }
    const b = tileAt(w, camp, 2);
    const prey = w.spawnUnit({
      id: 'lonely-scout', type: 'scout', civilizationId: 0,
      col: b.col, row: b.row, attack: 0, defense: 1,
    });
    // The opening settler is another soft target; remove it so the assertion
    // is about the logic, not about which of two civilians looks easier.
    engine.units = engine.units.filter((u) => u.civilizationId !== 0 || u.id === prey.id);
    horde(engine)[0].health = 60;
    nm.processRound(5);

    const target = nm.warTargetFor(nm.camps[0], 0, 5);
    expect(target.kind).toBe('unit');
    expect(target.unit.id).toBe(prey.id);
  });
});

describe('Nomads — the consequences of a storm', () => {
  it('a captured city joins the tribute ledger', async () => {
    const { w, engine, nm } = await world();
    const camp = nm.campTile!;
    const spot = tileAt(w, camp, 1);
    const city = w.settle('Prize', spot.col, spot.row, 0, 2);
    nm.processRound(5); // angry
    // Bring the pack to the gates after the war round has had its say.
    for (const rider of horde(engine)) {
      rider.col = city.col + 1;
      rider.row = city.row;
    }

    vi.spyOn(Math, 'random').mockReturnValue(0); // the city roll goes their way
    nm.stormCity(nm.camps[0], city);

    expect(city.civilizationId).toBe(NOMAD_CIV_ID);
    expect(nm.ownedCityIds).toContain(city.id);
    const before = nm.treasury;
    (nm as any).collectCityTribute();
    expect(nm.treasury - before).toBe(city.population ?? 1);
  });

  it('an ungarrisoned city too strong to storm is still plundered', async () => {
    const { w, engine, events, nm } = await world();
    const camp = nm.campTile!;
    const spot = tileAt(w, camp, 1);
    const city = w.settle('Vault', spot.col, spot.row, 0, 12);
    engine.civilizations[0].resources.gold = 100;
    nm.processRound(5); // angry; canStormCity is false for a size-12 town
    for (const rider of horde(engine)) {
      rider.col = city.col + 1;
      rider.row = city.row;
    }

    nm.engageTarget(nm.camps[0], { kind: 'city', city }, 0, 5);

    expect(eventsOf(events, 'NOMAD_RAID')).toHaveLength(1);
    expect(engine.civilizations[0].resources.gold).toBeLessThan(100);
  });

  it('a bazaar delivery books the road on the partner city too', async () => {
    const { w, engine, nm } = await world();
    const camp = nm.campTile!;
    const spot = tileAt(w, camp, 3);
    const partner = w.settle('Partner', spot.col, spot.row, 1, 2);
    const bazaar = engine.createUnit(NOMAD_CIV_ID, 'travelling_bazaar', camp.col, camp.row)!;
    bazaar.col = partner.col + 1; // this is where a real caravan delivers from
    bazaar.row = partner.row;
    (nm as any).caravans.push({
      unitId: bazaar.id, targetCityId: partner.id, blockedRounds: 0, ageRounds: 0,
    });

    (nm as any).deliverRoute(0, bazaar.id, partner);

    expect(nm.routes).toHaveLength(1);
    expect(partner.tradeRoutes).toHaveLength(1);
    expect(partner.tradeRoutes![0]).toMatchObject({
      cityId: `nomads-${NOMAD_CIV_ID}`,
      civilizationId: NOMAD_CIV_ID,
      trade: 1,
    });
  });

  it('the new camp memory survives a save round-trip', async () => {
    const { w, engine, nm } = await world();
    const rider = horde(engine)[0];
    const near = tileAt(w, rider, 1);
    const city = w.settle('Fort', near.col, near.row, 0, 2);
    const shooter = w.spawnUnit({
      id: 'garrison-shooter', type: 'warrior', civilizationId: 0,
      col: city.col, row: city.row, attack: 1, defense: 1,
    });
    engine.combatUnit(shooter, rider);
    nm.camps[0].warTargetCityId = city.id;
    nm.camps[0].warTargetRound = 7;
    nm.camps[0].retreatUntilRound = 9;

    const snapshot = nm.exportState();
    nm.clearState();
    nm.restoreState(snapshot);

    expect(nm.camps[0].revengeCityId).toBe(city.id);
    expect(nm.camps[0].lastAttackerUnitId).toBe(shooter.id);
    expect(nm.camps[0].warTargetCityId).toBe(city.id);
    expect(nm.camps[0].retreatUntilRound).toBe(9);
  });
});
