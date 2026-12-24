# Altare one-model-at-a-time LLM server

OpenAI-compatible server that serves two small uncensored models on a single
Altare Free app (4 GiB RAM, CPU only) and keeps only **one loaded at a time**:

- `qwen` -> Qwen2.5-Coder-3B-Instruct-abliterated (Q4_K_M, ~1.93 GB) - best for code
- `dolphin` -> Dolphin 3.0 Llama 3.2 3B (Q4_K_M, ~2.02 GB) - uncensored general chat
- `deepseek` -> DeepSeek-V4-Pro-Qwen3.5-4B-UNCENSORED-heretic (Q3_K_M, 2.32 GB) - larger
  Qwen3.5-4B distill, "heretic" uncensored; use CTX_SIZE=2048 for this one on 4 GiB RAM

Requesting a different `model` unloads the current one, frees its RAM, then
downloads (first time only) and loads the requested one. Swap takes a few seconds.

## Deploy on Altare (App Hosting)

1. Push this folder to a GitHub repository (public, or connect Altare's GitHub App).
2. Altare console -> **Apps -> New app -> GitHub repository** -> pick the repo.
3. Build & run settings:
   - Runtime: Node.js 24 (auto-detected)
   - Install: `npm install`
   - Start: `node --expose-gc server.mjs` (or `npm start`)
   - Health check path: `/health`
   - Region: nearest to you, Size: Free
4. (Optional) env vars:
   - `CTX_SIZE=4096` (lower to `2048` if memory is tight)
   - `WARM_MODEL=qwen` (pre-download/load qwen right after boot)
5. Create the app. First deploy runs `npm install` (downloads llama.cpp binaries).

## Test

First request for a model downloads the GGUF (~2 GB) - takes a couple of minutes.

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

Use it from any OpenAI SDK: `baseURL = "https://YOUR-APP.go.altare.global/v1"`,
`apiKey = "dummy"`.

## Notes

- `GET /health` -> `{ ok, loaded }`; `GET /v1/models` lists both model ids.
- Swaps and generations are queued, so concurrent requests are safe.
- App Hosting disk persistence across redeploys is undocumented; if the disk is
  wiped, models re-download on first request. For persistence use a Docker App
  with data folder `/data` and set `DATA_DIR=/data`.
- Keep `CTX_SIZE` modest (2048-4096) on 4 GiB RAM; the model shares RAM/CPU with
  your bot/web.
