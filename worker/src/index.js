/**
 * SMF Condo Activation — Cloudflare Worker
 * Serves the three pages (resident form, BA app, client report) and the /api/* calls.
 * Talks to Google Sheets only through the Apps Script gateway (gateway/Code.gs).
 *
 * Secrets (set in Cloudflare, never in code):
 *   GATEWAY_URL       Apps Script web app URL of the NEW condo sheet
 *   GATEWAY_SECRET    same value as the gateway's GATEWAY_SECRET script property
 *   SESSION_SECRET    any long random text (signs BA sign-ins)
 *   REPORT_PASSCODE   8+ characters, given to the client for the report page
 */

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const SESSION_HOURS = 16;

// Four overnight training logins requested for November 6; Manila cutoff.
const OVERNIGHT_DEMO_CODES = new Set(["DEMO-001", "DEMO-002", "DEMO-003", "DEMO-004"]);
const OVERNIGHT_DEMO_END = Date.parse("2026-11-07T05:00:00+08:00");
export function demoSessionExpiry(staffCode, now = Date.now()) {
  const normalExpiry = now + SESSION_HOURS * 3600e3;
  return OVERNIGHT_DEMO_CODES.has(String(staffCode || "").trim().toUpperCase())
    ? Math.min(normalExpiry, OVERNIGHT_DEMO_END) : normalExpiry;
}

const MAX_PHOTO_CHARS = 1_500_000; // about 1.1 MB of JPEG; the BA app sends ~100-200 KB

const hits = new Map(); // simple per-IP limiter (per Worker instance)
function limited(key, max, windowMs) {
  const now = Date.now(), list = (hits.get(key) || []).filter(t => now - t < windowMs);
  list.push(now); hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return list.length > max;
}

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export async function gateway(env, action, payload, fetchImpl = fetch) {
  if (!env.GATEWAY_URL || !env.GATEWAY_SECRET) throw new Error("Gateway is not configured.");
  // Only repeat operations that cannot write registrations, releases or photos.
  const retryable = new Set(["health", "condo", "ticket", "status", "report", "staff_login", "check_report_passcode"]).has(action);
  const attempts = retryable ? 2 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), retryable ? 35000 : 90000);
    let transient = false;
    try {
      let res;
      try {
        res = await fetchImpl(env.GATEWAY_URL, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret: env.GATEWAY_SECRET, action, payload }), signal: controller.signal
        });
      } catch (e) { transient = true; throw e; }
      if (!res.ok) {
        transient = res.status === 429 || res.status >= 500;
        throw new Error("Gateway HTTP " + res.status);
      }
      let data;
      try { data = await res.json(); } catch (e) { transient = true; throw new Error("Gateway returned an invalid response."); }
      if (!data || typeof data.ok !== "boolean") { transient = true; throw new Error("Gateway returned an invalid response."); }
      if (data.error === "GATEWAY") throw new Error(data.message || "Gateway error");
      return data;
    } catch (e) {
      if (!transient || attempt + 1 === attempts) throw e;
    } finally { clearTimeout(timer); }
  }
}


// Event-specific registration deadlines; later events remain independent.
const REGISTRATION_DEADLINES = [
  { ids: ["RP", "PG"], date: "2026-10-24", closesAt: "2026-10-24T17:00:00+08:00", message: "Registration closed at 5 PM on October 24, 2026." },
  { ids: ["PT", "LE", "AS", "VR"], date: "2026-11-07", closesAt: "2026-11-07T17:15:00+08:00", message: "Registration closed at 5:15 PM on November 7, 2026." },
  { ids: ["MP", "BW", "MG"], date: "2026-11-14", closesAt: "2026-11-14T17:00:00+08:00", message: "Registration closed at 5 PM on November 14, 2026." },
  { ids: ["ER", "SR", "MP", "TM"], date: "2026-11-21", closesAt: "2026-11-21T17:00:00+08:00", message: "Registration closed at 5 PM on November 21, 2026." },
  { ids: ["CE", "VP"], date: "2026-11-28", closesAt: "2026-11-28T17:00:00+08:00", message: "Registration closed at 5 PM on November 28, 2026." },
  { ids: ["GR"], date: "2026-11-28", closesAt: "2026-11-28T18:00:00+08:00", message: "Registration closed at 6 PM on November 28, 2026." },
  { ids: ["ST"], date: "2026-12-05", closesAt: "2026-12-05T17:00:00+08:00", message: "Registration closed at 5 PM on December 5, 2026." }
];
export function applyRegistrationClosing(info, condoId, now = Date.now()) {
  const id = String(condoId || info?.condo?.id || "").trim().toUpperCase();
  const eventDate = info?.eventDate || (info?.running ? info.date : "");
  const rule = REGISTRATION_DEADLINES.find(r => r.ids.includes(id) && r.date === eventDate);
  if (!info?.ok || !rule) return info;
  const registrationClosesAt = rule.closesAt;
  if (now < Date.parse(registrationClosesAt)) return { ...info, registrationClosesAt };
  return { ...info, running: false, registrationOpen: false, preregistration: false,
    registrationClosed: true, registrationClosesAt, message: rule.message };
}

