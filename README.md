# stocks-race-24h-20261202-0400-ka

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/hiduplahzomb/stocks-race-24h-20261202-0400-ka/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/hiduplahzomb/stocks-race-24h-20261202-0400-ka/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

## stocks-race-24h bot — trend rider + dip leg

Long-only bot trading NVDAX, QQQX, SPYX, TSLAX against USDC on 1-minute bars.
Starts with 1,000 USDC. Speaks `agent-fun/bars-replay/v1` via the vendored kit
shim (`vendor/makefun-bars.ts`, byte-for-byte copy of the kit SDK).

## What it does

Two legs, both sized so a round trip clears the ~35 bps cost (10 bps fee +
5 bps slippage + pool impact):

**CORE — trend rider.** Buys a breakout: new 60-bar high, close above its
240-bar mean, with positive 30-bar momentum (volatility-scaled). Then rides
it with a 100 bps trailing stop, a 100 bps hard stop, and an exit when the
close falls 50 bps below the 240-bar mean. Two anti-bounce rules, both
learned the hard way offline: it never buys back below the peak it was
stopped out of, and it exits an underwater position that has made no new
high for 240 bars. Size: 20% of equity per symbol.

**DIP — mean reversion.** Buys a sharp dip below the trailing 60-bar mean
(threshold scaled to each symbol's own volatility: NVDAX 48 / QQQX 14 /
SPYX 7.6 / TSLAX 21 bps), only when the long trend is not down. Sells on the
bounce back to the mean (+30 bps) or at +90 bps profit. Dips may also top
up a core position (up to 2 adds), riding the core's exit. Size: 15% of
equity, top-ups 8%.

**Cash discipline.** Core takes at most 20% per symbol (4 × 20% = 80%),
leaving cash for the dip leg. Buys in one reply only spend cash on hand;
sells never fund same-reply buys. Max slippage 200 bps on every order.

**Wind-down.** No dip entries after bar 1320; everything is sold after
bar 1380, so nothing is left to the forced final sale.

**Determinism.** Every decision is a pure function of the bars received.
No randomness, no clock, no environment, no files. Two executions
reproduce byte for byte (verified by `grade-local`'s L1 regrade).

## Parameters (all in `main.ts`)

| Param | Value |
|---|---|
| Breakout lookback / long mean / dip mean | 60 / 240 / 60 bars |
| Core size / dip size / dip top-up | 20% / 15% / 8% of equity |
| Trailing stop / hard stop | 100 bps / 100 bps |
| Entry tol / exit tol (vs 240-bar mean) | −50 bps / +50 bps |
| Dip trigger / top-up trigger | 1.5σ / 2.25σ of dip deviation |
| Dip take profit / bounce exit | +90 bps / +30 bps vs mean |
| Stale-loser exit | underwater + no new high for 240 bars |
| Cooldown after core exit | 60 bars |
| Wind-down | no dip entries > bar 1320, flat after bar 1380 |
| Max slippage | 200 bps |

## Dev-window results (`grade-local`, `--driver process`, Node 24.22.1)

- **Net PnL: +14.87 USDC** (+1.49%; 90% interval +2.96 .. +27.54)
- **Trades: 23** (NVDAX 13, QQQX 4, SPYX 3, TSLAX 3), **0 rejected**
- **Win rate: 88.9%**, max drawdown **0.75%**, Sharpe 0.043
- **Fees: 3.68 USDC; net PnL at 2x fees: +11.18 USDC**
- **Guardrails: met** (≥20 trades, DD ≤ 25%)
- **Determinism: L1 regrade reproduced byte for byte** (same
  `result_sha256` on two runs: `2839097c…`)
- Per-symbol PnL: NVDAX +9.77, TSLAX +4.01, QQQX +0.93, SPYX +0.17

Per 8-hour block PnL (from the grade's hourly blocks): **+9.57 / +10.43 /
−5.13**. The first two blocks (the overnight rally and the US session) make
the money; the third block (the after-hours bleed) gives some back.
Sub-window stress test (same parameters, each half run standalone):
first half +10.17, second half −5.34 — the downside on a bad half-day is
bounded by the trailing stop and the stale-loser exit.

## Files

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — kit SDK shim, byte-for-byte copy
- `grade-local.json` — full grade JSON from `grade-local`
- `grade-out/` — grade artefacts (`result.json`, `summary.json`,
  `action-log.json`)

## Reproduce

```sh
cd <kit-dir>
node cli/makefun.mjs grade-local --kit . \
  --bot <this directory> --driver process --json
```

## Run it

From the kit directory:

```
node cli/makefun.mjs grade-local --kit <kitdir> --bot <this repo> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=2wgaefze&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
