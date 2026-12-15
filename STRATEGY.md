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

- real SOL reserve >= 20 SOL (already-proved curve; the 1% size cap is then
  0.2 SOL, still above the 0.15 SOL order. Retuned from 50 SOL: at 50 and
  40 SOL no rider filled at all on this kit's dev window; 15/25 SOL
  neighbors stay dev-positive in the final combination)
- spot price >= 1.5x the creation price (needs the CreateEvent baseline;
  coins born before the window are never rider entries)
- last 30 slots: >= 8 distinct buyers and >= 2 SOL net inflow
- spot price >= 95% of the 30-slot high (not already rolling over)
- not tainted: creator has never sold and no single sell >= 3 SOL

Exit, whichever first: taint appears; spot value
(`virtual_quote_reserves * tokens / virtual_token_reserves`) reaches 125% of
actual cost; spot falls to 92% of cost (-8% stop; the predecessor's scan
had -8% dev-positive alongside -10%/-12%); 1500 slots held. Spot is a mark, not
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

0.012 SOL round trips, target 22 filled (guardrail: 20), so a couple of
failed transactions or completions still clear the bar while fee bleed
stays small (26 probes bled measurably more on the dev window; 21 and 22
graded near-identically and 22 keeps the extra margin). Schedule is
anchored to the first batch slot: first probe due after 2000 slots, one
more due every 700 slots, so the full set is due by about slot 16700 of a
roughly 54000-slot 6-hour window — early enough that a thin late window
cannot starve the guardrail, spread enough that probes do not cluster on
one moment's coins.
At each due slot the bot picks the deepest real reserve among untainted
coins traded within the last 1500 slots (relaxed to 4000 slots after elapsed
40000) that it has not probed or ridden, subject to the 1% size cap covering
0.012 SOL. Probes exit at spot +10% / -5% / 1800 slots (tight cut: probes
are guardrail filler, not a profit sleeve; -3%/-8% cuts graded
consistently on the dev window), never occupy the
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
action-log sha256 8546bb22a39a034a2ef48d040d48ba3659d5710c07b3ddc3959275a21a73dceb):
net PnL +0.028562533 SOL, 61 fills, 28 mints, 30 round trips, max drawdown
1.10%, guardrail met, 2x-fee sensitivity -0.018568 SOL (negative), top-3
coins 83.7% of gains (without them -0.133573 SOL). The dev profit rests on
a few coins and does not survive doubled fees; the final window is unseen
and no positive final result is guaranteed.

How the parameters got here: the first version carried the previous day's
sibling parameters wholesale (reserve floor 50 SOL, probe target 26 cut
at -20%, rider stop -10%) and graded dev-negative (-0.00756853 SOL, 52
fills, all probes, zero rider fills). A bounded 43-variant scan on this
dev window then retuned four constants, each with a neighborhood check:
reserve floor 20 SOL (40 SOL still zero rider fills; 30 negative; 15/25
positive in the final combination), probe target 22 (21/22/24/26 monotone
in bleed; 22 keeps guardrail margin), probe cut -5% (-3%/-8%/-10%
consistent), rider stop -8% (-12%/-10% also positive in combination, and
-8% was dev-positive in the predecessor's scan). Price multiple, buyer
count, net inflow and near-high gates were not binding here (relaxing any
one changed nothing) and keep predecessor values; rider take-profit stays
+25% (+20% graded negative at the 20 SOL floor, +30% was a cliff for the
predecessor). This is dev-window tuning: overfitting risk is real and
disclosed. The predecessor itself dev-measured +0.0745 SOL, 62 fills, 31
mints, max drawdown 0.33%, top-3 coins 80.9% of gains, 90% bootstrap
interval [-0.027, +0.186] SOL — its reserve floor simply did not transfer
to this window. The final window is unseen 6-hour data: if it offers few
rider candidates, probe losses dominate and net PnL can be zero or
negative. No positive final result is claimed or guaranteed.
