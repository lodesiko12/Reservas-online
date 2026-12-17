// zernio-webhook — Avisos de Zernio (verify_jwt = false). Se valida X-Zernio-Signature
// (HMAC-SHA256 en hex del cuerpo crudo con ZERNIO_WEBHOOK_SECRET) y se enruta por la cuenta.
//   message.received            mensaje de un contacto (guarda y avisa por push, sin el texto)
//   message.sent                saliente: escrito desde la app del móvil o enviado por API
//   message.delivered/read/failed  estado de entrega
import { createClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
import { isAllowedPushEndpoint } from "../_shared/pushEndpoint.ts";

const VAPID_SUBJECT = "https://app.turnigo.es";
// Los mensajes antiguos (sincronización del historial) no deben disparar avisos.
const PUSH_MAX_AGE_MS = 10 * 60 * 1000;

const service = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } }
);

const text = (body: string, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/plain" } });

async function validSignature(secret: string, raw: string, header: string | null): Promise<boolean> {
  if (!header) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  const given = header.toLowerCase();
  if (given.length !== mac.length) return false;
  let d = 0;
  for (let i = 0; i < mac.length; i++) d |= mac.charCodeAt(i) ^ given.charCodeAt(i);
  return d === 0;
}

// deno-lint-ignore no-explicit-any
function msgType(m: any): string {
  const t = m?.attachments?.[0]?.type;
  if (!t) return m?.text ? "text" : "other";
  if (t === "file") return "document";
  return ["image", "video", "audio", "sticker", "location", "document"].includes(t) ? t : "other";
}

// Identificador del contacto: el teléfono (solo dígitos) o, si WhatsApp lo oculta, el que venga.
// deno-lint-ignore no-explicit-any
function contactId(...candidates: any[]): string | null {
  for (const c of candidates) {
    const s = String(c ?? "").trim();
    if (/^\+?[\d\s]{6,22}$/.test(s)) return s.replace(/\D/g, "");
  }
  for (const c of candidates) {
    const s = String(c ?? "").trim();
    if (/^[A-Za-z0-9._:-]{3,80}$/.test(s)) return s;
  }
  return null;
}

async function pushToStaff(businessId: string, conversationId: string, contactName: string | null) {
  const pub = Deno.env.get("VAPID_PUBLIC_KEY");
  const priv = Deno.env.get("VAPID_PRIVATE_KEY");
  if (!pub || !priv) return;
  webpush.setVapidDetails(VAPID_SUBJECT, pub, priv);
  const { data: members } = await service.from("business_users").select("user_id").eq("business_id", businessId);
  const ids = (members ?? []).map((m) => m.user_id);
  if (!ids.length) return;
  const { data: subs } = await service
    .from("agency_push_subscriptions").select("id, endpoint, p256dh, auth").in("user_id", ids);
  const payload = JSON.stringify({
    title: "WhatsApp",
    body: contactName ? `Tienes un mensaje nuevo de ${contactName}` : "Tienes un mensaje nuevo",
    tag: `wa-${conversationId}`,
    url: `/app/mensajes?c=${conversationId}`,
  });
  const dead: string[] = [];
  await Promise.all((subs ?? []).map(async (s) => {
    if (!isAllowedPushEndpoint(s.endpoint)) { dead.push(s.id); return; }
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 86400 });
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) dead.push(s.id);
      else console.error("push error", code, (e as Error).message);
    }
  }));
  if (dead.length) await service.from("agency_push_subscriptions").delete().in("id", dead);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return text("Method not allowed", 405);
  const secret = Deno.env.get("ZERNIO_WEBHOOK_SECRET");
  const raw = await req.text();
  if (!secret || !(await validSignature(secret, raw, req.headers.get("x-zernio-signature")))) {
    return text("Invalid signature", 401);
  }

  // deno-lint-ignore no-explicit-any
  let p: any;
  try { p = JSON.parse(raw); } catch { return text("Bad request", 400); }
  const event = String(p?.event ?? "");
  if (!event.startsWith("message.") || p?.test) return text("ignored");

  const accountId = p?.account?.accountId ?? p?.account?.id ?? p?.account?._id;
  if (!accountId) return text("ignored");
  const { data: integ, error: integErr } = await service.from("business_integrations")
    .select("business_id").eq("zernio_account_id", String(accountId)).maybeSingle();
  if (integErr) return text("db error", 500);
  if (!integ) return text("unknown account");
  const businessId = integ.business_id as string;
  const { data: biz } = await service.from("businesses")
    .select("whatsapp_inbox_enabled, whatsapp_provider").eq("id", businessId).single();
  if (!biz?.whatsapp_inbox_enabled || biz.whatsapp_provider !== "zernio") return text("disabled");

  const m = p.message ?? {};
  const messageId = String(m.platformMessageId ?? m.id ?? "");
  if (!messageId) return text("ignored");

  if (event === "message.delivered" || event === "message.read" || event === "message.failed") {
    const err = p.error ? `${p.error.code ?? ""} ${p.error.title ?? p.error.message ?? ""}`.trim() : null;
    const { error } = await service.rpc("whatsapp_update_message_status", {
      p_wa_message_id: messageId, p_status: event.slice("message.".length), p_error: err,
    });
    return error ? text("db error", 500) : text("ok");
  }

  if (event !== "message.received" && event !== "message.sent") return text("ignored");

  const incoming = event === "message.received" && m.direction !== "outgoing";
  const conv = p.conversation ?? {};
  const waId = incoming
    ? contactId(m.sender?.phoneNumber, conv.participantId, m.sender?.id, m.sender?.businessScopedUserId)
    : contactId(conv.participantPhoneNumber, conv.participantId);
  if (!waId) { console.error("mensaje sin contacto identificable"); return text("ignored"); }
  const name: string | null = (incoming ? m.sender?.name : conv.participantName) || null;
  const ts = m.sentAt ?? p.timestamp ?? new Date().toISOString();
  const args = {
    p_business_id: businessId, p_wa_id: waId, p_contact_name: name,
    p_wa_message_id: messageId, p_msg_type: msgType(m), p_body: m.text ?? null, p_wa_timestamp: ts,
  };

  let conversationId: string | null = null;
  let isNew = false;
  if (incoming) {
    const { data, error } = await service.rpc("whatsapp_ingest_message", args);
    if (error) { console.error("ingest error", error.message); return text("db error", 500); }
    const row = Array.isArray(data) ? data[0] : data;
    conversationId = row?.conversation_id ?? null;
    isNew = !!row?.inserted;
  } else {
    const { data, error } = await service.rpc("whatsapp_ingest_outbound", args);
    if (error) { console.error("ingest outbound error", error.message); return text("db error", 500); }
    conversationId = data as string;
  }

  const zernioConv = m.conversationId ?? conv.id;
  if (conversationId && zernioConv) {
    await service.from("whatsapp_conversations")
      .update({ zernio_conversation_id: String(zernioConv) }).eq("id", conversationId);
  }

  if (incoming && isNew && conversationId && Date.now() - new Date(ts).getTime() < PUSH_MAX_AGE_MS) {
    try { await pushToStaff(businessId, conversationId, name); }
    catch (e) { console.error("push failed", (e as Error).message); }
  }
  return text("ok");
});
