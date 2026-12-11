// Iron Protocol API: holds the AI key and the shared workout data so the
// public page never has to. Every request must come from the allowed page
// origin and carry the household passcode.

const MAX_BODY_BYTES = 8 * 1024 * 1024; // two compressed photos fit well inside this
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

const ATHLETES = ["demetrious", "wife"];

// The shared profile (answers the page builds its AI prompts from) is one row
// in the settings table, in three sections that are merged separately.
const PROFILE_KEY = "profile";
const PROFILE_SECTIONS = ["demetrious", "wife", "setup"];
const MAX_PROFILE_BYTES = 32 * 1024;
const MAX_PROFILE_FIELDS = 24;
const MAX_PROFILE_FIELD_CHARS = 600;
const FIELD_RE = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

// Combine two copies of the same day's workout without losing either person's
// log. A regenerated workout (newer generatedAt) replaces the old one outright.
// Otherwise each athlete's tick and logged weight in each block is taken from
// whichever copy that athlete touched last.
function mergeWorkouts(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ga = a.generatedAt || 0, gb = b.generatedAt || 0;
  if (ga !== gb) return ga > gb ? a : b;

  const base = (b.updatedAt || 0) >= (a.updatedAt || 0) ? b : a;
  const other = base === a ? b : a;
  const out = { ...base };

  if (Array.isArray(a.blocks) && Array.isArray(b.blocks) && a.blocks.length === b.blocks.length) {
    out.blocks = base.blocks.map((block, i) => {
      const theirs = other.blocks[i] || {};
      const merged = { ...block };
      for (const who of ATHLETES) {
        if ((theirs[`${who}At`] || 0) > (block[`${who}At`] || 0)) {
          merged[`${who}Done`] = Boolean(theirs[`${who}Done`]);
          merged[`${who}Actual`] = theirs[`${who}Actual`] || "";
          merged[`${who}At`] = theirs[`${who}At`];
        }
      }
      return merged;
    });
  }

  if (a.completed || b.completed) {
    out.completed = true;
    out.completedAt = Math.max(a.completedAt || 0, b.completedAt || 0) || Date.now();
  }
  out.updatedAt = Math.max(a.updatedAt || 0, b.updatedAt || 0);
  return out;
}

// Save a workout by merging it into what is stored. The update only applies if
// the row is still what we read, so two phones saving at once cannot overwrite
// each other; the loser simply merges again.
async function putWorkout(env, date, incoming, onlyIfAbsent) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const row = await env.DB.prepare("SELECT data FROM workouts WHERE date = ?1").bind(date).first();
    if (!row) {
      const res = await env.DB.prepare(
        "INSERT INTO workouts (date, data, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(date) DO NOTHING",
      ).bind(date, JSON.stringify(incoming), Number(incoming.updatedAt) || Date.now()).run();
      if (res.meta.changes === 1) return incoming;
      continue;
    }
    const current = JSON.parse(row.data);
    if (onlyIfAbsent) return current;
    const merged = mergeWorkouts(current, incoming);
    const text = JSON.stringify(merged);
    if (text === row.data) return merged;
    const res = await env.DB.prepare(
      "UPDATE workouts SET data = ?1, updated_at = ?2 WHERE date = ?3 AND data = ?4",
    ).bind(text, Number(merged.updatedAt) || Date.now(), date, row.data).run();
    if (res.meta.changes === 1) return merged;
  }
  throw Object.assign(new Error("The workout is being saved from several places at once. Try again."), { status: 409 });
}

// Keep only what a profile can hold: the three sections, short text answers,
// and the time each section was last edited.
function cleanProfile(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw Object.assign(new Error("The profile must be an object."), { status: 400 });
  }
  const out = {};
  for (const name of PROFILE_SECTIONS) {
    const section = input[name];
    if (!section || typeof section !== "object" || Array.isArray(section)) continue;
    const clean = {};
    for (const [key, value] of Object.entries(section).slice(0, MAX_PROFILE_FIELDS)) {
      if (key === "updatedAt" || !FIELD_RE.test(key) || typeof value !== "string") continue;
      clean[key] = value.slice(0, MAX_PROFILE_FIELD_CHARS);
    }
    const at = Number(section.updatedAt);
    clean.updatedAt = Number.isFinite(at) && at > 0 ? at : 0;
    out[name] = clean;
  }
  return out;
}

// Section by section, the copy edited last wins; a tie keeps what is stored.
function mergeProfiles(current, incoming) {
  const out = {};
  for (const name of PROFILE_SECTIONS) {
    const a = current[name], b = incoming[name];
    const pick = !a ? b : !b ? a : (b.updatedAt || 0) > (a.updatedAt || 0) ? b : a;
    if (pick) out[name] = pick;
  }
  return out;
}

async function getProfile(env) {
  const row = await env.DB.prepare("SELECT data FROM settings WHERE key = ?1").bind(PROFILE_KEY).first();
  return row ? JSON.parse(row.data) : null;
}

// Same approach as putWorkout: merge into what is stored, and only write if
// the row is still what was read, so two phones saving at once both survive.
async function putProfile(env, incoming) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const row = await env.DB.prepare("SELECT data FROM settings WHERE key = ?1").bind(PROFILE_KEY).first();
    if (!row) {
      const res = await env.DB.prepare(
        "INSERT INTO settings (key, data, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO NOTHING",
      ).bind(PROFILE_KEY, JSON.stringify(incoming), Date.now()).run();
      if (res.meta.changes === 1) return incoming;
      continue;
    }
    const merged = mergeProfiles(JSON.parse(row.data), incoming);
    const text = JSON.stringify(merged);
    if (text === row.data) return merged;
    const res = await env.DB.prepare(
      "UPDATE settings SET data = ?1, updated_at = ?2 WHERE key = ?3 AND data = ?4",
    ).bind(text, Date.now(), PROFILE_KEY, row.data).run();
    if (res.meta.changes === 1) return merged;
  }
  throw Object.assign(new Error("The profile is being saved from several places at once. Try again."), { status: 409 });
}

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

async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  const text = await request.text();
  if (text.length > maxBytes) throw Object.assign(new Error("Request is too large."), { status: 413 });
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
        const workout = await putWorkout(env, key, data, url.searchParams.get("ifAbsent") === "1");
        return { body: { ok: true, workout } };
      }
    }
  }

  if (resource === "profile" && parts.length === 1) {
    if (method === "GET") return { body: { profile: await getProfile(env) } };
    if (method === "PUT") {
      const incoming = cleanProfile(await readJson(request, MAX_PROFILE_BYTES));
      return { body: { ok: true, profile: await putProfile(env, incoming) } };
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
