// One-at-a-time LLM server (OpenAI-compatible) for Altare free tier.
// Models: "qwen" = Qwen2.5-Coder-3B-Instruct-abliterated (Q4_K_M)
//         "dolphin" = Dolphin 3.0 Llama 3.2 3B (Q4_K_M)
//         "deepseek" = DeepSeek-V4-Pro-Qwen3.5-4B-UNCENSORED-heretic (Q3_K_M, 2.32 GB)
// Only ONE model is loaded in RAM at any time. Requesting the other model
// unloads the current one first, then loads the requested one (~5s swap).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getLlama, LlamaChatSession, JinjaTemplateChatWrapper } from "node-llama-cpp";

const PORT = Number(process.env.PORT || 3000);
const CTX_SIZE = Number(process.env.CTX_SIZE || 4096);
// CPU quota on small containers is much lower than the host core count, so
// never let llama.cpp spawn a thread per host core (it oversubscribes badly).
const THREADS = Math.max(1, Number(process.env.THREADS || 2));
// deepseek is a thinking model. Default: thinking off (fast, answers directly).
// Set ENABLE_THINKING=1 to turn the <think> phase back on (slower; needs a
// larger max_tokens budget or the answer can come back empty).
const THINKING = /^(1|true|yes|on)$/i.test(String(process.env.ENABLE_THINKING ?? process.env.DEEPSEEK_THINKING ?? "0"));
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "models");

const MODELS = {
  qwen: {
    file: "Qwen2.5-Coder-3B-Instruct-abliterated-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/Qwen2.5-Coder-3B-Instruct-abliterated-GGUF/resolve/main/Qwen2.5-Coder-3B-Instruct-abliterated-Q4_K_M.gguf",
  },
  dolphin: {
    file: "Dolphin3.0-Llama3.2-3B-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/Dolphin3.0-Llama3.2-3B-GGUF/resolve/main/Dolphin3.0-Llama3.2-3B-Q4_K_M.gguf",
  },
  deepseek: {
    file: "DeepSeek-V4-Pro-Qwen3.5-4B-UNCENSORED-heretic.Q3_K_M.gguf",
    url: "https://huggingface.co/pengsonal/DeepSeek-V4-All-Devices-GGUF/resolve/main/DeepSeek-V4-Pro-Qwen3.5-4B-UNCENSORED-heretic.Q3_K_M.gguf",
  },
};

let llama = null;
let current = null; // { name, model, context, session }

// One queue for everything: swaps and generations never overlap.
let chain = Promise.resolve();
function serialize(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => {},
    () => {}
  );
  return run;
}

function resolveModel(name) {
  if (!name) return "qwen";
  const n = String(name).toLowerCase();
  if (n.includes("dolphin")) return "dolphin";
  if (n.includes("deepseek")) return "deepseek"; // check before qwen: filename contains "Qwen3.5"
  if (n.includes("qwen")) return "qwen";
  const err = new Error(`unknown model "${name}" - use "qwen" or "dolphin"`);
  err.status = 400;
  throw err;
}

const downloading = new Map();
function download(name) {
  if (downloading.has(name)) return downloading.get(name);
  const p = doDownload(name).finally(() => downloading.delete(name));
  downloading.set(name, p);
  return p;
}

async function doDownload(name) {
  const m = MODELS[name];
  const dest = path.join(DATA_DIR, m.file);
  try {
    if (fs.statSync(dest).size > 1_000_000_000) return dest;
  } catch {}
  fs.mkdirSync(DATA_DIR, { recursive: true });
  console.log(`[download] ${name} -> ${dest}`);
  const res = await fetch(m.url);
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  const tmp = dest + ".part";
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  fs.renameSync(tmp, dest);
  console.log(`[download] ${name} done (${(fs.statSync(dest).size / 1e9).toFixed(2)} GB)`);
  return dest;
}

