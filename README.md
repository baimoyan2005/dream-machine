# Dream Machine

Describe the game you wish existed. A Pollinations text model designs it, a
deterministic engine makes it playable, and the link you share replays the same
game for anyone who opens it.

Built for [Pollinations Quest #20021 — "Describe a game, get a playable game"](https://github.com/pollinations/pollinations/issues/20021).

[![Made with pollinations.ai](https://raw.githubusercontent.com/pollinations/pollinations/main/packages/ui/src/brand/badge-made-with.svg)](https://pollinations.ai/?ref=badge)

Live: https://wbapp-cnlgzxkpipnz1y9lxpef0j.app.workbuddy.host/?sharecode=EZQ6QXBW74

![Dream Machine running a forged game](.submission/screenshot.png)

## Why it is built this way

Asking a language model to emit a whole HTML5 game is the obvious route, and it
is the one that breaks in public: one stray token and the page is blank, one
hallucinated API and the game is unplayable, and two visitors opening the same
shared link get two different games.

Dream Machine splits the job instead:

| Stage | Who does it | What is produced |
| --- | --- | --- |
| 1. Wish | the player | one sentence |
| 2. Design | a Pollinations text model | a **game spec** — JSON data, never code |
| 3. Validate | `normaliseSpec()` | the same spec, clamped into playable ranges |
| 4. Play | `Game` (this repo) | a deterministic canvas run |
| 5. Share | the URL fragment | the spec itself, so the link is the game |

Because the model produces data and the engine is fixed, a malformed or
adversarial completion degrades into a *playable* game rather than a broken
page. And because the spec travels in the link, "share this game" shares the
exact same game — a fair challenge, not a reroll.

## What the model is allowed to say

The contract is fixed and versioned in `app.js` (`SPEC_SHAPE` / `RULES`):

```json
{
  "title": "…",
  "tagline": "…",
  "archetype": "dodge | shoot | collect | runner",
  "hero": { "name": "…", "sprite": "…" },
  "goal": "…",
  "instructions": "…",
  "entities": [
    { "name": "…", "role": "hazard | target | powerup",
      "sprite": "…", "speed": 1.0, "size": 1.0, "points": 10, "weight": 3 }
  ],
  "level": { "name": "…", "gravity": 0.5, "spawnRate": 1.2, "scrollSpeed": 3.0 },
  "palette": ["#0b1026", "#1b2a5b", "#4dd0e1", "#ffd166", "#ef476f"],
  "winCondition": "…",
  "loseCondition": "…"
}
```

Every field is then repaired rather than trusted:

- `archetype` outside the four known loops collapses to `dodge`.
- strings are whitespace-collapsed and length-capped.
- `speed` → 0.4–3.0, `size` → 0.6–1.8, `points` → 1–200, `weight` → 1–10.
- `gravity` → 0.1–3, `spawnRate` → 0.35–8, `scrollSpeed` → 0.5–9.
- `palette` must be five `#rrggbb` values, padded from a default ramp.
- at least one hazard and one non-hazard are guaranteed, so a run is always
  winnable in principle and always dangerous in practice.

## The four loops

| Archetype | Player | Hazards | Scoring |
| --- | --- | --- | --- |
| `dodge` | vertical/horizontal movement | fall from the top | score for survival, three lives |
| `shoot` | movement + fire | enter from the sides | destroying hazards |
| `collect` | movement | drift in | gathering targets, powerups restore a life |
| `runner` | jump on platforms | scroll in from the right | coins along the run |

Controls are identical everywhere: arrow keys or WASD, space to fire/jump, or
drag with the pointer. Nothing needs a manual.

## Art

Sprites and the title card come from Pollinations image generation, seeded from
the spec text (`seedFrom(spec.title + spec.tagline)`), so the same spec always
resolves to the same art. Art is strictly decorative: if a request fails, is
rate-limited, or the visitor has not connected, the engine draws vector shapes
and the game still plays. That fallback is what makes the first visit work on a
free balance.

## Paying from the visitor's own balance

The app holds no keys. `@pollinations/ui`'s `<polli-connect>` runs the OAuth
flow and hands back a scoped `sk_…` key held in `sessionStorage`, which is used
for the text and image calls. A run therefore spends from that visitor's own
Pollen balance, per
[Pollinations Pay](https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_POLLEN.md).

Without connecting, the app is still fully usable: four seed games load
instantly, and any `#g=…` share link plays. Only *forging a new game* and
*painting sprites* need a key, because those are the only two things that call
a model.

## Files

```
index.html      markup, Pollinations Connect, badge
styles.css      theme driven by the spec palette (CSS custom properties)
app.js          spec contract, validator, engine, share encoding, UI
test/spec.test.mjs   headless checks: validation, JSON recovery, share
                     round-trip, and a 10-second simulation of all four loops
```

There is no build step and no dependency to install. Open `index.html`.

## Verify it yourself

```bash
node test/spec.test.mjs
```

Twelve checks run without a browser or a key:

```
spec validation
  ok  untrusted input cannot escape the contract
  ok  entity numbers are clamped into playable ranges
  ok  every seed spec survives validation unchanged in shape
json extraction
  ok  fenced json is unwrapped
  ok  json surrounded by prose is recovered
  ok  non-json returns null instead of throwing
share links
  ok  spec round-trips through the url fragment
  ok  unicode and symbols survive the round trip
  ok  a malformed fragment degrades to null
engine
  ok  seeded art urls are stable per prompt
  ok  the simulation advances and scores without a browser
  ok  hazards cost a life and can end the run
```

The engine check drives `Game.update()` for 600 ticks in each of the four
archetypes and asserts that enemies spawn, the clock advances, and the player
stays inside the playfield — the same code path the browser runs, with a stubbed
canvas.

## Prompt used to forge a game

```
Player wish: <your sentence>

Return one JSON object with exactly this shape:
{ …SPEC_SHAPE… }

Rules:
- Pick exactly one archetype and make every entity fit it.
- …
```

`temperature: 0.9`, `response_format: { type: "json_object" }`,
model `openai/gpt-5.4-nano` (free tier, `paid_only: false`).
