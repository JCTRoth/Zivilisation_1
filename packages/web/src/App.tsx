import React, { useEffect, useState, useCallback, useRef } from "react";
import { useGameStore } from "./stores/GameStore";
import { defaultNationIndexForBrowser } from "@shared/data/CivilizationByLanguage";
import { AUTO_END_TURN_OFFER_FLAG, isAutoScenario, isSpectatorGame } from "@shared/data/GameConstants";
import {
  shouldOfferAutoEndTurn,
  shouldPromptForResearch,
  shouldShowEndTurnConfirmation,
} from "./utils/ModalTriggers";
import GameEngine from "@shared/game/engine/GameEngine";
import { webRuntime } from "./gameRuntime";
import { createRemoteGame } from "./remoteGame";
import GameCanvas from "./components/game/GameCanvas";
import SettingsModal from "./components/ui/SettingsModal";
import GameSetupModal from "./components/ui/GameSetupModal";
import LobbyPanel from "./components/ui/LobbyPanel";
import EndTurnConfirmModal from "./components/ui/EndTurnConfirmModal";
import GameModals from "./components/ui/GameModals";
import GameResultOverlay from "./components/ui/GameResultOverlay";
import VictoryFireworks from "./components/ui/VictoryFireworks";
import PauseScreen from "./components/ui/PauseScreen";
import HotseatHandoffScreen from "./components/ui/HotseatHandoffScreen";
import GameSpeedControls from "./components/ui/GameSpeedControls";
import TopBar from "./components/ui/TopBar";
import DevOverlayPanel from "./components/ui/DevOverlayPanel";
import NotificationCenter from "./components/ui/NotificationCenter";
import GameMenuSheet, {
  type GameMenuName,
} from "./components/ui/GameMenuSheet";
import ConfirmDialog from "./components/ui/ConfirmDialog";
import { useGameEngine } from "./hooks/UseGameEngine";
import SidePanel from "./components/ui/SidePanel";
import { GameUtils } from "./utils/GameUtils";
import { DomUtils } from "./utils/DomUtils";
import { enrichMapForExport } from "./utils/MapExportUtils";
import { sendCommand } from "./session";
import { defaultGameServer } from "./lobbyApi";
import { preloadAllUnitIcons } from "./utils/UnitIconLoader";
import { centerCameraOnTile, getGameViewport, clampZoom } from "./utils/CameraUtils";
import { preloadMusic, setMusicState } from "./utils/Music";
import { useTranslation } from "./i18n/useTranslation";
import { gameLogger } from "./utils/GameLogger";
import { gameProgression } from "./utils/GameProgression";
import type { TerrainTileRenderInfo } from "./game/rendering/MapRenderer";
import { debugLog } from '@shared/utils/DevLog';
import { getBrowserSaveStore, SAVE_STORE_FALLBACK_EVENT } from "./pwa/browserSaveStore";
import {
  describeSaveFileError,
  downloadSaveFile,
  isSaveFileError,
  pickSaveFile,
  readSaveFile,
  saveFileName,
} from "./pwa/saveFile";
import { MANUAL_SAVE_SLOT } from "@shared/ports/campaignStore";
import { useOnlineStatus } from "./pwa/useOnlineStatus";
import { useServiceWorkerUpdate } from "./pwa/useServiceWorkerUpdate";
import OfflineBanner from "./components/ui/OfflineBanner";
import UpdateBanner from "./components/ui/UpdateBanner";
import CampaignPanel from "./components/ui/CampaignPanel";

declare global {
  interface Window {
    /** Dev-only test hook: exposed engine for Playwright/console driving. */
    __gameEngine?: GameEngine;
    __gameStore?: unknown;
    /** Dev-only test hook: progression recorder for CSV export. */
    __gameProgression?: { buildCompactCsv: (e: GameEngine | null) => Promise<string> };
  }
}

