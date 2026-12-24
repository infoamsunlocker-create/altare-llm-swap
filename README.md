# Altare one-model-at-a-time LLM server

OpenAI-compatible server that serves three small uncensored models on a single
Altare Free app (4 GiB RAM, CPU only) and keeps only **one loaded at a time**:

- `qwen` -> Qwen2.5-Coder-3B-Instruct-abliterated (Q4_K_M, ~1.93 GB) - best for code
- `dolphin` -> Dolphin 3.0 Llama 3.2 3B (Q4_K_M, ~2.02 GB) - uncensored general chat
- `deepseek` -> DeepSeek-V4-Pro-Qwen3.5-4B-UNCENSORED-heretic (Q3_K_M, ~2.32 GB) -
  4B Qwen3.5 distill. It is a thinking model by default; the server loads it with
  `JinjaTemplateChatWrapper({ reasoning: false })` so `enable_thinking=false` and
  answers come back directly (thinking used to eat small `max_tokens` and return
  empty content).

Requesting a different `model` unloads the current one, frees its RAM, then loads
the requested one (~5-10s swap when the file is already on disk).

## Deploy on Altare (App Hosting)

1. Push this folder to a GitHub repository (public, or connect Altare's GitHub App).
2. Altare console -> **Apps -> New app -> GitHub repository** -> pick the repo.
3. Build & run settings:
   - Runtime: Node.js 24 (auto-detected)
   - Install: `npm install`
   - Start: `npm run start` (runs `node --expose-gc server.mjs`)
   - Health check path: `/health`
   - Region: nearest to you, Size: Free (4 GiB / 125% CPU / 15 GiB)
4. Environment variables (Deployments -> Settings):
   - `CTX_SIZE=4096` (qwen ~2.1 GiB, dolphin/deepseek ~2.5-2.9 GiB with this context)
   - `WARM_MODEL=qwen` (downloads + loads qwen right after boot, then prefetches
     the other two GGUFs in the background - so no request has to sit through a
     2 GB download that would exceed Altare's ~125s gateway timeout)
   - `THREADS=2` (optional; caps llama.cpp threads - the container's CPU quota is
     1.25 cores, letting llama.cpp use all host cores is ~50x slower)

## Test

```bash
curl -s https://YOUR-APP.go.altare.global/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"qwen","messages":[{"role":"user","content":"Write a Python fibonacci function"}]}'
```

```bash
curl -s https://YOUR-APP.go.altare.global/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"dolphin","messages":[{"role":"user","content":"Hi, who are you?"}]}'
```

```bash
# deepseek (thinking is disabled server-side; answers directly)
curl -s https://YOUR-APP.go.altare.global/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"deepseek","messages":[{"role":"user","content":"What is 2+2?"}],"max_tokens":60}'
```

Use it from any OpenAI SDK: `baseURL = "https://YOUR-APP.go.altare.global/v1"`,
`apiKey = "dummy"`.

## Measured on the Free plan (Singapore, 4 GiB / 125% CPU)

- qwen, short reply: ~3s; 200-token coding answer: ~21s (incl. swap)
- dolphin swap + short reply: ~9s
- deepseek: short answer ~12s incl. swap; 9k-char system prompt + answer ~65s
  (most of that is prompt prefill)
- Swap cost ~5-10s (unload previous, load next from disk)

## Notes

- `GET /health` -> `{ ok, loaded }`; `GET /v1/models` lists all model ids.
- Swaps and generations are queued, so concurrent requests are safe.
- The GGUFs in `/home/container/models` survived redeploys in testing; if the
  disk is ever wiped, `WARM_MODEL` makes the app re-download them in the
  background right after boot (~5 min for all three) while `/health` answers.
- Altare's gateway times out requests at ~125s. At this CPU speed keep
  `max_tokens` roughly <= 500-600 per request.
- Altare build queue can take several minutes on the Free plan; if a deploy
  sits at "Waiting for the build to start…", it is queued, not failed.

## Context / long prompts

The server auto-fits prompts into the context window before generating:
it drops the oldest non-system turns, truncates oversized system prompts
(head+tail kept) and shrinks the largest remaining message if needed.
So agent clients with big system prompts + long history still get a reply
instead of "Failed to compress chat history". Keep `CTX_SIZE=4096` (needs
~0.2-0.5 GiB extra RAM per model; fits in 4 GiB).
