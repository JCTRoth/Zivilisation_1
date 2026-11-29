/**
 * The audience screen — the dialog a "unit meeting unit" opens.
 *
 * Two ways in: a diplomat asks to meet a leader (greeting), or an AI civ puts
 * its own proposal to the player (offer). Both have to land on the same screen,
 * and dismissing it has to hand the turn back — the audience defers auto-end
 * like every other decision screen.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import GameEngine from '@shared/game/engine/GameEngine';
import { EngineEventRouter } from '@/utils/EngineEventHandlers';
import { useGameStore } from '@/stores/GameStore';

describe('Audience screen', () => {
  let engine: GameEngine;
  let router: EngineEventRouter;

  beforeEach(async () => {
    engine = new GameEngine(null);
    (engine as any).sleep = () => Promise.resolve();
    (engine as any).isPaused = true;

    await engine.initialize({
      numberOfCivilizations: 2,
      mapType: 'CLOSEUP_1V1',
      devMode: false,
      startingGold: 100,
    });

    router = new EngineEventRouter(engine);
    engine.onStateChange = (type: string, data?: any) => {
      router.handle(type, data);
    };

    useGameStore.getState().actions.hideDialog();
    useGameStore.getState().actions.clearAudience();
  });

  afterEach(() => {
    useGameStore.getState().actions.hideDialog();
    useGameStore.getState().actions.clearAudience();
  });

  it('opens on an AI-initiated offer, carrying the terms', () => {
    engine.onStateChange('AI_DIPLOMACY_OFFER', {
      fromCivId: 1,
      toCivId: 0,
      action: 'offer_tech_exchange',
      techOffered: 'iron_working',
      techRequested: 'pottery',
      message: 'Aztecs offers an Exchange of Knowledge.',
    });

    const state = useGameStore.getState();
    expect(state.uiState.activeDialog).toBe('audience');
    expect(state.audienceNotice).toMatchObject({
      civId: 1,
      mode: 'offer',
      action: 'offer_tech_exchange',
      techOffered: 'iron_working',
      techRequested: 'pottery',
    });
  });

  it('opens as a plain audience when a diplomat is received', () => {
    useGameStore.getState().actions.openAudience({
      civId: 1,
      mode: 'greeting',
      message: '',
    });

    const state = useGameStore.getState();
    expect(state.uiState.activeDialog).toBe('audience');
    expect(state.audienceNotice?.mode).toBe('greeting');
  });

  it('closing clears the notice and hands the dialog slot back', () => {
    useGameStore.getState().actions.openAudience({ civId: 1, mode: 'greeting', message: '' });
    expect(useGameStore.getState().uiState.activeDialog).toBe('audience');

    useGameStore.getState().actions.clearAudience();

    const state = useGameStore.getState();
    expect(state.audienceNotice).toBeNull();
    expect(state.uiState.activeDialog).toBeNull();
  });

  it('never opens in an AI-vs-AI run (no human to answer it)', async () => {
    // AI-vs-AI is "every civ is AI" to the event layer — offers are resolved
    // engine-side there, and no dialog may steal the spectator's screen.
    const spectatorEngine = new GameEngine(null);
    (spectatorEngine as any).sleep = () => Promise.resolve();
    (spectatorEngine as any).isPaused = true;
    await spectatorEngine.initialize({
      numberOfCivilizations: 2,
      mapType: 'CLOSEUP_1V1',
      devMode: false,
      startingGold: 100,
    });
    for (const civ of spectatorEngine.civilizations) civ.isHuman = false;
    const spectatorRouter = new EngineEventRouter(spectatorEngine);
    spectatorEngine.onStateChange = (type: string, data?: any) => spectatorRouter.handle(type, data);

    spectatorEngine.onStateChange('AI_DIPLOMACY_OFFER', {
      fromCivId: 1,
      toCivId: 0,
      action: 'propose_peace',
    });

    expect(useGameStore.getState().uiState.activeDialog).not.toBe('audience');
  });

  it('opens the nomad city market with its own eyebrow, speaker and doors', () => {
    // The market rides the same audience machinery as the parley but must
    // stay distinguishable (the e2e dialog sweep keys on the eyebrow) and
    // must carry the clan's nested speaker through to the notice.
    engine.onStateChange('NOMAD_CITY_OFFER', {
      speaker: {
        nameKey: 'nomad.clan.bedouin.name',
        subKey: 'nomad.clan.bedouin.epithet',
        icon: '🐫',
        image: '/assets/nomads/bedouin.png',
      },
      leadKey: 'nomad.cityOffer.lead',
      eyebrowKey: 'nomad.cityOffer.eyebrow',
      choices: [
        {
          id: 'buy_city',
          labelKey: 'nomad.choice.buyCity',
          labelParams: { city: 'Berlin', gold: 475 },
          variant: 'accept',
        },
        { id: 'refuse_city', labelKey: 'nomad.choice.refuseCity', variant: 'pass' },
      ],
      goldAmount: 475,
    });

    const state = useGameStore.getState();
    expect(state.uiState.activeDialog).toBe('audience');
    expect(state.audienceNotice).toMatchObject({
      civId: -1,
      kind: 'nomad',
      eyebrowKey: 'nomad.cityOffer.eyebrow',
      leadKey: 'nomad.cityOffer.lead',
      goldAmount: 475,
    });
    expect(state.audienceNotice?.choices.map((c) => c.id)).toEqual(['buy_city', 'refuse_city']);
    expect(state.audienceNotice?.speaker).toMatchObject({
      nameKey: 'nomad.clan.bedouin.name',
      subKey: 'nomad.clan.bedouin.epithet',
      icon: '🐫',
      image: '/assets/nomads/bedouin.png',
    });
  });

  it('a nomad audience pans the camera to the place it is about', async () => {
    router.handle('NOMAD_PARLEY', {
      col: 7,
      row: 9,
      speaker: { nameKey: 'nomad.clan.bedouin.name', icon: '🐫' },
      leadKey: 'nomad.clan.bedouin.lead',
      choices: [{ id: 'pass', labelKey: 'nomad.choice.pass', variant: 'pass' }],
    });

    // The handler waits for the requested camera pan before opening the
    // blocking audience (no GameCanvas in a node test, so the gate's short
    // safety timeout resolves it). Wait for that instead of asserting on the
    // same tick.
    await vi.waitFor(() => {
      expect(useGameStore.getState().uiState.activeDialog).toBe('audience');
    });
    // The meeting spot travels with the audience — the camera goes there.
    expect(useGameStore.getState().cameraPanRequest).toMatchObject({ col: 7, row: 9 });
  });

  it('a nomad audience without coordinates leaves the camera alone', () => {
    const before = useGameStore.getState().cameraPanRequest;

    router.handle('NOMAD_PARLEY', {
      speaker: { nameKey: 'nomad.clan.bedouin.name', icon: '🐫' },
      leadKey: 'nomad.clan.bedouin.lead',
      choices: [{ id: 'pass', labelKey: 'nomad.choice.pass', variant: 'pass' }],
    });

    expect(useGameStore.getState().uiState.activeDialog).toBe('audience');
    expect(useGameStore.getState().cameraPanRequest).toBe(before);
  });

  it('a nomad raid opens a blocking card AT the raided city', () => {
    useGameStore.setState({ cameraPanRequest: null });
    engine.onStateChange('NOMAD_RAID', {
      city: 'Haven', gold: 15, col: 7, row: 9, clan: 'sami',
    });

    const state = useGameStore.getState();
    expect(state.uiState.activeDialog, 'a modal, never just a toast').toBe('audience');
    expect(state.audienceNotice).toMatchObject({
      civId: -1,
      mode: 'greeting',
      kind: 'nomad',
      speaker: { id: 'sami', nameKey: 'nomad.chieftain' },
    });
    expect(state.audienceNotice?.message).toContain('Haven');
    expect(state.audienceNotice?.message).toContain('15');
    // The story-focus pan overrides auto-camera: the map part of the news is
    // the point of showing the card in the first place.
    expect(state.cameraPanRequest).toMatchObject({ col: 7, row: 9, keepZoom: false });
  });

  it('a raid tells nobody in an AI-vs-AI run', async () => {
    const spectatorEngine = new GameEngine(null);
    (spectatorEngine as any).sleep = () => Promise.resolve();
    (spectatorEngine as any).isPaused = true;
    await spectatorEngine.initialize({
      numberOfCivilizations: 2,
      mapType: 'CLOSEUP_1V1',
      devMode: false,
      startingGold: 100,
    });
    for (const civ of spectatorEngine.civilizations) civ.isHuman = false;
    const spectatorRouter = new EngineEventRouter(spectatorEngine);
    spectatorEngine.onStateChange = (type: string, data?: any) => spectatorRouter.handle(type, data);
    useGameStore.setState({ cameraPanRequest: null });

    spectatorEngine.onStateChange('NOMAD_RAID', { city: 'Haven', gold: 15, col: 7, row: 9 });

    expect(useGameStore.getState().uiState.activeDialog).not.toBe('audience');
    expect(useGameStore.getState().cameraPanRequest).toBeNull();
  });
});