function App() {
  const { t } = useTranslation();
  const gameState = useGameStore((state) => state.gameState);
  const actions = useGameStore((state) => state.actions);
  const settings = useGameStore((state) => state.settings);
  const camera = useGameStore((state) => state.camera);
  const gameResult = useGameStore((state) => state.gameState.gameResult);
  const setCamera = useGameStore((state) => state.actions.updateCamera);
  const uiState = useGameStore((state) => state.uiState);
  const [gameEngine, setGameEngine] = useState<GameEngine | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeMenu, setActiveMenu] = useState<GameMenuName | null>(null);
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 });
  const [showHexDetail, setShowHexDetail] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showGameSetup, setShowGameSetup] = useState(true);
  // The pre-game room has two faces: the setup wizard — which is the first
  // screen the player sees, there is no hub in front of it any more — and the
  // multiplayer lobby a ?lobby= link lands on. They share the 3D stage, so
  // moving between them feels like turning to another table in one room.
  const [lobbyServer, setLobbyServer] = useState<string | null>(null);
  // The local campaign library (IndexedDB) and the offline notices.
  const [showCampaigns, setShowCampaigns] = useState(false);
  const online = useOnlineStatus();
  const [reconnecting, setReconnecting] = useState(false);
  const { updateAvailable, applyUpdate, dismissUpdate } = useServiceWorkerUpdate();
  const [showEndTurnConfirm, setShowEndTurnConfirm] = useState(false);
  const [confirmNewGame, setConfirmNewGame] = useState(false);
  const [confirmQuit, setConfirmQuit] = useState(false);
  const [isEndTurnAutomatic, setIsEndTurnAutomatic] = useState(false);
  const [, setDetailHex] = useState<{
    col: number;
    row: number;
  } | null>(null);
  const [, setTerrainData] = useState<TerrainTileRenderInfo | null>(
    null,
  );

  // Turn flash effect on top bar - direct DOM manipulation for reliability
  const turnFlashTrigger = useGameStore(
    (state) => state.uiState.turnFlashTrigger,
  );
  const topBarRef = useRef<HTMLDivElement>(null);
  // `?combatlab` — dev/test mode that pre-poses opposing units for combat.
  const combatLabRef = useRef(false);

  useEffect(() => {
    if (turnFlashTrigger === 0 || !topBarRef.current) return;

    debugLog("[App] Turn flash triggered, count:", turnFlashTrigger);
    const el = topBarRef.current;

    // Apply flash styles directly to DOM
    el.classList.add("flash");

    const timer = setTimeout(() => {
      el.classList.remove("flash");
    }, 400);

    return () => {
      clearTimeout(timer);
      el.classList.remove("flash");
    };
  }, [turnFlashTrigger]);

  // Simple toast notification (DOM-based for immediate feedback).
  // Memoized so the callbacks that show a toast keep a stable identity.
  const showToast = useCallback(
    (message: string, type: "success" | "error" | "warning" = "success") => {
      try {
        const colors: Record<string, string> = {
          success: "var(--color-success)",
          error: "var(--color-danger)",
          warning: "var(--color-warning)",
        };
        const toast = document.createElement("div");
        toast.textContent = message;
        toast.className = "app-toast";
        toast.setAttribute("role", "status");
        toast.style.background = colors[type] || "#333";
        document.body.appendChild(toast);
        requestAnimationFrame(() => {
          toast.style.opacity = "1";
        });
        setTimeout(() => {
          toast.style.opacity = "0";
          setTimeout(() => {
            if (document.body.contains(toast)) document.body.removeChild(toast);
          }, 300);
        }, 3000);
      } catch (e) {
        console.warn("[App] showToast failed:", e);
      }
    },
    [],
  );

  // Preload unit icons on mount
  useEffect(() => {
    preloadAllUnitIcons().catch((err) => {
      console.warn("Failed to preload some unit icons:", err);
    });
  }, []);

  // The soundtrack follows the game's scene: the setup screen is the menu, a
  // running engine is gameplay (the AI-vs-AI spectator included), a finished
  // game is the aftermath. Music reads the same state the rest of the UI
  // does — nothing in the engine or a gameplay script ever touches it.
  useEffect(() => {
    if (gameResult) {
      setMusicState("gameOver");
    } else if (gameEngine) {
      setMusicState("gameplay");
    } else {
      setMusicState("menu");
    }
  }, [gameEngine, gameResult]);

  // The setup screen doubles as the loading screen: warm the gameplay track
  // while the player is still picking a map, so Start begins in music instead
  // of in a download. Turning the music switch back on in the menu warms it
  // too — the effect re-runs when the switch changes.
  const musicEnabled = settings.enableBackgroundMusic !== false;
  useEffect(() => {
    if (!gameEngine && !gameResult && musicEnabled) preloadMusic("gameplay");
  }, [gameEngine, gameResult, musicEnabled]);

  // Connect game engine to React state management
  useGameEngine(gameEngine);

  // Handle game start with chosen settings
  const handleGameStart = useCallback(
    async (gameSettings) => {
      try {
        const remote = (gameSettings as {
          __remote?: { baseUrl: string; roomId: string; token: string; seat?: number };
        }).__remote;
        if (remote) {
          console.log("[App] Joining remote room:", remote.roomId, "at", remote.baseUrl);
          const joined = await createRemoteGame({
            ...remote,
            // The banner tells the player that a multiplayer room is waiting
            // for the network instead of silently dropping their commands.
            onConnectionChange: (connected) => setReconnecting(!connected),
          });
          remoteGameRef.current = joined;
          setGameEngine(joined.engine);
          setShowGameSetup(false);
          actions.startGame();
          return;
        }

        console.log("Starting new game with settings:", gameSettings);
        setShowGameSetup(false);

        // Start a named game-log session for every game. Spectator games
        // (AI-vs-AI maps or no human seat) get a dedicated timestamped
        // session id; others share a per-run id.
        const isAIVsAI = isSpectatorGame(gameSettings);
        const logSessionId = isAIVsAI
          ? `aivsai-${new Date().toISOString().replace(/[:.]/g, "-")}`
          : `game-${Date.now()}`;
        gameLogger.setSession(logSessionId);
        gameLogger.log(
          "app",
          `Game started — mapType=${gameSettings.mapType}, civs=${gameSettings.numberOfCivilizations}, difficulty=${gameSettings.difficulty}`,
          gameSettings,
        );

        // Update devMode setting if provided
        if (typeof gameSettings.devMode === "boolean") {
          actions.updateSettings({ devMode: gameSettings.devMode });
          console.log("[App] Developer mode:", gameSettings.devMode);
        }

        // Every AI-vs-AI scenario is a spectator mode, so Dev Mode is forced
        // on for spectator controls and the Forge overlay. With a civilization
        // selected there, the canvas still shows that side's regular fog.
        if (isAIVsAI) {
          gameSettings.devMode = true;
          actions.updateSettings({ devMode: true });
        }

        const engine = new GameEngine(actions, webRuntime, getBrowserSaveStore());
        await engine.initialize(gameSettings);

        // The Forge of War defaults to the barbarian horde's plan, but most
        // spectator scenarios have no horde. Start on a real AI war plan and
        // enable the overlay so it is useful as soon as the map opens.
        if (isAIVsAI) {
          const firstAi = engine.civilizations.find(
            (civ) => civ.isAlive !== false && civ.isAI && civ.id >= 0,
          );
          const overlays = useGameStore.getState().settings.devOverlays;
          actions.updateSettings({
            devOverlays: {
              forgeOfWar: true,
              aiTargets: overlays?.aiTargets ?? false,
              cityRadii: overlays?.cityRadii ?? false,
              sightRadius: overlays?.sightRadius ?? false,
            },
            devViewPlayerId: firstAi?.id ?? null,
          });
        }

        // Start the per-round progression tracker for this game session.
        gameProgression.startSession(engine, gameSettings);

        // Mark the game as started once engine state is ready in the store
        actions.startGame();
        actions.updateGameState({
          mapGenerated: true,
          currentTurn: engine.currentTurn,
          currentYear: engine.currentYear,
          humanPlayerIds: engine.gameSettings?.humanPlayerIds ?? [0],
        });

        // AI-vs-AI games start zoomed out and centered so the whole map is
        // visible without player input — this is the "auto-delivery" / overview
        // mode the AI needs to play effectively.
        if (isAIVsAI) {
          const mapWidth = engine.map?.width ?? gameSettings.mapWidth ?? 40;
          const mapHeight = engine.map?.height ?? gameSettings.mapHeight ?? 40;
          const zoom = 0.5; // half zoom — overview of the whole map
          // Center the view (not a tile): camera x/y is the viewport's
          // world-space top-left corner, so writing raw map-center pixels here
          // would open the run on the map's bottom-right quadrant.
          const viewport = getGameViewport();
          const centered = centerCameraOnTile({
            col: mapWidth / 2 - 0.5, // geometric center tile of the map
            row: mapHeight / 2 - 0.5,
            zoom,
            viewportWidth: viewport.width,
            viewportHeight: viewport.height,
            mapWidth,
            mapHeight,
          });
          actions.updateCamera({
            x: centered.x,
            y: centered.y,
            zoom,
          });
          // Spectator mode: keep the camera centered on the map instead of
          // following units around.
          actions.updateSettings({ autoCamera: false });
        }

        // `?combatlab` — pre-pose opposing units so the combat e2e spec has a
        // battlefield ready without playing through the setup wizard.
        if (combatLabRef.current) {
          engine.setupCombatScenario();
          actions.updateUnits(engine.getAllUnits());
        }

        setGameEngine(engine);

        // Dev-only test hook: expose the engine so Playwright/console can drive
        // and inspect game state (units, combat, movement). Mirrors __gameStore.
        if (import.meta.env.DEV && typeof window !== "undefined") {
          window.__gameEngine = engine;
          window.__gameProgression = gameProgression;
        }

        // Get player's starting settler position
        const playerSettler = engine.units.find(
          (u) => u.civilizationId === 0 && u.type === "settler",
        );

        console.log("Game started with units:", engine.units);
        console.log("Player settler at:", playerSettler);

        // Update visibility to apply dev mode fog of war settings
        if (typeof gameSettings.devMode === "boolean") {
          console.log("[App] Updating visibility after dev mode change");
          actions.updateVisibility();
        }

        // Focus camera on player's starting unit using the store action so the same
        // centering logic is used everywhere (keeps canvas and minimap in sync).
        if (playerSettler) {
          // This will select/focus the next unit for the active player and update camera
          actions.focusOnNextUnit();
        }
      } catch (error) {
        console.error("Game start error:", error);
        setError(error.message);
      }
    },
    [actions],
  );

  /**
   * Load a campaign from the local library.
   *
   * With a game already running the campaign replaces it in place; without
   * one, a fresh engine is created — the same path the War Council's
   * "Continue" card uses.
   */
  const handleLoadCampaign = useCallback(
    async (id: string) => {
      const store = getBrowserSaveStore();
      await store.hydrate();
      if (!store.get(id)) {
        showToast(t("campaigns.missing"), "error");
        return;
      }
      if (gameEngine) {
        const loaded = await gameEngine.loadGame(id);
        if (!loaded) {
          showToast(
            gameEngine.getLastLoadError?.() ?? t("campaigns.missing"),
            "error",
          );
          return;
        }
        actions.updateMap(gameEngine.map);
        actions.updateUnits(gameEngine.getAllUnits());
        actions.updateCities(gameEngine.getAllCities());
        actions.updateCivilizations(gameEngine.civilizations);
        actions.updateTechnologies(gameEngine.technologies);
        actions.updateVisibility();
        showToast(t("campaigns.loaded"), "success");
        setShowCampaigns(false);
        return;
      }
      const engine = new GameEngine(actions, webRuntime, store);
      const loaded = await engine.loadGame(id);
      if (!loaded) {
        setError("Could not read the saved campaign.");
        return;
      }
      // Do not `startGame()` here: it forces `gamePhase: 'playing'`, which
      // would resurrect a finished campaign. The engine has already synced the
      // map/units/civs/result; only the "session is running" flag and the
      // loaded phase remain.
      actions.updateGameState({
        isGameStarted: true,
        mapGenerated: true,
        currentTurn: engine.currentTurn,
        currentYear: engine.currentYear,
        activePlayer: engine.activePlayer,
        humanPlayerIds: engine.gameSettings?.humanPlayerIds ?? [0],
        gamePhase: engine.isGameOver ? "completed" : "playing",
        gameResult: engine.victoryManager?.getResult?.() ?? null,
      });
      actions.setGamePaused?.(engine.isPaused);
      gameProgression.startSession(engine, engine.gameSettings);
      setGameEngine(engine);
      setShowGameSetup(false);
      actions.focusOnNextUnit();
      setShowCampaigns(false);
    },
    [actions, gameEngine, showToast, t],
  );

  /** Save the running game into the local campaign library under a name. */
  const handleSaveCampaign = useCallback(
    async (name: string) => {
      if (!gameEngine) {
        throw new Error(t("campaigns.noGame"));
      }
      const json = gameEngine.getSaveJSON();
      if (!json) {
        throw new Error(t("campaigns.saveFailed"));
      }
      const id = `campaign-${Date.now().toString(36)}`;
      await getBrowserSaveStore().writeCampaign(id, json, {
        kind: "manual",
        ...(name.trim() ? { name: name.trim() } : {}),
      });
    },
    [gameEngine, t],
  );

  // The council promises a current autosave whenever it is visible. Every
  // route that returns to the menu (quit, result screen, reload) refreshes
  // this, so the Continue card never shows stale metadata.
  //
  // The store also announces that it had to fall back to the smaller
  // storage tier (a full device); the player should know that saves are now
  // limited rather than lose one silently.
  useEffect(() => {
    const onFallback = () => {
      showToast(t("campaigns.storageFallback"), "warning");
    };
    window.addEventListener(SAVE_STORE_FALLBACK_EVENT, onFallback);
    return () => window.removeEventListener(SAVE_STORE_FALLBACK_EVENT, onFallback);
  }, [showToast, t]);

  // Bootstrap portals dialogs to <body>, where their 1050 stack sits *below*
  // the War Council (z-index 2000). While the council is the page, raise the
  // body-level modals above it so Settings and the Field Manual can open over
  // the room. The class is removed with the screen.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const active = !gameEngine && showGameSetup;
    document.body.classList.toggle('civ1-setup-active', active);
    return () => document.body.classList.remove('civ1-setup-active');
  }, [gameEngine, showGameSetup]);

  // Quick-start mode: when the URL contains `?quickstart`, skip the setup
  // modal and launch directly into a game with sensible defaults and
  // developer mode enabled.  Useful for rapid iteration during development.
  const quickstartRef = useRef(false);
  const remoteGameRef = useRef<Awaited<ReturnType<typeof createRemoteGame>> | null>(null);
  // Close the remote event stream when the app unmounts.
  useEffect(() => () => {
    remoteGameRef.current?.close();
    remoteGameRef.current = null;
  }, []);

  // Settings handed over by the URL (`?maptype=…&civs=…&seed=…`), read once.
  const urlSettingsRef = useRef<Record<string, unknown> | null>(null);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);

    // `?lobby[=http://server:port]` shows the multiplayer lobby instead of the
    // single-player setup screen. Value-less `?lobby` uses the default URL.
    // The lobby is rendered from `lobbyServer` alone — as a landing over the
    // wizard, not as a step of it (the wizard's own "Play online" choice
    // renders the same room table inside step two).
    if (params.has('lobby')) {
      setLobbyServer(params.get('lobby') || defaultGameServer());
      window.history.replaceState(null, "", window.location.pathname);
      return;
    }

    // `?maptype=…` (with optional `civs`, `difficulty`, `dev`, `seed`, `gold`)
    // launches that scenario straight into the game with no setup wizard. The
    // point is that an AI-vs-AI spectator game is then genuinely unattended:
    // open the URL and the map plays itself, with nothing to click and no
    // modal that can appear over the board. An AI-vs-AI mapType implies Dev
    // Mode, which `handleGameStart` forces anyway.
    // `?server=…&room=…&token=…` joins an authoritative server room instead of
    // starting a local simulation. The mirror engine is created in
    // handleGameStart from this payload.
    if (params.has("server") && params.has("room")) {
      urlSettingsRef.current = {
        __remote: {
          baseUrl: params.get("server")!,
          roomId: params.get("room")!,
          token: params.get("token") ?? "",
          ...(params.has("seat") ? { seat: Number(params.get("seat")) } : {}),
        },
      };
      window.history.replaceState(null, "", window.location.pathname);
      return;
    }

    const mapTypeParam = params.get("maptype");
    if (mapTypeParam) {
      const num = (key: string, fallback: number) => {
        const raw = params.get(key);
        const parsed = raw === null ? NaN : Number(raw);
        return Number.isFinite(parsed) ? parsed : fallback;
      };
      urlSettingsRef.current = {
        mapType: mapTypeParam.toUpperCase(),
        numberOfCivilizations: Math.max(2, Math.min(7, num("civs", 4))),
        difficulty: (params.get("difficulty") ?? "PRINCE").toUpperCase(),
        devMode: params.get("dev") !== "0" && params.get("dev") !== "false",
        startingGold: num("gold", 50),
        ...(params.has("seed")
          ? { mapSeed: num("seed", 0), rngSeed: num("seed", 0) }
          : {}),
      };
      window.history.replaceState(null, "", window.location.pathname);
    }

    if (params.has("quickstart")) {
      quickstartRef.current = true;
      // Clean up the URL so a page refresh doesn't loop.
      window.history.replaceState(null, "", window.location.pathname);
    }
    // `?combatlab` launches a small game with opposing units already posed for
    // combat (see `GameEngine.setupCombatScenario`). Used by e2e/combat.spec.ts
    // so the Playwright spec skips the setup wizard entirely.
    if (params.has("combatlab")) {
      combatLabRef.current = true;
      window.history.replaceState(null, "", window.location.pathname);
    }
    // `?noanim` disables all movement/combat/camera animations (instant). Used by
    // the e2e suite and tests to keep runs deterministic.
    if (params.has("noanim")) {
      actions.updateSettings({
        enableAnimations: false,
        animationSpeed: 0,
        enemyAnimationSpeed: 0,
        cameraGlideSpeed: 0,
      });
    }
  }, [actions]);

  useEffect(() => {
    const fromUrl = urlSettingsRef.current;
    if (
      (!quickstartRef.current && !combatLabRef.current && !fromUrl)
      || gameEngine
      || !showGameSetup
    ) return;
    // Quickstart, combat lab and URL scenarios skip the wizard, so they take
    // the same browser-based default it would have opened on.
    const defaultCivIndex = defaultNationIndexForBrowser();
    if (fromUrl) {
      console.log("[App] URL scenario — launching game:", fromUrl);
      handleGameStart({
        playerCivilization: defaultCivIndex >= 0 ? defaultCivIndex : 0,
        landMass: 1,
        temperature: 1,
        climate: 1,
        age: 1,
        ...fromUrl,
      } as never);
      return;
    }
    const quickSettings = {
      playerCivilization: defaultCivIndex >= 0 ? defaultCivIndex : 0,
      difficulty: "PRINCE",
      numberOfCivilizations: 2,
      // The combat lab uses the smallest map so the prepared battlefield is
      // found and rendered quickly; quickstart keeps the normal skirmish map.
      mapType: combatLabRef.current ? "CLOSEUP_1V1" : "NORMAL_SKIRMISH",
      devMode: true,
      landMass: 1,
      temperature: 1,
      climate: 1,
      age: 1,
    };
    console.log(
      combatLabRef.current
        ? "[App] Combat-lab mode — launching game with defaults:"
        : "[App] Quick-start mode — launching game with defaults:",
      quickSettings,
    );
    handleGameStart(quickSettings);
  }, [gameEngine, showGameSetup, handleGameStart]);

  // Ask the player to pick a technology when the opening rounds are over and
  // still no research is selected. (Civilizations start with a few free techs,
  // so the old "no techs at all" condition never matched; and research only
  // starts after the first RESEARCH_UNLOCK_ROUND rounds.) Fires once per
  // game/engine instance. The decision itself lives in `shouldPromptForResearch`
  // so it can be unit-tested without a DOM.
  const researchPromptedRef = useRef<GameEngine | null>(null);
  useEffect(() => {
    if (!gameEngine) return;
    const civ = gameEngine.civilizations?.find((c) => c.isHuman);
    const shouldPrompt = shouldPromptForResearch({
      isGameStarted: gameState.isGameStarted,
      alreadyPrompted: researchPromptedRef.current === gameEngine,
      researchUnlocked:
        typeof gameEngine.isResearchUnlocked === "function" &&
        gameEngine.isResearchUnlocked(),
      hasHumanCiv: !!civ,
      hasCurrentResearch: !!civ?.currentResearch,
      hasResearchableTech:
        !!civ &&
        typeof gameEngine.hasResearchableTech === "function" &&
        gameEngine.hasResearchableTech(civ.id),
    });
    if (!shouldPrompt) return;

    researchPromptedRef.current = gameEngine;
    actions.addNotification({
      type: "info",
      message: "Choose a technology to research.",
    });
    // Short delay so the game board renders first. Opens the informational
    // "No Research Selected" modal — NOT the tech tree directly; the player
    // chooses there whether to pick a tech or continue without one.
    setTimeout(() => actions.showDialog("research-required"), 500);
  }, [gameEngine, gameState.isGameStarted, gameState.currentTurn, actions]);

  // Offer "Auto. turn ending" once, after AUTO_END_TURN_OFFER_TURN moves: by
  // then the player knows what ending a turn by hand costs. The offer informs
  // about the feature and carries the on/off checkbox itself, so it is
  // remembered per browser and never shown twice. The decision lives in
  // `shouldOfferAutoEndTurn` for unit testing.
  const autoEndOfferShownRef = useRef(false);
  useEffect(() => {
    let answeredInBrowser = false;
    try {
      answeredInBrowser = localStorage.getItem(AUTO_END_TURN_OFFER_FLAG) === '1';
    } catch {
      // Private mode / storage disabled: treat as "not answered" so the offer
      // can still be made once per session.
    }
    if (
      isSpectatorGame(gameEngine?.gameSettings) ||
      !shouldOfferAutoEndTurn({
        isGameStarted: gameState.isGameStarted,
        currentTurn: gameState.currentTurn,
        alreadyOffered: autoEndOfferShownRef.current,
        answeredInBrowser,
        autoEndTurnEnabled: useGameStore.getState().settings.autoEndTurn,
      })
    ) {
      return;
    }
    autoEndOfferShownRef.current = true;
    actions.showDialog('auto-end-offer');
  }, [gameState.isGameStarted, gameState.currentTurn, gameEngine, actions]);

  // End the human turn and, when it was auto-triggered, surface a recap of
  // what the engine auto-resolved (e.g. "2 units skipped"). Shared by the
  // confirmation-modal path and the immediate "skip confirmation" path so the
  // recap is always shown.
  const endTurnAndRecap = useCallback(
    (automatic: boolean) => {
      if (!gameEngine) {
        console.warn("[App] Cannot process turn - gameEngine is null");
        return;
      }
      // Read the auto-end summary *before* ending the turn — the turn-processing
      // pipeline may trigger further checks that overwrite it.
      if (automatic && typeof gameEngine.lastAutoEndSummary === "string") {
        const summary = gameEngine.lastAutoEndSummary;
        if (summary) {
          actions.addNotification({
            type: "info",
            message: `Auto-end: ${summary}`,
          });
        }
      }
      console.log("[App] Processing turn via gameEngine.processTurn()");
      gameEngine.processTurn();
      // Autosave — separate slot so the manual save is never clobbered mid-game.
      if (gameEngine && typeof gameEngine.saveGame === 'function') {
        gameEngine.saveGame('civ1_autosave');
      }
    },
    [actions, gameEngine],
  );

  // Handle end turn confirmation
  const handleEndTurnConfirm = useCallback(() => {
    console.log("[App] End turn confirmed");
    const wasAutomatic = isEndTurnAutomatic;
    setShowEndTurnConfirm(false);
    setIsEndTurnAutomatic(false);

    // Always process the turn when confirmed
    endTurnAndRecap(wasAutomatic);
  }, [endTurnAndRecap, isEndTurnAutomatic]);

  // Shared end-turn decision. `automatic` is true when the engine routed an
  // end-turn request to the App (via `showEndTurnConfirmation`) vs. the player
  // pressing End Turn directly.
  //
  // `autoEndTurn` is the ONLY thing that causes a turn to end on its own — it
  // gates whether an engine-triggered request auto-ends the turn. When it is
  // OFF, an engine-triggered event is just an "all your units have moved"
  // prompt: it never auto-ends the turn, even if the confirmation is set to
  // skip (the player ends manually instead).
  //
  // `skipEndTurnConfirmation` only controls whether the confirmation modal is
  // shown when a turn IS ending — it never triggers ending on its own.
  const processEndTurn = useCallback(
    (automatic: boolean) => {
      setIsEndTurnAutomatic(automatic);
      const currentSettings = useGameStore.getState().settings;
      const skip = currentSettings.skipEndTurnConfirmation;

      if (!skip) {
        // Show the confirmation modal (manual end turn or auto-triggered prompt).
        setShowEndTurnConfirm(true);
      } else if (currentSettings.autoEndTurn || !automatic) {
        // End immediately: a manual End-Turn press, or a genuine auto-end
        // (autoEndTurn enabled + engine detected all units are done).
        // Auto. turn ending waits 3 seconds before advancing, so the player
        // can see the board before the next civ takes over.
        const delay = (automatic && currentSettings.autoEndTurn) ? 3000 : 0;
        console.log(
          "[App] Skipping end turn confirmation modal due to user preference",
        );
        if (delay > 0) {
          setTimeout(() => endTurnAndRecap(automatic), delay);
        } else {
          endTurnAndRecap(automatic);
        }
      }
      // else: engine-triggered prompt with autoEndTurn OFF + skip ON → do nothing.
      // The player ends the turn manually, so auto-end never fires unintentionally.
    },
    [endTurnAndRecap],
  );

  // Initialize game engine
  useEffect(() => {
    // Game initialization now happens in handleGameStart after setup modal
    // No auto-initialization

    // Listen for end turn confirmation requests (automatic from engine)
    const handleShowEndTurnConfirmation = () => {
      const s = useGameStore.getState().settings;
      console.log(
        `[AUTO-END] App received showEndTurnConfirmation event (autoEndTurn: ${s.autoEndTurn}, skipConfirm: ${s.skipEndTurnConfirmation}) — routing to processEndTurn`,
      );
      processEndTurn(true);
    };

    if (typeof window !== "undefined") {
      window.addEventListener(
        "showEndTurnConfirmation",
        handleShowEndTurnConfirmation,
      );
    }

    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener(
          "showEndTurnConfirmation",
          handleShowEndTurnConfirmation,
        );
      }
    };
  }, [handleEndTurnConfirm, processEndTurn]);

  // Handle menu actions
  const handleMenuClick = (
    menu: GameMenuName,
    event: React.MouseEvent<HTMLButtonElement, MouseEvent>,
  ) => {
    console.log(`[CLICK] Menu click: ${menu}`);
    if (activeMenu === menu) {
      setActiveMenu(null);
    } else {
      const rect = event.currentTarget.getBoundingClientRect();
      setMenuPosition({
        top: rect.bottom,
        left: rect.left,
      });
      setActiveMenu(menu);
    }
  };

  const handleDownloadMap = () => {
    try {
      const map = useGameStore.getState().map;
      const gameStats = useGameStore.getState().gameStats;
      if (!map) {
        console.warn("No map data available to download");
        return;
      }

      const enriched = enrichMapForExport(map);
      const exportObj = {
        meta: {
          width: map.width,
          height: map.height,
          turn: gameStats?.turn ?? gameState.currentTurn,
        },
        map: enriched,
      };

      const text = JSON.stringify(exportObj, null, 2);
      const filename = `civ1-map-turn-${gameStats?.turn ?? gameState.currentTurn}.json`;
      DomUtils.downloadTextFile(text, filename);
    } catch (e) {
      console.error("handleDownloadMap error", e);
    }
  };

  // Download the game progression list (per-round snapshots + full game log)
  // for post-game analysis and AI improvement.
  const handleDownloadProgression = async () => {
    setActiveMenu(null);
    if (!gameEngine) {
      showToast("No active game to export", "warning");
      return;
    }
    try {
      await gameProgression.download(gameEngine);
      showToast("Game progression list downloaded", "success");
    } catch (e) {
      console.error("handleDownloadProgression error", e);
      showToast("Failed to download progression list", "error");
    }
  };

  // Download a strongly reduced CSV scoreboard (per-round key metrics only) —
  // a tiny file for cheap AI analysis when the full list would be too large.
  const handleDownloadProgressionCompact = async () => {
    setActiveMenu(null);
    if (!gameEngine) {
      showToast("No active game to export", "warning");
      return;
    }
    try {
      await gameProgression.downloadCompact(gameEngine);
      showToast("Compact progression downloaded", "success");
    } catch (e) {
      console.error("handleDownloadProgressionCompact error", e);
      showToast("Failed to download compact progression", "error");
    }
  };

  // Save game to a downloadable JSON file
  const handleSaveGame = () => {
    if (!gameEngine) {
      setActiveMenu(null);
      return;
    }
    setActiveMenu(null);
    void (async () => {
      const json = gameEngine.getSaveJSON();
      if (!json) {
        showToast(
          gameEngine.getLastSaveError?.() ?? "Failed to generate save data",
          "error",
        );
        return;
      }
      // Trigger the file download first: even if the local library is full,
      // the player still gets the file they asked for.
      const filename = saveFileName(gameState.currentTurn);
      downloadSaveFile(json, filename);
      try {
        // Keep a copy in the local campaign library so the game can be
        // continued later — with or without a network. This await is what
        // makes a failed IndexedDB/localStorage write observable.
        await getBrowserSaveStore().writeCampaign(MANUAL_SAVE_SLOT, json, {
          kind: "manual",
        });
        showToast(`Game saved to ${filename}`, "success");
      } catch (e) {
        console.error("[App] Save failed:", e);
        showToast(
          `Saved ${filename}, but the local copy failed: ${(e as Error).message}`,
          "error",
        );
      }
    })();
  };

  // Load game from a user-selected JSON file
  const handleLoadGame = () => {
    if (!gameEngine || typeof gameEngine.loadGame !== "function") {
      showToast("Load not available", "warning");
      setActiveMenu(null);
      return;
    }
    void (async () => {
      const file = await pickSaveFile();
      if (!file) {
        setActiveMenu(null);
        return;
      }
      try {
        const result = await readSaveFile(file);
        if (isSaveFileError(result)) {
          showToast(describeSaveFileError(result.reason), "error");
          setActiveMenu(null);
          return;
        }
        // Load the imported blob directly, BEFORE storing it. A file the
        // engine rejects (duplicate ids, impossible map) never becomes a
        // campaign in the library.
        const success = await gameEngine.loadGameJSON(result.json);
        if (!success) {
          showToast(
            gameEngine.getLastLoadError?.() ?? "Failed to load game state.",
            "error",
          );
          setActiveMenu(null);
          return;
        }
        // The imported file joins the campaign library, so it is resumable
        // from the War Council as well as from the running game.
        let stored = true;
        try {
          await getBrowserSaveStore().writeCampaign(MANUAL_SAVE_SLOT, result.json, {
            kind: "manual",
          });
        } catch (e) {
          stored = false;
          console.warn("[App] Imported save was loaded but not stored:", e);
        }
        // Force a full store sync (the engine also syncs, but these actions
        // keep the canvas and dependent selectors consistent).
        actions.updateMap(gameEngine.map);
        actions.updateUnits(gameEngine.getAllUnits());
        actions.updateCities(gameEngine.getAllCities());
        actions.updateCivilizations(gameEngine.civilizations);
        actions.updateTechnologies(gameEngine.technologies);
        actions.updateVisibility();
        showToast(
          stored
            ? `Game loaded from ${file.name}`
            : `Game loaded, but it could not be added to the library.`,
          stored ? "success" : "warning",
        );
      } catch (e) {
        console.error("[App] Load failed:", e);
        showToast("Failed to read save file: " + (e as Error).message, "error");
      }
      setActiveMenu(null);
    })();
  };

  const handleResultClose = useCallback(() => {
    actions.clearGameResult();
  }, [actions]);

  const handleResultRestart = useCallback(async () => {
    if (!gameEngine) {
      return;
    }
    try {
      await gameEngine.restartCurrentGame();
      // A restarted game is a fresh game: ask for a research again.
      researchPromptedRef.current = null;
      // Restart the progression tracker for the fresh game.
      gameProgression.startSession(gameEngine, gameEngine.gameSettings);
      actions.clearGameResult();
      setActiveMenu(null);
      setShowHexDetail(false);
      setShowSettings(false);
      setShowEndTurnConfirm(false);
    } catch (err) {
      console.error("[App] Failed to restart game", err);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [actions, gameEngine]);

  // AI vs AI demo loop: when the automatic game concludes, let the result
  // overlay show briefly, then auto-restart into a fresh AI-vs-AI session.
  const lastAutoRestart = useRef(0);
  useEffect(() => {
    if (!gameResult) {
      return;
    }
    if (!isAutoScenario(gameEngine?.gameSettings?.mapType)) {
      return;
    }
    // Debounce: only restart once per concluded game (result timestamp changes).
    const stamp = gameResult.timestamp ?? 0;
    if (stamp === lastAutoRestart.current) {
      return;
    }
    lastAutoRestart.current = stamp;

    console.log("[App] AI-vs-AI game concluded; auto-restarting in ~8s");
    const timer = setTimeout(() => {
      handleResultRestart();
    }, 8_000);

    return () => clearTimeout(timer);
  }, [gameResult, gameEngine, handleResultRestart]);

  const handleResultQuit = useCallback(() => {
    if (gameEngine) {
      gameEngine.shutdownToMenu();
    }
    actions.clearGameResult();
    actions.resetGameState();
    setActiveMenu(null);
    setShowHexDetail(false);
    setShowSettings(false);
    setShowEndTurnConfirm(false);
    setIsEndTurnAutomatic(false);
    setGameEngine(null);
    setShowGameSetup(true);
  }, [actions, gameEngine]);

  // Handle hex examination (called from canvas)
  const handleExamineHex = (
    hex: { col: number; row: number },
    terrain: TerrainTileRenderInfo | null,
  ) => {
    setDetailHex(hex);
    setTerrainData(terrain);
    setShowHexDetail(true);
  };

  // Handle new game (opens accessible confirmation dialog)
  const handleNewGame = () => {
    console.log(`[CLICK] New game button clicked`);
    setActiveMenu(null);
    setConfirmNewGame(true);
  };

  const handleNewGameConfirmed = () => {
    console.log(`[CLICK] New game confirmed - reloading page`);
    setConfirmNewGame(false);
    window.location.reload();
  };

  // Handle quit to main menu (opens accessible confirmation dialog)
  const handleQuit = () => {
    setActiveMenu(null);
    setConfirmQuit(true);
  };

  const handleQuitConfirmed = () => {
    console.log("[App] Quit confirmed - returning to main menu");
    setConfirmQuit(false);
    if (gameEngine) {
      gameEngine.shutdownToMenu();
    }
    actions.resetGameState();
    setShowHexDetail(false);
    setShowSettings(false);
    setShowEndTurnConfirm(false);
    setIsEndTurnAutomatic(false);
    setGameEngine(null);
    setShowGameSetup(true);
  };

  // Pause / resume the game. While paused, turn processing / AI actions are
  // halted and end-turn is blocked, so nothing continues behind the overlay.
  //
  // `isGamePaused` is the real pause state; the pause SCREEN is a separate,
  // optional presentation of it. A player pausing their own game wants the
  // overlay, but an observer pausing a self-running AI duel wants to keep
  // looking at the board they paused to study, so that pause raises no dialog
  // and the floating speed bar stays on screen to resume from.
  const isPaused = uiState.isGamePaused;
  const pauseScreenVisible = uiState.activeDialog === "pause";

  const setGamePaused = useCallback(
    (paused: boolean, options?: { showPauseScreen?: boolean }) => {
      const withScreen = options?.showPauseScreen ?? true;
      console.log(`[App] ${paused ? "Pausing" : "Resuming"} game${withScreen ? "" : " (no overlay)"}`);
      if (paused) setActiveMenu(null);
      actions.setGamePaused(paused);
      if (withScreen) {
        if (paused) {
          actions.showDialog("pause");
        } else {
          actions.hideDialog();
        }
      }
      // Halt / restart the engine. Resuming also replays whatever the pause
      // interrupted, so the game picks up exactly where it stopped.
      if (gameEngine && typeof gameEngine.setPaused === "function") {
        gameEngine.setPaused(paused);
      }
    },
    [gameEngine, actions],
  );

  const handlePause = useCallback(() => {
    setGamePaused(true);
  }, [setGamePaused]);

  const handleResume = useCallback(() => {
    if (isPaused) setGamePaused(false);
  }, [isPaused, setGamePaused]);

  /** The spectator Play/Pause button: pauses a running game, resumes a paused one. */
  const handleTogglePause = useCallback(() => {
    setGamePaused(!isPaused, { showPauseScreen: false });
  }, [isPaused, setGamePaused]);

  // Handle end turn request - show modal (manual button click)
  const handleEndTurnRequest = useCallback(() => {
    // Ignore end-turn while the game is paused.
    if (useGameStore.getState().uiState.isGamePaused) {
      console.log("[App] End turn ignored — game is paused");
      return;
    }
    console.log(
      "[App] End turn requested manually - showing confirmation modal",
    );
    processEndTurn(false);
  }, [processEndTurn]);

  // Handle end turn cancellation
  const handleEndTurnCancel = () => {
    console.log("[App] End turn cancelled");
    setShowEndTurnConfirm(false);
    setIsEndTurnAutomatic(false);
    // Re-enable the turn button since the turn wasn't ended
    actions.setTurnButtonDisabled(false);
  };

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (event) => {
      // Don't handle shortcuts if user is typing in an input field
      if (
        event.target.tagName === "INPUT" ||
        event.target.tagName === "TEXTAREA" ||
        event.target.contentEditable === "true"
      ) {
        return;
      }

      const { key, shiftKey, ctrlKey, altKey } = event;

      // Prevent default browser behavior for navigation and specific shortcuts only
      // Unit action keys (i, m, b, f, s, g) are now handled in GameCanvas
      const shouldPreventDefault =
        [
          "ArrowUp",
          "ArrowDown",
          "ArrowLeft",
          "ArrowRight",
          "Enter",
          " ",
          "t",
          "Escape",
          "F1",
          "F2",
          "F3",
          "F4",
          "F11",
        ].includes(key) ||
        (ctrlKey &&
          [
            "1",
            "2",
            "3",
            "4",
            "5",
            "6",
            "7",
            "8",
            "9",
            "p",
            "s",
            "l",
            "z",
          ].includes(key)) ||
        key === "+" ||
        key === "-";

      if (shouldPreventDefault) {
        event.preventDefault();
      }

      // Move the selected unit one tile in the given direction (Arrow keys).
      // The move goes through the command layer: the session supplies the
      // acting seat, the engine validates the move and emits its events. A
      // rejected move is simply a no-op from the player's point of view.
      const moveSelectedUnit = (dCol: number, dRow: number) => {
        const selId = gameState.selectedUnit;
        if (!gameEngine || !selId) return;
        const unit = gameEngine.units.find((u) => u.id === selId);
        if (!unit) return;
        void sendCommand({
          type: 'MOVE_UNIT',
          unitId: selId,
          col: unit.col + dCol,
          row: unit.row + dRow,
        });
      };

      // Navigation shortcuts
      if (!ctrlKey && !altKey) {
        switch (key) {
          case "ArrowUp":
            if (shiftKey) {
              // Shift + Arrow: Scroll map
              setCamera({ y: camera.y - 50 });
            } else {
              // Arrow Keys: Move unit
              moveSelectedUnit(0, -1);
            }
            break;
          case "ArrowDown":
            if (shiftKey) {
              setCamera({ y: camera.y + 50 });
            } else {
              moveSelectedUnit(0, 1);
            }
            break;
          case "ArrowLeft":
            if (shiftKey) {
              setCamera({ x: camera.x - 50 });
            } else {
              moveSelectedUnit(-1, 0);
            }
            break;
          case "ArrowRight":
            if (shiftKey) {
              setCamera({ x: camera.x + 50 });
            } else {
              moveSelectedUnit(1, 0);
            }
            break;
          case "+":
          case "=":
            // Zoom in
            setCamera({ zoom: clampZoom(camera.zoom * 1.2, settings.devMode) });
            break;
          case "-":
            // Zoom out
            setCamera({ zoom: clampZoom(camera.zoom / 1.2, settings.devMode) });
            break;
        }
      }

      // Action shortcuts
      if (!ctrlKey && !altKey && !shiftKey) {
        switch (key) {
          case "Enter":
            // End turn
            handleEndTurnRequest();
            break;
          case " ":
            // Cycle through units in a tile
            if (gameEngine && gameState.selectedUnit) {
              gameEngine.cycleUnitsInTile(gameState.selectedUnit);
            }
            break;

          // NOTE: Unit action keys (s, f, g, b, i, m) are now handled in GameCanvas.tsx
          // Keeping only the global UI shortcuts here

          /*
          case 's':
          case 'S':
            // Skip current unit's turn - NOW IN GAMECANVAS
            if (gameEngine && gameEngine.skipUnitTurn) {
              gameEngine.skipUnitTurn();
            }
            break;
          case 'f':
          case 'F':
            // Fortify selected unit - NOW IN GAMECANVAS
            if (gameEngine && gameEngine.fortifyUnit) {
              gameEngine.fortifyUnit();
            }
            break;
          */
          case "r":
          case "R":
            // Rush production in a city
            {
              const selCity = gameState.selectedCity;
              if (selCity && gameEngine) {
                gameEngine.rushCityProduction(selCity);
              }
            }
            break;
          case "c":
          case "C":
            // Center map on selected unit
            {
              const selUnitId = gameState.selectedUnit;
              if (selUnitId && gameEngine) {
                const selUnit = gameEngine.units.find(
                  (u) => u.id === selUnitId,
                );
                if (selUnit) {
                  const viewport = getGameViewport();
                  const { x, y } = centerCameraOnTile({
                    col: selUnit.col,
                    row: selUnit.row,
                    zoom: camera.zoom || 1,
                    viewportWidth: viewport.width,
                    viewportHeight: viewport.height,
                    mapWidth: gameEngine.map?.width ?? 80,
                    mapHeight: gameEngine.map?.height ?? 50,
                  });
                  setCamera({ x, y });
                }
              }
            }
            break;
          case "d":
          case "D":
            // Open Diplomatic Relations (full negotiation screen)
            actions.openDiplomacy(null);
            break;
          // 'a' key not bound
          case "w":
          case "W":
            // Wait (unit stays in place)
            if (gameEngine && gameEngine.waitUnit) {
              gameEngine.waitUnit();
            }
            break;
          /*
          case 'g':
          case 'G':
            // Move unit to specific location (enter goto mode) - NOW IN GAMECANVAS
            if (gameEngine && gameEngine.enterGotoMode) {
              gameEngine.enterGotoMode();
            }
            break;
          case 'b':
          case 'B':
            // Build road - NOW IN GAMECANVAS (handled via buildImprovement)
            if (gameEngine && gameEngine.buildRoad) {
              gameEngine.buildRoad();
            }
            break;
          case 'i':
          case 'I':
            // Irrigate - NOW IN GAMECANVAS (handled via buildImprovement)
            if (gameEngine && gameEngine.irrigage) {
              gameEngine.irrigage();
            }
            break;
          case 'm':
          case 'M':
            // Mine - NOW IN GAMECANVAS (handled via buildImprovement)
            if (gameEngine && gameEngine.mine) {
              gameEngine.mine();
            }
            break;
          */
          case "p":
          case "P":
            // Clean pollution with selected unit
            {
              const pUnitId = gameState.selectedUnit;
              if (pUnitId && gameEngine) {
                gameEngine.cleanPollution(pUnitId);
              }
            }
            break;
          case "t":
          case "T":
            // Open tax/science/luxury rate sliders
            actions.showDialog("rates");
            break;
          case "g":
          case "G":
            // Open government / revolution dialog
            actions.showDialog("government");
            break;
          case "Escape": {
            // Cancel action or close menus
            setActiveMenu(null);
            setShowHexDetail(false);
            setShowSettings(false);
            // If a modal/dialog is open, ESC is closing that dialog (its
            // onHide → hideDialog fires too) — so DON'T also clear the unit or
            // city selection underneath. Otherwise closing e.g. the city modal
            // would deselect the city.
            const store = useGameStore.getState();
            if (store.uiState.activeDialog != null) {
              break;
            }
            // A pending map action owns this ESC press: a citizen being carried
            // is put back and a group selection is dropped by GameCanvas's own
            // handlers. Deselecting on top of that would do two things at once.
            if (store.uiState.citizenReassign) break;
            if ((store.gameState.selectedUnitIds?.length ?? 0) > 0) break;
            // Nothing pending: ESC clears the map selection — the unit AND the
            // city. The city needs selectCity(null) too, because selectUnit
            // alone keeps the persistent "focused city" marker, which would
            // leave the city net and its worked tiles drawn on the map.
            if (actions && typeof actions.selectUnit === "function") {
              actions.selectUnit(null, "user");
            }
            if (actions && typeof actions.selectCity === "function") {
              actions.selectCity(null, "user");
            }
            if (actions && typeof actions.setSelectedUnitIds === "function") {
              actions.setSelectedUnitIds([]);
            }
            // Add more modal closures as needed
            break;
          }
          case "F1":
            // Open help
            actions.showDialog("help");
            break;
          case "F2":
            // Open tech tree
            actions.showDialog("tech");
            break;
          case "F3":
            // Open settings
            setShowSettings(true);
            break;
          case "F4":
            // Open Diplomatic Relations (full negotiation screen)
            actions.openDiplomacy(null);
            break;
          case "F11":
            // Toggle fullscreen
            if (document.fullscreenElement) {
              document.exitFullscreen();
            } else {
              document.documentElement.requestFullscreen();
            }
            break;
          // 'h' key not bound
        }
      }

      // Ctrl shortcuts
      if (ctrlKey && !altKey && !shiftKey) {
        switch (key) {
          case "1":
          case "2":
          case "3":
          case "4":
          case "5":
          case "6":
          case "7":
          case "8":
          case "9":
            // Select specific city
            {
              const cityIndex = parseInt(key) - 1;
              if (gameEngine && gameEngine.selectCityByIndex) {
                gameEngine.selectCityByIndex(cityIndex);
              }
            }
            break;
          case "s":
            // Save game into the local campaign library (IndexedDB).
            // `set()` cannot report a failed write, so a deliberate save uses
            // `writeCampaign()` and only then tells the player it succeeded.
            if (gameEngine && gameEngine.getSaveJSON) {
              void (async () => {
                const json = gameEngine.getSaveJSON();
                if (!json) {
                  showToast(
                    gameEngine.getLastSaveError?.() ?? "Save failed.",
                    "error",
                  );
                  return;
                }
                try {
                  await getBrowserSaveStore().writeCampaign(MANUAL_SAVE_SLOT, json, {
                    kind: "manual",
                  });
                  showToast("Game saved locally.", "success");
                } catch (e) {
                  console.error("[App] Save failed:", e);
                  showToast(
                    "Save failed: " + (e as Error).message,
                    "error",
                  );
                }
              })();
            }
            break;
          case "l":
            // Load game from the local campaign library. The in-memory facade
            // is empty until `hydrate()` has read IndexedDB, so a page reload
            // used to make Ctrl+L claim there was no save.
            if (gameEngine && gameEngine.loadGame) {
              void (async () => {
                await getBrowserSaveStore().hydrate();
                const loaded = await gameEngine.loadGame(MANUAL_SAVE_SLOT);
                if (!loaded) {
                  showToast(
                    gameEngine.getLastLoadError?.() ?? "No local save to load.",
                    "warning",
                  );
                  return;
                }
                actions.updateMap(gameEngine.map);
                actions.updateUnits(gameEngine.getAllUnits());
                actions.updateCities(gameEngine.getAllCities());
                actions.updateCivilizations(gameEngine.civilizations);
                actions.updateTechnologies(gameEngine.technologies);
                actions.updateVisibility();
                showToast("Game loaded from the local save.", "success");
              })();
            }
            break;
          case "p":
            // Pause / resume the game (Ctrl+P). Once the game is won, the
            // engine is frozen and the Resume button is removed — Ctrl+P
            // must not be able to unpause and resume AI processing.
            if (gameResult) {
              break; // game over — ignore
            }
            // Matches the on-screen button: a self-playing scenario pauses
            // without raising the overlay, so the board stays visible.
            handleTogglePause();
            break;
        }
      }
    };

    if (typeof window !== "undefined") {
      window.addEventListener("keydown", handleKeyDown);
    }

    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", handleKeyDown);
      }
    };
  }, [
    gameEngine,
    camera,
    setCamera,
    showToast,
    handleEndTurnRequest,
    activeMenu,
    showHexDetail,
    showSettings,
    isPaused,
    handlePause,
    handleResume,
    handleTogglePause,
    actions,
    gameResult,
    gameState.selectedCity,
    gameState.selectedUnit,
    settings.devMode,
  ]);

  if (error) {
    return (
      <div
        id="gameContainer"
        className="vh-100 d-flex align-items-center justify-content-center text-white"
      >
        <div className="text-center">
          <h1>🚨 Game Error</h1>
          <p>{error}</p>
        </div>
      </div>
    );
  }

  // The pre-game room. The two-step wizard IS the first screen — there is no
  // hub in front of it any more — and step two is where the table is chosen:
  // on this device, or online with the room rendered inside that same step.
  // The wizard stays mounted behind a ?lobby= landing so stepping back keeps
  // the nation and settings the player already picked. Remote joins and URL
  // scenarios skip this block entirely and open straight on the board.
  if (!gameEngine && showGameSetup) {
    // A ?lobby=<server> join is a landing, not a step of the wizard.
    const showLobby = lobbyServer !== null;
    return (
      <div id="gameContainer" className="game-setup-screen text-white">
        <div style={showLobby ? { display: 'none' } : undefined}>
          <GameSetupModal
            show={showGameSetup}
            onStart={handleGameStart}
            online={online}
            onSettings={() => setShowSettings(true)}
            onHelp={() => actions.showDialog('help')}
          />
        </div>

        {showLobby && (
          <LobbyPanel
            defaultServer={lobbyServer ?? undefined}
            onBack={() => setLobbyServer(null)}
          />
        )}

        {/* Offline / update notices. Saving stays in the in-game GAME menu. */}
        <OfflineBanner offline={!online} reconnecting={reconnecting} />
        <UpdateBanner available={updateAvailable} onApply={applyUpdate} onDismiss={dismissUpdate} />

        {/* The same dialogs the in-game menus open, opened here by the
            wizard's nameplate buttons (Settings, Field Manual). */}
        <SettingsModal show={showSettings} onHide={() => setShowSettings(false)} />
        <GameModals gameEngine={null} />
      </div>
    );
  }

  // Show loading only during actual initialization
  const isInitializing = !gameEngine && !showGameSetup;

  if (isInitializing) {
    return (
      <div
        id="gameContainer"
        className="vh-100 d-flex align-items-center justify-content-center text-white"
      >
        <div className="text-center">
          <div className="spinner-border mb-3"></div>
          <h2>🏛️ Loading Civilization...</h2>
        </div>
      </div>
    );
  }

  return (
    <div
      className="app-shell text-white"
      style={{
        fontSize: `${settings.uiScale}rem`,
      }}
    >
      {/* Top navigation bar (mobile-first) */}
      <TopBar
        topBarRef={topBarRef}
        activeMenu={activeMenu}
        onMenuClick={handleMenuClick}
        currentTurn={gameState.currentTurn}
        currentYear={GameUtils.formatYear(gameState.currentYear ?? -4000)}
        onEndTurn={handleEndTurnRequest}
        endTurnDisabled={uiState.turnButtonDisabled}
        gameEngine={gameEngine}
      />

      {/* Offline / update notices — status lines, never a modal. */}
      <OfflineBanner offline={!online} reconnecting={reconnecting} />
      <UpdateBanner available={updateAvailable} onApply={applyUpdate} onDismiss={dismissUpdate} />

      {/* Main Game Area */}
      <div className="app-main">
        {/* Info panel: static sidebar on desktop, slide-in drawer on mobile */}
        <div
          className={`side-panel-shell mobile-drawer ${!uiState.sidebarCollapsed ? "is-open" : ""}`}
        >
          <SidePanel gameEngine={gameEngine} />
        </div>
        {!uiState.sidebarCollapsed && (
          <div
            className="mobile-drawer-backdrop"
            onClick={() => actions.toggleUI("sidebarCollapsed")}
            aria-hidden="true"
          />
        )}

        {/* Main Map Area */}
        <div className="game-canvas flex-grow-1 position-relative">
          <GameCanvas onExamineHex={handleExamineHex} gameEngine={gameEngine} />
          {/* Development mode only: the overlay checkboxes (Forge of War, AI
              targets, city radii, sight radius). */}
          {settings.devMode && gameState.isGameStarted && <DevOverlayPanel />}
        </div>
      </div>

      {/* Game menus (anchored dropdown on desktop, bottom sheet on mobile) */}
      <GameMenuSheet
        activeMenu={activeMenu}
        position={menuPosition}
        onClose={() => setActiveMenu(null)}
        onNewGame={handleNewGame}
        onSaveGame={handleSaveGame}
        onLoadGame={handleLoadGame}
        onOpenCampaigns={() => {
          setShowCampaigns(true);
          setActiveMenu(null);
        }}
        onPause={handlePause}
        onOpenSettings={() => {
          setShowSettings(true);
          setActiveMenu(null);
        }}
        onOpenRates={() => {
          actions.showDialog("rates");
          setActiveMenu(null);
        }}
        onOpenGovernment={() => {
          actions.showDialog("government");
          setActiveMenu(null);
        }}
        onQuit={handleQuit}
        onDownloadMap={() => {
          handleDownloadMap();
          setActiveMenu(null);
        }}
        onDownloadProgression={handleDownloadProgression}
        onDownloadProgressionCompact={handleDownloadProgressionCompact}
        onHelp={() => {
          actions.showDialog("help");
          setActiveMenu(null);
        }}
        onDiplomacy={() => {
          actions.openDiplomacy(null);
          setActiveMenu(null);
        }}
        onTechTree={() => {
          actions.showDialog("tech");
          setActiveMenu(null);
        }}
        onStatistics={() => {
          actions.showDialog("statistics");
          setActiveMenu(null);
        }}
        onWonders={() => {
          actions.showDialog("wonders");
          setActiveMenu(null);
        }}
      />

      {/* The local campaign library (IndexedDB). Reachable from the War
          Council and from the GAME menu; it works without a network. */}
      {showCampaigns && (
        <CampaignPanel
          onLoad={handleLoadCampaign}
          onSaveCurrent={handleSaveCampaign}
          hasRunningGame={!!gameEngine}
          onBack={() => setShowCampaigns(false)}
          notify={(message, tone) => showToast(message, tone)}
        />
      )}

      {/* Confirmation dialogs (replace native window.confirm for consistent mobile UX) */}
      <ConfirmDialog
        show={confirmNewGame}
        title={t('confirm.newGame.title')}
        message={t('confirm.newGame.message')}
        detail={t('confirm.newGame.detail')}
        confirmLabel={t('menu.newGame')}
        cancelLabel={t('common.cancel')}
        variant="danger"
        onConfirm={handleNewGameConfirmed}
        onCancel={() => setConfirmNewGame(false)}
      />      <ConfirmDialog
        show={confirmQuit}
        title={t('confirm.quit.title')}
        message={t('confirm.quit.message')}
        confirmLabel={t('menu.quit')}
        cancelLabel={t('common.cancel')}
        variant="danger"
        onConfirm={handleQuitConfirmed}
        onCancel={() => setConfirmQuit(false)}
      />

      {/* Settings Modal */}
      <SettingsModal
        show={showSettings}
        onHide={() => setShowSettings(false)}
      />

      {/* End Turn Confirmation Modal */}
      <EndTurnConfirmModal
        show={shouldShowEndTurnConfirmation(showEndTurnConfirm, uiState.activeDialog !== null)}
        animation={uiState.activeDialog === null}
        onConfirm={handleEndTurnConfirm}
        onCancel={handleEndTurnCancel}
        currentTurn={gameState.currentTurn}
        currentYear={gameState.currentYear ?? -4000}
        isAutomatic={isEndTurnAutomatic}
      />

      {/* Game Modals */}
      <GameModals gameEngine={gameEngine} />

      {/* Store-driven toasts (combat results, auto-end recap, warnings, …) */}
      <NotificationCenter
        notifications={uiState.notifications}
        onDismiss={actions.removeNotification}
      />

      {/* Pause overlay. Only the pause SCREEN shows here — a spectator pause
          deliberately leaves it off so the board stays visible.

          At the end of a game it is the FALLBACK: with the result screen
          switched off, this panel carries the restart/quit actions instead.
          Rendering it whenever a result exists — which is what this did — put
          its buttons underneath the cinematic, showing through the finale's
          translucent sky as a ghost of a second dialog. */}
      <PauseScreen
        show={pauseScreenVisible || (!!gameResult && settings.skipGameResultScreen)}
        onResume={handleResume}
        onRestart={handleResultRestart}
        onQuit={handleResultQuit}
        currentTurn={gameState.currentTurn}
        currentYear={
          gameState.currentYear != null
            ? GameUtils.formatYear(gameState.currentYear)
            : undefined
        }
        gameOver={!!gameResult}
      />

      {/* Hotseat handoff overlay — shown between human turns in hotseat mode.
          Hides the map to prevent screen-peeking; the next player clicks
          "I'm Ready" to resume the game via setPaused(false). */}
      {uiState.hotseatHandoff && !gameResult && (
        <HotseatHandoffScreen
          playerName={uiState.hotseatHandoff.playerName}
          leader={uiState.hotseatHandoff.leader}
          color={uiState.hotseatHandoff.color}
          onReady={(dontShowAgain) => {
            actions.updateUIState({ hotseatHandoff: null });
            if (dontShowAgain) {
              actions.updateSettings({ skipHotseatHandoff: true });
            }
            gameEngine?.setPaused(false);
            // After the handoff, immediately move the camera to the new
            // player's first unit or city so they never see a fogged tile.
            const activeId = gameEngine?.activePlayer ?? 0;
            const unit = gameEngine?.units?.find(
              (u: { civilizationId: number; movesRemaining?: number; isSleeping?: boolean }) =>
                u.civilizationId === activeId && (u.movesRemaining ?? 0) > 0 && !u.isSleeping,
            );
            const city = !unit
              ? gameEngine?.cities?.find((c: { civilizationId: number }) => c.civilizationId === activeId)
              : null;
            const target = unit ?? city;
            if (target) {
              const tileSize = 32;
              const canvas = document.querySelector('.game-canvas canvas') as HTMLElement | null;
              const vp = { width: canvas?.clientWidth || 800, height: canvas?.clientHeight || 600 };
              const zoom = useGameStore.getState().camera?.zoom ?? 3;
              const mapW = useGameStore.getState().map?.width ?? 0;
              const mapH = useGameStore.getState().map?.height ?? 0;
              const worldW = mapW * tileSize;
              const worldH = mapH * tileSize;
              const centerX = (target.col + 0.5) * tileSize;
              const centerY = (target.row + 0.5) * tileSize;
              const viewW = vp.width / zoom;
              const viewH = vp.height / zoom;
              let x = centerX - viewW / 2;
              let y = centerY - viewH / 2;
              x = viewW >= worldW ? (worldW - viewW) / 2 : Math.max(0, Math.min(worldW - viewW, x));
              y = viewH >= worldH ? (worldH - viewH) / 2 : Math.max(0, Math.min(worldH - viewH, y));
              actions.updateCamera({ x, y });
            }
            actions.updateVisibility();
            actions.focusOnNextUnit();
          }}
        />
      )}

      {/* Self-playing games (AI-vs-AI maps or no human seat) get a speed bar
          that stays on screen while the game runs: full speed by default, one
          uniform step per click, and a play/pause that stops and restarts
          without hiding the board. Hidden while the pause screen or the
          result overlay is up, since both offer their own resume/restart. */}
      {isSpectatorGame(gameEngine?.gameSettings) &&
        gameState.isGameStarted &&
        !gameResult &&
        !pauseScreenVisible && (
          <GameSpeedControls
            compact
            isPaused={isPaused}
            onTogglePause={handleTogglePause}
          />
        )}

      {/* The end-of-game screen can be switched off (its own checkbox, or
          Settings). With it off, the Game Over pause panel above carries the
          actions instead. */}
      <GameResultOverlay
        result={settings.skipGameResultScreen ? null : gameResult}
        onClose={handleResultClose}
        onRestart={handleResultRestart}
        onQuit={handleResultQuit}
      />

      {/* Fireworks for victory — rendered above the overlay so they're visible */}
      <VictoryFireworks show={gameResult?.outcome === "victory"} />
    </div>
  );
}

export default App;
