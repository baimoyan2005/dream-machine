/**
 * Headless checks for the parts of the app that must not depend on a browser:
 * the spec validator, the URL packing, and the engine's simulation step.
 *
 *   node test/spec.test.mjs
 *
 * The app is a classic script, so it is loaded into a sandbox with the few
 * globals it touches stubbed out, and the internals are reached through a tiny
 * export hook appended at runtime.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../app.js", import.meta.url), "utf8");

/** Load app.js with browser globals stubbed, exposing its internals. */
function loadApp() {
    const stubs = {
        document: {
            getElementById: () => null,
            querySelector: () => null,
            createElement: () => ({ className: "", textContent: "", append() {} }),
            documentElement: { style: { setProperty() {} } },
            addEventListener() {},
        },
        window: { addEventListener() {} },
        location: { href: "https://example.test/", hash: "" },
        history: { replaceState() {} },
        localStorage: { getItem: () => null, setItem() {} },
        requestAnimationFrame: () => 0,
        performance: { now: () => 0 },
        CustomEvent: class {},
        btoa: (value) => Buffer.from(value, "binary").toString("base64"),
        // Browsers reject base64 whose length is not a multiple of four, which
        // Node's Buffer silently tolerates. Mirror the strict behaviour so the
        // padding bug cannot hide behind the test runtime.
        atob: (value) => {
            if (typeof value !== "string" || value.length % 4 === 1) {
                throw new Error("InvalidCharacterError: not valid base64");
            }
            return Buffer.from(value, "base64").toString("binary");
        },
        encodeURIComponent,
        decodeURIComponent,
        escape: globalThis.escape,
        unescape: globalThis.unescape,
        URLSearchParams,
        fetch: async () => {
            throw new Error("no network in tests");
        },
    };
    // boot() runs on load and only touches stubs; export the internals after.
    const hooked = `${source}\n;globalThis.__internals = { normaliseSpec, encodeSpec, decodeSpec, extractJson, Game, SEEDS, seedFrom, imageUrl };\n`;
    const context = vm.createContext(stubs);
    // boot() calls surprise() which mounts a game; neutralise it for the test.
    vm.runInContext(hooked.replace(/^boot\(\);$/m, "// boot skipped"), context);
    return context.__internals;
}

const { normaliseSpec, encodeSpec, decodeSpec, extractJson, Game, SEEDS, seedFrom } = loadApp();

/**
 * The app runs in a separate VM realm, so its objects have a different
 * Object.prototype than this one. Compare plain JSON instead of identity.
 */
const plain = (value) => JSON.parse(JSON.stringify(value));

let passed = 0;
const test = (name, fn) => {
    try {
        fn();
        passed += 1;
        console.log(`  ok  ${name}`);
    } catch (error) {
        console.error(`FAIL  ${name}\n      ${error.message}`);
        process.exitCode = 1;
    }
};

console.log("spec validation");

