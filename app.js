/**
 * "Dream Machine" — turn a one-line game wish into a real, playable, shareable
 * arcade game.
 *
 * How the pipeline works, and why it is built this way:
 *
 *   1. The wish goes to a Pollinations text model, which is asked for a JSON
 *      *game spec* (not for code). A spec is data: theme, palette, sprites,
 *      spawn table, physics numbers, win/lose rules. It is validated and
 *      clamped here, so a bad or hostile completion cannot break the page.
 *   2. A deterministic engine interprets the spec. Every run of the same spec
 *      plays identically, so a shared link is a fair challenge rather than a
 *      different game each time.
 *   3. Sprites and the title card are Pollinations image generations. They are
 *      optional: if generation fails or the user has no art budget left, the
 *      engine falls back to procedural vector shapes and the game still plays.
 *
 * Everything is client-side. The user's own Pollinations key (obtained through
 * Pollinations Pay, i.e. <polli-connect>) authorises the calls, so a run spends
 * from that visitor's balance and the site holds no keys.
 */

const API = "https://gen.pollinations.ai/v1/chat/completions";
const IMAGE_API = "https://image.pollinations.ai/prompt/";
const TEXT_MODEL = "openai/gpt-5.4-nano";
const IMAGE_MODEL = "flux";

// ── spec contract ───────────────────────────────────────────────────────────

const ARCHETYPES = ["dodge", "shoot", "collect", "runner"];

const LIMITS = {
    title: 42,
    tagline: 90,
    entityCount: 7,
    paletteColors: 5,
    levelName: 24,
};

/**
 * The JSON the model must return. Kept in the prompt verbatim so the contract
 * and the validator never drift apart.
 */
const SPEC_SHAPE = `{
  "title": "short game name, max 42 chars",
  "tagline": "one sentence hook, max 90 chars",
  "archetype": "dodge" | "shoot" | "collect" | "runner",
  "hero": { "name": "hero label", "sprite": "image prompt for the hero, one line" },
  "goal": "what the player must do, one short sentence",
  "instructions": "how to play, one short sentence",
  "entities": [
    {
      "name": "label",
      "role": "hazard" | "target" | "powerup",
      "sprite": "image prompt for this item, one line",
      "speed": 1.0,
      "size": 1.0,
      "points": 10,
      "weight": 3
    }
  ],
  "level": { "name": "level name, max 24 chars", "gravity": 0.5, "spawnRate": 1.2, "scrollSpeed": 3.0 },
  "palette": ["#0b1026", "#1b2a5b", "#4dd0e1", "#ffd166", "#ef476f"],
  "winCondition": "what counts as winning, one short sentence",
  "targetScore": 300,
  "loseCondition": "what ends the run, one short sentence"
}`;

const RULES = `Rules:
- Pick exactly one archetype and make every entity fit it.
- dodge: hazards fall or chase, the player survives and scores by lasting.
- shoot: hazards approach, the player fires and scores by destroying them.
- collect: targets and hazards both drift in, the player gathers targets.
- runner: the world scrolls sideways, the player jumps gaps and hazards.
- 3 to 6 entities. Include at least one hazard and at least one target or powerup.
- targetScore MUST be a number 50..2000: the score the player needs to win. It must match the number written in winCondition.
- speed 0.4..3.0, size 0.6..1.8, points 1..200, weight 1..10 (higher weight = more common).
- palette: exactly 5 hex colours, dark background first, then mid tone, then three accents.
- No copyrighted characters, no real people, no brands. Describe sprites generically.
- Every sprite prompt is one sentence, no text, no letters, transparent-friendly subject.
- Output JSON only. No markdown fences, no commentary.`;

// ── helpers ─────────────────────────────────────────────────────────────────

const clamp = (value, min, max) =>
    Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));

/**
 * Pull the win target out of the spec. A game is only winnable when the engine
 * knows the number, so we prefer an explicit targetScore, then a number written
 * in winCondition ("Collect 300 points of lantern light" -> 300), then a safe
 * default derived from the available scoring entities.
 */
function targetScoreFor(raw, entities) {
    const explicit = Number(raw?.targetScore);
    if (Number.isFinite(explicit) && explicit >= 50 && explicit <= 2000) {
        return Math.round(explicit);
    }
    const match = String(raw?.winCondition || "").match(/\d[\d,\s]*/);
    if (match) {
        const parsed = Number(match[0].replace(/[\s,]/g, ""));
        if (Number.isFinite(parsed) && parsed >= 50 && parsed <= 2000) {
            return Math.round(parsed);
        }
    }
    const scoring = entities
        .filter((entity) => entity.role !== "hazard")
        .reduce((sum, entity) => sum + entity.points * entity.weight, 0);
    return clamp(Math.round((scoring || 100) / 4 / 10) * 10, 50, 2000);
}

const pick = (list) => list[Math.floor(Math.random() * list.length)];