async function ensureLoaded(name) {
  if (current?.name === name) return current;

  if (current) {
    const old = current;
    current = null;
    console.log(`[swap] unloading ${old.name}`);
    old.session.dispose();
    await old.context.dispose();
    await old.model.dispose();
    if (typeof global.gc === "function") global.gc();
    console.log(`[swap] ${old.name} unloaded`);
  }

  llama ??= await getLlama({ maxThreads: THREADS });
  const modelPath = await download(name);
  console.log(`[swap] loading ${name}`);
  const model = await llama.loadModel({ modelPath });
  const context = await model.createContext({ contextSize: CTX_SIZE, threads: THREADS });

  // deepseek is a thinking model. Load it with the Jinja chat template from the
  // GGUF and pass enable_thinking according to the ENABLE_THINKING env switch.
  let chatWrapper;
  if (name === "deepseek") {
    try {
      const template = model.fileInfo?.metadata?.tokenizer?.chat_template;
      if (typeof template === "string") {
        chatWrapper = new JinjaTemplateChatWrapper({ template, reasoning: THINKING });
        console.log(`[swap] ${name}: enable_thinking=${THINKING}`);
      }
    } catch (e) {
      console.error(`[swap] ${name}: could not configure thinking:`, e.message);
    }
  }

  const session = new LlamaChatSession({
    contextSequence: context.getSequence(),
    systemPrompt: "You are a helpful assistant.",
    ...(chatWrapper ? { chatWrapper } : {}),
  });
  current = { name, model, context, session };
  console.log(`[swap] ${name} ready (ctx=${CTX_SIZE})`);
  return current;
}

function contentToText(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : (p && p.text) ?? "")).join("\n");
  if (c == null) return "";
  return String(c);
}

// Internal, text-normalised history item used by fitChatMessages().
function toHistoryItem(m) {
  const type = m.role === "assistant" ? "model" : m.role === "system" ? "system" : "user";
  return { type, text: contentToText(m.content) };
}

// node-llama-cpp ChatHistoryItem: "model" items need `response: [...]`, not `text`.
function toChatHistoryItem(it) {
  if (it.type === "model") return { type: "model", response: [it.text] };
  return { type: it.type, text: it.text };
}

function estimateTokens(text) {
  return Math.ceil(String(text).length / 4) + 6; // ~4 chars per token, + per-message overhead
}

// Agent/chat clients often send a huge system prompt + long history (bigger
// than our context). node-llama-cpp throws "Failed to compress chat history"
// when the system message alone doesn't fit, so fit it ourselves:
//   1) drop the oldest non-system turns, keeping system prompts + the last turn
//   2) truncate oversized system prompts (keep head + tail)
//   3) shrink the largest remaining item if still too big
function fitChatMessages(messages, ctxSize, maxTokens) {
  let budget = Math.max(512, ctxSize - Math.min(maxTokens, Math.floor(ctxSize / 2)) - 96);
  // Optional cap: fewer prompt tokens = much faster prefill on a 1.25-core CPU.
  const cap = Number(process.env.MAX_PROMPT_TOKENS || 0);
  if (cap > 0) budget = Math.min(budget, Math.max(512, cap));
  const items = messages.map(toHistoryItem);
  const total = () => items.reduce((sum, it) => sum + estimateTokens(it.text), 0);
  const shrink = (it, keepChars) => {
    const keep = Math.max(400, Math.floor(keepChars));
    const head = Math.floor(keep * 0.65);
    const tail = keep - head;
    it.text = it.text.slice(0, head) + "\n\n[... truncated to fit context ...]\n\n" + (tail > 0 ? it.text.slice(-tail) : "");
  };

  while (total() > budget) {
    const i = items.findIndex((it, idx) => it.type !== "system" && idx < items.length - 1);
    if (i < 0) break;
    items.splice(i, 1);
  }

  if (total() > budget) {
    for (const it of items) {
      if (it.type === "system" && estimateTokens(it.text) > budget / 2) {
        shrink(it, Math.floor(budget * 0.45) * 4);
      }
    }
  }

  while (total() > budget) {
    let largest = items[0];
    for (const it of items) if (it.text.length > largest.text.length) largest = it;
    if (!largest || largest.text.length <= 400) break;
    shrink(largest, largest.text.length * 0.55);
  }

  return items;
}

