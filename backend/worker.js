/**
 * Shokyuu Sensei — Cloudflare Worker (proxy AI dengan streaming)
 *
 * Variabel di Cloudflare (Settings → Variables and Secrets):
 *   ACCESS_TOKEN      (secret)  token pribadi, sama dengan isian "Token akses" di aplikasi
 *   ACCESS_TEAM_DOMAIN (text, opsional) mis. https://namatim.cloudflareaccess.com
 *   ACCESS_AUD        (text, opsional)  "Application Audience (AUD) Tag" dari Cloudflare Access
 *     → bila keduanya diisi, pengguna yang sudah login lewat Cloudflare Access
 *       tidak perlu token lagi (login Google/email sekali per perangkat).
 *   ANTHROPIC_API_KEY (secret)  kalau pakai Claude
 *   GEMINI_API_KEY    (secret)  kalau pakai Gemini
 *   ALLOWED_ORIGINS   (text)    contoh: https://prihatinp.github.io  (pisahkan dengan koma bila lebih dari satu)
 *   CLAUDE_MODEL      (text, opsional)  default: claude-haiku-5-5
 *   GEMINI_MODEL      (text, opsional)  default: gemini-3.5-flash-lite
 *
 * Worker ini sekaligus menyajikan tampilan aplikasi (folder public/, diisi otomatis
 * oleh GitHub Actions), jadi aplikasi + Sensei ada di satu link workers.dev.
 *
 * Endpoint:
 *   GET  /health  → cek hidup
 *   GET  /test    → diagnosa koneksi AI
 *   POST /chat    → { provider, system, messages:[{role,content}], max_tokens }
 *                   balasan: text/plain yang mengalir potongan demi potongan
 */

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
    const selfOrigin = new URL(request.url).origin;
    const originOk = !origin || origin === selfOrigin || allowed.length === 0 || allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const cors = {
      "Access-Control-Allow-Origin": originOk && origin ? origin : (allowed[0] || "*"),
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Access-Token",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin"
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) return json({ ok: true, app: "shokyuu-sensei" });
    if (request.method === "GET" && url.pathname === "/test") return diagnose(url, env, json, request);
    if (request.method === "GET" && url.pathname === "/whoami") {
      const who = await accessLoginOk(request, env);
      return json({ login: !!who, email: who || null });
    }
    if (!originOk) return json({ error: "Origin tidak diizinkan." }, 403);
    if (request.method !== "POST" || url.pathname !== "/chat") return json({ error: "Not found" }, 404);
    const tokenOk = env.ACCESS_TOKEN && request.headers.get("X-Access-Token") === env.ACCESS_TOKEN;
    if (!tokenOk && !(await accessLoginOk(request, env))) return json({ error: "Token akses salah." }, 401);

    let body;
    try { body = await request.json(); } catch { return json({ error: "Body bukan JSON." }, 400); }
    const provider = body.provider === "gemini" ? "gemini" : "claude";
    const system = String(body.system || "").slice(0, 20000);
    const maxTokens = Math.min(Number(body.max_tokens) || 700, 3000);
    // Rapikan riwayat: hanya user/assistant, tidak kosong, harus dimulai dari user
    let messages = (Array.isArray(body.messages) ? body.messages : [])
      .filter(m => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .slice(-20)
      .map(m => {
        const out = { role: m.role, content: m.content.slice(0, 4000) };
        // Foto halaman buku (hanya dari pesan user, maks 2 gambar JPEG/PNG, masing-masing ≤ 2 MB base64)
        if (m.role === "user" && Array.isArray(m.images)) out.images = m.images
          .filter(i => i && /^image\/(jpeg|png|webp)$/.test(i.mime) && typeof i.data === "string" && i.data.length < 2_000_000)
          .slice(0, 2);
        return out;
      });
    while (messages.length && messages[0].role !== "user") messages.shift();
    if (!messages.length) return json({ error: "Pesan kosong." }, 400);

    try {
      const upstream = provider === "claude"
        ? await callClaude(env, system, messages, maxTokens)
        : await callGeminiFast(env, system, messages, maxTokens);
      if (!upstream.ok) {
        const detail = await upstream.text();
        return json({ error: `${provider} error ${upstream.status}: ${detail.slice(0, 300)}` }, 502);
      }
      const stream = sseToText(upstream.body, provider);
      return new Response(stream, {
        headers: { ...cors, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" }
      });
    } catch (e) {
      return json({ error: "Gagal menghubungi AI: " + e.message }, 502);
    }
  }
};

function callClaude(env, system, messages, maxTokens) {
  if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY belum diisi di Worker.");
  return fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: env.CLAUDE_MODEL || "claude-haiku-5-5",
      max_tokens: maxTokens,
      system,
      messages: messages.map(m => m.images && m.images.length
        ? { role: m.role, content: [...m.images.map(i => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } })), { type: "text", text: m.content }] }
        : { role: m.role, content: m.content }),
      stream: true
    })
  });
}

// Obrolan butuh jawaban instan: matikan "thinking" Gemini. Kalau model tidak
// menerima pengaturan itu (error 400), ulangi otomatis tanpa pengaturan tsb.
async function callGeminiFast(env, system, messages, maxTokens) {
  const r = await callGemini(env, system, messages, maxTokens, { thinkingBudget: 0 });
  if (r.status !== 400) return r;
  await r.text().catch(() => {});
  return callGemini(env, system, messages, maxTokens);
}