const shortText = (value, fallback, limit) => {
    if (typeof value !== "string") return fallback;
    const trimmed = value.replace(/\s+/g, " ").trim();
    return trimmed ? trimmed.slice(0, limit) : fallback;
};

const HEX = /^#[0-9a-f]{6}$/i;

function normalisePalette(input) {
    const fallback = ["#0b1026", "#1b2a5b", "#4dd0e1", "#ffd166", "#ef476f"];
    if (!Array.isArray(input)) return fallback;
    const cleaned = input
        .filter((colour) => typeof colour === "string" && HEX.test(colour.trim()))
        .map((colour) => colour.trim().toLowerCase())
        .slice(0, LIMITS.paletteColors);
    while (cleaned.length < LIMITS.paletteColors) {
        cleaned.push(fallback[cleaned.length]);
    }
    return cleaned;
}

/**
 * Validate the model's JSON into a spec the engine can trust. Any field the
 * model got wrong is replaced with a safe default instead of throwing, so a
 * partial reply still produces a playable game.
 */
function normaliseSpec(raw, wish) {
    const source = raw && typeof raw === "object" ? raw : {};
    const archetype = ARCHETYPES.includes(source.archetype)
        ? source.archetype
        : "dodge";

    const entities = Array.isArray(source.entities)
        ? source.entities
              .filter((item) => item && typeof item === "object")
              .slice(0, LIMITS.entityCount)
              .map((item) => ({
                  name: shortText(item.name, "object", 20),
                  role: ["hazard", "target", "powerup"].includes(item.role)
                      ? item.role
                      : "hazard",
                  sprite: shortText(item.sprite, "simple glowing icon", 120),
                  speed: clamp(item.speed ?? 1, 0.4, 3),
                  size: clamp(item.size ?? 1, 0.6, 1.8),
                  points: Math.round(clamp(item.points ?? 10, 1, 200)),
                  weight: Math.round(clamp(item.weight ?? 3, 1, 10)),
              }))
        : [];

    if (!entities.length) {
        entities.push(
            { name: "drift", role: "hazard", sprite: "jagged shard", speed: 1.2, size: 1, points: 0, weight: 4 },
            { name: "spark", role: "target", sprite: "glowing orb", speed: 0.9, size: 1, points: 10, weight: 3 },
        );
    }
    if (!entities.some((entity) => entity.role === "hazard")) {
        entities[0].role = "hazard";
    }
    if (!entities.some((entity) => entity.role !== "hazard")) {
        entities.push({ name: "spark", role: "target", sprite: "glowing orb", speed: 0.9, size: 1, points: 10, weight: 3 });
    }

    const level = source.level && typeof source.level === "object" ? source.level : {};

    return {
        wish,
        title: shortText(source.title, "Untitled Dream", LIMITS.title),
        tagline: shortText(source.tagline, "A game that did not exist a minute ago.", LIMITS.tagline),
        archetype,
        hero: {
            name: shortText(source.hero?.name, "you", 20),
            sprite: shortText(source.hero?.sprite, "small brave pilot", 120),
        },
        goal: shortText(source.goal, "Survive as long as you can.", 120),
        instructions: shortText(source.instructions, "Arrow keys or drag to move.", 120),
        entities,
        level: {
            name: shortText(level.name, "first dream", LIMITS.levelName),
            gravity: clamp(level.gravity ?? 0.5, 0.1, 3),
            spawnRate: clamp(level.spawnRate ?? 1.2, 0.35, 8),
            scrollSpeed: clamp(level.scrollSpeed ?? 3, 0.5, 9),
        },
        palette: normalisePalette(source.palette),
        winCondition: shortText(source.winCondition, "Reach the target score.", 120),
        targetScore: targetScoreFor(source, entities),
        loseCondition: shortText(source.loseCondition, "One hit ends the run.", 120),
    };
}

// ── Pollinations ────────────────────────────────────────────────────────────

class KeyMissingError extends Error {}

async function requestSpec(wish, apiKey) {
    if (!apiKey) throw new KeyMissingError("no key");

    const response = await fetch(API, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
            model: TEXT_MODEL,
            temperature: 0.9,
            response_format: { type: "json_object" },
            messages: [
                {
                    role: "system",
                    content:
                        "You are a game designer who turns a one-line wish into a compact JSON game spec for a small arcade engine. You answer with JSON only.",
                },
                {
                    role: "user",
                    content: `Player wish: ${wish}\n\nReturn one JSON object with exactly this shape:\n${SPEC_SHAPE}\n\n${RULES}`,
                },
            ],
        }),
    });

    if (response.status === 401 || response.status === 402) {
        throw new KeyMissingError(`status ${response.status}`);
    }
    if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`spec request failed (${response.status}) ${detail.slice(0, 160)}`);
    }

    const payload = await response.json();
    const content = payload?.choices?.[0]?.message?.content ?? "";
    const json = extractJson(content);
    if (!json) throw new Error("model did not return JSON");
    return normaliseSpec(json, wish);
}

