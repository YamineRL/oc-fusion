# omp local-first stack (Strata + llama-swap + strata-gate)

Reference setup for running [omp](https://github.com/can1357/oh-my-pi) (oh-my-pi)
against a single local 16 GB AMD GPU (tested on an RX 6800, gfx1030, 32+ GB RAM)
with zero per-token API cost.

## Architecture

```text
omp (box or remote laptop over SSH tunnel) ─┐
other local clients / assistant gateway     ├─> strata-gate (:8082) ─> llama-swap (:8091) ─> Strata q4_lite (:8105)
```

- **strata-gate** (`gate/gate.mjs`, port `8082`): single queue for all GPU
  requests. Serializes overlapping turns with SSE keepalives, enforces owner
  priority over background seats, rewrites `omp` helper calls with no tools to
  the currently loaded model (`GATE_FOLLOW_LOADED=1`), and exposes `/gate/status`
  for live telemetry (`gpuctl`).
- **llama-swap** (port `8091`): owns model lifecycle on the GPU (exclusive
  default group: only one model loaded at a time, never kills an in-flight
  generation). Omit `ttl` on your primary daily-driver model so it stays warm
  and never drops its conversation cache after 30 minutes idle.
- **Strata `q4_lite`** (port `8105`): runs `Swift-Qwen4-35B-A3B-GSQ-RCO` IQ3_S
  at 109K context (`111616` tokens) with dynamic per-expert VRAM caching,
  paged KV (`--kv-resident 20480`), native Q4_K MTP drafting (`STRATA_SPEC_COST=1`),
  CPU vision, and a 4-slot RAM conversation cache.

## Measured performance (RX 6800 16 GB, ROCm)

Head-to-head A/B on `Swift-Qwen4-35B-A3B-GSQ-RCO` IQ3_S (109K context, 512
tokens out, temperature 0, MTP enabled):

| Metric | llama.cpp (`--n-cpu-moe 8`) | Strata `q4_lite` 0.1.76 (`--kv-resident 20480`) | Gain |
|---|---:|---:|---:|
| Short decode (45-token prompt) | 41.7 tok/s | **74.7 tok/s** | **1.8x** |
| 12.2K-token prompt prefill | 1,239 to 1,297 tok/s | **1,213 tok/s** | Parity |
| 12.2K-token prompt decode | 28.2 to 35.7 tok/s | **83.6 tok/s** cold / **88.4 tok/s** cached | **2.3x to 3.1x** |
| Experts resident in VRAM | 32/40 layers (80% static) | **9,974 / 10,240 slots (97.4%)** | +17.4% on GPU |
| Decode expert cache hit rate | n/a | **99.5% to 99.9%** | Near-100% GPU |
| Free VRAM after warmup | ~420 MiB | **278 MiB** | Tight, no OOM |

Why Strata wins by 2 to 3x here: when a 35B MoE barely overflows 16 GB VRAM,
static `--n-cpu-moe 8` pins 20% of experts to CPU on every token. Strata's
`--kv-resident 20480` keeps the active 20K KV window in VRAM (spilling older KV
to 1.1 GiB pinned RAM), freeing enough VRAM for 97.4% of experts on the GPU.

## Running 2 agents or subagents in parallel

With one 16 GB card, time-slicing through `strata-gate` + Strata's built-in
conversation cache beats `--batch 2` (which steals ~1 to 1.5 GiB from the expert
cache):

1. Set `task.maxConcurrency: 2` and `providers.maxInFlightRequests.llm-swap: 2`
   in `~/.omp/agent/config.yml` (see `omp/config.yml`).
2. Add `--conversation-cache-min-tokens 2048` to your Strata JSON so tiny
   one-off calls cannot evict a long `omp` session from the 4 parked RAM slots.
3. Unify all roles (`default`, `smol`, `vision`, and `agentModelOverrides`) onto
   the same model ID with different effort suffixes (`:low`, `:high`, `:xhigh`)
   so subagents and vision calls never trigger a GPU model swap.

## Preparing Swift-Qwen4-35B-A3B-GSQ-RCO IQ3_S for Strata

`ukisai/Swift-Qwen4-35B-A3B-GSQ-RCO-GGUF` IQ3_S uses the exact same expert quant
types and `blk.40` MTP layout as ISTA's `GSQ-RCO-IQ3_S` (only ~100 attention
tensors differ). `setup.py --gguf-dir` skips the upstream SHA-256 check for
local folders, so symlink the expected ISTA filenames next to your Swift shards:

```bash
cd /path/to/Strata-data/models/swift-qwen4-35b-a3b-gsq
ln -sfn Swift-Qwen4-35B-A3B-GSQ-RCO-IQ3_S-00001-of-00002.gguf \
        Qwen4-35B-A3B-GSQ-RCO-IQ3_S-00001-of-00002.gguf
ln -sfn Swift-Qwen4-35B-A3B-GSQ-RCO-IQ3_S-00002-of-00002.gguf \
        Qwen4-35B-A3B-GSQ-RCO-IQ3_S-00002-of-00002.gguf

cd /path/to/Strata/terminal
/path/to/Strata/.venv/bin/python setup.py \
  --family qwen4-35b-a3b \
  --model GSQ-RCO-IQ3_S \
  --gguf-dir /path/to/Strata-data/models/swift-qwen4-35b-a3b-gsq \
  --mtp on --vision cpu --context 111616 --port 8105 --yes --no-start
```

Then set `"model_name": "swift-qwen4-35b-a3b-strata"` inside the generated
Strata JSON so it matches the `llama-swap` model ID (preventing duplicate swap
banners in dashboards such as `gpuctl`), tune `--vram-reserve-mib 150`,
`--kv-resident 20480`, `--conversation-cache-min-tokens 2048`, and `"effort": "xhigh"`.

## Files in this folder

- `omp/models.yml`: copy to `~/.omp/agent/models.yml` and set your local API key.
- `omp/config.yml`: copy to `~/.omp/agent/config.yml` (unified roles, 2-way concurrency, quiet background features).
- `omp/llama-swap.config.yaml`: anonymized `llama-swap` template with no-TTL primary model and `upstream.ignorePaths`.
- `omp/strata-swift-qwen4-iq3s.json`: anonymized Strata `q4_lite` template for RX 6800 16 GB.
