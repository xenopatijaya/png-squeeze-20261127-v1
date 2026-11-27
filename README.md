# PNG Squeeze — png-squeeze-20261127-v1

Squeeze screenshots into the smallest PNG, losslessly. Entry for the
[make.fun](https://make.fun) competition `png-squeeze-01-run-20261127`
($100, top 50 paid).

## How it works

`node main.ts` reads 8 screenshots from `MAKEFUN_INPUT_DIR` and writes
lossless, smaller PNGs to `MAKEFUN_OUTPUT_DIR` (60 s wall, 1 CPU, 512 MB,
deterministic — two runs are byte-identical).

- **Forms:** palette (count / luminance / first-seen order), grey, RGB, RGBA,
  plus a single transparent colour via `tRNS` where it applies.
- **Filters:** per form, a zlib-6 screen over fixed filters 0–4, `minsum`,
  `pairs`, per-row greedy `brute`, and **strip filters** — one filter per
  32-row strip, chosen greedily by zlib-9 size with the previous strips as
  dictionary. Strips keep cross-row matches intact inside a content band
  while adapting between bands (per-row greedy breaks those matches).
- **DEFLATE:** own optimal-parse DEFLATE (hash-chain LZ77, dynamic Huffman
  rebuilt from each parse, 2–5 passes) versus zlib-9, smallest wins.
  Two real bugs found and fixed while building it: a zero-length Huffman
  symbol made the DP treat unused symbols as free, and a 1024-chain match
  search burned 37 s of the 60 s wall for ~0.1% gain (now 256).

## Measured (local, kit checker — not server results)

- Practice set: **710,985** (house baseline 420,399; live-board top 50 is
  765,984 — this build is below the paid zone, see entry record).
- Hold-out sets (same generator, unseen seeds): H1 **717,244**, H2 **727,581**.
- Wall time (1 CPU): practice 36 s, H1 50 s, H2 34 s. Deterministic.

## Entry record

`~/workspace/makefun/entry-records/png-squeeze-20261127-v1.md`