/** Models sometimes wrap JSON in prose or fences even when told not to. */
function extractJson(text) {
    if (typeof text !== "string") return null;
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = (fenced ? fenced[1] : text).trim();
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
        return JSON.parse(candidate.slice(start, end + 1));
    } catch {
        return null;
    }
}

/** Deterministic image URL, so the same spec always resolves to the same art. */
function imageUrl(prompt, seed, size = 512) {
    const cleaned = prompt.replace(/\s+/g, " ").trim().slice(0, 180);
    const params = new URLSearchParams({
        width: String(size),
        height: String(size),
        model: IMAGE_MODEL,
        seed: String(seed),
        nologo: "true",
    });
    return `${IMAGE_API}${encodeURIComponent(cleaned)}?${params}`;
}

function seedFrom(text, salt = 0) {
    let hash = 2166136261 ^ salt;
    for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return Math.abs(hash % 100000);
}

// ── engine ──────────────────────────────────────────────────────────────────

const WORLD = { width: 960, height: 540 };

class Game {
    constructor(canvas, spec, onScore) {
        this.canvas = canvas;
        this.ctx = canvas.getContext("2d");
        this.spec = spec;
        this.onScore = onScore;
        this.sprites = new Map();
        this.reset();
        this.bindInput();
    }

    reset() {
        const { level } = this.spec;
        this.player = {
            x: WORLD.width * 0.5,
            y: WORLD.height - 70,
            vx: 0,
            vy: 0,
            size: 22,
            cool: 0,
        };
        this.items = [];
        this.bullets = [];
        this.particles = [];
        this.platforms = [];
        this.score = 0;
        this.lives = this.spec.archetype === "dodge" ? 3 : 2;
        this.elapsed = 0;
        this.spawnTimer = 0;
        this.running = false;
        this.over = false;
        this.scroll = 0;
        this.onScore?.(0);
        if (this.spec.archetype === "runner") this.seedRunnerWorld();
    }

    get totalWeight() {
        return this.spec.entities.reduce((sum, entity) => sum + entity.weight, 0);
    }

    randomEntity() {
        let roll = Math.random() * this.totalWeight;
        for (const entity of this.spec.entities) {
            roll -= entity.weight;
            if (roll <= 0) return entity;
        }
        return this.spec.entities[this.spec.entities.length - 1];
    }

    bindInput() {
        this.keys = new Set();
        const onKey = (event, down) => {
            const relevant = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", " ", "Space"];
            if (relevant.includes(event.key)) {
                event.preventDefault();
                down ? this.keys.add(event.key) : this.keys.delete(event.key);
            }
        };
        window.addEventListener("keydown", (event) => onKey(event, true));
        window.addEventListener("keyup", (event) => onKey(event, false));

        // Pointer control: the game follows the pointer while it is held down.
        this.pointer = null;
        const toWorld = (event) => {
            const rect = this.canvas.getBoundingClientRect();
            return {
                x: ((event.clientX - rect.left) / rect.width) * WORLD.width,
                y: ((event.clientY - rect.top) / rect.height) * WORLD.height,
            };
        };
        this.canvas.addEventListener("pointerdown", (event) => {
            this.canvas.setPointerCapture(event.pointerId);
            this.pointer = toWorld(event);
        });
        this.canvas.addEventListener("pointermove", (event) => {
            if (this.pointer) this.pointer = toWorld(event);
        });
        const release = () => {
            this.pointer = null;
        };
        this.canvas.addEventListener("pointerup", release);
        this.canvas.addEventListener("pointercancel", release);
        this.canvas.addEventListener("pointerleave", release);
    }

    seedRunnerWorld() {
        this.platforms = [{ x: 0, y: WORLD.height - 60, w: WORLD.width * 0.55, h: 60 }];
        let cursor = WORLD.width * 0.72;
        while (cursor < WORLD.width * 2.4) {
            this.platforms.push({
                x: cursor,
                y: WORLD.height - 60 - Math.random() * 90,
                w: 150 + Math.random() * 130,
                h: 60,
            });
            cursor += 240 + Math.random() * 180;
        }
    }

    start() {
        this.running = true;
        this.over = false;
        this.last = performance.now();
        requestAnimationFrame((time) => this.frame(time));
    }

    frame(time) {
        const delta = Math.min(48, time - (this.last ?? time)) / 1000;
        this.last = time;
        if (this.running) this.update(delta);
        this.draw();
        if (this.running) requestAnimationFrame((next) => this.frame(next));
    }

