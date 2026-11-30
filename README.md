# Token Radar

![Token Radar bounty](https://make.fun/badge/token-radar-01.svg)
![Rank](https://make.fun/badge/token-radar-01/JefaCVC/token-radar/rank.svg)
![Reward](https://make.fun/badge/token-radar-01/JefaCVC/token-radar/reward.svg)

An entry for [token-radar-01](https://make.fun/bounty/token-radar-01): a
launch radar for pre-token protocols, built from a sealed DefiLlama snapshot of
758 protocols.

The program fits a comps model on the 128 tokens that already trade —
log10(market cap) against log10(TVL), with median family offsets shrunk by
n/(n+40), the full 7-day growth carry (capped at ×0.80 to ×1.25), and launch
odds from a logistic model on age, size, chain count, growth and category
rate — then ranks all 198 pre-token protocols (the 40-protocol watchlist
plus 158 early finds below the $50M TVL floor) by implied launch value.
Every row carries a P25–P75 / P10–P90 band and a rank range from 200
refits, plus a farm plan netted to the dollar at a $1,000, $5,000 or
$25,000 ticket and a 5%, 10% or 20% drop share: slice if launched, gas,
forgone T-bill yield, break-even odds, net per hands-on hour, and a FARM /
THIN / SKIP verdict — including the rows that never pay at any ticket,
because the slice is pro-rata by ticket over TVL while the yield given up
is pro-rata by ticket alone, so the ticket cancels.

The model is validated out of sample on the page itself: leave-one-out
median miss ×3.13 and walk-forward ×2.97, against ×5.07 for a flat TVL
multiple, with CRPS 0.5066 against 0.5489 flat, 5-fold ×3.28 and
category-blind ×3.32; the odds model scores Brier 0.2086 on a 5-fold split
and 0.2371 on a forward time split to 2025 (the age-bucket curve it
replaces scored 0.2733). Round 3 kept the size curve — Huber, winsorised,
LAD, board-shaped, trimmed, recency-weighted and quadratic fits, a
chain-count term, mean and Huber offsets, and other shrink and growth
weights all failed the two-holdout gate — and replaced the age-bucket odds
with the logistic model. The dashboard re-derives the board in the browser
and seals itself against `board.json`, so the page the judge reads is
provably the board the program wrote.

Run it (Node 22, standard library only, no network):

```sh
MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
```

That writes `board.json`, `data.js`, the dashboard, the screenshots and
`dossier.json` into `out/`. Two runs from the same snapshot produce
byte-identical output.
