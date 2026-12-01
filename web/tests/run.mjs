// Parity tests: the browser engine against vectors written by the Rust engine
// (`pe vectors`). Run from the repository root: node web/tests/run.mjs
import { readFileSync } from 'node:fs';
import { parseCards, gameOf, PREFLOP_ORDER } from '../js/engine/cards.js';
import { evalCards, evalOmaha, evalOmahaLow } from '../js/engine/eval.js';
import { equityExact, runItTwice } from '../js/engine/equity.js';
import { prepareSpot } from '../js/engine/tree.js';
import { HuSolver } from '../js/engine/solver.js';
import { parsePokerStars, analyseHand } from '../js/engine/hh.js';
import { FrequencyTable, reconstructRanges } from '../js/engine/ranges.js';
import { reviewRiver } from '../js/engine/review.js';
import { Trainer, gradeOf, pick } from '../js/engine/trainer.js';
import { rng } from '../js/engine/cards.js';
import { PRESETS } from '../js/ui/presets.js';

const dir = new URL('../../research/vectors/', import.meta.url);
const load = (f) => JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
let failures = 0, checks = 0;
const check = (ok, msg) => { checks++; if (!ok) { failures++; if (failures < 25) console.error('FAIL', msg); } };
const close = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

// evaluator
const ev = load('eval.json');
for (const h of ev.hands) check(evalCards(parseCards(h.cards), h.rules) === h.value, `eval ${h.rules} ${h.cards}`);
for (const o of ev.omaha) {
  check(evalOmaha(parseCards(o.hole), parseCards(o.board)) === o.high, `omaha high ${o.hole} ${o.board}`);
  check(evalOmahaLow(parseCards(o.hole), parseCards(o.board)) === o.low, `omaha low ${o.hole} ${o.board}`);
}
console.log(`evaluator: ${ev.hands.length + 2 * ev.omaha.length} values`);

// equity
const eq = load('equity.json');
for (const c of eq.cases) {
  const r = equityExact(gameOf(c.game), c.hands.map(parseCards), c.boards.map(parseCards));
  check(r.runouts === c.runouts, `runouts ${c.game} ${c.hands}`);
  r.equity.forEach((e, i) => check(close(e, c.equity[i], 1e-12), `equity ${c.game} ${c.hands} player ${i}: ${e} vs ${c.equity[i]}`));
}
const rit = runItTwice(gameOf('NLH'), eq.rit.hands.map(parseCards), parseCards(eq.rit.board));
for (const k of [['equity', 'equity'], ['sdOnce', 'sd_once'], ['sdTwice', 'sd_twice'], ['corrRuns', 'corr_runs']]) {
  rit[k[0]].forEach((x, i) => check(close(x, eq.rit.result[k[1]][i], 1e-9), `run it twice ${k[0]}[${i}] ${x} vs ${eq.rit.result[k[1]][i]}`));
}
console.log(`equity: ${eq.cases.length} exact cases + run it twice`);

// preflop order
const order = load('preflop_ranking.json');
check(order.join() === PREFLOP_ORDER.join(), 'preflop order');

// solver
const sv = load('solver.json');
for (const c of sv) {
  const t0 = Date.now();
  const s = new HuSolver(prepareSpot(c.config), { algo: 'DCFR' });
  check(s.tree.nodes.length === c.nodes, `${c.name}: nodes ${s.tree.nodes.length} vs ${c.nodes}`);
  check(s.hands[0].length === c.hands[0] && s.hands[1].length === c.hands[1], `${c.name}: hands`);
  for (let i = 0; i < c.iterations; i++) s.iterate();
  const e = s.exploitability();
  check(close(e.ev[0], c.ev[0], 1e-7) && close(e.ev[1], c.ev[1], 1e-7), `${c.name}: ev ${e.ev} vs ${c.ev}`);
  check(close(e.pctPot, c.pct_pot, 1e-6), `${c.name}: exploitability ${e.pctPot} vs ${c.pct_pot}`);
  const rep = s.nodeReport(0);
  rep.frequencies.forEach((f, a) => check(close(f, c.root_frequencies[a], 1e-7), `${c.name}: root frequency ${a} ${f} vs ${c.root_frequencies[a]}`));
  for (const row of c.root_sample) {
    const r = rep.rows.find((x) => x.hand.map((cc) => '23456789TJQKA'[cc >> 2] + 'cdhs'[cc & 3]).join('') === row.hand);
    check(!!r, `${c.name}: hand ${row.hand} present`);
    if (r) row.probs.forEach((p, a) => check(close(r.probs[a], p, 1e-7), `${c.name}: ${row.hand} prob ${a}`));
    if (r) row.evs.forEach((x, a) => check(close(r.evs[a], x, 1e-6), `${c.name}: ${row.hand} ev ${a} ${r.evs[a]} vs ${x}`));
  }
  console.log(`solver ${c.name}: ${c.iterations} iterations, ${(Date.now() - t0) / 1000}s, ${e.pctPot.toFixed(4)}% pot`);
}

