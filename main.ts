// stocks-race-24h bot: trend-rider core + mean-reversion dip leg.
//
// Idea (validated offline on the dev window with an exact replica of the harness
// fill model): the four xStocks drift in slow multi-hour trends with small
// per-minute noise, and a full round trip costs ~35 bps. So the bot does two
// things only, both sized to clear that cost:
//   CORE  - buy a breakout (new 60-bar high, price above its 240-bar mean, with
//           some 30-bar momentum behind it), then ride it with a 100 bps
//           trailing stop. Never buy back below the peak it was stopped out of
//           (no dead-cat bounce re-entries), and never hold a loser that has
//           made no new high for 240 bars.
//   DIP   - buy a sharp dip below the trailing 60-bar mean (volatility-scaled,
//           only when the long trend is not down), sell on the bounce back to
//           the mean. Dips may also top up a core position, riding its exit.
//
// Cash discipline: core takes 20% of equity per symbol (four symbols = 80%),
// leaving cash for the dip leg. No shorts, no leverage, long only.
// Wind-down: no dip entries after bar 1320, everything sold after bar 1380,
// so nothing is left to the forced final sale at a bad price.
//
// Deterministic: every decision is a pure function of the bars received so
// far. No randomness, no clock, no environment, no files.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters

/** Bars in a window (both windows are 1440 one-minute bars). */
const TOTAL_BARS = 1440;
/** Core: lookback for the breakout high. */
const LOOK = 60;
/** Core: long mean length (bars). */
const LONG_N = 240;
/** Dip: trailing-mean length (bars). */
const REF_N = 60;
/** Dip: long EMA length for the trend filter. */
const LONG_EMA_N = 240;
/** Buy at most this share of equity per core entry. */
const CORE_SIZE_NUM = 20n;
const CORE_SIZE_DEN = 100n;
/** Dip entry size (share of equity). */
const DIP_SIZE_NUM = 15n;
const DIP_SIZE_DEN = 100n;
/** Dip top-up size (share of equity). */
const DIP_ADD_NUM = 8n;
const DIP_ADD_DEN = 100n;
/** Most dip top-ups per position. */
const MAX_ADDS = 2;
/** Core entry: close must be at least this far above the long mean (bps, may be negative). */
const TOL_BPS = -50;
/** Core exit: close this far below the long mean (bps) ends the ride. */
const EXIT_TOL_BPS = 50;
/** Core entry: breakout band above the trailing high (bps). */
const BAND_BPS = 0;
/** Core trailing stop (bps below the running peak). */
const TRAIL_BPS = 100;
/** Hard stop (bps below cost). */
const STOP_BPS = 100;
/** Bars of cooldown after a core exit. */
const COOL_BARS = 60;
/** Core exit: underwater and no new high for this many bars. */
const STALE_BARS = 240;
/** Dip entry: how many vol-scaled deviations below the trailing mean. */
const DIP_K1 = 1.5;
/** Dip top-up: deeper dip needed. */
const DIP_K2 = 2.25;
/** Dip exit: take profit (bps above cost). */
const DIP_TAKE_BPS = 90;
/** Dip exit: bounce back to this far above the trailing mean (bps). */
const RET_REF_BPS = 30;
/** Dip entry: long trend must not be further below the EMA than this (bps). */
const TREND_TOL_BPS = 150;
/** No dip entries after this trading bar. */
const DIP_LAST_BAR = TOTAL_BARS - 120;
/** Sell everything after this trading bar. */
const WIND_DOWN_BAR = TOTAL_BARS - 60;
/** Core entry: 30-bar return must clear this multiple of per-bar vol (x sqrt(30) / 2). */
const MOM_K = 0.5;
const MOM_FACTOR = 2.74;
/** Max slippage allowed on any order (bps from the latest close). */
const MAX_SLIP_BPS = 200;
/** Smallest buy we bother sending (quote units: 5 USDC). */
const MIN_NOTIONAL = 5_000_000n;

/**
 * Typical deviation of a close from its trailing 60-bar mean (bps), per symbol,
 * measured on the dev window. Only scales the dip trigger.
 */
const DEV_SD_BPS: Record<string, number> = { NVDAX: 48, QQQX: 14, SPYX: 7.6, TSLAX: 21 };
/** Typical per-bar return size (bps), per symbol, measured on the dev window. */
const VOL_BPS: Record<string, number> = { NVDAX: 9.4, QQQX: 2.1, SPYX: 1.36, TSLAX: 5.0 };

// ---------------------------------------------------------------- per-symbol state

type Kind = 'core' | 'dip';

