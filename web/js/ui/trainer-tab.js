// Trainer tab: deal hands from a solved spot and play them against the equilibrium; every
// decision is scored by its EV loss (engine/trainer.js runs in the trainer's own worker).
import { $, escapeHtml, suitHtml } from '../app.js';
import { PRESETS } from './presets.js';
import { currentSpot } from './solver-tab.js';
import { GRADES } from '../engine/trainer.js';

const CUSTOM = 'custom';
let engine = null, solvedSpot = null, handNo = 0, state = null, feedback = null, busy = false;

const fmt = (x) => (Math.abs(x) < 0.05 ? '0.0' : x.toFixed(1));
const signed = (x) => (x > 0.05 ? `+${x.toFixed(1)}` : x < -0.05 ? x.toFixed(1) : '0.0');
const pct = (x, d = 0) => `${(100 * x).toFixed(d)}%`;
const RANK = '23456789TJQKA';
const highFirst = (s) => (s.match(/../g) || []).sort((a, b) => RANK.indexOf(b[0]) - RANK.indexOf(a[0]) || 'cdhs'.indexOf(b[1]) - 'cdhs'.indexOf(a[1])).join('');
const cardsHtml = (s) => (s.match(/../g) || []).map((c) => `<span class="pcard">${suitHtml(c)}</span>`).join('');
function actionColors(types) {
  const bets = types.map((t, i) => [t, i]).filter(([t]) => t === 'bet' || t === 'raise').map(([, i]) => i);
  return types.map((t, i) => {
    if (t === 'fold') return 'var(--a-fold)';
    if (t === 'check' || t === 'call') return 'var(--a-check)';
    if (t === 'allin') return 'var(--a-allin)';
    const j = bets.indexOf(i), k = bets.length;
    return ['var(--a-bet1)', 'var(--a-bet2)', 'var(--a-bet3)'][k <= 1 ? 1 : Math.min(2, Math.round((j / (k - 1)) * 2))];
  });
}
/** "bet 4.5 bb" for you, "bets 4.5 bb" for the opponent. */
function actionText(e, you) {
  const share = (e.label.match(/\d+%/) || [''])[0];
  const s = you ? '' : 's';
  switch (e.type) {
    case 'fold': return `fold${s}`;
    case 'check': return `check${s}`;
    case 'call': return `call${s} ${fmt(e.amount)} bb`;
    case 'bet': return `bet${s} ${fmt(e.amount)} bb (${share} of the pot)`;
    case 'raise': return `raise${s}, putting in ${fmt(e.amount)} bb (a ${share}-pot raise)`;
    default: return `${you ? 'go' : 'goes'} all-in for ${fmt(e.amount)} bb`;
  }
}

function decisionTable(d, chosen) {
  const colors = actionColors(d.types);
  let best = 0;
  for (let i = 1; i < d.evs.length; i++) if (d.evs[i] > d.evs[best]) best = i;
  const rows = d.actions.map((a, i) => `<tr${i === chosen ? ' class="chosen"' : ''}><td><i class="dot" style="background:${colors[i]}"></i>${escapeHtml(a)}${i === chosen ? ' <span class="label-chip">yours</span>' : ''}${i === best ? ' <span title="highest value">★</span>' : ''}</td><td class="num">${pct(d.probs[i])}</td><td class="num">${pct(d.range[i])}</td><td class="num">${d.evs[i].toFixed(2)}</td></tr>`).join('');
  return `<div class="table-wrap"><table><thead><tr><th>Action</th><th class="num" title="How often the equilibrium takes the action with your cards">Your cards</th><th class="num" title="How often the whole range takes it here">Range</th><th class="num" title="Value of the action for your cards against the opponent's equilibrium range, equilibrium play afterwards">Value (bb)</th></tr></thead><tbody>${rows}</tbody></table></div><p class="small muted">Your cards and Range: how often the equilibrium takes each action. Value: what each action is worth with your cards, with equilibrium play afterwards.</p>`;
}

function feedbackHtml(f) {
  const verdict = f.loss < 1e-9 ? 'the best action' : `${f.loss.toFixed(2)} bb worse than ${escapeHtml(f.actions[f.best])} (${pct(f.lossShare, 1)} of the pot)`;
  const off = f.pathProbability < 0.05 ? '<p class="small muted">Your earlier action this hand is one the equilibrium rarely takes with these cards, so its strategy at this point is rough; the values still compare the actions from here.</p>' : '';
  return `<div class="tr-feedback"><p><span class="grade ${f.grade.toLowerCase()}">${f.grade}</span> <b>${escapeHtml(f.actions[f.chosen])}</b> is ${verdict}. With your cards the equilibrium takes it ${pct(f.frequency)} of the time.</p>${off}${decisionTable(f, f.chosen)}</div>`;
}

