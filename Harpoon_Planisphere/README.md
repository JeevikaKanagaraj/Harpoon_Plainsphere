# Harpoon Planisphere

A 2D celestial adventure-puzzle browser game built with HTML5 Canvas, CSS, and vanilla JavaScript.

## Gameplay Objective

Explore floating cloud docks moored around distant sky-whales. Attach your mechanical winch-tether to brass planisphere nodes, pull yourself across the docks, and rotate concentric star-wheel masks to align lost constellations:

- **Level 1 — Calm Sky-Whale Docks:** Learn to attach, pull, and release the winch tether, rotate the two star-wheel masks on the Lyra Winch, and enter the unlocked Sky Portal.
- **Level 2 — Fractured Sky-Whale Docks:** Solve all three planisphere nodes (*Cetus Anchor*, *Vela Drum*, and *Cygnus Crown*) to unlock the final portal while outmaneuvering your **3-second delayed shadow** and managing **winch cable tension** (cables snap if overstrained and must be reconnected).

## How to Run Locally

You can open `index.html` directly in a desktop browser, or serve the folder over a local HTTP server:

```powershell
python -m http.server 8080
```

Then open `http://localhost:8080` in your browser.

## Controls

- **Move:** `W` `A` `S` `D` or `Arrow` keys
- **Attach Tether:** Left-click a brass planisphere node within range
- **Pull Towards Node:** Hold Left Mouse Button or `Space` while tethered
- **Select Star-Wheel:** `Tab`, `1` / `2`, or click a wheel ring when near a node
- **Rotate Star-Wheel:** `Q` (counter-clockwise) / `E` (clockwise), or drag the wheel directly with the mouse
- **Release Tether / Cancel:** Right-click or `Esc`
- **Pause / Resume:** `P`
- **Restart Level:** `R`
- **Mute / Unmute Sound:** `M`
- **Start / Continue:** `Enter`

## File Overview

- `index.html`: Game canvas, HUD elements, and state overlays (Start, Instructions, Pause, Level Complete, Victory, Defeat).
- `style.css`: Responsive 16:9 stage scaling, celestial palette, HUD styling, and overlay layout.
- `game.js`: Game loop, input handling, dock collision, winch-tether physics, star-wheel rotation and deterministic constellation detection, 3-second timestamped shadow replay, cable snap/reconnection, Web Audio synthesizer, and Canvas rendering.
- `README.md`: Project documentation.

## Known Limitations

- Designed for desktop mouse and keyboard input.
- Sound effects are synthesized via Web Audio API and require an initial user interaction (click or keypress) to unlock browser audio playback.
