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