function renderSession(s) {
  if (!s || !s.hands && !s.decisions) { $('#tr-session').innerHTML = ''; return; }
  const avg = s.decisions ? s.loss / s.decisions : 0, share = s.decisions ? s.lossShare / s.decisions : 0;
  const kpis = [[s.hands, 'hands played'], [s.decisions, 'decisions'], [`${avg.toFixed(2)} bb`, 'average EV loss'], [pct(share, 1), 'of the pot per decision'], [`${signed(s.net)} bb`, 'result (luck included)']];
  $('#tr-session').innerHTML = `<div class="kpis">${kpis.map(([v, l]) => `<div class="kpi"><b>${v}</b><span>${l}</span></div>`).join('')}</div><p class="small">${GRADES.map((g) => `<span class="grade ${g.name.toLowerCase()}" title="${g.note}">${g.name} ${s.grades[g.name]}</span>`).join(' ')}</p>`;
}

function renderTable() {
  const v = state;
  const backs = v.hand.length / 2;
  const board = `<div class="tr-board">${cardsHtml(v.board)}</div>${v.board2 ? `<div class="tr-board">${cardsHtml(v.board2)}</div><p class="small muted">Double board: each board is worth half the pot.</p>` : ''}`;
  const info = `<p class="small">Pot <b>${fmt(v.pot)} bb</b> · your stack ${fmt(v.stacks[0])} bb · opponent's ${fmt(v.stacks[1])} bb</p>`;
  const opp = v.opponentHand ? cardsHtml(highFirst(v.opponentHand)) : '<span class="pcard back">?</span>'.repeat(backs);
  const players = `<div class="tr-players"><div><span class="small muted">You, ${v.seat === 0 ? 'out of position' : 'in position'}</span><div>${cardsHtml(highFirst(v.hand))}</div></div><div><span class="small muted">Opponent</span><div>${opp}</div></div></div>`;
  const hist = v.history.length ? `<ol class="tr-history small">${v.history.map((e) => (e.kind === 'card' ? `<li>Dealt ${cardsHtml(e.card)}</li>` : `<li><b>${e.player === v.seat ? 'You' : 'Opponent'}</b> ${actionText(e, e.player === v.seat)}</li>`)).join('')}</ol>` : '';
  let result = '';
  if (v.done) {
    const r = v.result;
    const how = r.showdown ? 'Showdown' : r.folder === v.seat ? 'You folded' : 'The opponent folded';
    const what = r.net > 0.05 ? `you win ${fmt(r.net)} bb` : r.net < -0.05 ? `you lose ${fmt(-r.net)} bb` : r.showdown ? 'the opponent takes the pot, and you had put nothing into it' : 'you had put nothing in';
    result = `<p class="tr-result">${how}: ${what} from this spot.</p><p class="small muted">The result of one hand is mostly luck; the score is the EV loss of your decisions.</p>`;
  }
  $('#tr-hand-no').textContent = `#${handNo}`;
  $('#tr-table').innerHTML = board + info + players + hist + result;
  const acts = $('#tr-actions');
  if (v.yourTurn) {
    const colors = actionColors(v.actions.map((a) => a.type));
    acts.innerHTML = v.actions.map((a, i) => `<button class="btn" type="button" data-a="${i}" style="border-left-color:${colors[i]}">${escapeHtml(a.label)}${a.amount > 0 ? ` · ${fmt(a.amount)} bb` : ''}</button>`).join('');
    for (const b of acts.querySelectorAll('[data-a]')) b.addEventListener('click', () => act(+b.dataset.a));
  } else if (v.done) {
    acts.innerHTML = '<button class="btn primary" type="button" id="tr-next">Next hand</button>';
    $('#tr-next').addEventListener('click', deal);
  } else acts.innerHTML = '';
  renderSession(v.session);
  renderReview();
}

function renderReview() {
  const ds = state && state.decisions;
  const card = $('#tr-review-card');
  if (!state || !state.done || !ds.length) { card.hidden = true; return; }
  card.hidden = false;
  $('#tr-review').innerHTML = `<div class="table-wrap"><table><thead><tr><th>Board</th><th class="num">Pot</th><th>Yours</th><th>Best</th><th class="num">EV loss</th><th>Grade</th><th class="num">Played at eq.</th></tr></thead><tbody>${ds.map((d) => `<tr><td class="cards">${suitHtml(d.board)}</td><td class="num">${fmt(d.pot)} bb</td><td>${escapeHtml(d.actions[d.chosen])}</td><td>${escapeHtml(d.actions[d.best])}</td><td class="num">${d.loss.toFixed(2)} bb</td><td><span class="grade ${d.grade.toLowerCase()}">${d.grade}</span></td><td class="num">${pct(d.frequency)}</td></tr>`).join('')}</tbody></table></div>`;
}

