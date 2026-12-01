// Trainer: play hands of a solved spot against its equilibrium.
//
// Each hand deals both players' cards from the joint distribution of the two ranges
// (exact card removal), so hands come up as often as the solve weighs them. The
// opponent's actions are drawn from the equilibrium strategy for the opponent's actual
// cards, and turn-to-river cards from the cards that are left. Each of the user's
// decisions is scored by its EV loss: the value of the best action minus the value of
// the action taken, for the user's actual hand against the opponent's equilibrium range
// at that point, with equilibrium play afterwards (the solver's counterfactual action
// values). The realised result of a hand is reported too, but it is mostly luck; the
// EV loss is the score.

import { rng as makeRng, cardsStr } from './cards.js';
import { actionLabel } from './tree.js';

/** Grades by EV loss as a share of the pot at the decision. */
export const GRADES = [
  { name: 'Best', max: 0.005, note: 'within 0.5% of the pot of the best action' },
  { name: 'Good', max: 0.02, note: 'within 2%' },
  { name: 'Inaccuracy', max: 0.06, note: 'within 6%' },
  { name: 'Mistake', max: 0.15, note: 'within 15%' },
  { name: 'Blunder', max: Infinity, note: 'more than 15% of the pot' },
];
export const gradeOf = (lossShare) => GRADES.find((g) => lossShare <= g.max).name;

/** Index drawn with probability proportional to non-negative weights. */
export function pick(weights, rand) {
  let total = 0;
  for (const w of weights) total += w;
  if (!(total > 0)) return -1;
  let r = rand.float() * total;
  for (let i = 0; i < weights.length; i++) {
    if (weights[i] <= 0) continue;
    r -= weights[i];
    if (r < 0) return i;
  }
  for (let i = weights.length - 1; i >= 0; i--) if (weights[i] > 0) return i;
  return -1;
}

export class Trainer {
  /** `solver` is a solved HuSolver; `seed` fixes the cards and the opponent's choices. */
  constructor(solver, seed = 1) {
    this.solver = solver;
    this.rand = makeRng(seed);
    // player 0's marginal in the joint deal: its weight times the compatible weight of player 1's range
    const tot = solver.compat[0].compatible(solver.weights[1]);
    this.dealWeights0 = Float64Array.from(solver.weights[0], (w, h) => w * tot[h]);
    this.session = { hands: 0, decisions: 0, loss: 0, lossShare: 0, net: 0, grades: Object.fromEntries(GRADES.map((g) => [g.name, 0])) };
    this.state = null;
  }

  /** Both hands from the joint distribution of the ranges: [index in range 0, index in range 1]. */
  deal() {
    const s = this.solver;
    const h0 = pick(this.dealWeights0, this.rand);
    const c0 = s.hands[0][h0];
    const w1 = Float64Array.from(s.weights[1], (w, h) => (s.hands[1][h].some((c) => c0.includes(c)) ? 0 : w));
    return [h0, pick(w1, this.rand)];
  }

  /** Starts a hand with the user in `seat` (0 out of position, 1 in position). */
  newHand(seat) {
    this.state = { seat, hands: this.deal(), node: 0, history: [], decisions: [], ownPath: 1, done: false, result: null };
    this.advance();
    return this.view();
  }

  /** The acting player's equilibrium strategy for hand `h` at a decision node, and optionally the action values and the range's frequencies. */
  decision(node, h, withValues = true) {
    const s = this.solver, nd = s.tree.nodes[node], p = nd.player, n = s.hands[p].length, k = nd.actions.length;
    const sigma = s.averageStrategy(node);
    const probs = Array.from({ length: k }, (_, a) => sigma[a * n + h]);
    if (!withValues) return { probs };
    const { evs, reach } = s.actionValues(node);
    let tot = 0;
    for (let x = 0; x < n; x++) tot += reach[x];
    const range = Array.from({ length: k }, (_, a) => {
      if (!(tot > 0)) return 0;
      let v = 0;
      for (let x = 0; x < n; x++) v += reach[x] * sigma[a * n + x];
      return v / tot;
    });
    return { probs, evs: Array.from({ length: k }, (_, a) => evs[a][h]), range };
  }

  entry(node, p, a) {
    const t = this.solver.tree, nd = t.nodes[node], child = t.nodes[nd.children[a]];
    return { kind: 'action', player: p, label: actionLabel(nd.actions[a]), type: nd.actions[a].type, amount: child.contrib[p] - nd.contrib[p] };
  }

