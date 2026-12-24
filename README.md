# Altare one-model-at-a-time LLM server

OpenAI-compatible server that serves three small uncensored models on a single
Altare Free app (4 GiB RAM, 125% CPU, 15 GiB disk, CPU only) and keeps only
**one loaded at a time**:

- `qwen` -> Qwen2.5-Coder-3B-Instruct-abliterated (Q4_K_M, ~1.93 GB) - best for code
- `dolphin` -> Dolphin 3.0 Llama 3.2 3B (Q4_K_M, ~2.02 GB) - uncensored general chat
- `deepseek` -> DeepSeek-V4-Pro-Qwen3.5-4B-UNCENSORED-heretic (Q3_K_M, ~2.32 GB) -
  4B Qwen3.5 distill (thinking model, see `ENABLE_THINKING` below)

Requesting a different `model` unloads the current one, frees its RAM, then loads
the requested one (~5-10s swap when the file is already on disk).

## API

- `POST /v1/chat/completions` - OpenAI-compatible. Supports both normal JSON
  responses and **SSE streaming** (`"stream": true` -> `data: {...chunk}` ... `data: [DONE]`).
- `GET /v1/models` - lists `qwen`, `dolphin`, `deepseek`.
- `GET /health` - `{ ok, loaded }`.

```bash
curl -s https://YOUR-APP.go.altare.global/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"qwen","messages":[{"role":"user","content":"Write a Python fibonacci function"}]}'
```

```bash
# streamed (what agent clients like ZCode send)
curl -sN https://YOUR-APP.go.altare.global/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"deepseek","stream":true,"messages":[{"role":"user","content":"What is 2+2?"}]}'
```

Use it from any OpenAI SDK: `baseURL = "https://YOUR-APP.go.altare.global/v1"`,
`apiKey = "dummy"`.

Only `Chat completions (/chat/completions)` API format is implemented -
Anthropic `/v1/messages` or `/responses` are not.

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
   - `WARM_MODEL=qwen` (downloads + loads a model right after boot, then prefetches
     the other two GGUFs in the background - so no request has to sit through a
     2 GB download that would exceed Altare's ~125s gateway timeout)
   - `MAX_PROMPT_TOKENS=1100` (caps prompt/history size; fewer tokens = faster
     prefill on the small CPU. 800 = faster, 2400+ = more context, slower)
   - `ENABLE_THINKING=1` (deepseek thinking mode; default off = fast/reliable.
     With thinking on the model can spend its `max_tokens` budget on thinking
     and return empty content - default budget is raised to 1024 then)
   - `THREADS=2` (optional; caps llama.cpp threads - the container's CPU quota is
     1.25 cores, letting llama.cpp use all host cores is ~50x slower)

## Behaviour

- **One model loaded at a time.** Requests and swaps are queued (serialized).
- **Prompt auto-fit**: the server drops oldest non-system turns, truncates
  oversized system prompts (head+tail kept) and shrinks the largest message so
  the prompt always fits `CTX_SIZE - max_tokens - margin` (and `MAX_PROMPT_TOKENS`).
  This prevents node-llama-cpp's "Failed to compress chat history" errors with
  agent clients that send big system prompts + long history.
- **Streaming SSE**: `stream: true` returns OpenAI `chat.completion.chunk` events
  ending in `data: [DONE]`. This also avoids the ~125s gateway timeout on long
  answers, since tokens arrive progressively.
- **deepseek thinking**: loaded with `JinjaTemplateChatWrapper({ template, reasoning: ENABLE_THINKING })`
  from the GGUF's own chat template, so `enable_thinking` is explicit.
  Thinking text is not included in the response - only the final answer.
- **Request logging**: `[req] model=... msgs=... sysChars=... stream=... max_tokens=... tools=...`
  and `[chat] ... streamed/generated in Nms (N chars)` - useful for debugging.

## Measured on the Free plan (Singapore, 4 GiB / 125% CPU)

- qwen, short reply: ~1-3s; 200-token coding answer: ~21s (incl. swap)
- dolphin swap + short reply: ~9s
- deepseek (no thinking): ~12s short answer incl. swap
- deepseek (thinking on): ~24s for a small answer
- big agent prompt (6k-char system prompt + history + 55 tools, streamed):
  ~59s -> ~39s after `MAX_PROMPT_TOKENS=1100`
- Swap cost ~5-10s (unload previous, load next from disk)
- Prefill is the main cost: ~25-35 tokens/s; generation ~8-12 tok/s (3B)
  or ~4.5 tok/s (deepseek 4B)

## Notes / limits

- The GGUFs in `/home/container/models` survived redeploys in testing; if the
  disk is ever wiped, `WARM_MODEL` re-downloads them in the background
  (~5 min for all three) while `/health` answers.
- Altare's gateway times out requests at ~125s (returns 502). With streaming
  this only matters if generation starts late (e.g. 1st request after swap with
  a huge prompt). For non-streamed requests keep the expected total under ~120s
  (`max_tokens` roughly <= 500-600, or less for deepseek).
- Altare build queue can take several minutes on the Free plan; if a deploy sits
  at "Waiting for the build to start…", it is queued, not failed. Sometimes a
  push shows as "Live" without the process restarting - pressing "Deploy latest"
  forces it.
- `unused tensor blk.32...` warnings on deepseek load are harmless.
- No authentication on the endpoint - anyone with the URL can use it.