test("untrusted input cannot escape the contract", () => {
    const spec = normaliseSpec(
        {
            title: "x".repeat(500),
            archetype: "<script>",
            entities: "not an array",
            palette: ["red", "#ABCDEF", "#12345", "#000000"],
            level: { gravity: 9999, spawnRate: -5, scrollSpeed: "fast" },
            hero: { name: 42 },
            goal: null,
        },
        "a wish",
    );
    assert.equal(spec.title.length, 42, "title clamped");
    assert.equal(spec.archetype, "dodge", "unknown archetype collapses");
    assert.ok(Array.isArray(spec.entities) && spec.entities.length >= 2, "entities repaired");
    assert.ok(spec.entities.some((e) => e.role === "hazard"), "hazard guaranteed");
    assert.ok(spec.entities.some((e) => e.role !== "hazard"), "target guaranteed");
    assert.equal(spec.palette.length, 5, "palette padded to five");
    assert.ok(spec.palette.every((c) => /^#[0-9a-f]{6}$/i.test(c)), "palette is hex");
    assert.ok(spec.level.gravity <= 3 && spec.level.gravity >= 0.1, "gravity clamped");
    assert.ok(spec.level.scrollSpeed <= 9 && spec.level.scrollSpeed >= 0.5, "scroll clamped");
    assert.equal(typeof spec.hero.name, "string", "hero name coerced");
    assert.equal(typeof spec.goal, "string", "goal coerced");
});

test("entity numbers are clamped into playable ranges", () => {
    const spec = normaliseSpec(
        {
            entities: [
                { name: "a", role: "hazard", speed: 99, size: -4, points: 1e9, weight: 0 },
                { name: "b", role: "target", speed: 0, size: 100, points: -3, weight: 999 },
            ],
        },
        "w",
    );
    for (const entity of spec.entities) {
        assert.ok(entity.speed >= 0.4 && entity.speed <= 3, `speed ${entity.speed}`);
        assert.ok(entity.size >= 0.6 && entity.size <= 1.8, `size ${entity.size}`);
        assert.ok(entity.points >= 1 && entity.points <= 200, `points ${entity.points}`);
        assert.ok(entity.weight >= 1 && entity.weight <= 10, `weight ${entity.weight}`);
    }
});

test("every seed spec survives validation unchanged in shape", () => {
    for (const seed of SEEDS) {
        const spec = normaliseSpec(JSON.parse(JSON.stringify(seed)), seed.wish);
        assert.equal(spec.title, seed.title, `title kept: ${seed.title}`);
        assert.equal(spec.archetype, seed.archetype, `archetype kept: ${seed.archetype}`);
        assert.equal(spec.entities.length, seed.entities.length, "entity count kept");
        assert.equal(spec.palette.length, 5);
    }
});

console.log("json extraction");

test("fenced json is unwrapped", () => {
    assert.deepEqual(plain(extractJson('```json\n{"a":1}\n```')), { a: 1 });
});

test("json surrounded by prose is recovered", () => {
    assert.deepEqual(plain(extractJson('Sure! Here you go: {"a":{"b":2}} Hope that helps.')), { a: { b: 2 } });
});

test("non-json returns null instead of throwing", () => {
    assert.equal(extractJson("no json at all"), null);
    assert.equal(extractJson("{broken"), null);
    assert.equal(extractJson(undefined), null);
});

console.log("share links");

test("spec round-trips through the url fragment", () => {
    for (const seed of SEEDS) {
        const spec = normaliseSpec(JSON.parse(JSON.stringify(seed)), seed.wish);
        const hash = `#${encodeSpec(spec)}`;
        const back = decodeSpec(hash);
        assert.deepEqual(plain(back), plain(spec), `round trip: ${spec.title}`);
    }
});

test("unicode and symbols survive the round trip", () => {
    const spec = normaliseSpec(
        { title: "Koi · 鲤鱼 🐟", tagline: "symbols & <tags> \"quoted\"" },
        "wish",
    );
    assert.deepEqual(plain(decodeSpec(`#${encodeSpec(spec)}`)), plain(spec));
});

test("a malformed fragment degrades to null", () => {
    assert.equal(decodeSpec("#g=%%%%"), null);
    assert.equal(decodeSpec("#other=1"), null);
    assert.equal(decodeSpec(""), null);
});

test("the unpadded fragment is accepted by a strict atob", () => {
    // Regression: the encoder strips "=", and browsers refuse base64 whose
    // length leaves a remainder of one. Every seed must decode anyway.
    for (const seed of SEEDS) {
        const spec = normaliseSpec(JSON.parse(JSON.stringify(seed)), seed.wish);
        const hash = encodeSpec(spec);
        const payload = hash.slice(2);
        assert.ok(!payload.includes("="), "payload stays unpadded");
        assert.ok(decodeSpec(`#${hash}`), `strict atob accepts ${spec.title}`);
    }
});

console.log("engine");

test("seeded art urls are stable per prompt", () => {
    const a = seedFrom("a neon koi");
    const b = seedFrom("a neon koi");
    assert.equal(a, b, "same prompt same seed");
    assert.notEqual(a, seedFrom("a neon koi", 1), "salt changes seed");
});

test("the simulation advances and scores without a browser", () => {
    const canvas = {
        getContext: () => new Proxy({}, { get: () => () => {} }),
        addEventListener() {},
        dispatchEvent() {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540 }),
        setPointerCapture() {},
    };
    for (const archetype of ["dodge", "shoot", "collect", "runner"]) {
        const seed = SEEDS.find((item) => item.archetype === archetype);
        const spec = normaliseSpec(JSON.parse(JSON.stringify(seed)), seed.wish);
        const game = new Game(canvas, spec, () => {});
        game.running = true;
        // Ten seconds of simulated play: enemies spawn, move, and despawn.
        for (let step = 0; step < 600; step += 1) game.update(1 / 60);
        assert.ok(game.items.length > 0, `${archetype}: enemies spawned`);
        assert.ok(game.elapsed >= 9.9, `${archetype}: clock advanced`);
        assert.ok(game.score >= 0, `${archetype}: score is a number`);
        assert.ok(
            game.player.x >= 24 && game.player.x <= 936,
            `${archetype}: player stays in bounds`,
        );
    }
});

test("hazards cost a life and can end the run", () => {
    const canvas = {
        getContext: () => new Proxy({}, { get: () => () => {} }),
        addEventListener() {},
        dispatchEvent() {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540 }),
        setPointerCapture() {},
    };
    const spec = normaliseSpec(
        JSON.parse(JSON.stringify(SEEDS[0])),
        SEEDS[0].wish,
    );
    const game = new Game(canvas, spec, () => {});
    game.running = true;
    const lives = game.lives;
    game.items.push({
        entity: { ...spec.entities[0], role: "hazard", size: 1 },
        x: game.player.x,
        y: game.player.y,
        vx: 0,
        vy: 0,
        age: 0,
    });
    game.collide();
    assert.equal(game.lives, lives - 1, "hazard removes a life");
});

console.log(`\n${passed} checks passed`);