// hand histories: the JS parser against the Rust parser's JSON for the same text
const root = new URL('../../', import.meta.url);
const compareHands = (label, text, jsonl, limit) => {
  const { hands, warnings } = parsePokerStars(text);
  check(warnings.length === 0, `${label}: warnings ${warnings.slice(0, 3)}`);
  const rust = jsonl.split('\n').filter(Boolean).slice(0, limit).map((l) => JSON.parse(l));
  check(hands.length >= rust.length, `${label}: ${hands.length} hands vs ${rust.length}`);
  rust.forEach((r, i) => {
    const h = analyseHand(hands[i]);
    const key = (x) => JSON.stringify([x.id, x.posts.map((p) => [p.seat, p.kind, p.amount]), x.streets.map((s) => [s.name, s.actions.map((a) => [a.seat, a.type, a.amount, a.to, a.all_in])]), x.boards, x.uncalled.map((u) => [u.seat, u.amount]), x.collected.map((c) => [c.seat, c.amount, c.pot, c.board ?? null]).sort(), x.total_pot, x.rake, x.players.map((p) => [p.seat, p.position, p.stack])]);
    check(key(h) === key(r), `${label}: hand ${r.id} differs`);
    check(h.derived.ok, `${label}: hand ${r.id} reconstructs: ${h.derived.issues}`);
    if (r.derived && r.derived.allin && h.derived.allin) {
      for (const [s, e] of Object.entries(r.derived.allin.equity)) check(Math.abs(h.derived.allin.equity[s] - e) < 0.02, `${label}: hand ${r.id} all-in equity ${h.derived.allin.equity[s]} vs ${e}`);
    }
  });
  console.log(`hand histories ${label}: ${rust.length} hands compared`);
};
compareHands('samples', readFileSync(new URL('data/samples/pokerstars-sample.txt', root), 'utf8'), readFileSync(new URL('research/vectors/sample-hands.jsonl', root), 'utf8'), 1000);
try {
  const text = readFileSync(new URL('data/synthetic/hands.txt', root), 'utf8');
  const head = text.split(/\n(?=PokerStars Hand #)/).slice(0, 400).join('\n');
  const jsonl = readFileSync(new URL('data/synthetic/hands.jsonl', root), 'utf8').split('\n').slice(0, 400).join('\n');
  compareHands('synthetic', head, jsonl, 400);
} catch (e) {
  console.log('synthetic corpus not present (run `pe hh simulate`); skipped');
}

// street-by-street ranges and river reviews against the Rust engine
{
  const rv = load('ranges.json');
  const t0 = Date.now();
  const table = FrequencyTable.fromHands(rv.hands);
  for (const c of rv.cases) {
    const r = reconstructRanges(rv.hands[c.hand], table, rv.options);
    const want = c.ranges;
    check(r.snapshots.length === want.snapshots.length, `ranges ${want.id}: snapshots`);
    want.snapshots.forEach((ws, si) => {
      const s = r.snapshots[si];
      if (!s) return;
      check(s.label === ws.label && s.board === ws.board, `ranges ${want.id} ${ws.label}: label/board`);
      ws.seats.forEach((wx, k) => {
        const x = s.seats[k];
        if (!x) { check(false, `ranges ${want.id} ${ws.label}: seat ${wx.seat} missing`); return; }
        let sum = 0;
        for (let i = 0; i < x.probs.length; i++) sum += x.probs[i] * (i + 1);
        check(close(sum, wx.checksum, 1e-13), `ranges ${want.id} ${ws.label} seat ${wx.seat}: checksum ${sum} vs ${wx.checksum}`);
        wx.sample.forEach((p, j) => check(x.probs[17 * j] === p, `ranges ${want.id} ${ws.label} seat ${wx.seat}: combo ${17 * j} ${x.probs[17 * j]} vs ${p}`));
        check(close(x.effective_combos, wx.effective_combos, 1e-12), `ranges ${want.id} ${ws.label} seat ${wx.seat}: effective combos`);
        check(x.possible_combos === wx.possible_combos, `ranges ${want.id} ${ws.label}: possible combos`);
        check(JSON.stringify(x.top.map((t) => t[0])) === JSON.stringify(wx.top.map((t) => t[0])), `ranges ${want.id} ${ws.label} seat ${wx.seat}: top combos`);
        check(!!x.actual === !!wx.actual && (!x.actual || (x.actual.prob === wx.actual.prob && close(x.actual.bits, wx.actual.bits, 1e-12) && x.actual.hpd_quantile === wx.actual.hpd_quantile)), `ranges ${want.id} ${ws.label} seat ${wx.seat}: actual hand`);
      });
    });
    check(r.actions.length === want.actions.length, `ranges ${want.id}: actions`);
    want.actions.forEach((wa, i) => {
      const a = r.actions[i];
      check(a && a.context === wa.context && a.frequencies.every((f, j) => f === wa.frequencies[j]) && a.likelihood_actual === wa.likelihood_actual, `ranges ${want.id}: action ${i} ${a && a.context} vs ${wa.context}`);
    });
  }
  console.log(`ranges: ${rv.cases.length} hands, ${(Date.now() - t0) / 1000}s`);
  const t1 = Date.now();
  for (const c of rv.reviews) {
    const want = c.review;
    const r = reviewRiver(rv.hands[c.hand], table, rv.options, rv.review_options);
    check(!!r, `review ${want.id}: produced`);
    if (!r) continue;
    check(r.iterations === want.iterations && r.combos.join() === want.combos.join(), `review ${want.id}: iterations ${r.iterations}/${want.iterations}, combos ${r.combos}/${want.combos}`);
    check(close(r.pot_bb, want.pot_bb, 1e-12) && r.bets.every((b, i) => close(b, want.bets[i], 1e-12)) && r.raises.every((b, i) => close(b, want.raises[i], 1e-12)), `review ${want.id}: spot`);
    check(close(r.exploitability_pct, want.exploitability_pct, 1e-6), `review ${want.id}: exploitability ${r.exploitability_pct} vs ${want.exploitability_pct}`);
    want.decisions.forEach((wd, i) => {
      const d = r.decisions[i];
      check(d && d.taken === wd.taken && d.actions.join() === wd.actions.join() && d.size_matched === wd.size_matched, `review ${want.id}: decision ${i} actions`);
      if (!d) return;
      wd.range_frequencies.forEach((f, a) => check(close(d.range_frequencies[a], f, 1e-7), `review ${want.id}: decision ${i} range frequency ${a}`));
      wd.probs.forEach((p, a) => check(close(d.probs[a], p, 1e-7), `review ${want.id}: decision ${i} prob ${a} ${d.probs[a]} vs ${p}`));
      wd.evs.forEach((v, a) => check(close(d.evs[a], v, 1e-6), `review ${want.id}: decision ${i} ev ${a} ${d.evs[a]} vs ${v}`));
      if (wd.path_probability !== null) check(close(d.path_probability, wd.path_probability, 1e-7), `review ${want.id}: decision ${i} path probability`);
      check(close(d.opponent_path_probability, wd.opponent_path_probability, 1e-7), `review ${want.id}: decision ${i} opponent path probability`);
    });
  }
  console.log(`river reviews: ${rv.reviews.length} hands, ${(Date.now() - t1) / 1000}s`);
}

// trainer: dealing from the joint distribution, equilibrium self-play and scoring
{
  const t0 = Date.now();
  check(gradeOf(0) === 'Best' && gradeOf(0.01) === 'Good' && gradeOf(0.05) === 'Inaccuracy' && gradeOf(0.1) === 'Mistake' && gradeOf(0.5) === 'Blunder', 'trainer: grades');
  const solved = (config, iters) => {
    const s = new HuSolver(prepareSpot(config), { algo: 'DCFR' });
    for (let i = 0; i < iters; i++) s.iterate();
    return s;
  };
  /** Plays `hands` hands with the user following `policy(hint, rand)`; returns per-seat nets and decision losses. */
  const session = (solver, seed, hands, policy) => {
    const tr = new Trainer(solver, seed), rand = rng(seed + 1), nets = [[], []], shares = [];
    let bad = 0;
    for (let i = 0; i < hands; i++) {
      const seat = i % 2;
      let v = tr.newHand(seat);
      while (!v.done) {
        const rec = tr.act(policy(tr.hint(), rand));
        shares.push(rec.lossShare);
        if (!(rec.loss >= 0 && Math.abs(rec.evs[rec.best] - rec.evs[rec.chosen] - rec.loss) < 1e-9 && rec.evs.every((x) => x <= rec.evs[rec.best]))) bad++;
        v = tr.view();
      }
      nets[seat].push(v.result.net);
    }
    check(bad === 0, `trainer: ${bad} decisions where the loss is not the gap to the best action`);
    return { tr, nets, shares };
  };
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const se = (xs) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1) / xs.length); };
  const followEq = (hint, rand) => pick(hint.probs, rand);

  // the closed-form river: no card removal between the ranges, so player 0's eight hands are dealt equally often
  const cf = solved(PRESETS[2].config, 2000);
  const deals = new Trainer(cf, 5), counts = new Array(cf.hands[0].length).fill(0);
  let clash = 0;
  for (let i = 0; i < 8000; i++) {
    const [a, b] = deals.deal();
    counts[a]++;
    if (cf.hands[0][a].some((c) => cf.hands[1][b].includes(c))) clash++;
  }
  check(clash === 0, 'trainer: dealt hands share no card');
  const p = 1 / counts.length, sd = Math.sqrt(8000 * p * (1 - p));
  counts.forEach((c, i) => check(Math.abs(c - 8000 * p) < 4.5 * sd, `trainer: hand ${i} dealt ${c} times, expected ${8000 * p}`));
  // following the equilibrium loses nothing, and the realised results average the game's value for each seat
  const value = cf.exploitability().ev;
  const eq = session(cf, 21, 6000, followEq);
  check(mean(eq.shares) < 0.002, `trainer: equilibrium play loses ${mean(eq.shares)} of the pot per decision`);
  for (const seat of [0, 1]) check(Math.abs(mean(eq.nets[seat]) - value[seat]) < 4 * se(eq.nets[seat]), `trainer: seat ${seat} averages ${mean(eq.nets[seat])}, value ${value[seat]} ± ${se(eq.nets[seat])}`);

  // the benchmark river: the same with card removal between the ranges, and a check/fold policy that loses
  const srp = solved(PRESETS[0].config, 300);
  const v0 = srp.exploitability().ev;
  const good = session(srp, 31, 3000, followEq);
  const bad = session(srp, 31, 1500, () => 0);
  check(mean(good.shares) < 0.01, `trainer: equilibrium play on the SRP river loses ${mean(good.shares)} of the pot per decision`);
  check(mean(bad.shares) > mean(good.shares) + 0.01, `trainer: check/fold loses ${mean(bad.shares)} vs ${mean(good.shares)}`);
  for (const seat of [0, 1]) check(Math.abs(mean(good.nets[seat]) - v0[seat]) < 4 * se(good.nets[seat]), `trainer: SRP seat ${seat} averages ${mean(good.nets[seat])}, value ${v0[seat]} ± ${se(good.nets[seat])}`);
  check(good.tr.session.hands === 3000 && good.tr.session.decisions === good.shares.length, 'trainer: session totals');
  console.log(`trainer: ${6000 + 4500} hands, equilibrium play loses ${(100 * mean(eq.shares)).toFixed(3)}% and ${(100 * mean(good.shares)).toFixed(3)}% of the pot per decision, check/fold ${(100 * mean(bad.shares)).toFixed(2)}%; ${(Date.now() - t0) / 1000}s`);
}

console.log(`${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
