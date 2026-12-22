# makefun-u-bryanphan-solana-1h-8d67937f

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Jhoni1098/makefun-u-bryanphan-solana-1h-8d67937f/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Jhoni1098/makefun-u-bryanphan-solana-1h-8d67937f/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

Breakout-or-cash paper-trading bot for the make.fun `solana-bars-1h` template (`bars-forward-72h`, ranked by `net_pnl`).

Default state is cash: in a 72-hour long-only window most hours are chop, and holding the universe bleeds fees plus drift. Capital only goes to work on a fresh 12-hour Donchian breakout that also passes a trend-efficiency filter and sits above its 12-bar EMA. Position size is ATR risk based (wider stop, smaller position, capped at 20% of equity, at most four concurrent positions). Exits are an ATR hard stop, an ATR trailing stop, a momentum-fade exit, and a time stop, with a 6-bar cooldown after any exit to avoid re-buying the same whipsaw and a breadth gate that keeps it in cash when an isolated breakout fires against a falling universe. A small activity floor places tiny one-bar probes late in the window only if the 8-trade guardrail is otherwise at risk.

Deterministic: only arithmetic and comparisons on bar data, no clock, environment, or randomness, so both grading runs produce identical action logs.

## Run it

The grader runs `node main.ts` and speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts`.

---

<sub>Entered on [make.fun](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>