function callGemini(env, system, messages, maxTokens, thinkingConfig) {
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY belum diisi di Worker.");
  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "x-goog-api-key": env.GEMINI_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: messages.map(m => ({ role: m.role === "assistant" ? "model" : "user",
        parts: [...(m.images || []).map(i => ({ inline_data: { mime_type: i.mime, data: i.data } })), { text: m.content }] })),
      generationConfig: { maxOutputTokens: maxTokens, temperature: 0.8, ...(thinkingConfig ? { thinkingConfig } : {}) }
    })
  });
}

// Ubah aliran SSE dari penyedia AI menjadi teks biasa yang langsung bisa ditampilkan
function sseToText(src, provider) {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  (async () => {
    let buf = "", sent = 0;
    const reader = src.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          let ev; try { ev = JSON.parse(data); } catch { continue; }
          let text = "";
          if (provider === "claude") {
            if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") text = ev.delta.text;
            if (ev.type === "error") text = "\n[Error: " + (ev.error && ev.error.message) + "]";
          } else {
            const parts = ev.candidates && ev.candidates[0] && ev.candidates[0].content && ev.candidates[0].content.parts;
            if (parts) text = parts.filter(p => !p.thought).map(p => p.text || "").join("");
            if (ev.error) text = "\n[Error: " + ev.error.message + "]";
          }
          if (text) { sent += text.length; await writer.write(enc.encode(text)); }
        }
      }
      if (!sent) await writer.write(enc.encode("[Sensei tidak mengirim jawaban. Coba lagi, atau buka /test di URL Worker untuk cek.]"));
    } catch (e) {
      await writer.write(enc.encode("\n[Koneksi terputus]")).catch(() => {});
    } finally {
      await writer.close().catch(() => {});
    }
  })();
  return readable;
}

// Halaman diagnosa: buka https://<worker>/test?token=TOKEN&provider=gemini di browser
async function diagnose(url, env, json, request) {
  const tokenOk = env.ACCESS_TOKEN && url.searchParams.get("token") === env.ACCESS_TOKEN;
  if (!tokenOk && !(await accessLoginOk(request, env))) return json({ ok: false, step: "token", error: "Token di URL tidak sama dengan ACCESS_TOKEN di Worker." }, 401);
  const provider = url.searchParams.get("provider") === "claude" ? "claude" : "gemini";
  const info = {
    provider,
    model: provider === "claude" ? (env.CLAUDE_MODEL || "claude-haiku-5-5") : (env.GEMINI_MODEL || "gemini-3.5-flash-lite"),
    key_terpasang: provider === "claude" ? !!env.ANTHROPIC_API_KEY : !!env.GEMINI_API_KEY,
    allowed_origins: env.ALLOWED_ORIGINS || "(kosong)"
  };
  const t0 = Date.now();
  try {
    const msgs = [{ role: "user", content: "こんにちは。Jawab satu kalimat pendek." }];
    const r = provider === "claude" ? await callClaude(env, "Jawab singkat.", msgs, 100) : await callGeminiFast(env, "Jawab singkat.", msgs, 100);
    const raw = await r.text();
    let text = "";
    for (const line of raw.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        const ev = JSON.parse(line.slice(5));
        if (ev.delta && ev.delta.text) text += ev.delta.text;
        const parts = ev.candidates && ev.candidates[0] && ev.candidates[0].content && ev.candidates[0].content.parts;
        if (parts) text += parts.filter(p => !p.thought).map(p => p.text || "").join("");
      } catch {}
    }
    return json({ ok: r.ok && !!text, ...info, http: r.status, ms: Date.now() - t0, jawaban: text || null, error: r.ok ? (text ? null : raw.slice(0, 500)) : raw.slice(0, 500) });
  } catch (e) {
    return json({ ok: false, ...info, ms: Date.now() - t0, error: e.message });
  }
}

/* ---------- Cloudflare Access: verifikasi JWT login (RS256) ---------- */
let certCache = { at: 0, keys: [] };
async function accessKeys(team) {
  if (Date.now() - certCache.at < 3600_000 && certCache.keys.length) return certCache.keys;
  const r = await fetch(team.replace(/\/$/, "") + "/cdn-cgi/access/certs");
  const j = await r.json();
  certCache = { at: Date.now(), keys: j.keys || [] };
  return certCache.keys;
}
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));

// Mengembalikan email pengguna bila JWT Cloudflare Access valid, selain itu null.
async function accessLoginOk(request, env) {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion")
    || ((request.headers.get("Cookie") || "").match(/CF_Authorization=([^;]+)/) || [])[1];
  if (!jwt) return null;
  try {
    const [h, p, sig] = jwt.split(".");
    const header = JSON.parse(new TextDecoder().decode(b64u(h)));
    const payload = JSON.parse(new TextDecoder().decode(b64u(p)));
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.ACCESS_AUD)) return null;
    if (!payload.exp || payload.exp * 1000 < Date.now()) return null;
    if (payload.iss && payload.iss.replace(/\/$/, "") !== env.ACCESS_TEAM_DOMAIN.replace(/\/$/, "")) return null;
    const jwk = (await accessKeys(env.ACCESS_TEAM_DOMAIN)).find(k => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(sig), new TextEncoder().encode(h + "." + p));
    return ok ? (payload.email || "login") : null;
  } catch (e) { return null; }
}
