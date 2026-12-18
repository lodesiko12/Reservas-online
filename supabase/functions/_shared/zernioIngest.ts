// Guardado de mensajes de WhatsApp que llegan de Zernio, ya sea por webhook o por la
// sincronización periódica (zernio-sync). Idempotente: se apoya en whatsapp_ingest_message /
// whatsapp_ingest_outbound, que ignoran un wa_message_id ya guardado.
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
import { isAllowedPushEndpoint } from "./pushEndpoint.ts";

const VAPID_SUBJECT = "https://app.turnigo.es";
/** Los mensajes más antiguos (recuperados o del historial) no disparan aviso al móvil. */
export const PUSH_MAX_AGE_MS = 10 * 60 * 1000;

// deno-lint-ignore no-explicit-any
export function msgType(m: any): string {
  const t = m?.attachments?.[0]?.type;
  if (!t) return m?.text ? "text" : "other";
  if (t === "file") return "document";
  return ["image", "video", "audio", "sticker", "location", "document"].includes(t) ? t : "other";
}

/** Teléfono (solo dígitos) o, si WhatsApp lo oculta, el identificador que venga. */
// deno-lint-ignore no-explicit-any
export function contactId(...candidates: any[]): string | null {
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

export interface Ingested {
  conversationId: string;
  incoming: boolean;
  inserted: boolean;
  waMessageId: string;
  waId: string;
  name: string | null;
  ts: string;
}

/** Guarda un mensaje de Zernio. `m` = objeto message, `conv` = objeto conversation. null si no se puede identificar. */
export async function ingestZernioMessage(
  service: SupabaseClient,
  businessId: string,
  // deno-lint-ignore no-explicit-any
  m: any,
  // deno-lint-ignore no-explicit-any
  conv: any,
  forceDirection?: "in" | "out",
): Promise<Ingested | null> {
  const waMessageId = String(m?.platformMessageId ?? m?.id ?? "");
  if (!waMessageId) return null;
  const incoming = forceDirection ? forceDirection === "in" : m?.direction !== "outgoing";
  const waId = incoming
    ? contactId(m.sender?.phoneNumber, conv?.participantId, m.sender?.id, m.sender?.businessScopedUserId)
    : contactId(conv?.participantPhoneNumber, conv?.participantId, m.recipient?.phoneNumber);
  if (!waId) { console.error("mensaje sin contacto identificable"); return null; }
  const name: string | null = (incoming ? m.sender?.name : conv?.participantName) || null;
  const ts: string = m.sentAt ?? new Date().toISOString();
  const args = {
    p_business_id: businessId, p_wa_id: waId, p_contact_name: name,
    p_wa_message_id: waMessageId, p_msg_type: msgType(m), p_body: m.text ?? null, p_wa_timestamp: ts,
  };

  let conversationId: string | null = null;
  let inserted = false;
  if (incoming) {
    const { data, error } = await service.rpc("whatsapp_ingest_message", args);
    if (error) throw new Error(`ingest: ${error.message}`);
    const row = Array.isArray(data) ? data[0] : data;
    conversationId = row?.conversation_id ?? null;
    inserted = !!row?.inserted;
  } else {
    const { data, error } = await service.rpc("whatsapp_ingest_outbound", args);
    if (error) throw new Error(`ingest outbound: ${error.message}`);
    conversationId = data as string;
  }
  if (!conversationId) return null;

  const zernioConv = m.conversationId ?? conv?.id;
  if (zernioConv) {
    await service.from("whatsapp_conversations")
      .update({ zernio_conversation_id: String(zernioConv) }).eq("id", conversationId);
  }
  return { conversationId, incoming, inserted, waMessageId, waId, name, ts };
}

/** Aviso push al personal del negocio (sin el texto: son datos de salud). */
export async function pushToStaff(
  service: SupabaseClient, businessId: string, conversationId: string, contactName: string | null,
) {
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
