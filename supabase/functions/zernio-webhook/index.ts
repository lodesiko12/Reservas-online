// zernio-webhook — Avisos de Zernio (verify_jwt = false). Se valida X-Zernio-Signature
// (HMAC-SHA256 en hex del cuerpo crudo con ZERNIO_WEBHOOK_SECRET) y se enruta por la cuenta.
//   message.received            mensaje de un contacto (guarda, avisa por push sin el texto,
//                               copia los adjuntos y atiende los botones Confirmar / Cancelar)
//   message.sent                saliente: escrito desde la app del móvil o enviado por API
//   message.delivered/read/failed  estado de entrega
import { createClient } from "jsr:@supabase/supabase-js@2";
import { ingestZernioMessage, pushToStaff, PUSH_MAX_AGE_MS } from "../_shared/zernioIngest.ts";
import { storeMedia } from "../_shared/zernioMedia.ts";
import { zernioSendText } from "../_shared/zernio.ts";

const service = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } }
);

const text = (body: string, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/plain" } });

// Zernio exige respuesta en menos de 5 s: lo lento (descargas, respuestas automáticas) va en segundo plano.
// deno-lint-ignore no-explicit-any
function background(p: Promise<any>) {
  const guarded = p.catch((e) => console.error("background", (e as Error).message));
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(guarded);
}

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

/** Texto que identifica un botón de la plantilla: solo "Confirmar" / "Cancelar" exactos. */
function buttonAction(s: unknown): "confirm" | "cancel" | null {
  const t = String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z ]/g, "").trim();
  if (["confirmar", "confirmar cita"].includes(t)) return "confirm";
  if (["cancelar", "cancelar cita"].includes(t)) return "cancel";
  return null;
}

async function answerBookingReply(
  businessId: string, accountId: string, zernioConvId: string, waId: string, action: "confirm" | "cancel",
) {
  const { data, error } = await service.rpc("whatsapp_booking_reply", { p_business_id: businessId, p_wa_id: waId, p_action: action });
  if (error) { console.error("booking_reply", error.message); return; }
  const r = Array.isArray(data) ? data[0] : data;
  if (!r || !["confirmed", "cancelled"].includes(r.result)) return; // none / ambiguous / already: queda como chat normal
  const { data: biz } = await service.from("businesses").select("timezone").eq("id", businessId).single();
  const tz = biz?.timezone ?? "Europe/Madrid";
  const when = new Date(r.starts_at);
  const fecha = new Intl.DateTimeFormat("es-ES", { weekday: "long", day: "numeric", month: "long", timeZone: tz }).format(when);
  const hora = new Intl.DateTimeFormat("es-ES", { hour: "2-digit", minute: "2-digit", timeZone: tz, hour12: false }).format(when);
  const msg = r.result === "cancelled"
    ? `Hemos cancelado tu cita del ${fecha} a las ${hora}. Si quieres reservar otra, escríbenos por aquí.`
    : `Gracias, tu cita del ${fecha} a las ${hora} queda confirmada. ¡Te esperamos!`;
  await zernioSendText(accountId, zernioConvId, msg); // el eco message.sent la guarda en el chat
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
  let r;
  try { r = await ingestZernioMessage(service, businessId, m, p.conversation, incoming ? "in" : "out"); }
  catch (e) { console.error((e as Error).message); return text("db error", 500); }
  if (!r) return text("ignored");

  // Adjuntos: se copian al almacén privado en segundo plano.
  if (r.inserted || !incoming) {
    const att = m.attachments?.[0];
    if (att?.url) background(storeMedia(service, businessId, r.waMessageId, String(accountId), att));
  }

  if (incoming && r.inserted) {
    if (Date.now() - new Date(r.ts).getTime() < PUSH_MAX_AGE_MS) {
      background(pushToStaff(service, businessId, r.conversationId, r.name));
    }
    // Botones del recordatorio. Si Zernio no trae el texto del botón, se registra qué trae para ajustarlo.
    const label = m.text || m.metadata?.button?.text || m.metadata?.buttonReply?.title || m.metadata?.quickReply?.title || m.metadata?.payload;
    const action = buttonAction(label);
    if (!label && m.metadata) console.log("mensaje sin texto, metadata:", JSON.stringify(Object.keys(m.metadata)));
    const zernioConv = String(m.conversationId ?? p.conversation?.id ?? "");
    if (action && zernioConv && Date.now() - new Date(r.ts).getTime() < 3600 * 1000) {
      background(answerBookingReply(businessId, String(accountId), zernioConv, r.waId, action));
    }
  }
  return text("ok");
});
