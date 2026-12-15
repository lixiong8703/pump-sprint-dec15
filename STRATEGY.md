# Strategy notes

Paper only: 10 SOL paper capital on the `pumpfun-replay` harness, ranked by
net PnL after every fee on a future 6-hour window. Guardrail: round trips of
at least 0.01 SOL on at least 20 coins and max drawdown at most 50%, or the
entry ranks below every entry that meets it. Caps: 5 open positions, one
reply's buys on a coin at most 1% of its real reserve, 16 orders per batch,
2-slot latency, about 1.25% curve fees plus 0.000105 SOL tx fee per order,
2% of transactions fail (tx fee still paid). Only net PnL above 0 SOL takes
a paid place.

## Rider sleeve (the PnL)

Entry, all conditions at the decision batch, 0.15 SOL, once per coin, and
never after elapsed slot 52500 (a fresh position could not finish its
1500-slot hold inside the roughly 54000-slot window):

- real SOL reserve >= 50 SOL (deep, already-proved curve; also makes the 1%
  size cap 0.5 SOL, far above the order)
- spot price >= 1.5x the creation price (needs the CreateEvent baseline;
  coins born before the window are never rider entries)
- last 30 slots: >= 8 distinct buyers and >= 2 SOL net inflow
- spot price >= 95% of the 30-slot high (not already rolling over)
- not tainted: creator has never sold and no single sell >= 3 SOL

Exit, whichever first: taint appears; spot value
(`virtual_quote_reserves * tokens / virtual_token_reserves`) reaches 125% of
actual cost; spot falls to 90% of cost; 1500 slots held. Spot is a mark, not
a liquidation quote — it ignores sell-side fees and impact, so exits fire a
little early. That bias is deliberate and disclosed, not hidden.

Rejected buys cool down 25 slots, failed buys 120 slots. Failed or rejected
sells cool down 60 slots instead of re-firing every batch and paying tx
fees into the same wall — except a taint exit, which is urgent and bypasses
the sell cooldown. Exits are queued before entries in every batch, so the
16-order cap truncates entries, never sells. A held coin whose curve
completes (graduates) has no sell path here and stays held to the end; its
round trip then does not count, which the probe margin is sized to absorb.

## Probe sleeve (the guardrail)

0.012 SOL round trips, target 26 filled (guardrail: 20), so a few failed
transactions or completions still clear the bar. Schedule is anchored to the
first batch slot: first probe due after 2000 slots, one more due every 700
slots, so the full set is due by about slot 19500 of a roughly 54000-slot
6-hour window — early enough that a thin late window cannot starve the
guardrail, spread enough that probes do not cluster on one moment's coins.
At each due slot the bot picks the deepest real reserve among untainted
coins traded within the last 1500 slots (relaxed to 4000 slots after elapsed
40000) that it has not probed or ridden, subject to the 1% size cap covering
0.012 SOL. Probes exit at spot +10% / -20% / 1800 slots, never occupy the
fifth position slot before elapsed slot 40000, and at most 3 probe buys are
in flight. Probe counting is by filled buys plus in-flight buys, so a failed
probe is re-attempted on a later coin. A probe coin that later meets every
rider condition can be topped up into a rider position.

## Determinism

No clock, randomness, environment, network, or floating-point price math:
all comparisons are bigint cross-multiplications, iteration order is
insertion order, and order ids are a plain counter. The harness runs the
entry twice and the action logs must match byte for byte.

## Dev evidence and its limits

This exact code on this kit's dev window (grade-local, two runs, identical
action-log sha256 fe06a9e37676e04e4698d1632f453bb05aa9ceccfa63a0d65da6ab42aa51a0f2):
net PnL -0.00756853 SOL, 52 fills, 26 mints, 26 round trips, max drawdown
0.128%, guardrail met, top-3 coins 73.9% of gains (without them
-0.026191954 SOL). No rider fill fired in this dev window; the negative dev
score is probe losses plus fees. The final window is unseen and no positive
final result is guaranteed.

Parameters come from the previous day's sibling entry on this template,
dev-measured there at net +0.0745 SOL, 62 fills, 31 mints, 31 round trips,
max drawdown 0.33%, 2x-fee sensitivity still positive, top-3 coins 80.9% of
gains, 90% bootstrap interval [-0.027, +0.186] SOL. One-constant scans
there: stop -15/-12/-10% and probe interval 700/900/1100 slots dev-positive;
reserve floor 45/55 SOL and take-profit +30% dev-negative, so those two
constants are cliffs on that window. This entry's code differs in ordering
and cooldown details (above); its own dev number is the negative one above.
The final window is unseen 6-hour
data: if it offers few rider candidates, probe losses dominate and net PnL
can be zero or negative. No positive final result is claimed or guaranteed.
