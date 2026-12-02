// Fetches an invoice (DTE) PDF or JSON from the issuer link stored in a QR scan.
// Browsers can't do this directly: the issuers send no CORS headers and one is plain HTTP.
// Hacienda (admin.factura.gob.sv) is not handled here: it rejects server requests,
// so the app captures those from the user's own browser instead.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const OWNER_EMAIL = "omwiar@gmail.com";
// Only these issuers can be fetched, so the function is not an open proxy.
const ALLOWED_HOSTS = new Set(["certificador.infile.com.sv", "216.184.103.211:8080", "sistemasenlanube.com"]);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const fail = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: { ...CORS, "Content-Type": "application/json" } });

function allowed(u: URL) {
  return (u.protocol === "https:" || u.protocol === "http:") && ALLOWED_HOSTS.has(u.host);
}

// Infile links point straight at the document; gas station links open a page with
// one link per format, so follow the one for the requested kind.
async function documentUrl(raw: string, kind: "pdf" | "json"): Promise<URL> {
  const u = new URL(raw);
  if (!allowed(u)) throw new Error("Emisor no permitido: " + u.host);
  if (u.host === "certificador.infile.com.sv") {
    u.searchParams.set("formato", kind);
    return u;
  }
  // Puma (sistemasenlanube.com): the landing page builds the download URL in JavaScript.
  const puma = u.pathname.match(/^(.*)\/public\/descargaDTE\/([0-9a-f-]{36})\/?$/i);
  if (puma) {
    const target = new URL(`${puma[1]}/public/DTE/download${kind.toUpperCase()}`, u);
    target.searchParams.set("codigoGeneracion", puma[2]);
    return target;
  }
  const html = await (await fetch(u, { signal: AbortSignal.timeout(20000) })).text();
  for (const m of html.matchAll(/href\s*=\s*"([^"]+)"/gi)) {
    const href = m[1].replace(/&amp;/g, "&").trim();
    if (!new RegExp(`[?&](tipo|formato)=${kind}\\b`, "i").test(href)) continue;
    const target = new URL(href, u);
    if (allowed(target)) return target;
  }
  throw new Error("No se encontró el enlace del documento");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return fail(405, "Método no permitido");

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!);
  const { data } = await sb.auth.getUser(token);
  if (data.user?.email !== OWNER_EMAIL) return fail(401, "No autorizado");

  let url: string, kind: "pdf" | "json";
  try {
    ({ url, kind } = await req.json());
    if (typeof url !== "string" || (kind !== "pdf" && kind !== "json")) throw 0;
  } catch {
    return fail(400, "Se espera { url, kind: 'pdf' | 'json' }");
  }

  try {
    const target = await documentUrl(url, kind);
    const res = await fetch(target, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) return fail(502, `El emisor respondió ${res.status}`);
    const body = new Uint8Array(await res.arrayBuffer());
    if (kind === "pdf") {
      if (new TextDecoder().decode(body.slice(0, 5)) !== "%PDF-") return fail(502, "El emisor no devolvió un PDF");
      return new Response(body, { headers: { ...CORS, "Content-Type": "application/pdf" } });
    }
    // Some issuers prepend a BOM; parse here so the app always gets clean JSON.
    const json = JSON.parse(new TextDecoder().decode(body).replace(/^﻿/, ""));
    return new Response(JSON.stringify(json), { headers: { ...CORS, "Content-Type": "application/json" } });
  } catch (e) {
    return fail(502, e instanceof Error ? e.message : "Error al descargar");
  }
});
