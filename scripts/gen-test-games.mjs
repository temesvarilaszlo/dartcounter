// Writes a backup file of randomly played, finished games for trying out the
// history, stats and filters. Games are played through GameSession, so every
// record is exactly what the app itself would save. Load it with
// Stats > Game history > Import.
//
//   node scripts/gen-test-games.mjs [count=60] [--seed=1] [--days=90] [--out=test-games.json]
import { writeFile } from 'node:fs/promises';
import { SCHEMA_VERSION } from '../src/config.js';
import { nameKey } from '../src/model/common/players.js';
import { createRegistry } from '../src/model/gameTypes/registry.js';
import { x01 } from '../src/model/gameTypes/x01/index.js';
import { cricket } from '../src/model/gameTypes/cricket/index.js';
import { MARKS_TO_CLOSE, NUMBERS } from '../src/model/gameTypes/cricket/rules.js';
import { GameSession } from '../src/model/session.js';
import { buildExport } from '../src/model/persistence/backup.js';

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback;
const COUNT = Number(args.find((a) => !a.startsWith('--')) ?? 60);
const SEED = Number(option('seed', 1));
const DAYS = Number(option('days', 90));
const OUT = option('out', 'test-games.json');

// mulberry32: the same seed always gives the same file.
let seed = SEED >>> 0;
function random() {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (min, max) => min + Math.floor(random() * (max - min + 1));
// [[value, weight], ...]
function weighted(pairs) {
  let r = random() * pairs.reduce((sum, [, w]) => sum + w, 0);
  for (const [value, w] of pairs) if ((r -= w) < 0) return value;
  return pairs.at(-1)[0];
}
const shuffled = (list) => list.map((v) => [random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);

const hex = () => int(0, 0xffff).toString(16).padStart(4, '0');
const newId = () => `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}`;

const registry = createRegistry().register(x01).register(cricket);
const NAMES = ['Anna', 'Bence', 'Csilla', 'Dani', 'Eszter', 'Feri'];
// Per-player skill: X01 3-dart average and cricket hit rate.
const SKILL = Object.fromEntries(NAMES.map((name, i) => [name, { average: 40 + i * 9, hitRate: 0.45 + i * 0.07 }]));

function randomConfig(type, playerIds) {
  const setsOn = random() < 0.2;
  const mode = random() < 0.5 ? 'firstTo' : 'bestOf';
  const value = mode === 'bestOf' ? weighted([[1, 2], [3, 4], [5, 2]]) : int(1, 3);
  return {
    playerIds,
    startingPlayerIndex: 0,
    sets: setsOn
      ? { enabled: true, format: { mode, value: mode === 'bestOf' ? 3 : 2 }, legsToWinSet: int(2, 3) }
      : { enabled: false, format: { mode: 'firstTo', value: 3 }, legsToWinSet: 3 },
    legs: { format: { mode, value } },
    typeConfig: type === 'x01'
      ? {
        startScore: weighted([[501, 6], [301, 3], [701, 1], [101, 1]]),
        inRule: random() < 0.15 ? 'double' : 'straight',
        outRule: random() < 0.15 ? 'straight' : 'double',
      }
      : { variant: random() < 0.3 ? 'cutThroat' : 'regular' },
  };
}

// Finishes with a chance that grows with skill; otherwise throws around the
// player's average, stepping down until the score is legal (0 always is).
function playX01Turn(session, skill) {
  const { remaining } = session.state.leg.players[session.state.currentPlayerIndex];
  const finish = session.evaluateInput(remaining);
  if (finish.valid && finish.checkout && random() < skill.average / 200) {
    session.submitTurn({ score: remaining, darts: int(finish.checkout.minDarts, 3) });
    return;
  }
  const spread = (random() + random() + random() - 1.5) * 60;
  let score = Math.max(0, Math.min(180, Math.round(skill.average + spread)));
  if (random() < 0.01 * (skill.average / 50)) score = 180;
  const legal = (s) => {
    const result = session.evaluateInput(s);
    return result.valid && !result.checkout;
  };
  while (score > 0 && !legal(score)) score -= 1;
  session.submitTurn({ score, darts: 3 });
}

// Closes its own numbers from 20 down to bull, then aims where an opponent is
// still open. A hit lands as single/double/treble; bull has no treble.
function playCricketDart(session, skill) {
  const state = session.state;
  const players = state.leg.players;
  const me = players[state.currentPlayerIndex];
  const opponents = players.filter((p) => p !== me);
  const target = NUMBERS.find((n) => me.marks[n] < MARKS_TO_CLOSE)
    ?? NUMBERS.find((n) => opponents.some((p) => p.marks[n] < MARKS_TO_CLOSE))
    ?? 20;
  if (random() > skill.hitRate) {
    session.addDart({ miss: true });
    return;
  }
  const m = target === 25 ? weighted([[1, 3], [2, 1]]) : weighted([[1, 6], [2, 2], [3, 2]]);
  session.addDart({ n: target, m });
}

function playGame(type, players, startedAt) {
  let clock = startedAt;
  const now = () => new Date((clock += int(15, 40) * 1000)).toISOString();
  const config = randomConfig(type, players.map((p) => p.id));
  const session = GameSession.create(type, config, registry, { now, newId });
  const skills = players.map((p) => SKILL[p.name]);
  let throws = 0;
  while (session.state.phase !== 'gameComplete') {
    if (session.state.phase === 'legComplete') session.startNextLeg();
    const skill = skills[session.state.currentPlayerIndex];
    if (type === 'x01') playX01Turn(session, skill);
    else playCricketDart(session, skill);
    if (++throws > 20000) throw new Error('Game did not finish');
  }
  return session.finish();
}

const START = (Math.floor(Date.now() / 86400e3) - DAYS) * 86400e3;
const players = NAMES.map((name) => ({
  id: newId(), name, nameKey: nameKey(name), createdAt: new Date(START).toISOString(), schemaVersion: SCHEMA_VERSION,
}));
// Evenings, 18:00-23:00 UTC.
const startTimes = Array.from({ length: COUNT }, () => START + (int(0, DAYS - 1) * 24 + 18 + random() * 5) * 3600e3).sort((a, b) => a - b);
const games = startTimes.map((startedAt) => {
  const type = random() < 0.7 ? 'x01' : 'cricket';
  const count = weighted([[1, 1], [2, 6], [3, 2], [4, 1]]);
  return playGame(type, shuffled(players).slice(0, count), startedAt);
});

await writeFile(OUT, `${JSON.stringify(buildExport({ players, games, now: () => new Date().toISOString() }), null, 2)}\n`);
console.log(`Wrote ${games.length} games (${games.filter((g) => g.type === 'x01').length} X01) for ${players.length} players to ${OUT}`);