  /** Plays the opponent's decisions and dealt cards until it is the user's turn or the hand ends. */
  advance() {
    const st = this.state, s = this.solver, t = s.tree;
    for (;;) {
      const nd = t.nodes[st.node];
      if (nd.kind === 'terminal') { this.finish(); return; }
      if (nd.kind === 'chance') {
        const held = new Set([...s.hands[0][st.hands[0]], ...s.hands[1][st.hands[1]]]);
        const options = [];
        nd.cards.forEach((c, i) => { if (!held.has(c)) options.push(i); });
        const i = options[this.rand.below(options.length)];
        st.history.push({ kind: 'card', card: cardsStr([nd.cards[i]]) });
        st.node = nd.children[i];
        continue;
      }
      if (nd.player === st.seat) return;
      const p = nd.player;
      const a = pick(this.decision(st.node, st.hands[p], false).probs, this.rand);
      st.history.push(this.entry(st.node, p, a));
      st.node = nd.children[a];
    }
  }

  /** The solution for the user's current decision, before acting. */
  hint() {
    const st = this.state;
    if (!st || st.done || this.solver.tree.nodes[st.node].player !== st.seat) return null;
    const nd = this.solver.tree.nodes[st.node];
    return { ...this.decision(st.node, st.hands[st.seat]), actions: nd.actions.map(actionLabel), types: nd.actions.map((x) => x.type), pathProbability: st.ownPath };
  }

  /** Scores the user's action `a` at the current decision and plays on. */
  act(a) {
    const st = this.state, s = this.solver, nd = st && s.tree.nodes[st.node];
    if (!st || st.done || nd.kind !== 'decision' || nd.player !== st.seat) throw new Error('it is not your turn');
    if (!(a >= 0 && a < nd.actions.length)) throw new Error('no such action');
    const info = this.decision(st.node, st.hands[st.seat]);
    let best = 0;
    for (let x = 1; x < info.evs.length; x++) if (info.evs[x] > info.evs[best]) best = x;
    const loss = Math.max(info.evs[best] - info.evs[a], 0);
    const lossShare = loss / nd.pot;
    const grade = gradeOf(lossShare);
    const record = {
      board: cardsStr(nd.board), pot: nd.pot, actions: nd.actions.map(actionLabel), types: nd.actions.map((x) => x.type),
      chosen: a, best, probs: info.probs, evs: info.evs, range: info.range, loss, lossShare, grade,
      frequency: info.probs[a], pathProbability: st.ownPath,
    };
    st.decisions.push(record);
    st.history.push(this.entry(st.node, st.seat, a));
    st.ownPath *= info.probs[a];
    const ss = this.session;
    ss.decisions++; ss.loss += loss; ss.lossShare += lossShare; ss.grades[grade]++;
    st.node = nd.children[a];
    this.advance();
    return record;
  }

  /** The realised result for the user: the solver's payoff for the two actual hands at the terminal node (rake, splits and side rules included). */
  finish() {
    const st = this.state, s = this.solver, nd = s.tree.nodes[st.node], o = 1 - st.seat;
    const opp = new Float64Array(s.hands[o].length);
    opp[st.hands[o]] = 1;
    const net = s.terminal(st.node, st.seat, opp)[st.hands[st.seat]];
    st.done = true;
    st.result = { net, showdown: !!nd.showdown, folder: nd.showdown ? null : nd.folded[0] ? 0 : 1, pot: nd.pot };
    this.session.hands++;
    this.session.net += net;
  }

  view() {
    const st = this.state, s = this.solver, t = s.tree, nd = t.nodes[st.node], me = st.seat, o = 1 - me;
    const yourTurn = !st.done && nd.kind === 'decision' && nd.player === me;
    return {
      seat: me,
      hand: cardsStr(s.hands[me][st.hands[me]]),
      opponentHand: st.done ? cardsStr(s.hands[o][st.hands[o]]) : null,
      board: cardsStr(nd.board),
      board2: s.spot.board2 ? cardsStr(s.spot.board2) : null,
      pot: nd.pot,
      stacks: [s.spot.stacks[me] - nd.contrib[me], s.spot.stacks[o] - nd.contrib[o]],
      history: st.history,
      actions: yourTurn ? nd.actions.map((a, i) => ({ label: actionLabel(a), type: a.type, amount: t.nodes[nd.children[i]].contrib[me] - nd.contrib[me] })) : [],
      yourTurn,
      done: st.done,
      result: st.result,
      decisions: st.decisions,
      session: this.session,
    };
  }
}