async function showHint() {
  if (!$('#tr-hint').checked || !state || !state.yourTurn) return;
  try {
    const r = await engine.run('train-hint', {}, ['train-hint']);
    if (!r.hint || !state.yourTurn) return;
    $('#tr-feedback').insertAdjacentHTML('beforeend', `<div class="tr-feedback"><p class="small"><b>The solution for this decision</b>, shown because "show the solution before I act" is on:</p>${decisionTable(r.hint, -1)}</div>`);
  } catch (e) { /* the hint is optional */ }
}

async function act(a) {
  if (busy) return;
  busy = true;
  for (const b of document.querySelectorAll('#tr-actions button')) b.disabled = true;
  try {
    const r = await engine.run('train-act', { action: a }, ['train-state']);
    state = r.state;
    feedback = r.feedback;
    $('#tr-feedback').innerHTML = feedbackHtml(feedback);
    renderTable();
    await showHint();
  } catch (e) { $('#tr-status').textContent = e.message; }
  busy = false;
}

function seatFor(n) {
  const s = $('#tr-seat').value;
  return s === 'alt' ? n % 2 : +s;
}

async function deal() {
  if (busy) return;
  busy = true;
  try {
    handNo++;
    const r = await engine.run('train-new', { seat: seatFor(handNo - 1) }, ['train-state']);
    state = r.state;
    feedback = null;
    $('#tr-feedback').innerHTML = '';
    renderTable();
    await showHint();
  } catch (e) { $('#tr-status').textContent = e.message; }
  busy = false;
}

/** The chosen spot: a preset, or the custom spot currently set up in the Spot solver tab. */
function chosenSpot() {
  const v = $('#tr-spot').value;
  if (v === CUSTOM) {
    const s = currentSpot();
    return { key: CUSTOM, config: s.config, iters: s.iters, target: s.target > 0 ? s.target : 0.2, label: s.description };
  }
  const p = PRESETS[+v];
  return { key: v, config: p.config, iters: p.iters, target: 0.2, label: p.name };
}

async function start() {
  if (busy) return;
  let spot;
  try { spot = chosenSpot(); } catch (e) { $('#tr-status').textContent = `${e.message}.`; return; }
  busy = true;
  $('#tr-start').disabled = true;
  $('#tr-status').textContent = 'Solving…';
  try {
    const r = await engine.run('train-solve', { config: spot.config, maxIterations: spot.iters, targetPct: spot.target, checkEvery: Math.max(10, Math.round(spot.iters / 20)), seed: (Math.random() * 2 ** 32) >>> 0 }, ['train-ready'], (m) => {
      if (m.type === 'progress') $('#tr-status').textContent = `Solving: ${m.pctPot.toFixed(2)}% of the pot from equilibrium after ${m.iteration} iterations…`;
    });
    solvedSpot = spot.key;
    handNo = 0;
    $('#tr-status').textContent = `${spot.key === CUSTOM ? `Custom spot (${spot.label}): solved` : 'Solved'} to ${r.pctPot.toFixed(2)}% of the pot in ${r.iterations} iterations (${r.seconds.toFixed(1)} s); ranges of ${r.hands[0]} and ${r.hands[1]} hands.`;
    busy = false;
    await deal();
  } catch (e) {
    $('#tr-status').textContent = e.message;
    busy = false;
  }
  $('#tr-start').disabled = false;
  $('#tr-start').textContent = 'Solve again and deal';
}

function note() {
  const v = $('#tr-spot').value;
  $('#tr-note').textContent = v === CUSTOM
    ? 'The game, board, ranges, pot, stack and bet sizes set in the Spot solver tab, solved again here with that tab\'s iteration cap and stopping point. Change them there, then press Solve and deal again.'
    : PRESETS[+v].note;
}

/** Called from the Spot solver tab's "Practise this spot" button (after the tab switch). */
export function practiseCustomSpot() {
  if (!engine) return;
  $('#tr-spot').value = CUSTOM;
  note();
  start();
}

export function initTrainer(eng) {
  engine = eng;
  $('#tr-spot').innerHTML = PRESETS.map((p, i) => `<option value="${i}">${escapeHtml(p.name)}</option>`).join('') + `<option value="${CUSTOM}">Custom: the spot set up in the Spot solver tab</option>`;
  note();
  $('#tr-spot').addEventListener('change', () => {
    note();
    if (solvedSpot !== null) $('#tr-status').textContent = 'A new spot needs a new solve: press Solve and deal.';
    $('#tr-start').textContent = 'Solve and deal';
  });
  $('#tr-start').addEventListener('click', start);
  $('#tr-hint').addEventListener('change', () => { if ($('#tr-hint').checked) showHint(); });
}