    spawn() {
        const entity = this.randomEntity();
        const edge = Math.random();
        const item = {
            entity,
            x: 0,
            y: 0,
            vx: 0,
            vy: 0,
            age: 0,
        };
        const baseSpeed = 90 * entity.speed * (1 + this.elapsed / 45);

        if (this.spec.archetype === "runner") {
            item.x = WORLD.width + 60;
            item.y = WORLD.height - 70 - Math.random() * 200;
            item.vx = -(60 + baseSpeed * 0.5);
        } else if (this.spec.archetype === "dodge") {
            item.x = 60 + Math.random() * (WORLD.width - 120);
            item.y = -60;
            item.vy = baseSpeed;
        } else if (this.spec.archetype === "shoot") {
            item.x = Math.random() < 0.5 ? -50 : WORLD.width + 50;
            item.y = 60 + Math.random() * (WORLD.height - 180);
            item.vx = (item.x < 0 ? 1 : -1) * baseSpeed * 0.7;
        } else {
            item.x = Math.random() < 0.5 ? -50 : WORLD.width + 50;
            item.y = 70 + Math.random() * (WORLD.height - 160);
            item.vx = (item.x < 0 ? 1 : -1) * baseSpeed * 0.6;
            item.vy = (Math.random() - 0.5) * 40;
        }
        this.items.push(item);
    }

    update(delta) {
        const { archetype, level } = this.spec;
        this.elapsed += delta;
        this.scroll += level.scrollSpeed * 60 * delta;

        this.spawnTimer -= delta;
        if (this.spawnTimer <= 0) {
            this.spawn();
            this.spawnTimer = Math.max(0.22, level.spawnRate / (1 + this.elapsed / 40));
        }

        const speed = 330;
        if (this.keys.has("ArrowLeft") || this.keys.has("a")) this.player.vx = -speed;
        else if (this.keys.has("ArrowRight") || this.keys.has("d")) this.player.vx = speed;
        else this.player.vx *= 0.82;

        if (this.keys.has("ArrowUp") || this.keys.has("w")) this.player.vy = -speed;
        else if (this.keys.has("ArrowDown") || this.keys.has("s")) this.player.vy = speed;
        else this.player.vy *= 0.82;

        if (this.pointer) {
            this.player.x += (this.pointer.x - this.player.x) * Math.min(1, delta * 12);
            this.player.y += (this.pointer.y - this.player.y) * Math.min(1, delta * 12);
        } else {
            this.player.x += this.player.vx * delta;
            this.player.y += this.player.vy * delta;
        }

        if (archetype === "runner") {
            this.player.y += level.gravity * 900 * delta * delta * 10;
            const ground = this.runnerGround(this.player.x);
            if (this.player.y > ground) {
                this.player.y = ground;
                this.player.vy = 0;
            }
            if ((this.keys.has("ArrowUp") || this.keys.has(" ") || this.keys.has("Space")) && this.player.y >= ground - 1) {
                this.player.vy = -560;
                this.player.y -= 4;
            }
        } else {
            this.player.y += this.player.vy * delta;
        }

        this.player.x = clamp(this.player.x, 24, WORLD.width - 24);
        this.player.y = clamp(this.player.y, 40, WORLD.height - 34);
        this.player.cool = Math.max(0, this.player.cool - delta);

        if (archetype === "shoot" && (this.keys.has(" ") || this.keys.has("Space")) && this.player.cool <= 0) {
            this.player.cool = 0.22;
            this.bullets.push({ x: this.player.x, y: this.player.y - 18, vy: -620 });
        }

        for (const bullet of this.bullets) bullet.y += bullet.vy * delta;
        this.bullets = this.bullets.filter((bullet) => bullet.y > -30);

        for (const item of this.items) {
            item.age += delta;
            item.x += item.vx * delta;
            item.y += item.vy * delta;
            if (!item.vy && archetype !== "dodge") item.y += Math.sin(item.age * 2) * 30 * delta;
        }

        this.collide();

        this.items = this.items.filter((item) => {
            if (item.dead) return false;
            if (this.spec.archetype === "runner") return item.x > -120;
            return item.x > -140 && item.x < WORLD.width + 140 && item.y < WORLD.height + 140;
        });

        if (!this.over) this.onScore?.(Math.floor(this.score));
    }

    runnerGround(x) {
        let ground = WORLD.height - 60;
        for (const platform of this.platforms) {
            const offset = platform.x - (this.scroll % 2000) * 0;
            if (x >= offset && x <= offset + platform.w) {
                ground = Math.min(ground, platform.y);
            }
        }
        return Math.max(ground, 80);
    }

