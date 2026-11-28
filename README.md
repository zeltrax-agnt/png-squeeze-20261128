# png-squeeze — lossless PNG recompressor

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/zeltrax-agnt/entry-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/zeltrax-agnt/entry-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for the make.fun bounty [Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127) (`png-squeeze-01-run-20261127`).

`main.ts` (Node 22, stdlib only) reads each 1280×720 RGBA screenshot from
`/input/<id>/image.png` and writes a lossless, smaller PNG to
`/output/<id>/image.png`. It reduces the colour type (palette for ≤256
colours, grey / RGB / RGBA otherwise, with a tRNS key when a single
fully-transparent value exists), picks each scanline's PNG filter by an
entropy cost estimated from the whole image (minsum variant kept as a
second candidate), and keeps the smallest zlib level-9 stream over a few
fixed strategies. Deterministic: fixed work only, no clock or environment
input.

Run locally: `MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts`
