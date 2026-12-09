(() => {
  "use strict";

  // =========================================================================
  // 1. CONFIGURATION & CONSTANTS
  // =========================================================================
  const WORLD_W = 1280;
  const WORLD_H = 720;

  const CONFIG = {
    PLAYER_SPEED: 230,
    PLAYER_RADIUS: 16,
    TETHER_MAX_RANGE: 540,
    TETHER_PULL_SPEED: 375,
    NODE_HIT_RADIUS: 56,
    NODE_INTERACT_RADIUS: 148,
    WHEEL_ROTATE_SPEED: 2.0, // rad/s
    WHEEL_TOLERANCE: 0.19, // ~10.9 degrees
    PORTAL_RADIUS: 36,
    PORTAL_ENTRY_RADIUS: 48,
    PORTAL_INTERACT_E_RADIUS: 82,
    SHADOW_DELAY: 3.0, // exact 3-second delay
    SHADOW_COLLISION_RADIUS: 25,
    SHADOW_HISTORY_KEEP: 4.5, // seconds
    CABLE_DRAIN_IDLE: 6.5, // % per second while tethered
    CABLE_DRAIN_PULL: 24.0, // % per second while pulling
    CABLE_WARN_THRESHOLD: 35, // %
    CABLE_SNAP_COOLDOWN: 0.85, // seconds before re-attach
  };

  const STATES = {
    START: "START",
    INSTRUCTIONS: "INSTRUCTIONS",
    PLAYING: "PLAYING",
    PAUSED: "PAUSED",
    LEVEL_COMPLETE: "LEVEL_COMPLETE",
    VICTORY: "VICTORY",
    DEFEAT: "DEFEAT",
  };

  // =========================================================================
  // 2. AUDIO SYNTHESIZER (Web Audio API, zero external assets)
  // =========================================================================
  class SoundFX {
    constructor() {
      this.ctx = null;
      this.muted = false;
      this.lastWarnTime = 0;
      this.lastTickTime = 0;
    }

    ensureCtx() {
      if (this.muted) return null;
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          this.ctx = new AudioCtx();
        }
      }
      if (this.ctx && this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }

    tone(freq, duration, type = "sine", gainVal = 0.08, slideTo = null) {
      const ctx = this.ensureCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      if (slideTo) {
        osc.frequency.exponentialRampToValueAtTime(slideTo, now + duration);
      }
      gain.gain.setValueAtTime(gainVal, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + duration);
    }

    attach() {
      this.tone(320, 0.14, "triangle", 0.1, 520);
    }

    release() {
      this.tone(360, 0.11, "sine", 0.07, 210);
    }

    wheelTick() {
      const now = performance.now();
      if (now - this.lastTickTime < 110) return;
      this.lastTickTime = now;
      this.tone(540, 0.04, "triangle", 0.03, 580);
    }

    alignWheel() {
      this.tone(587.33, 0.18, "sine", 0.09, 783.99);
    }

    solveNode() {
      this.tone(523.25, 0.22, "sine", 0.09);
      setTimeout(() => this.tone(659.25, 0.24, "sine", 0.09), 90);
      setTimeout(() => this.tone(783.99, 0.35, "triangle", 0.1), 180);
    }

    portalOpen() {
      this.tone(392.0, 0.3, "sine", 0.09, 784.0);
    }

    cableWarn() {
      const now = performance.now();
      if (now - this.lastWarnTime < 450) return;
      this.lastWarnTime = now;
      this.tone(680, 0.08, "square", 0.045, 620);
    }

    cableSnap() {
      this.tone(240, 0.22, "sawtooth", 0.11, 70);
    }

    defeat() {
      this.tone(220, 0.35, "sawtooth", 0.09, 95);
    }

    victory() {
      [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
        setTimeout(() => this.tone(f, 0.32, "triangle", 0.09), i * 110);
      });
    }
  }

  // =========================================================================
  // 3. MATH & GEOMETRY HELPERS
  // =========================================================================
  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function dist(x1, y1, x2, y2) {
    return Math.hypot(x2 - x1, y2 - y1);
  }

  function normalizeAngle(a) {
    const twoPi = Math.PI * 2;
    let r = a % twoPi;
    if (r < 0) r += twoPi;
    return r;
  }

  function angleDiff(a, b) {
    const twoPi = Math.PI * 2;
    let d = normalizeAngle(a) - normalizeAngle(b);
    if (d > Math.PI) d -= twoPi;
    if (d < -Math.PI) d += twoPi;
    return Math.abs(d);
  }

  function pointInRect(x, y, r, margin = 0) {
    return (
      x >= r.x + margin &&
      x <= r.x + r.w - margin &&
      y >= r.y + margin &&
      y <= r.y + r.h - margin
    );
  }

  function pointInAnyDock(x, y, docks, margin = 12) {
    for (let i = 0; i < docks.length; i++) {
      if (pointInRect(x, y, docks[i], margin)) return true;
    }
    return false;
  }

  function nearestPointOnDocks(x, y, docks, margin = 14) {
    let bestX = x;
    let bestY = y;
    let bestD = Infinity;
    for (const r of docks) {
      const cx = clamp(x, r.x + margin, r.x + r.w - margin);
      const cy = clamp(y, r.y + margin, r.y + r.h - margin);
      const d = dist(x, y, cx, cy);
      if (d < bestD) {
        bestD = d;
        bestX = cx;
        bestY = cy;
      }
    }
    return { x: bestX, y: bestY, dist: bestD };
  }

  // =========================================================================
  // 4. LEVEL DEFINITIONS
  // =========================================================================
  function createLevel(index) {
    if (index === 0) {
      // LEVEL 1: Calm Sky-Whale Docks
      return {
        index: 0,
        name: "Level 1: Calm Sky-Whale Docks",
        shortName: "Level 1",
        hasShadow: false,
        hasCableSnap: false,
        spawn: { x: 235, y: 420 },
        docks: [
          { x: 130, y: 300, w: 310, h: 240, label: "Mooring Pier" },
          { x: 420, y: 240, w: 460, h: 320, label: "Planisphere Deck" },
          { x: 860, y: 150, w: 290, h: 230, label: "Portal Quay" },
        ],
        nodes: [
          {
            id: "node-1",
            name: "Lyra Winch",
            x: 650,
            y: 400,
            solved: false,
            wheels: [
              {
                name: "Outer Wheel",
                shortTag: "1: OUTER",
                kind: "outer",
                radius: 86,
                angle: 1.35,
                targetAngle: 0.0,
                tolerance: CONFIG.WHEEL_TOLERANCE,
                stars: [0.0, Math.PI * 0.55, Math.PI * 1.15],
                aligned: false,
              },
              {
                name: "Inner Wheel",
                shortTag: "2: INNER",
                kind: "inner",
                radius: 50,
                angle: 4.1,
                targetAngle: 1.57,
                tolerance: CONFIG.WHEEL_TOLERANCE,
                stars: [0.25, Math.PI * 0.95],
                aligned: false,
              },
            ],
            constellationEdges: [
              [0, 0, 0, 1],
              [0, 1, 1, 0],
              [1, 0, 1, 1],
              [1, 1, 0, 2],
            ],
          },
        ],
        portal: {
          x: 1020,
          y: 255,
          open: false,
        },
      };
    }

    // LEVEL 2: Fractured Sky-Whale Docks
    return {
      index: 1,
      name: "Level 2: Fractured Sky-Whale Docks",
      shortName: "Level 2",
      hasShadow: true,
      hasCableSnap: true,
      spawn: { x: 190, y: 550 },
      docks: [
        { x: 110, y: 410, w: 240, h: 220, label: "West Fluke" },
        { x: 330, y: 505, w: 170, h: 58, label: "Rivet Bridge" },
        { x: 480, y: 420, w: 300, h: 210, label: "Central Rig" },
        { x: 760, y: 495, w: 170, h: 58, label: "Rope Span" },
        { x: 910, y: 330, w: 255, h: 260, label: "East Astrolabe" },
        { x: 740, y: 185, w: 220, h: 58, label: "Skyway" },
        { x: 510, y: 115, w: 260, h: 170, label: "Portal Sanctuary" },
        { x: 205, y: 220, w: 58, h: 210, label: "Chain Walk" },
        { x: 205, y: 175, w: 325, h: 58, label: "North Span" },
      ],
      nodes: [
        {
          id: "node-a",
          name: "Cetus Anchor",
          x: 230,
          y: 495,
          solved: false,
          wheels: [
            {
              name: "Outer Wheel",
              shortTag: "1: OUTER",
              kind: "outer",
              radius: 76,
              angle: 2.4,
              targetAngle: 0.6,
              tolerance: CONFIG.WHEEL_TOLERANCE,
              stars: [0.0, 2.1, 4.2],
              aligned: false,
            },
            {
              name: "Inner Wheel",
              shortTag: "2: INNER",
              kind: "inner",
              radius: 45,
              angle: 5.1,
              targetAngle: 2.0,
              tolerance: CONFIG.WHEEL_TOLERANCE,
              stars: [0.4, 3.4],
              aligned: false,
            },
          ],
          constellationEdges: [
            [0, 0, 1, 0],
            [1, 0, 0, 1],
            [0, 1, 1, 1],
            [1, 1, 0, 2],
          ],
        },
        {
          id: "node-b",
          name: "Vela Drum",
          x: 630,
          y: 525,
          solved: false,
          wheels: [
            {
              name: "Outer Wheel",
              shortTag: "1: OUTER",
              kind: "outer",
              radius: 76,
              angle: 0.4,
              targetAngle: 3.14,
              tolerance: CONFIG.WHEEL_TOLERANCE,
              stars: [0.3, 1.9, 4.7],
              aligned: false,
            },
            {
              name: "Inner Wheel",
              shortTag: "2: INNER",
              kind: "inner",
              radius: 45,
              angle: 2.9,
              targetAngle: 0.85,
              tolerance: CONFIG.WHEEL_TOLERANCE,
              stars: [0.0, 2.7],
              aligned: false,
            },
          ],
          constellationEdges: [
            [0, 0, 0, 1],
            [0, 1, 1, 0],
            [1, 0, 1, 1],
            [1, 1, 0, 2],
          ],
        },
        {
          id: "node-c",
          name: "Cygnus Crown",
          x: 1035,
          y: 445,
          solved: false,
          wheels: [
            {
              name: "Outer Wheel",
              shortTag: "1: OUTER",
              kind: "outer",
              radius: 76,
              angle: 4.5,
              targetAngle: 1.25,
              tolerance: CONFIG.WHEEL_TOLERANCE,
              stars: [0.2, 2.4, 4.8],
              aligned: false,
            },
            {
              name: "Inner Wheel",
              shortTag: "2: INNER",
              kind: "inner",
              radius: 45,
              angle: 1.1,
              targetAngle: 3.9,
              tolerance: CONFIG.WHEEL_TOLERANCE,
              stars: [0.6, 3.1],
              aligned: false,
            },
          ],
          constellationEdges: [
            [0, 0, 1, 0],
            [0, 1, 1, 0],
            [1, 0, 1, 1],
            [1, 1, 0, 2],
          ],
        },
      ],
      portal: {
        x: 640,
        y: 198,
        open: false,
      },
    };
  }

  // =========================================================================
  // 5. MAIN GAME CONTROLLER
  // =========================================================================
  class HarpoonPlanisphereGame {
    constructor() {
      this.stage = document.getElementById("game-stage");
      this.canvas = document.getElementById("game-canvas");
      this.ctx = this.canvas.getContext("2d");
      this.sfx = new SoundFX();

      // Viewport & World Transform
      this.view = {
        width: WORLD_W,
        height: WORLD_H,
        dpr: 1,
        scale: 1,
        offsetX: 0,
        offsetY: 0,
      };

      // UI Elements
      this.ui = {
        hud: document.getElementById("hud"),
        hudLevel: document.getElementById("hud-level-name"),
        hudSolved: document.getElementById("hud-solved"),
        hudNode: document.getElementById("hud-node"),
        hudWheel: document.getElementById("hud-wheel"),
        hudObjective: document.getElementById("hud-objective"),
        hudContext: document.getElementById("hud-context"),
        hudTether: document.getElementById("hud-tether"),
        hudCable: document.getElementById("hud-cable"),
        hudShadow: document.getElementById("hud-shadow"),
        tutorialCard: document.getElementById("tutorial-card"),
        tutorialBadge: document.getElementById("tutorial-step-badge"),
        tutorialTitle: document.getElementById("tutorial-title"),
        tutorialBody: document.getElementById("tutorial-body"),
        l2Checklist: document.getElementById("level2-checklist"),
        l2NodeList: document.getElementById("l2-node-list"),
        quickHelp: document.getElementById("quick-help"),
        eventBanner: document.getElementById("event-banner"),
        screenStart: document.getElementById("screen-start"),
        screenInstructions: document.getElementById("screen-instructions"),
        screenPause: document.getElementById("screen-pause"),
        screenLevelComplete: document.getElementById("screen-level-complete"),
        screenVictory: document.getElementById("screen-victory"),
        screenDefeat: document.getElementById("screen-defeat"),
        btnMute: document.getElementById("btn-mute"),
      };

      // Game State
      this.state = STATES.START;
      this.instructionsReturnState = STATES.START;
      this.levelIndex = 0;
      this.level = createLevel(0);
      this.levelTime = 0;
      this.ambientTime = 0;

      // Player & Tether
      this.player = { x: 0, y: 0, vx: 0, vy: 0, facing: 0 };
      this.selectedNodeIndex = 0;
      this.selectedWheelIndex = 0;
      this.tetheredNodeIndex = -1;
      this.cableIntegrity = 100;
      this.cableCooldown = 0;

      // Level 1 Sequential Tutorial Progress
      this.tutorial = {
        movedDist: 0,
        hasTethered: false,
        hasPulledNear: false,
        step: 1,
      };

      // Shadow (Level 2)
      this.shadowHistory = [];
      this.shadow = { x: 0, y: 0, active: false };

      // Ambient & Effects
      this.particles = [];
      this.stars = this.generateBackdropStars(150);
      this.whales = [
        { x: 240, y: 120, scale: 1.15, speed: 11, phase: 0.4 },
        { x: 960, y: 615, scale: 0.82, speed: 7.5, phase: 2.3 },
      ];
      this.clouds = [
        { x: 180, y: 650, rx: 220, ry: 46, speed: 5.5 },
        { x: 650, y: 695, rx: 310, ry: 52, speed: 4.0 },
        { x: 1120, y: 650, rx: 230, ry: 44, speed: 6.2 },
        { x: 1080, y: 110, rx: 170, ry: 34, speed: 4.8 },
        { x: 420, y: 95, rx: 190, ry: 32, speed: 3.6 },
      ];
      this.bannerTimer = 0;

      // Input State
      this.keys = new Set();
      this.mouse = { x: WORLD_W / 2, y: WORLD_H / 2, down: false };
      this.hoveredNodeIndex = -1;
      this.draggingWheel = null;

      this.lastFrameTime = 0;
      this.rafId = null;

      this.bindEvents();
      this.updateCanvasSize();
      this.syncOverlays();
      this.startLoop();
    }

    generateBackdropStars(count) {
      const list = [];
      for (let i = 0; i < count; i++) {
        list.push({
          nx: Math.random(),
          ny: Math.random(),
          r: 0.8 + Math.random() * 1.9,
          twinkle: Math.random() * Math.PI * 2,
          speed: 0.8 + Math.random() * 1.5,
          cyan: Math.random() < 0.25,
        });
      }
      return list;
    }

    // =======================================================================
    // RESPONSIVE CANVAS & COORDINATE MAPPING
    // =======================================================================
    updateCanvasSize() {
      if (!this.stage || !this.canvas) return;
      const rect = this.stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(rect.width * dpr);
      const targetH = Math.round(rect.height * dpr);

      if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
        this.canvas.width = targetW;
        this.canvas.height = targetH;
      }

      const scale = Math.min(rect.width / WORLD_W, rect.height / WORLD_H);
      this.view = {
        width: rect.width,
        height: rect.height,
        dpr,
        scale,
        offsetX: (rect.width - WORLD_W * scale) / 2,
        offsetY: (rect.height - WORLD_H * scale) / 2,
      };
    }

    toWorldCoords(clientX, clientY) {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        return { x: WORLD_W / 2, y: WORLD_H / 2 };
      }
      const scale = Math.min(rect.width / WORLD_W, rect.height / WORLD_H);
      const offsetX = (rect.width - WORLD_W * scale) / 2;
      const offsetY = (rect.height - WORLD_H * scale) / 2;
      return {
        x: (clientX - rect.left - offsetX) / scale,
        y: (clientY - rect.top - offsetY) / scale,
      };
    }

    clearHeldInputs() {
      this.keys.clear();
      this.mouse.down = false;
      this.draggingWheel = null;
    }

    bindEvents() {
      // Resize handling
      window.addEventListener("resize", () => this.updateCanvasSize());
      if (typeof ResizeObserver !== "undefined" && this.stage) {
        const ro = new ResizeObserver(() => this.updateCanvasSize());
        ro.observe(this.stage);
      }

      // Buttons
      document.getElementById("btn-start").addEventListener("click", () => {
        this.startLevel(0);
      });
      document.getElementById("btn-instructions").addEventListener("click", () => {
        this.instructionsReturnState = STATES.START;
        this.setState(STATES.INSTRUCTIONS);
      });
      document.getElementById("btn-instr-back").addEventListener("click", () => {
        this.setState(this.instructionsReturnState);
      });
      document.getElementById("btn-instr-start").addEventListener("click", () => {
        if (this.instructionsReturnState === STATES.PAUSED) {
          this.setState(STATES.PLAYING);
        } else {
          this.startLevel(0);
        }
      });
      document.getElementById("btn-resume").addEventListener("click", () => {
        this.setState(STATES.PLAYING);
      });
      document.getElementById("btn-pause-restart").addEventListener("click", () => {
        this.startLevel(this.levelIndex);
      });
      document.getElementById("btn-pause-controls").addEventListener("click", () => {
        this.instructionsReturnState = STATES.PAUSED;
        this.setState(STATES.INSTRUCTIONS);
      });
      document.getElementById("btn-pause-title").addEventListener("click", () => {
        this.setState(STATES.START);
      });
      document.getElementById("btn-next-level").addEventListener("click", () => {
        this.startLevel(1);
      });
      document.getElementById("btn-lc-title").addEventListener("click", () => {
        this.setState(STATES.START);
      });
      document.getElementById("btn-victory-replay").addEventListener("click", () => {
        this.startLevel(0);
      });
      document.getElementById("btn-victory-title").addEventListener("click", () => {
        this.setState(STATES.START);
      });
      document.getElementById("btn-defeat-retry").addEventListener("click", () => {
        this.startLevel(1);
      });
      document.getElementById("btn-defeat-title").addEventListener("click", () => {
        this.setState(STATES.START);
      });

      document.getElementById("btn-pause-hud").addEventListener("click", () => {
        if (this.state === STATES.PLAYING) this.setState(STATES.PAUSED);
        else if (this.state === STATES.PAUSED) this.setState(STATES.PLAYING);
      });
      document.getElementById("btn-restart-hud").addEventListener("click", () => {
        if (this.state === STATES.PLAYING || this.state === STATES.PAUSED) {
          this.startLevel(this.levelIndex);
        }
      });
      document.getElementById("btn-help-hud").addEventListener("click", () => {
        this.ui.quickHelp.classList.toggle("hidden");
      });
      document.getElementById("btn-close-help").addEventListener("click", () => {
        this.ui.quickHelp.classList.add("hidden");
      });
      this.ui.btnMute.addEventListener("click", () => {
        this.toggleMute();
      });

      // Keyboard
      window.addEventListener("keydown", (e) => {
        const code = e.code;
        if (
          [
            "ArrowUp",
            "ArrowDown",
            "ArrowLeft",
            "ArrowRight",
            "Space",
            "Tab",
          ].includes(code)
        ) {
          e.preventDefault();
        }

        if (e.repeat) return;

        if (code === "KeyM") {
          this.toggleMute();
          return;
        }

        if (code === "Enter") {
          if (this.state === STATES.START) {
            this.startLevel(0);
            return;
          }
          if (this.state === STATES.LEVEL_COMPLETE) {
            this.startLevel(1);
            return;
          }
          if (this.state === STATES.VICTORY) {
            this.startLevel(0);
            return;
          }
        }

        if (code === "KeyP") {
          if (this.state === STATES.PLAYING) {
            this.setState(STATES.PAUSED);
            return;
          }
          if (this.state === STATES.PAUSED) {
            this.setState(STATES.PLAYING);
            return;
          }
        }

        if (code === "KeyR") {
          if (
            this.state === STATES.PLAYING ||
            this.state === STATES.PAUSED ||
            this.state === STATES.DEFEAT
          ) {
            this.startLevel(this.levelIndex);
            return;
          }
        }

        if (this.state !== STATES.PLAYING) return;

        this.keys.add(code);

        if (code === "Escape") {
          this.releaseTether();
          this.draggingWheel = null;
        } else if (code === "Tab") {
          this.cycleWheel();
        } else if (code === "Digit1") {
          this.selectWheel(0);
        } else if (code === "Digit2") {
          this.selectWheel(1);
        } else if (code === "KeyE") {
          // Optional E interaction to enter unlocked portal when nearby
          if (
            this.level.portal.open &&
            dist(
              this.player.x,
              this.player.y,
              this.level.portal.x,
              this.level.portal.y
            ) <= CONFIG.PORTAL_INTERACT_E_RADIUS
          ) {
            this.enterPortal();
          }
        }
      });

      window.addEventListener("keyup", (e) => {
        this.keys.delete(e.code);
      });

      // Canvas Mouse
      this.canvas.addEventListener("contextmenu", (e) => {
        e.preventDefault();
      });

      this.canvas.addEventListener("mousedown", (e) => {
        if (this.state !== STATES.PLAYING) return;
        const pos = this.toWorldCoords(e.clientX, e.clientY);
        this.mouse.x = pos.x;
        this.mouse.y = pos.y;

        if (e.button === 2) {
          this.releaseTether();
          this.draggingWheel = null;
          return;
        }

        if (e.button !== 0) return;
        this.mouse.down = true;

        // 1. Check if player clicked on a star-wheel ring of an active nearby node
        const wheelHit = this.findWheelHit(pos.x, pos.y);
        if (wheelHit) {
          this.selectedNodeIndex = wheelHit.nodeIndex;
          this.selectedWheelIndex = wheelHit.wheelIndex;
          this.draggingWheel = {
            nodeIndex: wheelHit.nodeIndex,
            wheelIndex: wheelHit.wheelIndex,
            lastAngle: Math.atan2(
              pos.y - this.level.nodes[wheelHit.nodeIndex].y,
              pos.x - this.level.nodes[wheelHit.nodeIndex].x
            ),
          };
          return;
        }

        // 2. Check if player clicked on a planisphere node to attach tether
        const nodeIdx = this.findNodeHit(pos.x, pos.y);
        if (nodeIdx !== -1) {
          this.tryAttachTether(nodeIdx);
        }
      });

      window.addEventListener("mousemove", (e) => {
        const pos = this.toWorldCoords(e.clientX, e.clientY);
        this.mouse.x = pos.x;
        this.mouse.y = pos.y;
        this.hoveredNodeIndex =
          this.state === STATES.PLAYING ? this.findNodeHit(pos.x, pos.y) : -1;

        if (this.state === STATES.PLAYING && this.draggingWheel) {
          const node = this.level.nodes[this.draggingWheel.nodeIndex];
          if (!node || node.solved) {
            this.draggingWheel = null;
            return;
          }
          const wheel = node.wheels[this.draggingWheel.wheelIndex];
          const curAngle = Math.atan2(pos.y - node.y, pos.x - node.x);
          let delta = curAngle - this.draggingWheel.lastAngle;
          if (delta > Math.PI) delta -= Math.PI * 2;
          if (delta < -Math.PI) delta += Math.PI * 2;
          this.draggingWheel.lastAngle = curAngle;
          this.rotateWheel(node, wheel, delta);
        }
      });

      window.addEventListener("mouseup", (e) => {
        if (e.button === 0) {
          this.mouse.down = false;
          this.draggingWheel = null;
        }
      });

      // Focus safety
      window.addEventListener("blur", () => {
        this.clearHeldInputs();
        if (this.state === STATES.PLAYING) {
          this.setState(STATES.PAUSED);
        }
      });

      document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
          this.clearHeldInputs();
          if (this.state === STATES.PLAYING) {
            this.setState(STATES.PAUSED);
          }
        }
      });
    }

    toggleMute() {
      this.sfx.muted = !this.sfx.muted;
      this.ui.btnMute.textContent = this.sfx.muted ? "🔇" : "🔊";
    }

    // =======================================================================
    // STATE & LEVEL LIFECYCLE
    // =======================================================================
    setState(newState) {
      this.state = newState;
      this.clearHeldInputs();
      this.syncOverlays();
      this.updateHUD();
      // Ensure canvas measures cleanly after HUD show/hide changes flex height
      requestAnimationFrame(() => this.updateCanvasSize());
    }

    syncOverlays() {
      const show = (el, vis) => el.classList.toggle("hidden", !vis);
      show(this.ui.screenStart, this.state === STATES.START);
      show(this.ui.screenInstructions, this.state === STATES.INSTRUCTIONS);
      show(this.ui.screenPause, this.state === STATES.PAUSED);
      show(this.ui.screenLevelComplete, this.state === STATES.LEVEL_COMPLETE);
      show(this.ui.screenVictory, this.state === STATES.VICTORY);
      show(this.ui.screenDefeat, this.state === STATES.DEFEAT);

      const inGame =
        this.state === STATES.PLAYING || this.state === STATES.PAUSED;
      show(this.ui.hud, inGame);
      show(this.ui.tutorialCard, inGame && this.levelIndex === 0);
      show(this.ui.l2Checklist, inGame && this.levelIndex === 1);

      if (!inGame) {
        this.ui.quickHelp.classList.add("hidden");
        this.ui.eventBanner.classList.add("hidden");
      }
    }

    startLevel(index) {
      this.levelIndex = index;
      this.level = createLevel(index);
      this.levelTime = 0;

      this.player.x = this.level.spawn.x;
      this.player.y = this.level.spawn.y;
      this.player.vx = 0;
      this.player.vy = 0;
      this.player.facing = 0;

      this.selectedNodeIndex = 0;
      this.selectedWheelIndex = 0;
      this.tetheredNodeIndex = -1;
      this.cableIntegrity = 100;
      this.cableCooldown = 0;

      this.tutorial = {
        movedDist: 0,
        hasTethered: false,
        hasPulledNear: false,
        step: 1,
      };

      this.shadowHistory = [{ t: 0, x: this.player.x, y: this.player.y }];
      this.shadow = {
        x: this.player.x,
        y: this.player.y,
        active: false,
      };

      this.particles = [];
      this.clearHeldInputs();
      this.setState(STATES.PLAYING);

      if (index === 0) {
        this.showBanner("Welcome! Follow the guide in the bottom-left corner.", "info", 3.2);
      } else {
        this.showBanner(
          "Level 2: Shadow emerges in 3.0s! Solve all 3 planispheres.",
          "warn",
          3.4
        );
      }
    }

    showBanner(text, kind = "info", duration = 2.4) {
      this.ui.eventBanner.textContent = text;
      this.ui.eventBanner.className = "event-banner";
      if (kind === "warn") this.ui.eventBanner.classList.add("warn");
      if (kind === "danger") this.ui.eventBanner.classList.add("danger");
      this.ui.eventBanner.classList.remove("hidden");
      this.bannerTimer = duration;
    }

    enterPortal() {
      if (!this.level.portal.open) return;
      if (this.levelIndex === 0) {
        this.sfx.portalOpen();
        this.setState(STATES.LEVEL_COMPLETE);
      } else {
        this.sfx.victory();
        this.setState(STATES.VICTORY);
      }
    }

    // =======================================================================
    // TETHER & PLANISPHERE INTERACTION
    // =======================================================================
    findNodeHit(wx, wy) {
      for (let i = 0; i < this.level.nodes.length; i++) {
        const n = this.level.nodes[i];
        if (dist(wx, wy, n.x, n.y) <= CONFIG.NODE_HIT_RADIUS) {
          return i;
        }
      }
      return -1;
    }

    findWheelHit(wx, wy) {
      for (let i = 0; i < this.level.nodes.length; i++) {
        const n = this.level.nodes[i];
        if (n.solved) continue;
        if (dist(this.player.x, this.player.y, n.x, n.y) > CONFIG.NODE_INTERACT_RADIUS) {
          continue;
        }
        const d = dist(wx, wy, n.x, n.y);
        for (let w = n.wheels.length - 1; w >= 0; w--) {
          const wheel = n.wheels[w];
          if (Math.abs(d - wheel.radius) <= 22) {
            return { nodeIndex: i, wheelIndex: w };
          }
        }
      }
      return null;
    }

    tryAttachTether(nodeIndex) {
      this.selectedNodeIndex = nodeIndex;
      const node = this.level.nodes[nodeIndex];

      if (this.level.hasCableSnap && this.cableCooldown > 0) {
        this.showBanner("Cable snapped! Reconnecting winch...", "warn", 1.2);
        return;
      }

      const d = dist(this.player.x, this.player.y, node.x, node.y);
      if (d > CONFIG.TETHER_MAX_RANGE) {
        this.showBanner(
          `${node.name} is out of tether range. Move closer!`,
          "warn",
          2.0
        );
        return;
      }

      this.tetheredNodeIndex = nodeIndex;
      this.cableIntegrity = 100;
      this.tutorial.hasTethered = true;
      this.sfx.attach();
      this.showBanner(`Tethered to ${node.name}! Hold LMB or Space to pull.`, "info", 2.0);
    }

    releaseTether() {
      if (this.tetheredNodeIndex !== -1) {
        this.tetheredNodeIndex = -1;
        this.cableIntegrity = 100;
        this.sfx.release();
      }
    }

    selectWheel(idx) {
      const node = this.getActivePlanisphereNode();
      if (!node) return;
      if (idx >= 0 && idx < node.wheels.length) {
        this.selectedWheelIndex = idx;
      }
    }

    cycleWheel() {
      const node = this.getActivePlanisphereNode();
      if (!node) return;
      this.selectedWheelIndex = (this.selectedWheelIndex + 1) % node.wheels.length;
    }

    getActivePlanisphereNode() {
      let nearestIdx = -1;
      let nearestDist = Infinity;
      for (let i = 0; i < this.level.nodes.length; i++) {
        const n = this.level.nodes[i];
        const d = dist(this.player.x, this.player.y, n.x, n.y);
        if (d <= CONFIG.NODE_INTERACT_RADIUS && d < nearestDist) {
          nearestDist = d;
          nearestIdx = i;
        }
      }
      if (nearestIdx !== -1) {
        this.selectedNodeIndex = nearestIdx;
        return this.level.nodes[nearestIdx];
      }
      return this.level.nodes[this.selectedNodeIndex] || null;
    }

    rotateWheel(node, wheel, deltaRad) {
      if (node.solved) return;
      const wasAligned = wheel.aligned;
      wheel.angle = normalizeAngle(wheel.angle + deltaRad);
      wheel.aligned = angleDiff(wheel.angle, wheel.targetAngle) <= wheel.tolerance;
      this.sfx.wheelTick();

      if (!wasAligned && wheel.aligned) {
        this.sfx.alignWheel();
        this.spawnBurst(node.x, node.y, "#5ce1e6", 16);
        this.showBanner(`${wheel.name} aligned!`, "info", 1.8);
      }

      if (node.wheels.every((w) => w.aligned)) {
        node.solved = true;
        this.sfx.solveNode();
        this.spawnBurst(node.x, node.y, "#f5ce82", 38);
        this.checkPortalUnlock(node);
      }
    }

    checkPortalUnlock(justSolvedNode) {
      const solvedCount = this.level.nodes.filter((n) => n.solved).length;
      const total = this.level.nodes.length;
      if (solvedCount === total) {
        this.level.portal.open = true;
        this.sfx.portalOpen();
        this.spawnBurst(this.level.portal.x, this.level.portal.y, "#5ce1e6", 50);
        this.showBanner("Portal unlocked! Walk into the glowing Sky Portal.", "info", 4.0);
      } else {
        this.showBanner(
          `${justSolvedNode.name} solved (${solvedCount}/${total})! Move to the next node.`,
          "info",
          2.6
        );
      }
    }

    spawnBurst(x, y, color, count) {
      for (let i = 0; i < count; i++) {
        const a = Math.random() * Math.PI * 2;
        const spd = 45 + Math.random() * 145;
        this.particles.push({
          x,
          y,
          vx: Math.cos(a) * spd,
          vy: Math.sin(a) * spd,
          life: 0.45 + Math.random() * 0.45,
          maxLife: 0.9,
          color,
          size: 2 + Math.random() * 2.8,
        });
      }
    }

    // =======================================================================
    // SEQUENTIAL TUTORIAL (LEVEL 1)
    // =======================================================================
    updateTutorialStep() {
      if (this.levelIndex !== 0) return;
      const node = this.level.nodes[0];
      const dToNode = dist(this.player.x, this.player.y, node.x, node.y);
      if (dToNode <= CONFIG.NODE_INTERACT_RADIUS) {
        this.tutorial.hasPulledNear = true;
      }

      if (this.level.portal.open) {
        this.tutorial.step = 6;
      } else if (node.wheels[0].aligned) {
        this.tutorial.step = 5;
      } else if (this.tutorial.hasPulledNear) {
        this.tutorial.step = 4;
      } else if (this.tutorial.hasTethered) {
        this.tutorial.step = 3;
      } else if (this.tutorial.movedDist >= 40) {
        this.tutorial.step = 2;
      } else {
        this.tutorial.step = 1;
      }
    }

    // =======================================================================
    // UPDATE LOOP
    // =======================================================================
    startLoop() {
      this.lastFrameTime = performance.now();
      const tick = (now) => {
        const rawDt = (now - this.lastFrameTime) / 1000;
        this.lastFrameTime = now;
        const dt = Math.min(rawDt, 0.05);

        this.ambientTime += dt;
        this.updateBackdrop(dt);

        if (this.state === STATES.PLAYING) {
          this.updateGameplay(dt);
        }

        this.render();
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    }

    updateBackdrop(dt) {
      for (const w of this.whales) {
        w.x += w.speed * dt;
        if (w.x > WORLD_W + 260) w.x = -260;
      }
      for (const c of this.clouds) {
        c.x += c.speed * dt;
        if (c.x - c.rx > WORLD_W + 120) c.x = -c.rx - 80;
      }
    }

    updateGameplay(dt) {
      this.levelTime += dt;

      if (this.bannerTimer > 0) {
        this.bannerTimer -= dt;
        if (this.bannerTimer <= 0) {
          this.ui.eventBanner.classList.add("hidden");
        }
      }

      if (this.cableCooldown > 0) {
        this.cableCooldown = Math.max(0, this.cableCooldown - dt);
      }

      // 1. Player Movement (WASD / Arrows)
      let moveX = 0;
      let moveY = 0;
      if (this.keys.has("KeyW") || this.keys.has("ArrowUp")) moveY -= 1;
      if (this.keys.has("KeyS") || this.keys.has("ArrowDown")) moveY += 1;
      if (this.keys.has("KeyA") || this.keys.has("ArrowLeft")) moveX -= 1;
      if (this.keys.has("KeyD") || this.keys.has("ArrowRight")) moveX += 1;

      if (moveX !== 0 || moveY !== 0) {
        const len = Math.hypot(moveX, moveY);
        moveX /= len;
        moveY /= len;
        this.player.facing = Math.atan2(moveY, moveX);
      }

      // 2. Tether Pulling & Cable Tension
      const isPulling =
        this.tetheredNodeIndex !== -1 &&
        !this.draggingWheel &&
        (this.mouse.down || this.keys.has("Space"));

      let pullVX = 0;
      let pullVY = 0;

      if (this.tetheredNodeIndex !== -1) {
        const tNode = this.level.nodes[this.tetheredNodeIndex];
        const dToNode = dist(this.player.x, this.player.y, tNode.x, tNode.y);

        if (dToNode > CONFIG.TETHER_MAX_RANGE + 18) {
          this.releaseTether();
          this.showBanner("Tether stretched beyond max range and released.", "warn", 1.8);
        } else if (isPulling && dToNode > 26) {
          const nx = (tNode.x - this.player.x) / dToNode;
          const ny = (tNode.y - this.player.y) / dToNode;
          pullVX = nx * CONFIG.TETHER_PULL_SPEED;
          pullVY = ny * CONFIG.TETHER_PULL_SPEED;
          this.player.facing = Math.atan2(ny, nx);
        }

        if (this.level.hasCableSnap && this.tetheredNodeIndex !== -1) {
          const drain = isPulling
            ? CONFIG.CABLE_DRAIN_PULL
            : CONFIG.CABLE_DRAIN_IDLE;
          this.cableIntegrity = Math.max(0, this.cableIntegrity - drain * dt);

          if (
            this.cableIntegrity > 0 &&
            this.cableIntegrity <= CONFIG.CABLE_WARN_THRESHOLD
          ) {
            this.sfx.cableWarn();
          }

          if (this.cableIntegrity <= 0) {
            this.tetheredNodeIndex = -1;
            this.cableIntegrity = 100;
            this.cableCooldown = CONFIG.CABLE_SNAP_COOLDOWN;
            this.sfx.cableSnap();
            this.spawnBurst(this.player.x, this.player.y, "#ffbe55", 20);
            this.showBanner(
              "Winch cable SNAPPED! Re-attach to a valid node.",
              "danger",
              2.2
            );
          }
        }
      }

      const prevX = this.player.x;
      const prevY = this.player.y;
      const totalVX = moveX * CONFIG.PLAYER_SPEED + pullVX;
      const totalVY = moveY * CONFIG.PLAYER_SPEED + pullVY;
      const nextX = clamp(this.player.x + totalVX * dt, 24, WORLD_W - 24);
      const nextY = clamp(this.player.y + totalVY * dt, 24, WORLD_H - 24);

      if (isPulling) {
        this.player.x = nextX;
        this.player.y = nextY;
      } else {
        if (pointInAnyDock(this.player.x, this.player.y, this.level.docks)) {
          if (pointInAnyDock(nextX, this.player.y, this.level.docks)) {
            this.player.x = nextX;
          }
          if (pointInAnyDock(this.player.x, nextY, this.level.docks)) {
            this.player.y = nextY;
          }
        } else {
          const target = nearestPointOnDocks(
            this.player.x,
            this.player.y,
            this.level.docks
          );
          const dx = target.x - this.player.x;
          const dy = target.y - this.player.y;
          const d = Math.hypot(dx, dy);
          if (d > 1) {
            const step = Math.min(d, 260 * dt);
            this.player.x += (dx / d) * step;
            this.player.y += (dy / d) * step;
          }
        }
      }

      this.tutorial.movedDist += dist(prevX, prevY, this.player.x, this.player.y);

      // 3. Keyboard Star-Wheel Rotation (Q / E)
      const qDown = this.keys.has("KeyQ");
      const eDown = this.keys.has("KeyE");
      if (qDown !== eDown) {
        const activeNode = this.getActivePlanisphereNode();
        if (activeNode && !activeNode.solved) {
          const d = dist(this.player.x, this.player.y, activeNode.x, activeNode.y);
          if (d <= CONFIG.NODE_INTERACT_RADIUS) {
            const wheelIdx = clamp(
              this.selectedWheelIndex,
              0,
              activeNode.wheels.length - 1
            );
            const wheel = activeNode.wheels[wheelIdx];
            const dir = eDown ? 1 : -1;
            this.rotateWheel(activeNode, wheel, dir * CONFIG.WHEEL_ROTATE_SPEED * dt);
          }
        }
      }

      // 4. Shadow History & 3-Second Delayed Replay (Level 2)
      if (this.level.hasShadow) {
        this.updateShadow();
        if (this.state !== STATES.PLAYING) return;
      }

      // 5. Portal Entry Check
      if (this.level.portal.open) {
        const dPortal = dist(
          this.player.x,
          this.player.y,
          this.level.portal.x,
          this.level.portal.y
        );
        if (dPortal <= CONFIG.PORTAL_ENTRY_RADIUS) {
          this.enterPortal();
          return;
        }
      }

      // 6. Particles
      for (let i = this.particles.length - 1; i >= 0; i--) {
        const p = this.particles[i];
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.life -= dt;
        if (p.life <= 0) {
          this.particles.splice(i, 1);
        }
      }

      this.updateTutorialStep();
      this.updateHUD();
    }

    updateShadow() {
      this.shadowHistory.push({
        t: this.levelTime,
        x: this.player.x,
        y: this.player.y,
      });

      const pruneBefore = this.levelTime - CONFIG.SHADOW_HISTORY_KEEP;
      while (
        this.shadowHistory.length > 2 &&
        this.shadowHistory[1].t < pruneBefore
      ) {
        this.shadowHistory.shift();
      }

      if (this.levelTime < CONFIG.SHADOW_DELAY) {
        this.shadow.active = false;
        this.shadow.x = this.level.spawn.x;
        this.shadow.y = this.level.spawn.y;
        return;
      }

      this.shadow.active = true;
      const targetT = this.levelTime - CONFIG.SHADOW_DELAY;

      let s0 = this.shadowHistory[0];
      let s1 = this.shadowHistory[this.shadowHistory.length - 1];
      for (let i = 0; i < this.shadowHistory.length - 1; i++) {
        if (
          this.shadowHistory[i].t <= targetT &&
          this.shadowHistory[i + 1].t >= targetT
        ) {
          s0 = this.shadowHistory[i];
          s1 = this.shadowHistory[i + 1];
          break;
        }
      }

      const span = s1.t - s0.t;
      const alpha = span > 0.0001 ? clamp((targetT - s0.t) / span, 0, 1) : 0;
      this.shadow.x = s0.x + (s1.x - s0.x) * alpha;
      this.shadow.y = s0.y + (s1.y - s0.y) * alpha;

      if (
        dist(this.player.x, this.player.y, this.shadow.x, this.shadow.y) <=
        CONFIG.SHADOW_COLLISION_RADIUS
      ) {
        this.sfx.defeat();
        this.setState(STATES.DEFEAT);
      }
    }

    // =======================================================================
    // HUD & TUTORIAL UI UPDATES
    // =======================================================================
    updateHUD() {
      if (this.state !== STATES.PLAYING && this.state !== STATES.PAUSED) return;

      const solved = this.level.nodes.filter((n) => n.solved).length;
      const total = this.level.nodes.length;
      const activeNode = this.getActivePlanisphereNode();
      const nearNode =
        activeNode &&
        dist(this.player.x, this.player.y, activeNode.x, activeNode.y) <=
          CONFIG.NODE_INTERACT_RADIUS;

      this.ui.hudLevel.textContent = this.level.shortName;
      this.ui.hudSolved.textContent = `${solved} / ${total}`;
      this.ui.hudNode.textContent = activeNode ? activeNode.name : "None";

      if (activeNode && nearNode) {
        const w =
          activeNode.wheels[
            clamp(this.selectedWheelIndex, 0, activeNode.wheels.length - 1)
          ];
        this.ui.hudWheel.textContent = w
          ? `${w.name.replace(" Wheel", "")}${w.aligned ? " ✓" : ""}`
          : "—";
      } else {
        this.ui.hudWheel.textContent = "—";
      }

      if (this.level.portal.open) {
        this.ui.hudObjective.textContent =
          "Portal unlocked! Walk into the glowing Sky Portal.";
        this.ui.hudContext.textContent =
          "Walk into the portal on the upper dock (or press E next to it).";
      } else if (nearNode && !activeNode.solved) {
        this.ui.hudObjective.textContent = `Align ${activeNode.name}'s star-wheels`;
        this.ui.hudContext.textContent =
          "Q / E or drag a wheel ring to match the dashed constellation • Tab switches wheel";
      } else if (this.tetheredNodeIndex !== -1) {
        const tn = this.level.nodes[this.tetheredNodeIndex];
        this.ui.hudObjective.textContent = `Tethered to ${tn.name}`;
        this.ui.hudContext.textContent =
          "Hold Left Mouse Button or Space to pull • Right-click / Esc to release";
      } else {
        this.ui.hudObjective.textContent =
          total === 1
            ? "Attach your tether to the Lyra Winch"
            : `Solve all ${total} planisphere nodes (${solved}/${total})`;
        this.ui.hudContext.textContent =
          "Left-click a glowing brass planisphere node to attach your winch tether";
      }

      if (this.tetheredNodeIndex !== -1) {
        this.ui.hudTether.textContent = `Tether: ${this.level.nodes[this.tetheredNodeIndex].name}`;
        this.ui.hudTether.className = "hud-pill connected";
      } else {
        this.ui.hudTether.textContent = "Tether: Off";
        this.ui.hudTether.className = "hud-pill";
      }

      if (this.level.hasCableSnap) {
        this.ui.hudCable.classList.remove("hidden");
        if (this.cableCooldown > 0) {
          this.ui.hudCable.textContent = "Cable: SNAPPED!";
          this.ui.hudCable.className = "hud-pill danger";
        } else {
          const pct = Math.round(this.cableIntegrity);
          this.ui.hudCable.textContent = `Cable: ${pct}%`;
          this.ui.hudCable.className =
            pct <= CONFIG.CABLE_WARN_THRESHOLD ? "hud-pill warn" : "hud-pill";
        }
      } else {
        this.ui.hudCable.classList.add("hidden");
      }

      if (this.level.hasShadow) {
        this.ui.hudShadow.classList.remove("hidden");
        if (this.shadow.active) {
          const dShadow = Math.round(
            dist(this.player.x, this.player.y, this.shadow.x, this.shadow.y)
          );
          this.ui.hudShadow.textContent = `Shadow: ${dShadow}px`;
          this.ui.hudShadow.className =
            dShadow < 115 ? "hud-pill danger" : "hud-pill warn";
        } else {
          const rem = Math.max(0, CONFIG.SHADOW_DELAY - this.levelTime).toFixed(1);
          this.ui.hudShadow.textContent = `Shadow in ${rem}s`;
          this.ui.hudShadow.className = "hud-pill";
        }
      } else {
        this.ui.hudShadow.classList.add("hidden");
      }

      // Level 1 Sequential Tutorial Card
      if (this.levelIndex === 0) {
        const steps = {
          1: [
            "Step 1 of 6",
            "Move Your Explorer",
            "Press W, A, S, D or the Arrow keys to walk across the floating cloud dock.",
          ],
          2: [
            "Step 2 of 6",
            "Attach Your Winch Tether",
            "Left-click the glowing brass Lyra Winch in the center to fire your harpoon tether.",
          ],
          3: [
            "Step 3 of 6",
            "Pull Yourself to the Winch",
            "Hold the Left Mouse Button or Spacebar to reel yourself into the planisphere ring.",
          ],
          4: [
            "Step 4 of 6",
            "Align the Outer Wheel (Gold)",
            "Press Q / E—or drag the gold Outer Wheel with your mouse—until its gold stars lock into the dashed sockets.",
          ],
          5: [
            "Step 5 of 6",
            "Align the Inner Wheel (Cyan)",
            "Press Tab (or click the Inner Wheel), then rotate with Q / E or mouse drag to complete the constellation.",
          ],
          6: [
            "Step 6 of 6",
            "Enter the Sky Portal",
            "Portal unlocked! Walk into the glowing cyan Sky Portal (or press E next to it) to reach Level 2.",
          ],
        };
        const [badge, title, body] = steps[this.tutorial.step] || steps[1];
        this.ui.tutorialBadge.textContent = badge;
        this.ui.tutorialTitle.textContent = title;
        this.ui.tutorialBody.textContent = body;
      }

      // Level 2 Node Checklist
      if (this.levelIndex === 1 && this.ui.l2NodeList) {
        this.ui.l2NodeList.innerHTML = this.level.nodes
          .map(
            (n) =>
              `<li class="${n.solved ? "solved" : ""}"><span>${n.name}</span><span>${
                n.solved ? "✓" : "○"
              }</span></li>`
          )
          .join("");
      }
    }

    // =======================================================================
    // RENDERING
    // =======================================================================
    render() {
      const ctx = this.ctx;
      const { width, height, dpr, scale, offsetX, offsetY } = this.view;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // 1. Full-Bleed Celestial Sky (no black margins on any laptop aspect ratio)
      const skyGrad = ctx.createLinearGradient(0, 0, 0, height);
      if (this.levelIndex === 0) {
        skyGrad.addColorStop(0, "#071530");
        skyGrad.addColorStop(0.5, "#0d2854");
        skyGrad.addColorStop(1, "#153f6e");
      } else {
        skyGrad.addColorStop(0, "#060d24");
        skyGrad.addColorStop(0.5, "#111b44");
        skyGrad.addColorStop(1, "#1c2252");
      }
      ctx.fillStyle = skyGrad;
      ctx.fillRect(0, 0, width, height);

      // Subtle turquoise & cyan aurora glow
      const aurora = ctx.createRadialGradient(
        width * 0.65,
        height * 0.25,
        20,
        width * 0.65,
        height * 0.25,
        Math.max(width, height) * 0.6
      );
      aurora.addColorStop(0, "rgba(45, 212, 191, 0.14)");
      aurora.addColorStop(0.5, "rgba(92, 225, 230, 0.06)");
      aurora.addColorStop(1, "rgba(92, 225, 230, 0)");
      ctx.fillStyle = aurora;
      ctx.fillRect(0, 0, width, height);

      // Full-bleed twinkling starfield
      for (const s of this.stars) {
        const alpha =
          0.35 + 0.55 * Math.sin(this.ambientTime * s.speed + s.twinkle);
        ctx.fillStyle = s.cyan
          ? `rgba(140, 245, 250, ${alpha.toFixed(2)})`
          : `rgba(220, 238, 255, ${alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(s.nx * width, s.ny * height, s.r, 0, Math.PI * 2);
        ctx.fill();
      }

      // 2. Transform into 1280x720 World Space (preserving aspect ratio)
      ctx.translate(offsetX, offsetY);
      ctx.scale(scale, scale);

      // Distant Sky-Whales & Turquoise Cloud Banks
      for (const w of this.whales) {
        this.drawSkyWhale(ctx, w);
      }
      this.drawClouds(ctx);

      // Floating Cloud Docks
      this.drawDocks(ctx);

      // Portal
      this.drawPortal(ctx);

      // Planisphere Nodes & Star-Wheels
      for (let i = 0; i < this.level.nodes.length; i++) {
        this.drawPlanisphereNode(ctx, this.level.nodes[i], i);
      }

      // Winch Tether Cable
      this.drawTether(ctx);

      // Shadow Hazard & Trail (Level 2)
      if (this.level.hasShadow) {
        this.drawShadow(ctx);
      }

      // Player
      this.drawPlayer(ctx);

      // Level 1 Tutorial On-Canvas Beacon
      if (this.state === STATES.PLAYING && this.levelIndex === 0) {
        this.drawTutorialBeacon(ctx);
      }

      // Particles
      for (const p of this.particles) {
        ctx.globalAlpha = clamp(p.life / p.maxLife, 0, 1);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      ctx.restore();
    }

    drawSkyWhale(ctx, w) {
      ctx.save();
      const bob = Math.sin(this.ambientTime * 0.75 + w.phase) * 9;
      ctx.translate(w.x, w.y + bob);
      ctx.scale(w.scale, w.scale);

      // Main silhouette
      ctx.fillStyle =
        this.levelIndex === 0
          ? "rgba(18, 48, 86, 0.78)"
          : "rgba(22, 32, 74, 0.76)";

      ctx.beginPath();
      ctx.moveTo(-130, 2);
      ctx.quadraticCurveTo(-55, -52, 65, -32);
      ctx.quadraticCurveTo(145, -16, 168, 8);
      ctx.quadraticCurveTo(120, 38, 18, 34);
      ctx.quadraticCurveTo(-72, 30, -130, 2);
      ctx.fill();

      // Dorsal fin
      ctx.beginPath();
      ctx.moveTo(-15, -36);
      ctx.quadraticCurveTo(-28, -60, -5, -52);
      ctx.lineTo(12, -33);
      ctx.closePath();
      ctx.fill();

      // Pectoral flipper
      ctx.beginPath();
      ctx.moveTo(45, 22);
      ctx.quadraticCurveTo(22, 54, -8, 46);
      ctx.quadraticCurveTo(15, 28, 28, 22);
      ctx.closePath();
      ctx.fill();

      // Tail fluke
      ctx.beginPath();
      ctx.moveTo(-124, 2);
      ctx.lineTo(-176, -26);
      ctx.lineTo(-155, 2);
      ctx.lineTo(-176, 26);
      ctx.closePath();
      ctx.fill();

      // Bioluminescent markings
      ctx.fillStyle = "rgba(92, 225, 230, 0.52)";
      [-45, -5, 35, 75, 110].forEach((bx, idx) => {
        ctx.beginPath();
        ctx.arc(bx, -4 + (idx % 2) * 7, 3.2, 0, Math.PI * 2);
        ctx.fill();
      });

      ctx.restore();
    }

    drawClouds(ctx) {
      for (const c of this.clouds) {
        const grad = ctx.createRadialGradient(
          c.x,
          c.y - c.ry * 0.25,
          c.ry * 0.2,
          c.x,
          c.y,
          c.rx
        );
        if (this.levelIndex === 0) {
          grad.addColorStop(0, "rgba(110, 225, 235, 0.2)");
          grad.addColorStop(0.6, "rgba(72, 168, 214, 0.11)");
          grad.addColorStop(1, "rgba(72, 168, 214, 0)");
        } else {
          grad.addColorStop(0, "rgba(145, 165, 235, 0.16)");
          grad.addColorStop(0.6, "rgba(95, 115, 190, 0.08)");
          grad.addColorStop(1, "rgba(95, 115, 190, 0)");
        }
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.ellipse(c.x, c.y, c.rx, c.ry, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    drawDocks(ctx) {
      for (const d of this.level.docks) {
        // Fluffy turquoise/ice-blue cloud cushion beneath each dock
        ctx.fillStyle =
          this.levelIndex === 0
            ? "rgba(100, 218, 232, 0.18)"
            : "rgba(130, 178, 235, 0.14)";
        ctx.beginPath();
        ctx.roundRect(d.x - 10, d.y + 10, d.w + 20, d.h + 8, 20);
        ctx.fill();

        // Outer timber/stone hull
        const grad = ctx.createLinearGradient(d.x, d.y, d.x, d.y + d.h);
        grad.addColorStop(0, this.levelIndex === 0 ? "#24436e" : "#262d57");
        grad.addColorStop(1, this.levelIndex === 0 ? "#162b4a" : "#161a38");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.roundRect(d.x, d.y, d.w, d.h, 14);
        ctx.fill();

        // Warm brass rim
        ctx.strokeStyle = "rgba(218, 170, 82, 0.72)";
        ctx.lineWidth = 3;
        ctx.stroke();

        // Inner deck plank lines
        ctx.strokeStyle = "rgba(190, 230, 255, 0.08)";
        ctx.lineWidth = 1;
        for (let px = d.x + 28; px < d.x + d.w - 10; px += 28) {
          ctx.beginPath();
          ctx.moveTo(px, d.y + 7);
          ctx.lineTo(px, d.y + d.h - 7);
          ctx.stroke();
        }

        // Brass corner bollards
        const corners = [
          [d.x + 10, d.y + 10],
          [d.x + d.w - 10, d.y + 10],
          [d.x + 10, d.y + d.h - 10],
          [d.x + d.w - 10, d.y + d.h - 10],
        ];
        ctx.fillStyle = "#d4a34b";
        for (const [cx, cy] of corners) {
          ctx.beginPath();
          ctx.arc(cx, cy, 4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    drawPortal(ctx) {
      const p = this.level.portal;
      ctx.save();
      ctx.translate(p.x, p.y);

      if (p.open) {
        const pulse = 0.8 + 0.2 * Math.sin(this.ambientTime * 4.5);

        // Expanding outer aura
        const outerGlow = ctx.createRadialGradient(
          0,
          0,
          8,
          0,
          0,
          CONFIG.PORTAL_RADIUS * 1.9
        );
        outerGlow.addColorStop(0, "rgba(92, 225, 230, 0.45)");
        outerGlow.addColorStop(1, "rgba(92, 225, 230, 0)");
        ctx.fillStyle = outerGlow;
        ctx.beginPath();
        ctx.arc(0, 0, CONFIG.PORTAL_RADIUS * 1.9, 0, Math.PI * 2);
        ctx.fill();

        // Swirling vortex core
        const radGrad = ctx.createRadialGradient(
          0,
          0,
          4,
          0,
          0,
          CONFIG.PORTAL_RADIUS
        );
        radGrad.addColorStop(0, "#ffffff");
        radGrad.addColorStop(0.45, `rgba(92, 225, 230, ${(0.82 * pulse).toFixed(2)})`);
        radGrad.addColorStop(1, "rgba(45, 212, 191, 0.15)");
        ctx.fillStyle = radGrad;
        ctx.beginPath();
        ctx.arc(0, 0, CONFIG.PORTAL_RADIUS - 2, 0, Math.PI * 2);
        ctx.fill();

        // Rotating rune ring
        ctx.strokeStyle = "#9bf6ff";
        ctx.lineWidth = 3.5;
        ctx.beginPath();
        ctx.arc(0, 0, CONFIG.PORTAL_RADIUS, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = "#f5ce82";
        ctx.lineWidth = 2;
        ctx.setLineDash([8, 8]);
        ctx.beginPath();
        ctx.arc(
          0,
          0,
          CONFIG.PORTAL_RADIUS + 8,
          this.ambientTime * 0.9,
          this.ambientTime * 0.9 + Math.PI * 2
        );
        ctx.stroke();
        ctx.setLineDash([]);

        const nearPortal =
          dist(this.player.x, this.player.y, p.x, p.y) <=
          CONFIG.PORTAL_INTERACT_E_RADIUS;

        ctx.fillStyle = "#9bf6ff";
        ctx.font = "bold 13px Segoe UI, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("PORTAL UNLOCKED", 0, -CONFIG.PORTAL_RADIUS - 16);

        ctx.fillStyle = "#eefaff";
        ctx.font = "600 11.5px Segoe UI, sans-serif";
        ctx.fillText(
          nearPortal ? "Walk in or press [E]" : "Walk in to enter",
          0,
          CONFIG.PORTAL_RADIUS + 20
        );
      } else {
        ctx.fillStyle = "rgba(12, 22, 46, 0.78)";
        ctx.beginPath();
        ctx.arc(0, 0, CONFIG.PORTAL_RADIUS, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = "rgba(212, 163, 75, 0.45)";
        ctx.lineWidth = 3.5;
        ctx.stroke();

        ctx.fillStyle = "#9fb7d4";
        ctx.font = "bold 11.5px Segoe UI, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("PORTAL LOCKED", 0, -CONFIG.PORTAL_RADIUS - 12);
      }

      ctx.restore();
    }

    drawPlanisphereNode(ctx, node, nodeIndex) {
      const isSelected = this.selectedNodeIndex === nodeIndex;
      const isTethered = this.tetheredNodeIndex === nodeIndex;
      const isHovered = this.hoveredNodeIndex === nodeIndex;
      const playerNear =
        dist(this.player.x, this.player.y, node.x, node.y) <=
        CONFIG.NODE_INTERACT_RADIUS;

      ctx.save();
      ctx.translate(node.x, node.y);

      // Interaction zone ring when near
      if (playerNear && !node.solved) {
        ctx.strokeStyle = "rgba(92, 225, 230, 0.32)";
        ctx.lineWidth = 1.8;
        ctx.setLineDash([6, 6]);
        ctx.beginPath();
        ctx.arc(0, 0, CONFIG.NODE_INTERACT_RADIUS, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Outer brass housing
      const outerR = node.wheels[0].radius + 16;
      ctx.fillStyle = "rgba(9, 18, 40, 0.92)";
      ctx.beginPath();
      ctx.arc(0, 0, outerR, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = node.solved
        ? "#5ce1e6"
        : isTethered || isHovered
        ? "#f5ce82"
        : isSelected
        ? "#d4a34b"
        : "rgba(212, 163, 75, 0.55)";
      ctx.lineWidth = isSelected || isTethered || isHovered ? 3.5 : 2.2;
      ctx.stroke();

      // Degree tick marks on housing rim
      ctx.strokeStyle = "rgba(245, 206, 130, 0.35)";
      ctx.lineWidth = 1.2;
      for (let t = 0; t < 24; t++) {
        const a = (t / 24) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * (outerR - 6), Math.sin(a) * (outerR - 6));
        ctx.lineTo(Math.cos(a) * (outerR - 1), Math.sin(a) * (outerR - 1));
        ctx.stroke();
      }

      // Faint dashed target constellation preview so beginners see the goal shape
      if (!node.solved) {
        ctx.strokeStyle = "rgba(92, 225, 230, 0.24)";
        ctx.lineWidth = 1.6;
        ctx.setLineDash([4, 4]);
        for (const [wA, sA, wB, sB] of node.constellationEdges) {
          const wheelA = node.wheels[wA];
          const wheelB = node.wheels[wB];
          const a1 = wheelA.targetAngle + wheelA.stars[sA];
          const a2 = wheelB.targetAngle + wheelB.stars[sB];
          ctx.beginPath();
          ctx.moveTo(Math.cos(a1) * wheelA.radius, Math.sin(a1) * wheelA.radius);
          ctx.lineTo(Math.cos(a2) * wheelB.radius, Math.sin(a2) * wheelB.radius);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      // Draw each star-wheel mask
      node.wheels.forEach((wheel, wIdx) => {
        const wheelSelected =
          playerNear && isSelected && this.selectedWheelIndex === wIdx;
        const isOuter = wheel.kind === "outer";

        // Target sockets (fixed at targetAngle)
        for (const localStarAngle of wheel.stars) {
          const ta = wheel.targetAngle + localStarAngle;
          const sx = Math.cos(ta) * wheel.radius;
          const sy = Math.sin(ta) * wheel.radius;

          ctx.strokeStyle = wheel.aligned
            ? "#5ce1e6"
            : isOuter
            ? "rgba(245, 206, 130, 0.8)"
            : "rgba(92, 225, 230, 0.8)";
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.arc(sx, sy, 9, 0, Math.PI * 2);
          ctx.stroke();
        }

        // Rotating wheel ring (Gold for Outer, Turquoise/Lavender for Inner)
        ctx.strokeStyle = wheel.aligned
          ? "#5ce1e6"
          : wheelSelected
          ? isOuter
            ? "#ffd97d"
            : "#8be9fd"
          : isOuter
          ? "rgba(212, 163, 75, 0.65)"
          : "rgba(169, 155, 212, 0.72)";
        ctx.lineWidth = wheelSelected ? 4.5 : 2.6;
        ctx.beginPath();
        ctx.arc(0, 0, wheel.radius, 0, Math.PI * 2);
        ctx.stroke();

        // Rotating star markers on the wheel
        for (const localStarAngle of wheel.stars) {
          const sa = wheel.angle + localStarAngle;
          const sx = Math.cos(sa) * wheel.radius;
          const sy = Math.sin(sa) * wheel.radius;

          ctx.fillStyle = wheel.aligned
            ? "#9bf6ff"
            : isOuter
            ? "#f5ce82"
            : "#a99bd4";
          ctx.beginPath();
          ctx.arc(sx, sy, 5.5, 0, Math.PI * 2);
          ctx.fill();
        }
      });

      // Solved constellation lines
      if (node.solved) {
        ctx.strokeStyle = "#5ce1e6";
        ctx.lineWidth = 2.6;
        ctx.shadowColor = "#5ce1e6";
        ctx.shadowBlur = 12;
        for (const [wA, sA, wB, sB] of node.constellationEdges) {
          const wheelA = node.wheels[wA];
          const wheelB = node.wheels[wB];
          const a1 = wheelA.angle + wheelA.stars[sA];
          const a2 = wheelB.angle + wheelB.stars[sB];
          ctx.beginPath();
          ctx.moveTo(Math.cos(a1) * wheelA.radius, Math.sin(a1) * wheelA.radius);
          ctx.lineTo(Math.cos(a2) * wheelB.radius, Math.sin(a2) * wheelB.radius);
          ctx.stroke();
        }
        ctx.shadowBlur = 0;
      }

      // Center winch hub
      ctx.fillStyle = node.solved ? "#5ce1e6" : "#d4a34b";
      ctx.beginPath();
      ctx.arc(0, 0, 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#081229";
      ctx.beginPath();
      ctx.arc(0, 0, 4.8, 0, Math.PI * 2);
      ctx.fill();

      // Node Label & Status
      ctx.font = "bold 12.5px Segoe UI, sans-serif";
      ctx.textAlign = "center";
      ctx.fillStyle = node.solved ? "#9bf6ff" : "#f0f6ff";
      const statusTxt = node.solved ? `${node.name} ✓` : node.name;
      ctx.fillText(statusTxt, 0, -outerR - 11);

      if (isHovered && this.tetheredNodeIndex !== nodeIndex) {
        ctx.font = "600 11px Segoe UI, sans-serif";
        ctx.fillStyle = "#f5ce82";
        ctx.fillText("Click to Tether", 0, outerR + 16);
      }

      ctx.restore();
    }

    drawTether(ctx) {
      if (this.tetheredNodeIndex === -1) return;
      const node = this.level.nodes[this.tetheredNodeIndex];
      const warn =
        this.level.hasCableSnap &&
        this.cableIntegrity <= CONFIG.CABLE_WARN_THRESHOLD;

      ctx.save();
      if (warn) {
        const flash = Math.sin(this.ambientTime * 24) > 0;
        ctx.strokeStyle = flash ? "#ff6b6b" : "#ffbe55";
        ctx.lineWidth = 3.8;
      } else {
        ctx.strokeStyle = "#f5ce82";
        ctx.lineWidth = 2.8;
      }

      ctx.beginPath();
      ctx.moveTo(this.player.x, this.player.y);
      ctx.lineTo(node.x, node.y);
      ctx.stroke();

      ctx.strokeStyle = warn
        ? "rgba(255, 107, 107, 0.35)"
        : "rgba(92, 225, 230, 0.32)";
      ctx.lineWidth = 7;
      ctx.stroke();

      // Level 2 Cable Tension Bar near player
      if (this.level.hasCableSnap) {
        const barW = 46;
        const barH = 6;
        const bx = this.player.x - barW / 2;
        const by = this.player.y - CONFIG.PLAYER_RADIUS - 16;
        ctx.fillStyle = "rgba(8, 16, 36, 0.85)";
        ctx.fillRect(bx - 1, by - 1, barW + 2, barH + 2);
        ctx.fillStyle = warn ? "#ff6b6b" : "#5ce1e6";
        ctx.fillRect(bx, by, (barW * clamp(this.cableIntegrity, 0, 100)) / 100, barH);
      }
      ctx.restore();
    }

    drawShadow(ctx) {
      // Draw recent shadow path breadcrumbs so 3s replay is visually obvious
      if (this.shadow.active && this.shadowHistory.length > 2) {
        const targetT = this.levelTime - CONFIG.SHADOW_DELAY;
        ctx.save();
        ctx.strokeStyle = "rgba(165, 95, 240, 0.25)";
        ctx.lineWidth = 3;
        ctx.beginPath();
        let started = false;
        for (const s of this.shadowHistory) {
          if (s.t >= targetT - 0.8 && s.t <= targetT) {
            if (!started) {
              ctx.moveTo(s.x, s.y);
              started = true;
            } else {
              ctx.lineTo(s.x, s.y);
            }
          }
        }
        if (started) ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      ctx.translate(this.shadow.x, this.shadow.y);

      if (!this.shadow.active) {
        const progress = clamp(this.levelTime / CONFIG.SHADOW_DELAY, 0, 1);
        ctx.strokeStyle = "rgba(180, 120, 255, 0.72)";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(0, 0, 22, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress);
        ctx.stroke();
        ctx.fillStyle = "rgba(20, 12, 38, 0.65)";
        ctx.beginPath();
        ctx.arc(0, 0, 16, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const pulse = 1 + 0.12 * Math.sin(this.ambientTime * 7);
        const grad = ctx.createRadialGradient(
          0,
          0,
          4,
          0,
          0,
          CONFIG.SHADOW_COLLISION_RADIUS * 1.5 * pulse
        );
        grad.addColorStop(0, "rgba(10, 6, 22, 0.96)");
        grad.addColorStop(0.55, "rgba(48, 18, 76, 0.82)");
        grad.addColorStop(1, "rgba(10, 6, 22, 0)");

        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(0, 0, CONFIG.SHADOW_COLLISION_RADIUS * 1.5 * pulse, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = "#ff6b6b";
        ctx.beginPath();
        ctx.arc(-5, -3, 2.7, 0, Math.PI * 2);
        ctx.arc(5, -3, 2.7, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = "rgba(255, 107, 107, 0.5)";
        ctx.lineWidth = 1.6;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.arc(0, 0, CONFIG.SHADOW_COLLISION_RADIUS, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.restore();
    }

    drawPlayer(ctx) {
      ctx.save();
      ctx.translate(this.player.x, this.player.y);

      ctx.fillStyle = "rgba(92, 225, 230, 0.22)";
      ctx.beginPath();
      ctx.arc(0, 0, CONFIG.PLAYER_RADIUS + 7, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#d6ecff";
      ctx.strokeStyle = "#f5ce82";
      ctx.lineWidth = 2.8;
      ctx.beginPath();
      ctx.arc(0, 0, CONFIG.PLAYER_RADIUS, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = "#5ce1e6";
      ctx.beginPath();
      ctx.arc(0, 0, 5.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.rotate(this.player.facing);
      ctx.fillStyle = "#f5ce82";
      ctx.beginPath();
      ctx.moveTo(CONFIG.PLAYER_RADIUS + 6, 0);
      ctx.lineTo(CONFIG.PLAYER_RADIUS - 4, -5.5);
      ctx.lineTo(CONFIG.PLAYER_RADIUS - 4, 5.5);
      ctx.closePath();
      ctx.fill();

      ctx.restore();
    }

    drawTutorialBeacon(ctx) {
      const node = this.level.nodes[0];
      const portal = this.level.portal;
      const pulse = 0.55 + 0.45 * Math.sin(this.ambientTime * 5);

      let tx = null;
      let ty = null;
      let tr = 0;
      let color = "#5ce1e6";

      if (this.tutorial.step === 2 || this.tutorial.step === 3) {
        tx = node.x;
        ty = node.y;
        tr = 112 + pulse * 8;
        color = "#f5ce82";
      } else if (this.tutorial.step === 4) {
        tx = node.x;
        ty = node.y;
        tr = node.wheels[0].radius + 4 + pulse * 3;
        color = "#f5ce82";
      } else if (this.tutorial.step === 5) {
        tx = node.x;
        ty = node.y;
        tr = node.wheels[1].radius + 4 + pulse * 3;
        color = "#5ce1e6";
      } else if (this.tutorial.step === 6) {
        tx = portal.x;
        ty = portal.y;
        tr = CONFIG.PORTAL_RADIUS + 14 + pulse * 8;
        color = "#5ce1e6";
      }

      if (tx === null) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.45 + 0.4 * pulse;
      ctx.lineWidth = 2.5;
      ctx.setLineDash([8, 6]);
      ctx.beginPath();
      ctx.arc(tx, ty, tr, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  window.addEventListener("DOMContentLoaded", () => {
    window.__harpoonGame = new HarpoonPlanisphereGame();
  });
})();