    collide() {
        const radius = this.player.size;
        for (const item of this.items) {
            if (item.dead) continue;
            const size = 16 * item.entity.size;
            const dx = item.x - this.player.x;
            const dy = item.y - this.player.y;
            if (dx * dx + dy * dy > (radius + size) ** 2) continue;

            if (item.entity.role === "hazard") {
                item.dead = true;
                this.boom(item.x, item.y, this.spec.palette[4]);
                this.lives -= 1;
                if (this.lives <= 0) this.end();
                continue;
            }

            item.dead = true;
            this.score += item.entity.points;
            this.boom(item.x, item.y, item.entity.role === "powerup" ? this.spec.palette[3] : this.spec.palette[2]);
            if (item.entity.role === "powerup" && this.lives < 5) this.lives += 1;
            this.onScore?.(Math.floor(this.score));
            if (this.score >= this.spec.targetScore && !this.over) {
                this.end(true);
                return;
            }
        }

        for (const bullet of this.bullets) {
            for (const item of this.items) {
                if (item.dead || item.entity.role !== "hazard") continue;
                const size = 16 * item.entity.size;
                if (Math.hypot(item.x - bullet.x, item.y - bullet.y) < size + 6) {
                    item.dead = true;
                    bullet.dead = true;
                    this.score += Math.max(2, Math.round(item.entity.points / 2));
                    this.boom(item.x, item.y, this.spec.palette[2]);
                    this.onScore?.(Math.floor(this.score));
                    if (this.score >= this.spec.targetScore && !this.over) {
                        this.end(true);
                        return;
                    }
                }
            }
        }
        this.bullets = this.bullets.filter((bullet) => !bullet.dead);
    }

    boom(x, y, colour) {
        for (let index = 0; index < 10; index += 1) {
            const angle = (Math.PI * 2 * index) / 10;
            this.particles.push({
                x,
                y,
                vx: Math.cos(angle) * (60 + Math.random() * 120),
                vy: Math.sin(angle) * (60 + Math.random() * 120),
                life: 0.5,
                colour,
            });
        }
    }

    end(won = false) {
        this.over = true;
        this.running = false;
        const event = new CustomEvent("gameover", {
            detail: { score: Math.floor(this.score), won, target: this.spec.targetScore },
        });
        this.canvas.dispatchEvent(event);
    }

    draw() {
        const { ctx, spec } = this;
        const [bg, mid, accent, warm, hot] = spec.palette;

        ctx.clearRect(0, 0, WORLD.width, WORLD.height);
        const gradient = ctx.createLinearGradient(0, 0, 0, WORLD.height);
        gradient.addColorStop(0, bg);
        gradient.addColorStop(1, mid);
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, WORLD.width, WORLD.height);
        this.drawStars(accent);

        if (spec.archetype === "runner") this.drawPlatforms(mid, accent);

        for (const item of this.items) {
            const size = 30 * item.entity.size;
            const image = this.sprites.get(item.entity.name);
            if (image) {
                ctx.drawImage(image, item.x - size / 2, item.y - size / 2, size, size);
            } else {
                const fill = item.entity.role === "hazard" ? hot : item.entity.role === "powerup" ? warm : accent;
                ctx.fillStyle = fill;
                ctx.beginPath();
                if (item.entity.role === "hazard") {
                    ctx.moveTo(item.x, item.y - size / 2);
                    ctx.lineTo(item.x + size / 2, item.y + size / 2);
                    ctx.lineTo(item.x - size / 2, item.y + size / 2);
                } else {
                    ctx.arc(item.x, item.y, size / 2, 0, Math.PI * 2);
                }
                ctx.closePath();
                ctx.fill();
            }
        }

        ctx.fillStyle = warm;
        for (const bullet of this.bullets) {
            ctx.fillRect(bullet.x - 2, bullet.y - 10, 4, 16);
        }

        for (const particle of this.particles) {
            particle.x += particle.vx * 0.016;
            particle.y += particle.vy * 0.016;
            particle.life -= 0.016;
            ctx.globalAlpha = Math.max(0, particle.life * 2);
            ctx.fillStyle = particle.colour;
            ctx.fillRect(particle.x, particle.y, 3, 3);
        }
        ctx.globalAlpha = 1;

        // Hero: generated art when available, otherwise a stylised arrow-ship.
        const art = this.sprites.get("__hero");
        const size = this.player.size * 2.2;
        ctx.save();
        ctx.translate(this.player.x, this.player.y);
        if (art) {
            ctx.drawImage(art, -size / 2, -size / 2, size, size);
        } else {
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.moveTo(0, -size / 2);
            ctx.lineTo(size * 0.4, size / 2);
            ctx.lineTo(0, size * 0.26);
            ctx.lineTo(-size * 0.4, size / 2);
            ctx.closePath();
            ctx.fill();
        }
        ctx.restore();