function handleChat(body, streamRes) {
  const wanted = resolveModel(body.model);
  return serialize(async () => {
    const loaded = await ensureLoaded(wanted);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0) {
      const err = new Error("messages is required");
      err.status = 400;
      throw err;
    }
    const defaultMaxTokens = THINKING && wanted === "deepseek" ? 1024 : 512;
    const maxTokens = Math.min(Number(body.max_tokens || defaultMaxTokens) || defaultMaxTokens, 1024);
    const fitted = fitChatMessages(messages, CTX_SIZE, maxTokens);
    const last = fitted.pop(); // final user turn becomes the prompt text
    const trimmed = fitted.length + 1 < messages.length;
    loaded.session.setChatHistory(fitted.map(toChatHistoryItem));
    const t0 = Date.now();
    const temperature = typeof body.temperature === "number" ? body.temperature : 0.7;
    const meta = trimmed ? ` (context trimmed from ${messages.length} to ${fitted.length + 1} msgs)` : "";

    if (streamRes) {
      const id = "chatcmpl-" + Date.now();
      const created = Math.floor(Date.now() / 1000);
      const write = (s) => {
        try {
          streamRes.write(s);
        } catch {}
      };
      streamRes.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const chunk = (delta, finish = null) =>
        write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model: wanted,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`
        );
      chunk({ role: "assistant", content: "" });
      try {
        const content = await loaded.session.prompt(last.text, {
          maxTokens,
          temperature,
          onTextChunk: (text) => chunk({ content: text }),
        });
        chunk({}, "stop");
        write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model: wanted,
            choices: [],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          })}\n\n`
        );
        write("data: [DONE]\n\n");
        try {
          streamRes.end();
        } catch {}
        console.log(`[chat] ${wanted} streamed in ${Date.now() - t0}ms (${String(content ?? "").length} chars)${meta}`);
        return { model: wanted, content };
      } catch (err) {
        console.error(`[chat] ${wanted} stream error:`, err);
        write(`data: ${JSON.stringify({ error: { message: String(err && err.message ? err.message : err) } })}\n\n`);
        write("data: [DONE]\n\n");
        try {
          streamRes.end();
        } catch {}
        return { model: wanted, content: "" };
      }
    }

    const content = await loaded.session.prompt(last.text, { maxTokens, temperature });
    console.log(`[chat] ${wanted} generated in ${Date.now() - t0}ms (${String(content ?? "").length} chars)${meta}`);
    return { model: wanted, content };
  });
}

function send(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > limit) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = (req.url || "").split("?")[0];
    if (req.method === "GET" && (url === "/health" || url === "/")) {
      return send(res, 200, { ok: true, loaded: current?.name ?? null });
    }
    if (req.method === "GET" && url === "/v1/models") {
      return send(res, 200, {
        object: "list",
        data: Object.keys(MODELS).map((id) => ({ id, object: "model", owned_by: "local" })),
      });
    }
    if (req.method === "POST" && url === "/v1/chat/completions") {
      const body = JSON.parse(await readBody(req));
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const sysChars = msgs.filter((m) => m.role === "system").reduce((s, m) => s + String(m.content ?? "").length, 0);
      console.log(
        `[req] model=${body.model} msgs=${msgs.length} sysChars=${sysChars} stream=${!!body.stream} max_tokens=${body.max_tokens ?? "-"} tools=${Array.isArray(body.tools) ? body.tools.length : 0}`
      );
      if (body.stream) {
        await handleChat(body, res);
        return;
      }
      const { model, content } = await handleChat(body);
      return send(res, 200, {
        id: "chatcmpl-" + Date.now(),
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    }
    return send(res, 404, { error: "not found" });
  } catch (err) {
    console.error(err);
    return send(res, err.status || 500, { error: { message: String(err && err.message ? err.message : err) } });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`listening on 0.0.0.0:${PORT} (models dir: ${DATA_DIR})`);
  const warm = process.env.WARM_MODEL;
  if (warm) {
    try {
      const name = resolveModel(warm);
      serialize(() => ensureLoaded(name))
        .then(async () => {
          // Prefetch the other GGUFs so later model swaps only need a few seconds
          // to load instead of a multi-minute download inside a request.
          for (const other of Object.keys(MODELS)) {
            if (other === name) continue;
            try {
              await download(other);
            } catch (e) {
              console.error(`[prefetch] ${other}`, e.message);
            }
          }
          console.log("[prefetch] all models cached");
        })
        .catch((e) => console.error("[warmup]", e));
    } catch (e) {
      console.error("[warmup]", e.message);
    }
  }
});