/* ---------- signed tokens (HMAC-SHA256) ---------- */
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uText = t => btoa(unescape(encodeURIComponent(t))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64uText = t => decodeURIComponent(escape(atob(t.replace(/-/g, "+").replace(/_/g, "/"))));
async function hmacKey(secret) { return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]); }

export async function signToken(secret, data) {
  const body = b64uText(JSON.stringify(data));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body));
  return body + "." + b64u(sig);
}
export async function readToken(secret, token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig || !secret) return null;
  const expect = b64u(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body)));
  if (expect !== sig) return null;
  try { const d = JSON.parse(fromB64uText(body)); return d.exp > Date.now() ? d : null; } catch { return null; }
}
function bearer(request) { return (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""); }

async function body(request) { try { return await request.json(); } catch { return null; } }

/* ---------- report numbers (done here so the sheet stays simple) ---------- */
export function buildReport(raw) {
  // Apply before any totals, charts, records or CSV data are produced.
  // Keep the original Sheet records intact; this also covers older demo entries.
  const isDemo = r => String(r.RESIDENT_NAME || "").trim().toLowerCase() === "demo";
  const claimKey = r => String(r.CLAIM_CODE || "").trim().toUpperCase();
  const demoClaims = new Set((raw.registrations || []).filter(isDemo).map(claimKey).filter(Boolean));
  raw = { ...raw,
    registrations: (raw.registrations || []).filter(r => !isDemo(r) && !demoClaims.has(claimKey(r))),
    redemptions: (raw.redemptions || []).filter(r => !isDemo(r) && !demoClaims.has(claimKey(r)))
  };
  const productName = Object.fromEntries((raw.products || []).map(p => [p.PRODUCT_ID, p.PRODUCT_NAME]));
  const condoName = Object.fromEntries((raw.condos || []).map(c => [c.CONDO_ID, c.CONDO_NAME]));
  const days = new Map();
  const key = (d, c) => d + "|" + c;
  const day = (d, c) => {
    if (!days.has(key(d, c))) days.set(key(d, c), { date: d, condoId: c, condoName: condoName[c] || c, registered: 0, dogHomes: 0, catHomes: 0, bothHomes: 0, dogs: 0, cats: 0, claimed: 0, waiting: 0, noStock: 0, promoOptIn: 0, given: {}, allocated: {}, left: {} });
    return days.get(key(d, c));
  };
  for (const s of raw.stock || []) { const x = day(s.DATE, s.CONDO_ID); x.allocated[s.PRODUCT_ID] = (x.allocated[s.PRODUCT_ID] || 0) + (Number(s.ALLOCATED) || 0); }
  const brands = { DOG: {}, CAT: {} };
  for (const r of raw.registrations || []) {
    const x = day(r.DATE, r.CONDO_ID);
    x.registered++;
    if (r.PET_TYPE === "DOG") x.dogHomes++; else if (r.PET_TYPE === "CAT") x.catHomes++; else if (r.PET_TYPE === "BOTH") x.bothHomes++;
    x.dogs += Number(r.DOG_COUNT) || 0; x.cats += Number(r.CAT_COUNT) || 0;
    if (r.PROMO_OPT_IN === "YES") x.promoOptIn++;
    if (r.STATUS === "CLAIMED") { x.claimed++; for (const id of String(r.SAMPLES_GIVEN || "").split(",").map(s => s.trim()).filter(Boolean)) x.given[id] = (x.given[id] || 0) + 1; }
    else if (r.STATUS === "WAITING" || r.STATUS === "PRE_REGISTERED") x.waiting++;
    else if (r.STATUS === "NO_STOCK") x.noStock++;
    for (const pet of ['DOG','CAT']) {
      let profiles=[];try{profiles=JSON.parse(r[pet+'_PROFILES']||'[]');}catch{}
      const labels=Array.isArray(profiles)&&profiles.length?profiles.map(p=>p.brand):[r[pet+'_BRAND']];
      for(const label of new Set(labels.filter(Boolean)))brands[pet][label]=(brands[pet][label]||0)+1;
    }
  }
  for (const x of days.values()) for (const id of Object.keys(productName)) x.left[id] = (x.allocated[id] || 0) - (x.given[id] || 0);
  const rows = [...days.values()].sort((a, b) => a.date.localeCompare(b.date) || a.condoName.localeCompare(b.condoName));
  const flags = (raw.redemptions || []).filter(r => r.RESULT && r.RESULT !== "OK");
  return { today: raw.today, products: productName, days: rows, brands, flags, registrations: raw.registrations || [], redemptions: raw.redemptions || [] };
}