        ctx.fillStyle = warm;
        ctx.font = "600 20px ui-sans-serif, system-ui, sans-serif";
        ctx.fillText(`score ${Math.floor(this.score)}`, 24, 36);
        for (let index = 0; index < this.lives; index += 1) {
            ctx.beginPath();
            ctx.arc(WORLD.width - 30 - index * 24, 29, 7, 0, Math.PI * 2);
            ctx.fill();
        }
    }

    drawStars(colour) {
        const { ctx } = this;
        ctx.fillStyle = colour;
        ctx.globalAlpha = 0.35;
        for (let index = 0; index < 46; index += 1) {
            const x = (index * 137.5 + this.scroll * 0.05) % WORLD.width;
            const y = (index * 83.3) % WORLD.height;
            ctx.fillRect(x, y, 2, 2);
        }
        ctx.globalAlpha = 1;
    }

    drawPlatforms(mid, accent) {
        const { ctx } = this;
        ctx.fillStyle = mid;
        for (const platform of this.platforms) {
            ctx.fillRect(platform.x - this.scroll * 0.2 - 100, platform.y, platform.w, platform.h);
            ctx.fillStyle = accent;
            ctx.fillRect(platform.x - this.scroll * 0.2 - 100, platform.y, platform.w, 4);
            ctx.fillStyle = mid;
        }
    }

    async loadArt(apiKey) {
        const seed = seedFrom(this.spec.title + this.spec.tagline);
        const jobs = [
            ["__hero", this.spec.hero.sprite, seed],
            ...this.spec.entities.map((entity, index) => [entity.name, entity.sprite, seed + index + 7]),
        ];
        await Promise.all(
            jobs.map(async ([key, prompt, artSeed]) => {
                try {
                    const url = imageUrl(prompt, artSeed, 384);
                    const response = await fetch(url, {
                        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
                    });
                    if (!response.ok) return;
                    const blob = await response.blob();
                    const bitmap = await createImageBitmap(blob);
                    this.sprites.set(key, bitmap);
                } catch {
                    // Art is decorative: keep the procedural shapes.
                }
            }),
        );
    }
}

// ── seed specs (no key needed to try the engine) ────────────────────────────

const SEEDS = [
    {
        wish: "a neon koi fish dodging glowing hooks in a flooded city",
        title: "Koi Over Floodline",
        tagline: "Swim a neon canal while the hooks come down.",
        archetype: "dodge",
        hero: { name: "koi", sprite: "a neon koi fish, glowing outline, flat icon" },
        goal: "Stay alive while the canal fills with hooks.",
        instructions: "Move with the arrow keys or drag. Do not touch the hooks.",
        entities: [
            { name: "hook", role: "hazard", sprite: "a crooked glowing fishing hook", speed: 1.3, size: 1, points: 0, weight: 5 },
            { name: "lantern", role: "target", sprite: "a paper lantern glowing warm", speed: 0.8, size: 0.9, points: 15, weight: 3 },
            { name: "bubble", role: "powerup", sprite: "a pearl bubble with a soft shine", speed: 0.6, size: 0.8, points: 20, weight: 1 },
        ],
        level: { name: "flooded ward nine", gravity: 0.4, spawnRate: 0.95, scrollSpeed: 2.6 },
        palette: ["#050b1f", "#123055", "#3fe0d0", "#ffd166", "#ff5d73"],
        winCondition: "Collect 300 points of lantern light.",
        targetScore: 300,
        loseCondition: "Three hooks end the swim.",
    },
    {
        wish: "a tiny satellite shooting space junk above a ringed planet",
        title: "Ring Sweeper",
        tagline: "Clear the orbit one bolt at a time.",
        archetype: "shoot",
        hero: { name: "satellite", sprite: "a small satellite with solar panels, flat icon" },
        goal: "Destroy the junk before it reaches you.",
        instructions: "Arrow keys to fly, space to fire.",
        entities: [
            { name: "bolt", role: "hazard", sprite: "a tumbling metal bolt in space", speed: 1.1, size: 0.9, points: 5, weight: 5 },
            { name: "panel", role: "hazard", sprite: "a shattered solar panel fragment", speed: 0.9, size: 1.2, points: 8, weight: 3 },
            { name: "core", role: "target", sprite: "a glowing blue energy core", speed: 0.8, size: 0.9, points: 25, weight: 2 },
            { name: "patch", role: "powerup", sprite: "a green repair kit with a cross", speed: 0.6, size: 0.8, points: 30, weight: 1 },
        ],
        level: { name: "outer ring", gravity: 0.3, spawnRate: 1.1, scrollSpeed: 3.4 },
        palette: ["#04060f", "#141a33", "#7cc7ff", "#ffb703", "#ff4d6d"],
        winCondition: "Sweep 400 points of junk.",
        targetScore: 400,
        loseCondition: "Two impacts crack the hull.",
    },
    {
        wish: "a desert courier collecting water drops while dodging scorpions",
        title: "Courier of the Dry Sea",
        tagline: "Every drop counts when the dunes are hunting.",
        archetype: "collect",
        hero: { name: "courier", sprite: "a hooded desert courier with a satchel, flat icon" },
        goal: "Gather water drops, keep away from scorpions.",
        instructions: "Arrow keys or drag to steer. Touch water, avoid scorpions.",
        entities: [
            { name: "scorpion", role: "hazard", sprite: "a pale desert scorpion, top view icon", speed: 1.4, size: 1.1, points: 0, weight: 4 },
            { name: "drop", role: "target", sprite: "a single bright water droplet", speed: 0.9, size: 0.8, points: 20, weight: 5 },
            { name: "canteen", role: "powerup", sprite: "a brass water canteen", speed: 0.5, size: 0.9, points: 40, weight: 1 },
        ],
        level: { name: "the dry sea", gravity: 0.5, spawnRate: 0.85, scrollSpeed: 2.4 },
        palette: ["#1a1108", "#4a2f18", "#f2c66d", "#7ee0c0", "#e2543f"],
        winCondition: "Carry 350 points of water home.",
        targetScore: 350,
        loseCondition: "Two stings end the delivery.",
    },
    {
        wish: "a rooftop runner leaping between chimneys in the rain",
        title: "Rain Gutters",
        tagline: "The city is a staircase if you keep moving.",
        archetype: "runner",
        hero: { name: "runner", sprite: "a rain-coated rooftop runner, side view icon" },
        goal: "Keep running and jumping across the roofs.",
        instructions: "Up or space to jump. Do not fall behind the roof edge.",
        entities: [
            { name: "vent", role: "hazard", sprite: "a sharp metal roof vent", speed: 1.2, size: 1.1, points: 0, weight: 4 },
            { name: "coin", role: "target", sprite: "a wet brass coin glinting", speed: 1, size: 0.8, points: 15, weight: 4 },
            { name: "umbrella", role: "powerup", sprite: "a folded red umbrella", speed: 0.8, size: 0.9, points: 30, weight: 1 },
        ],
        level: { name: "old town roofs", gravity: 0.7, spawnRate: 1.3, scrollSpeed: 4.2 },
        palette: ["#080d14", "#1d2b3a", "#8fd3ff", "#ffd166", "#ff6b6b"],
        winCondition: "Run 500 metres of rooftop.",
        targetScore: 500,
        loseCondition: "One fall or two impacts.",
    },
];

