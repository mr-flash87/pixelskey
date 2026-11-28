// Client AfriPay (afrishopp.online) : Mobile Money hors Burkina (Côte d'Ivoire, Sénégal, Mali, Togo, Bénin…).
// Doc : https://afrishopp.online/developers/docs — serveur uniquement.
import { env, optionalEnv, safeEqual } from "./env.ts";

const base = () => (optionalEnv("AFRIPAY_API_URL") ?? "https://afrishopp.online/api/public/v1").replace(/\/+$/, "");

export const afripayEnabled = () => !!optionalEnv("AFRIPAY_SECRET_KEY");

/**
 * Pays proposés : seulement ceux dont la devise vaut le franc CFA du catalogue (XOF, ou XAF à parité fixe 1:1).
 * Le Burkina reste sur FlashPay. La devise doit correspondre à l'opérateur (sinon CURRENCY_MISMATCH).
 */
export const AFRIPAY_COUNTRIES: { code: string; name: string; flag: string; currency: "XOF" | "XAF" }[] = [
  { code: "CIV", name: "Côte d'Ivoire", flag: "🇨🇮", currency: "XOF" },
  { code: "SEN", name: "Sénégal", flag: "🇸🇳", currency: "XOF" },
  { code: "MLI", name: "Mali", flag: "🇲🇱", currency: "XOF" },
  { code: "TGO", name: "Togo", flag: "🇹🇬", currency: "XOF" },
  { code: "BEN", name: "Bénin", flag: "🇧🇯", currency: "XOF" },
  { code: "CMR", name: "Cameroun", flag: "🇨🇲", currency: "XAF" },
  { code: "COG", name: "Congo", flag: "🇨🇬", currency: "XAF" },
  { code: "GAB", name: "Gabon", flag: "🇬🇦", currency: "XAF" },
];
export const afripayCountry = (code: string) => AFRIPAY_COUNTRIES.find((c) => c.code === code);

export type AfriPayStatus = "PENDING" | "PROCESSING" | "SUCCESS" | "FAILED" | "CANCELLED" | "REVERSED";
export interface AfriPayPayment {
  id: string; status: AfriPayStatus; amount: number; currency: string;
  checkout_url?: string; checkout_expires_at?: string | null; merchant_reference?: string | null;
}

export class AfriPayError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

async function request<T>(method: "GET" | "POST", path: string, body?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  const res = await fetch(`${base()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env("AFRIPAY_SECRET_KEY")}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.success === false) {
    const err = data?.error ?? {};
    throw new AfriPayError(res.status, String(err.code ?? "INTERNAL_ERROR"), String(err.message ?? `AfriPay HTTP ${res.status}`).slice(0, 300));
  }
  return data as T;
}

/** Clé d'idempotence : 8 à 100 caractères A-Z a-z 0-9 _ - : . */
export const idempotencyKey = (s: string) => s.replace(/[^A-Za-z0-9_\-:.]/g, "-").slice(0, 100).padEnd(8, "-");

export const afripay = {
  create: (p: { amount: number; currency: string; country: string; merchant_reference: string; description: string; return_url?: string; metadata?: Record<string, unknown> }, key: string) =>
    request<AfriPayPayment>("POST", "/payments", p, idempotencyKey(key)),
  get: (id: string) => request<AfriPayPayment>("GET", `/payments/${encodeURIComponent(id)}`),
};

const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

/** En-tête « AfriPay-Signature: t=…,v1=… » = HMAC-SHA256 hexadécimal de `${t}.${corps brut}`, refusé au-delà de 5 minutes. */
export async function verifyAfriPaySignature(rawBody: string, header: string | null, secret: string, nowSec = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => {
    const i = p.indexOf("=");
    return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
  }));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !t || Math.abs(nowSec - t) > 300 || !parts.v1) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${parts.t}.${rawBody}`)));
  return safeEqual(expected, String(parts.v1).toLowerCase());
}