interface SymState {
  /** Last closes, oldest first (at most LONG_N). */
  closes: number[];
  /** Running sum of closes (for the long mean). */
  sumLong: number;
  /** Last closes for the dip reference (at most REF_N). */
  refCloses: number[];
  sumRef: number;
  /** Last closes for the 30-bar momentum (at most 31). */
  momCloses: number[];
  /** Long EMA of closes, for the dip trend filter. */
  emaLong: number | null;
  /** What kind of position we hold (null when flat). */
  kind: Kind | null;
  /** Running peak close while holding a core position. */
  peak: number;
  /** Trading bar on which the peak was set. */
  peakBar: number;
  /** Highest peak a core exit ever left behind (re-entry needs to beat it). */
  lastPeak: number;
  /** Trading bar before which no core re-entry. */
  coolUntil: number;
  /** Dip top-ups taken on the current position. */
  dipAdds: number;
}

const states = new Map<string, SymState>();

function symState(sym: string): SymState {
  let s = states.get(sym);
  if (s === undefined) {
    s = {
      closes: [], sumLong: 0, refCloses: [], sumRef: 0, momCloses: [], emaLong: null,
      kind: null, peak: 0, peakBar: 0, lastPeak: 0, coolUntil: 0, dipAdds: 0,
    };
    states.set(sym, s);
  }
  return s;
}

/** Pending orders we sent, by client id: what they were, to reconcile fills. */
interface Pending { sym: string; kind: Kind; isAdd: boolean; isSell: boolean; isCoreSell: boolean }
const pending = new Map<string, Pending>();
let orderNo = 0;

function clientId(): string {
  orderNo += 1;
  return `o${orderNo}`;
}

/** Trading-bar index: batches since the scored window started (warm-up excluded). */
function tradingBar(state: BarsState): number {
  return state.seq - state.warmupBars;
}

// ---------------------------------------------------------------- helpers

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** Current position value / cost - 1, in bps (0 when flat or costless). */
function pnlBps(state: BarsState, sym: string): number {
  const p = state.positions.get(sym);
  if (p === undefined || p.cost === 0n) return 0;
  const v = state.value(sym, p.qty);
  return (Number(v) / Number(p.cost) - 1) * 10000;
}

/** Buy `notional` of `sym` as `kind` (an add when `isAdd`), if it fits cash/weight. */
function buy(state: BarsState, cashLeft: { v: bigint }, sym: string, notional: bigint, kind: Kind, isAdd: boolean): OrderInput | null {
  const room = state.weightRoom(sym);
  const n = minBig(minBig(notional, room), cashLeft.v);
  if (n < MIN_NOTIONAL) return null;
  cashLeft.v -= n;
  const id = clientId();
  pending.set(id, { sym, kind, isAdd, isSell: false, isCoreSell: false });
  return { side: 'buy', symbol: sym, notional_quote_units: n, max_slippage_bps: MAX_SLIP_BPS, client_id: id };
}

/** Sell the whole position of `sym`. */
function sellAll(state: BarsState, sym: string, isCoreSell: boolean): OrderInput | null {
  const p = state.positions.get(sym);
  if (p === undefined || p.qty === 0n) return null;
  const id = clientId();
  pending.set(id, { sym, kind: 'core', isAdd: false, isSell: true, isCoreSell });
  return { side: 'sell', symbol: sym, qty: p.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: id };
}

// ---------------------------------------------------------------- the strategy