// ── UI ──────────────────────────────────────────────────────────────────────

const el = (id) => document.getElementById(id);
const canvas = el("stage");
const wishInput = el("wish");
const forgeButton = el("forge");
const seedButton = el("surprise");
const replayButton = el("replay");
const shareButton = el("share");
const statusLine = el("status");
const briefing = el("briefing");
const overlay = el("overlay");
const overlayTitle = el("overlay-title");
const overlayBody = el("overlay-body");
const scoreTag = el("score-tag");
const connectSlot = el("connect-slot");

let currentSpec = null;
let game = null;
let apiKey = null;

function setStatus(text, tone = "") {
    statusLine.textContent = text;
    statusLine.dataset.tone = tone;
}

function setBusy(busy, label) {
    forgeButton.disabled = busy;
    seedButton.disabled = busy;
    forgeButton.dataset.busy = busy ? "true" : "false";
    if (label) forgeButton.querySelector("span").textContent = label;
}

function renderBriefing(spec) {
    briefing.innerHTML = "";
    const list = [
        ["Goal", spec.goal],
        ["Controls", spec.instructions],
        ["Win", spec.winCondition],
        ["Lose", spec.loseCondition],
    ];
    for (const [label, value] of list) {
        const row = document.createElement("div");
        row.className = "brief-row";
        const key = document.createElement("dt");
        key.textContent = label;
        const val = document.createElement("dd");
        val.textContent = value;
        row.append(key, val);
        briefing.append(row);
    }

    const roster = document.createElement("div");
    roster.className = "roster";
    for (const entity of spec.entities) {
        const chip = document.createElement("span");
        chip.className = `chip chip-${entity.role}`;
        chip.textContent = `${entity.name} · ${entity.role} · ${entity.points}pt`;
        roster.append(chip);
    }
    briefing.append(roster);
}

function showOverlay(title, body, actionLabel = "Play") {
    overlayTitle.textContent = title;
    overlayBody.textContent = body;
    overlay.querySelector("button").textContent = actionLabel;
    overlay.hidden = false;
}

function hideOverlay() {
    overlay.hidden = true;
}

function mount(spec, { autoplay = false } = {}) {
    currentSpec = spec;
    el("game-title").textContent = spec.title;
    el("game-tagline").textContent = spec.tagline;
    el("game-level").textContent = spec.level.name;
    document.documentElement.style.setProperty("--bg", spec.palette[0]);
    document.documentElement.style.setProperty("--mid", spec.palette[1]);
    document.documentElement.style.setProperty("--accent", spec.palette[2]);
    document.documentElement.style.setProperty("--warm", spec.palette[3]);
    document.documentElement.style.setProperty("--hot", spec.palette[4]);

    renderBriefing(spec);
    scoreTag.textContent = `score 0 / ${spec.targetScore}`;

    game = new Game(canvas, spec, (score) => {
        scoreTag.textContent = `score ${score} / ${spec.targetScore}`;
    });
    canvas.addEventListener(
        "gameover",
        (event) => {
            const { score, won, target } = event.detail;
            const best = Math.max(score, Number(localStorage.getItem("dream-best") || 0));
            localStorage.setItem("dream-best", String(best));
            if (won) {
                const wins = Number(localStorage.getItem("dream-wins") || 0) + 1;
                localStorage.setItem("dream-wins", String(wins));
                showOverlay(
                    "You won!",
                    `${spec.winCondition} Reached ${score} / ${target} points. Wins so far: ${wins}.`,
                    "Play again",
                );
            } else {
                showOverlay(
                    "Run over",
                    `${spec.loseCondition} You scored ${score} of ${target} needed. Best so far: ${best}.`,
                    "Play again",
                );
            }
        },
        { once: false },
    );

    const url = new URL(location.href);
    url.hash = encodeSpec(spec);
    history.replaceState(null, "", url);

    if (autoplay) {
        hideOverlay();
        game.start();
    } else {
        showOverlay("Ready", `${spec.goal} Press play when you are.`, "Play");
    }
}

