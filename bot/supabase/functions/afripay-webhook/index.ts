// Webhook AfriPay (payment.success, payment.failed…). Autonome et léger :
// 1. vérifie la signature « AfriPay-Signature: t=…,v1=… » (HMAC-SHA256, 5 minutes max) ;
// 2. ignore un event_id déjà traité ;
// 3. demande à bot-cron de RELIRE le paiement via l'API AfriPay : seul ce statut serveur déclenche une livraison.
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const env = (k: string) => {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`Secret manquant : ${k}`);
  return v;
};
const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
function safeEqual(a: string, b: string) {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}
async function verify(raw: string, header: string | null, secret: string) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => { const i = p.indexOf("="); return [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300 || !parts.v1) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return safeEqual(hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${parts.t}.${raw}`))), String(parts.v1).toLowerCase());
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);
  const raw = await req.text();
  if (raw.length > 100_000) return json({ error: "Trop volumineux" }, 413);
  if (!(await verify(raw, req.headers.get("afripay-signature"), env("AFRIPAY_WEBHOOK_SECRET")))) return json({ error: "Signature invalide" }, 401);

  let event: { event_id?: string; object?: string; transaction_id?: string };
  try { event = JSON.parse(raw); } catch { return json({ error: "JSON invalide" }, 400); }
  if (!event.event_id || !event.transaction_id) return json({ error: "Événement invalide" }, 400);
  if (event.object !== "payment" || !/^[A-Za-z0-9_-]{1,100}$/.test(event.transaction_id)) return json({ ok: true, ignored: true });

  const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  const eventKey = `afripay:${event.event_id}`;
  const { data: seen } = await db.from("webhook_events").select("id").eq("id", eventKey).maybeSingle();
  if (seen) return json({ ok: true, duplicate: true });

  const token = Deno.env.get("CRON_TOKEN") || String((await db.from("settings").select("value").eq("key", "cron_token").maybeSingle()).data?.value ?? "");
  const work = fetch(`${env("SUPABASE_URL")}/functions/v1/bot-cron`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "afripay", id: event.transaction_id }),
  }).then(async (r) => {
    if (!r.ok) throw new Error(`bot-cron ${r.status}`);
    // Marqué traité seulement après succès : en cas d'échec, AfriPay renverra l'événement.
    await db.from("webhook_events").insert({ id: eventKey });
  });
  // AfriPay attend une réponse en moins de 6 s ; la livraison peut continuer en arrière-plan.
  const outcome = await Promise.race([work.then(() => "ok", () => "error"), new Promise<string>((r) => setTimeout(() => r("timeout"), 4500))]);
  if (outcome === "error") return json({ error: "Traitement à reprendre" }, 500); // AfriPay réessaiera
  if (outcome === "timeout") {
    // @ts-ignore EdgeRuntime fourni par Supabase
    if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(work.catch((e: Error) => console.error("afripay webhook bg", e.message)));
  }
  return json({ ok: true });
});