await runBars({
  onBatch(state, batch) {
    const tb = tradingBar(state);
    const orders: OrderInput[] = [];
    const cashLeft = { v: state.cash };

    // Reconcile the fills of the orders sent on the previous batch.
    for (const f of batch.fills) {
      const pend = pending.get(f.client_id);
      if (pend === undefined) continue;
      pending.delete(f.client_id);
      const s = symState(pend.sym);
      if (f.status === 'rejected') {
        if (pend.isSell) {
          // A rejected sell leaves the position (and its kind) in place; a
          // core sell that never filled must not block re-entry.
          if (pend.isCoreSell) { s.coolUntil = 0; s.lastPeak = 0; }
        } else if (!state.positions.has(pend.sym)) {
          // A rejected buy (not a top-up) never opened a position.
          s.kind = null;
          s.dipAdds = 0;
        }
        continue;
      }
      // Filled.
      if (pend.isSell) {
        s.kind = null;
        s.dipAdds = 0;
      } else {
        if (pend.isAdd) s.dipAdds += 1;
      }
    }

    if (state.warmingUp) return [];

    for (const bar of batch.bars) {
      const sym = bar.symbol;
      const s = symState(sym);
      const close = Number(bar.c);

      // Rolling indicators, all from bars strictly before this one.
      let hi = 0;
      for (let k = 0; k < s.closes.length && k < LOOK; k++) {
        const c = s.closes[s.closes.length - 1 - k];
        if (c !== undefined && c > hi) hi = c;
      }
      const lmean = s.closes.length >= LONG_N ? s.sumLong / s.closes.length : null;
      const dref = s.refCloses.length >= REF_N ? s.sumRef / s.refCloses.length : null;
      const c30 = s.momCloses.length > 30 ? s.momCloses[0]! : null;

      // Fold this bar in.
      s.closes.push(close);
      s.sumLong += close;
      if (s.closes.length > LONG_N) s.sumLong -= s.closes.shift()!;
      s.refCloses.push(close);
      s.sumRef += close;
      if (s.refCloses.length > REF_N) s.sumRef -= s.refCloses.shift()!;
      s.momCloses.push(close);
      if (s.momCloses.length > 31) s.momCloses.shift();
      s.emaLong = s.emaLong === null ? close : close * (2 / (LONG_EMA_N + 1)) + s.emaLong * (1 - 2 / (LONG_EMA_N + 1));

      if (s.closes.length < LONG_N) continue;

      const pos = state.positions.get(sym);
      const devSd = DEV_SD_BPS[sym] ?? 21;
      const vol = VOL_BPS[sym] ?? 5;

      // Wind-down: everything out, nothing new.
      if (tb > WIND_DOWN_BAR) {
        if (pos !== undefined) {
          const o = sellAll(state, sym, false);
          if (o !== null) orders.push(o);
        }
        continue;
      }

      if (pos === undefined) {
        s.dipAdds = 0;
        // CORE entry: new 60-bar high, above the long mean, with momentum.
        const r30 = c30 !== null ? (close / c30 - 1) * 10000 : null;
        const momOk = r30 !== null && r30 >= MOM_K * MOM_FACTOR * vol;
        if (
          tb >= s.coolUntil &&
          lmean !== null &&
          close >= lmean * (1 + TOL_BPS / 10000) &&
          close > hi * (1 + BAND_BPS / 10000) &&
          (s.lastPeak === 0 || close > s.lastPeak) &&
          momOk
        ) {
          const notional = (state.equity * CORE_SIZE_NUM) / CORE_SIZE_DEN;
          const o = buy(state, cashLeft, sym, notional, 'core', false);
          if (o !== null) {
            orders.push(o);
            s.kind = 'core';
            s.peak = close;
            s.peakBar = tb;
          }
          continue;
        }
        // DIP entry: sharp dip below the trailing mean, long trend not down.
        if (
          tb <= DIP_LAST_BAR &&
          dref !== null &&
          s.emaLong !== null &&
          close >= s.emaLong * (1 - TREND_TOL_BPS / 10000)
        ) {
          const dipBps = (close / dref - 1) * 10000;
          if (dipBps <= -DIP_K1 * devSd) {
            const notional = (state.equity * DIP_SIZE_NUM) / DIP_SIZE_DEN;
            const o = buy(state, cashLeft, sym, notional, 'dip', false);
            if (o !== null) {
              orders.push(o);
              s.kind = 'dip';
            }
          }
        }
      } else if (s.kind === 'core') {
        if (close > s.peak) { s.peak = close; s.peakBar = tb; }
        const pb = pnlBps(state, sym);
        const trailBps = (close / s.peak - 1) * 10000;
        const stale = pb < 0 && tb - s.peakBar >= STALE_BARS;
        if (
          pb <= -STOP_BPS ||
          trailBps <= -TRAIL_BPS ||
          stale ||
          (lmean !== null && close < lmean * (1 - EXIT_TOL_BPS / 10000))
        ) {
          const o = sellAll(state, sym, true);
          if (o !== null) {
            orders.push(o);
            s.coolUntil = tb + COOL_BARS;
            s.lastPeak = s.peak;
            // kind is cleared when the sell fill arrives (see reconciliation);
            // if the sell is rejected the position is still a core hold.
          }
        } else if (s.dipAdds < MAX_ADDS && tb <= DIP_LAST_BAR && dref !== null) {
          // Dip top-up into a core ride: buy the dip, it exits with the core.
          const dipBps = (close / dref - 1) * 10000;
          if (dipBps <= -DIP_K1 * devSd) {
            const eq = state.equity;
            const pVal = state.value(sym, pos.qty);
            const room = (eq * 50n) / 100n - pVal;
            const notional = minBig((eq * DIP_ADD_NUM) / DIP_ADD_DEN, room);
            const o = buy(state, cashLeft, sym, notional, 'core', true);
            if (o !== null) orders.push(o);
          }
        }
      } else {
        // DIP position: take profit, bounce to the mean, or stop out; top up
        // once more on a deeper dip.
        const pb = pnlBps(state, sym);
        const retToRef = dref !== null ? (close / dref - 1) * 10000 : 0;
        if (pb >= DIP_TAKE_BPS || retToRef >= RET_REF_BPS || pb <= -STOP_BPS) {
          const o = sellAll(state, sym, false);
          if (o !== null) orders.push(o);
          // kind is cleared when the sell fill arrives (see reconciliation).
        } else if (s.dipAdds < MAX_ADDS && dref !== null) {
          const dipBps = (close / dref - 1) * 10000;
          if (dipBps <= -DIP_K2 * devSd) {
            const eq = state.equity;
            const pVal = state.value(sym, pos.qty);
            const room = (eq * 50n) / 100n - pVal;
            const notional = minBig((eq * DIP_ADD_NUM) / DIP_ADD_DEN, room);
            const o = buy(state, cashLeft, sym, notional, 'dip', true);
            if (o !== null) orders.push(o);
          }
        }
      }
    }
    return orders;
  },
});