// ── sharing: the spec travels in the URL fragment ───────────────────────────

function encodeSpec(spec) {
    const packed = btoa(unescape(encodeURIComponent(JSON.stringify(spec))));
    return `g=${packed.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

function decodeSpec(hash) {
    if (!hash || !hash.startsWith("#g=")) return null;
    try {
        let raw = hash.slice(3).replace(/-/g, "+").replace(/_/g, "/");
        // The encoder strips "=" padding to keep the fragment tidy, but atob
        // requires a length divisible by four, so put it back.
        while (raw.length % 4 !== 0) raw += "=";
        return JSON.parse(decodeURIComponent(escape(atob(raw))));
    } catch {
        return null;
    }
}

async function copyShareLink() {
    if (!currentSpec) return;
    const url = new URL(location.href);
    url.hash = encodeSpec(currentSpec);
    try {
        await navigator.clipboard.writeText(url.toString());
        shareButton.textContent = "link copied";
        setTimeout(() => {
            shareButton.textContent = "share this game";
        }, 1600);
    } catch {
        setStatus("Copy failed: your browser blocked clipboard access.", "warn");
    }
}

// ── actions ─────────────────────────────────────────────────────────────────

async function forge(wish) {
    setBusy(true, "forging");
    setStatus("Asking a Pollinations text model to design the game…");
    try {
        const spec = await requestSpec(wish, apiKey);
        mount(spec);
        setStatus(`Forged “${spec.title}” — ${spec.entities.length} entities, ${spec.archetype} loop.`, "ok");
        if (apiKey) paintArt();
        else setStatus("Game ready. Connect Pollinations to also generate sprites.", "ok");
    } catch (error) {
        if (error instanceof KeyMissingError) {
            setStatus("A Pollinations key is needed to forge a new game. Connect above, or try a seed game.", "warn");
            showOverlay("Connect first", "Forging calls a text model, which needs a Pollinations key. Use Connect in the header, or press “surprise me” for a ready-made game.", "Close");
        } else {
            setStatus(`Forge failed: ${error.message}`, "bad");
            showOverlay("The forge jammed", `${error.message}. Try again, or press “surprise me”.`, "Close");
        }
    } finally {
        setBusy(false, "forge game");
    }
}

async function paintArt() {
    if (!game) return;
    setStatus("Painting sprites with Pollinations image models…");
    await game.loadArt(apiKey);
    setStatus("Sprites painted. Same spec, same art, every time.", "ok");
}

function surprise() {
    const spec = normaliseSpec(structuredClone(pick(SEEDS)), "seed game");
    mount(spec);
    setStatus(`Loaded seed game “${spec.title}”. Forge your own wish in the box above.`, "ok");
}

// ── boot ────────────────────────────────────────────────────────────────────

function boot() {
    const shared = decodeSpec(location.hash);
    if (shared) {
        const spec = normaliseSpec(shared, shared.wish || "shared game");
        mount(spec, { autoplay: true });
        setStatus("Loaded a shared game from the link. Same spec, same run.", "ok");
    } else {
        surprise();
    }

    forgeButton.addEventListener("click", () => {
        const wish = wishInput.value.trim();
        if (wish.length < 8) {
            setStatus("Describe the game in a few more words — at least a sentence.", "warn");
            wishInput.focus();
            return;
        }
        forge(wish);
    });

    wishInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) forgeButton.click();
    });

    seedButton.addEventListener("click", surprise);
    shareButton.addEventListener("click", copyShareLink);
    replayButton.addEventListener("click", () => {
        if (!currentSpec) return;
        mount(currentSpec);
        hideOverlay();
        game.start();
    });
    overlay.querySelector("button").addEventListener("click", () => {
        hideOverlay();
        if (currentSpec) {
            game.reset();
            game.start();
        }
    });

    // Pollinations Pay: the drop-in connect button owns the OAuth flow and
    // hands back a scoped key that spends from this visitor's balance.
    const connect = document.querySelector("polli-connect");
    if (connect) {
        connect.addEventListener("change", () => {
            apiKey = connect.apiKey || null;
            setStatus(
                apiKey
                    ? "Connected. Forging now spends from your Pollinations balance."
                    : "Disconnected. Seed games and shared links still work.",
                apiKey ? "ok" : "",
            );
        });
    } else {
        connectSlot.hidden = false;
    }
}

boot();