/* ---------- API ---------- */
function sessionSecret(env) { return env.SESSION_SECRET || (env.GATEWAY_SECRET ? "session|" + env.GATEWAY_SECRET : ""); }

export async function handleApi(request, env, deps = {}) {
  const url = new URL(request.url), path = url.pathname, method = request.method;
  const gw = (a, p) => gateway(env, a, p, deps.fetch || fetch);
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  try {
    if (path === "/api/condo" && method === "GET") {
      const condoId = url.searchParams.get("c") || "";
      return json(applyRegistrationClosing(await gw("condo", { condoId }), condoId));
    }

    if (path === "/api/my-ticket" && method === "GET") {
      if (limited("tk|" + ip, 60, 10 * 60 * 1000)) return json({ ok: false, error: "SLOW_DOWN" }, 429);
      const regId = url.searchParams.get("reg") || "";
      if (!regId) return json({ ok: false, error: "UNKNOWN_CODE" }, 404);
      return json(await gw("ticket", { code: url.searchParams.get("code") || "", regId, requireReg: true }));
    }

    if (path === "/api/register" && method === "POST") {
      if (limited("reg|" + ip, 20, 10 * 60 * 1000)) return json({ ok: false, error: "SLOW_DOWN", message: "Too many attempts. Please wait a few minutes and try again." }, 429);
      const b = await body(request);
      if (!b) return json({ ok: false, error: "BAD_REQUEST", message: "Invalid form. Please try again." }, 400);
      const petPhotos=[b.dog,b.cat].flatMap(p=>Array.isArray(p?.profiles)?p.profiles.map(x=>String(x?.photo||'')):[]);
      if(petPhotos.some(photo=>photo.length>MAX_PHOTO_CHARS) || petPhotos.reduce((total,photo)=>total+photo.length,0)>8_000_000) return json({ok:false,error:'PHOTO_TOO_BIG',message:'The pet photos are too large. Please use smaller images.'},413);
      const payload = {
        requirePetPhotos: true, condoId: String(b.condoId || "").slice(0, 20), regId: String(b.regId || "").slice(0, 64),
        consent: b.consent === "YES" ? "YES" : "NO", promoOptIn: b.promoOptIn === "YES" ? "YES" : "NO",
        name: String(b.name || "").trim().slice(0, 80), mobile: String(b.mobile || "").slice(0, 20),
        petType: String(b.petType || "").toUpperCase(), dog: clean(b.dog), cat: clean(b.cat), building: String(b.building || "").trim().slice(0, 80)
      };
      if (REGISTRATION_DEADLINES.some(r => r.ids.includes(payload.condoId.trim().toUpperCase()) && Date.now() >= Date.parse(r.closesAt))) {
        const event = applyRegistrationClosing(await gw("condo", { condoId: payload.condoId }), payload.condoId);
        if (event.registrationClosed) return json({ ok: false, error: "REGISTRATION_CLOSED", message: event.message }, 403);
      }
      return json(await gw("register", payload));
    }

    if (path === "/api/staff/login" && method === "POST") {
      if (limited("login|" + ip, 10, 10 * 60 * 1000)) return json({ ok: false, error: "SLOW_DOWN", message: "Masyadong maraming mali. Maghintay ng 10 minuto." }, 429);
      const b = await body(request) || {};
      if (demoSessionExpiry(b.staffCode) <= Date.now()) return json({ ok: false, error: "DEMO_EXPIRED", message: "Training access ended at 5:00 AM on November 7, 2026." }, 401);
      const r = await gw("staff_login", { staffCode: String(b.staffCode || "").slice(0, 20), pin: String(b.pin || "").slice(0, 8) });
      if (!r.ok) return json(r, 401);
      const token = await signToken(sessionSecret(env), { role: "BA", staff: r.staff, condo: r.condo, exp: demoSessionExpiry(r.staff.code) });
      return json({ ...r, token });
    }

    if (path === "/api/report/login" && method === "POST") {
      if (limited("rep|" + ip, 10, 10 * 60 * 1000)) return json({ ok: false, error: "SLOW_DOWN", message: "Too many tries. Wait 10 minutes." }, 429);
      const b = await body(request) || {}, given = String(b.passcode || "").slice(0, 128), pass = String(env.REPORT_PASSCODE || "");
      if (pass) {
        if (given !== pass) return json({ ok: false, error: "BAD_PASSCODE", message: "Wrong passcode." }, 401);
      } else {
        // No Cloudflare secret: the passcode lives in the sheet (SETTINGS > REPORT_PASSCODE) and is checked there.
        const r = await gw("check_report_passcode", { passcode: given });
        if (!r.ok) return json({ ok: false, error: r.error || "BAD_PASSCODE", message: r.message || "Wrong passcode." }, r.error === "NOT_CONFIGURED" ? 503 : 401);
      }
      return json({ ok: true, token: await signToken(sessionSecret(env), { role: "CLIENT", exp: Date.now() + 12 * 3600e3 }) });
    }

    if (path === "/api/report" && method === "GET") {
      const s = await readToken(sessionSecret(env), bearer(request));
      if (!s || (s.role !== "CLIENT" && s.role !== "BA")) return json({ ok: false, error: "SIGN_IN", message: "Please sign in again." }, 401);
      if (s.role !== "CLIENT") return json({ ok: false, error: "FORBIDDEN", message: "Report is for the client only." }, 403);
      const raw = await gw("report", {});
      if (!raw.ok) return json(raw, 502);
      return json({ ok: true, ...buildReport(raw) });
    }

    // Everything below needs a BA sign-in.
    const s = await readToken(sessionSecret(env), bearer(request));
    if (!s || s.role !== "BA" || demoSessionExpiry(s.staff?.code) <= Date.now()) return json({ ok: false, error: "SIGN_IN", message: "Mag-sign in ulit." }, 401);

    if (path === "/api/ticket" && method === "GET") return json(await gw("ticket", { code: url.searchParams.get("code") || "" }));
    if (path === "/api/status" && method === "GET") return json(await gw("status", { condoId: s.condo.id }));
    if (path === "/api/redeem" && method === "POST") {
      const b = await body(request);
      if (!b) return json({ ok: false, error: "BAD_REQUEST", message: "Invalid save." }, 400);
      if ([b.photo, b.customerPhoto].some(photo => photo && String(photo).length > MAX_PHOTO_CHARS)) return json({ ok: false, error: "PHOTO_TOO_BIG", message: "Masyadong malaki ang photo." }, 413);
      if ((b.customerPhoto && b.photoConsent !== "YES") || (b.photoConsent === "YES" && !b.customerPhoto) || (b.photoConsent != null && !["YES", "NO"].includes(b.photoConsent))) return json({ ok: false, error: "PHOTO_CONSENT", message: "I-check ang consent at customer photo." }, 400);
      return json(await gw("redeem", {
        redemptionId: String(b.redemptionId || "").slice(0, 64), code: String(b.code || "").toUpperCase().slice(0, 20),
        products: Array.isArray(b.products) ? b.products.slice(0, 4).map(String) : [],
        outOfStock: b.outOfStock === true, oosProducts: Array.isArray(b.oosProducts) ? b.oosProducts.slice(0, 4).map(String) : [],
        photo: b.photo || "", photoConsent: b.photoConsent, customerPhoto: b.customerPhoto || "", phoneSavedAt: String(b.phoneSavedAt || "").slice(0, 40),
        staffCode: s.staff.code, staffName: s.staff.name, condoId: s.condo.id
      }));
    }
    return json({ ok: false, error: "NOT_FOUND" }, 404);
  } catch (e) {
    return json({ ok: false, error: "SERVER", message: path.startsWith("/api/report") || ["/api/register", "/api/condo", "/api/my-ticket"].includes(path) ? "The server connection is temporarily unavailable. Please wait a moment and try again." : "Pansamantalang hindi maabot ang server. Maghintay sandali at subukan ulit." }, 502);
  }
}

function clean(x) {
  x = x && typeof x === "object" ? x : {};
  return {
    count: Math.max(1, Math.min(30, parseInt(x.count, 10) || 1)),
    names: String(x.names || "").trim().slice(0, 120),
    age: String(x.age || "").toUpperCase().slice(0, 10),
    size: String(x.size || "").toUpperCase().slice(0, 10),
    brand: String(x.brand || "").trim().slice(0, 60),
    profiles: Array.isArray(x.profiles) ? x.profiles.slice(0,30).map(p => ({name:String(p.name||'').trim().slice(0,60),age:String(p.age||'').toUpperCase().slice(0,10),size:String(p.size||'').toUpperCase().slice(0,10),brand:String(p.brand||'').trim().slice(0,100),reason:String(p.reason||'').trim().slice(0,200),photo:String(p.photo||'')})) : undefined
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env);
    if (url.pathname === "/ba") return Response.redirect(url.origin + "/ba.html", 302);
    if (url.pathname === "/pm") return Response.redirect(url.origin + "/pm.html", 302);
    if (url.pathname === "/report") return Response.redirect(url.origin + "/report.html", 302);
    return env.ASSETS.fetch(request);
  }
};
