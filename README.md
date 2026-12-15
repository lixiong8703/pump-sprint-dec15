# Pump Sprint Dec 15 — rider + probe paper bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/lixiong8703/pump-sprint-dec15/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/lixiong8703/pump-sprint-dec15/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds
are traded. 10 SOL of paper capital, at most 5 open positions, no shorts, no
leverage. Entry point is `main.ts` (Node 22, erasable types only) using the
vendored SDK shim in `vendor/makefun-bot.ts`. No network, no clock, no
randomness, no environment reads: two executions produce byte-identical
action logs by construction.

## Strategy in one paragraph

Two sleeves. The **rider** sleeve puts 0.15 SOL only into coins that have
already proved themselves: real SOL reserve at least 20 SOL, price at least
1.5x the creation price, at least 8 distinct buyers with at least 2 SOL net
inflow over the last 30 slots, and price still within 5% of that window's
high. A creator sell or any single sell of 3 SOL or more taints a coin
permanently — no entry, immediate exit if held. Rider exits: spot value
(virtual-quote reserve times tokens over virtual-token reserve) at +25% of
actual cost, at -8%, on taint, or after 1500 slots; no fresh rider entry
after elapsed slot 52500. Spot value overstates what a sell recovers after
curve fees and price impact, so the take-profit fires slightly early by
design; it is not a liquidation value. The **probe** sleeve places 0.012 SOL
round trips on a schedule spread over the 6-hour final clock (target 22
filled probes; the guardrail needs round trips on at least 20 coins and max
drawdown at most 50%), each time picking the deepest recently-traded
untainted curve, exiting at +10% / -5% / 1800 slots (probes are guardrail
filler, so the cut is tight to limit fee bleed). Probes never take the
last position slot until late in the window, and the candidate freshness
limit relaxes late so the guardrail cannot starve. Exits are queued before
entries so the per-batch order cap cannot truncate a sell. Full detail in
[STRATEGY.md](STRATEGY.md).

## Dev-window evidence (honest status)

This exact code, graded locally on this kit's dev window (grade-local, two
runs, byte-identical action logs, sha256
8546bb22a39a034a2ef48d040d48ba3659d5710c07b3ddc3959275a21a73dceb):
net PnL **+0.028562533 SOL**, 61 fills, 28 distinct mints, 30 round trips,
max drawdown 1.10% — guardrail (20 coins / 50%) met. Honest caveats: the
2x-fee sensitivity is still negative (-0.018568 SOL), and the 3 best coins
made 83.7% of gains; without them net PnL is -0.133573 SOL, so the dev
profit rests on a few coins. The first version of this entry (50 SOL
reserve floor, 26 probes cut at -20%, rider stop -10%) graded dev-negative
at -0.00756853 SOL with zero rider fills; a bounded 43-variant scan on
this dev window retuned four constants (reserve floor 20 SOL — at 40 SOL
still no rider filled, 15/25 SOL neighbors stay positive in combination;
probe target 22; probe cut -5%, with -3%/-8% neighbors consistent; rider
stop -8%, which the predecessor's scan also had dev-positive). The other
rider gates (price multiple, buyers, net inflow, near-high) were not
binding on this window and keep their predecessor values. This is
dev-window tuning and carries overfitting risk; the final is unseen
6-hour data and a positive final net PnL is not guaranteed.

The parameters are carried from the previous day's sibling entry on the same
template, whose dev-window grade-local result was net PnL +0.0745 SOL,
62 fills, 31 distinct mints, 31 round trips, max drawdown 0.33% (guardrail
20 coins / 50% met), 2x-fee sensitivity +0.0397 SOL, with the 3 best coins
making 80.9% of gains (without them -0.0326 SOL) and a 90% bootstrap
interval of [-0.027, +0.186] SOL. That is the predecessor's measured dev
result, **not** this code's result (this code's own dev grade is the one
above): this entry adds exit-first ordering, a sell-failure
cooldown (taint exits bypass it), a late-window rider cutoff and late
probe-freshness relaxation. Parameter cliffs from
the predecessor's scan: reserve floor 45 / 55 SOL and take-profit +30% were
dev-negative there; stop -15% / -12% / -10% / -8% and probe interval
700 / 900 / 1100 slots were dev-positive. Note the reserve floor did not
transfer: 50 SOL (and 40 SOL) produced zero rider fills on this kit's dev
window, which is why this entry retuned it to 20 SOL — a real
overfitting risk, disclosed rather than hidden.

## Limitations

The final is scored on 6 hours of chain data that do not exist yet when
entries close. Nothing here guarantees a positive final net PnL: rider
candidates may be rare or absent in that window, in which case the small
probe losses dominate and the entry can finish at or below zero and win
nothing (only net PnL above 0 SOL takes a paid place). Coins created before
the final window have no CreateEvent and no creation-price baseline, so the
rider sleeve never enters them (probes are unaffected). A held coin whose
curve completes has no sell path in this bot and stays held to the window's
end. Dev profit in the predecessor depended on a few coins, as the
concentration and interval numbers above show.

## Layout

- `main.ts` — the whole strategy
- `vendor/makefun-bot.ts` — kit SDK shim, copied unchanged
- `STRATEGY.md` — parameters, scheduling math, failure modes
- `LICENSE` — MIT
- `.makefun/owner.json` — payout wallet claim file
