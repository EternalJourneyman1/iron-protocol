// Iron Protocol API: holds the AI key and the shared workout data so the
// public page never has to. Every request must come from the allowed page
// origin and carry the household passcode.

const MAX_BODY_BYTES = 8 * 1024 * 1024; // two compressed photos fit well inside this
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function corsHeaders(env, origin) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const headers = {
    "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Passcode",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin && allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors },
  });
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

// Compare digests so the comparison takes the same time whatever was sent.
async function passcodeMatches(given, expected) {
  if (!given || !expected) return false;
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw Object.assign(new Error("Request is too large."), { status: 413 });
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Request body is not valid JSON."), { status: 400 });
  }
}

async function handleAi(request, env) {
  if (!env.GEMINI_API_KEY) throw Object.assign(new Error("The AI key is not configured on the server."), { status: 503 });
  const payload = await readJson(request);
  const model = env.GEMINI_MODEL || "gemini-3-flash-preview";
  const upstream = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(payload),
    },
  );
  // Pass the answer (or the provider's error message) straight back to the page.
  return { raw: await upstream.text(), status: upstream.status };
}

async function route(request, env, url) {
  const parts = url.pathname.split("/").filter(Boolean);
  const [resource, key] = parts;
  const method = request.method;

  if (resource === "ai" && method === "POST" && parts.length === 1) return handleAi(request, env);

  if (resource === "workouts") {
    if (method === "GET" && parts.length === 1) {
      const { results } = await env.DB.prepare("SELECT data FROM workouts ORDER BY date").all();
      return { body: { workouts: results.map(r => JSON.parse(r.data)) } };
    }
    if (parts.length === 2 && DATE_RE.test(key)) {
      if (method === "PUT") {
        const data = await readJson(request);
        data.date = key;
        const updatedAt = Number(data.updatedAt) || Date.now();
        // Keep whichever copy was edited last, so an old tab cannot undo a newer log.
        await env.DB.prepare(
          `INSERT INTO workouts (date, data, updated_at) VALUES (?1, ?2, ?3)
           ON CONFLICT(date) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
           WHERE excluded.updated_at >= workouts.updated_at`,
        ).bind(key, JSON.stringify(data), updatedAt).run();
        return { body: { ok: true } };
      }
    }
  }

  if (resource === "photos") {
    if (method === "GET" && parts.length === 1) {
      const { results } = await env.DB.prepare("SELECT data FROM photos ORDER BY created_at DESC").all();
      return { body: { photos: results.map(r => JSON.parse(r.data)) } };
    }
    if (parts.length === 2 && ID_RE.test(key)) {
      if (method === "PUT") {
        const data = await readJson(request);
        data.id = key;
        await env.DB.prepare(
          `INSERT INTO photos (id, data, created_at) VALUES (?1, ?2, ?3)
           ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
        ).bind(key, JSON.stringify(data), Number(data.createdAt) || Date.now()).run();
        return { body: { ok: true } };
      }
      if (method === "DELETE") {
        await env.DB.prepare("DELETE FROM photos WHERE id = ?1").bind(key).run();
        return { body: { ok: true } };
      }
    }
  }

  throw Object.assign(new Error("Not found."), { status: 404 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const cors = corsHeaders(env, origin);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!cors["Access-Control-Allow-Origin"]) return json({ error: "This origin is not allowed." }, 403, cors);
    if (!(await passcodeMatches(request.headers.get("X-Passcode"), env.APP_PASSCODE))) {
      return json({ error: "Wrong or missing passcode." }, 401, cors);
    }

    try {
      const result = await route(request, env, url);
      if (result.raw !== undefined) {
        return new Response(result.raw, {
          status: result.status,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors },
        });
      }
      return json(result.body, 200, cors);
    } catch (err) {
      const status = err.status || 500;
      return json({ error: status === 500 ? "Server error." : err.message }, status, cors);
    }
  },
};
