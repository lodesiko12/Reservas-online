// whatsapp-send — Endpoint del panel (verify_jwt = true). El staff contesta desde la pestaña
// "Mensajes" a una conversación de WhatsApp. Acciones (campo `action`):
//   text    (por defecto)  texto libre. WhatsApp solo lo permite dentro de las 24 h siguientes al
//                          último mensaje del paciente; fuera de la ventana se rechaza aquí.
//   reopen                 reabre una conversación cerrada con una plantilla aprobada (de pago).
//   read                   marca la conversación como leída en WhatsApp (negocios con Zernio).
import { createClient } from "jsr:@supabase/supabase-js@2";
import { json, handleOptions } from "../_shared/cors.ts";
import { sendWhatsAppText } from "../_shared/whatsapp.ts";
import { zernioSendText, zernioSendTemplate, zernioMarkRead } from "../_shared/zernio.ts";
import { rateLimitHit, tooManyRequests } from "../_shared/rateLimit.ts";

const WINDOW_MS = 24 * 3600 * 1000;
// Texto de la plantilla `reabrir_conversacion` (se guarda en el chat como lo ve el paciente).
const REOPEN_TEXT = "Hola, te escribimos desde {{1}}. Responde a este mensaje para que podamos continuar la conversación por aquí.";

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;
  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);

  let conversationId = "", text = "", action = "text";
  try {
    const b = await req.json();
    conversationId = String(b.conversation_id ?? "");
    text = String(b.text ?? "").trim();
    action = ["text", "reopen", "read"].includes(b.action) ? b.action : "text";
  } catch { /* noop */ }
  if (!conversationId) return json({ error: "Falta 'conversation_id'." }, 400);
  if (action === "text") {
    if (!text) return json({ error: "El mensaje está vacío." }, 400);
    if (text.length > 4000) return json({ error: "El mensaje es demasiado largo (máx. 4000 caracteres)." }, 400);
  }

  const asUser = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } }, auth: { persistSession: false } }
  );
  const { data: authData } = await asUser.auth.getUser();
  const uid = authData.user?.id;
  if (!uid) return json({ error: "No autenticado" }, 401);

  const service = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } }
  );

  // RLS: solo ve la conversación un miembro del negocio.
  const { data: conv } = await asUser
    .from("whatsapp_conversations")
    .select("id, business_id, wa_id, last_inbound_at, zernio_conversation_id")
    .eq("id", conversationId)
    .maybeSingle();
  if (!conv) return json({ error: "Conversación no encontrada." }, 404);

  const [{ data: biz }, { data: integ }] = await Promise.all([
    service.from("businesses").select("name, whatsapp_inbox_enabled, whatsapp_provider").eq("id", conv.business_id).single(),
    service.from("business_integrations").select("whatsapp_token, whatsapp_phone_number_id, zernio_account_id").eq("business_id", conv.business_id).maybeSingle(),
  ]);
  if (!biz?.whatsapp_inbox_enabled) return json({ error: "El buzón de WhatsApp no está activado en este negocio." }, 400);
  const viaZernio = biz.whatsapp_provider === "zernio";

  // --- Marcar como leído -------------------------------------------------------------
  if (action === "read") {
    if (!viaZernio || !integ?.zernio_account_id || !conv.zernio_conversation_id) return json({ ok: true, skipped: true });
    try { await zernioMarkRead(integ.zernio_account_id, conv.zernio_conversation_id); return json({ ok: true }); }
    catch (e) { console.error("mark read:", (e as Error).message); return json({ ok: false }); }
  }

  if (!(await rateLimitHit(service, `whatsapp-send:${action}:user:${uid}`, action === "reopen" ? 20 : 120, 3600))) return tooManyRequests(3600);
  const windowOpen = !!conv.last_inbound_at && Date.now() - new Date(conv.last_inbound_at).getTime() <= WINDOW_MS;
  const now = new Date().toISOString();

  // --- Reabrir con plantilla ---------------------------------------------------------
  if (action === "reopen") {
    if (!viaZernio || !integ?.zernio_account_id) return json({ error: "Reabrir con plantilla solo está disponible con WhatsApp conectado por Zernio." }, 400);
    if (windowOpen) return json({ error: "La conversación sigue abierta: escribe directamente." }, 409);
    if (!/^\d{6,20}$/.test(conv.wa_id)) return json({ error: "WhatsApp no ha dado el teléfono de este contacto: contesta desde el móvil." }, 400);
    const body = REOPEN_TEXT.replace("{{1}}", biz.name);
    try {
      const r = await zernioSendTemplate(
        integ.zernio_account_id, conv.wa_id, Deno.env.get("WHATSAPP_REOPEN_TEMPLATE") || "reabrir_conversacion", "es", [biz.name]);
      await service.from("whatsapp_messages").insert({
        business_id: conv.business_id, conversation_id: conv.id, direction: "out",
        wa_message_id: r.messageId || null, msg_type: "text", body, status: "sent", sent_by: uid,
      });
      await service.from("whatsapp_conversations").update({
        last_message_at: now, last_preview: body.slice(0, 140),
        ...(r.conversationId ? { zernio_conversation_id: r.conversationId } : {}),
      }).eq("id", conv.id);
      return json({ ok: true });
    } catch (e) { return json({ error: (e as Error).message }, 502); }
  }

  // --- Texto libre -------------------------------------------------------------------
  if (!windowOpen) {
    return json({ error: "Han pasado más de 24 h desde el último mensaje del paciente: WhatsApp solo permite plantillas aprobadas fuera de esa ventana." }, 409);
  }
  if (viaZernio && (!integ?.zernio_account_id || !conv.zernio_conversation_id)) {
    return json({ error: "Esta conversación aún no está enlazada con WhatsApp. Contesta desde el móvil." }, 400);
  }
  if (!viaZernio && (!integ?.whatsapp_token || !integ?.whatsapp_phone_number_id)) {
    return json({ error: "Faltan el token o el Phone number ID de WhatsApp en Configuración." }, 400);
  }

  try {
    const waId = viaZernio
      ? await zernioSendText(integ!.zernio_account_id!, conv.zernio_conversation_id!, text)
      : await sendWhatsAppText(integ!.whatsapp_token!, integ!.whatsapp_phone_number_id!, conv.wa_id, text);
    let { data: msg } = await service.from("whatsapp_messages").insert({
      business_id: conv.business_id, conversation_id: conv.id, direction: "out",
      wa_message_id: waId || null, msg_type: "text", body: text, status: "sent", sent_by: uid,
    }).select("id").single();
    // El aviso de Zernio puede haber guardado ya este mensaje: solo se anota quién lo envió.
    if (!msg && waId) {
      ({ data: msg } = await service.from("whatsapp_messages").update({ sent_by: uid })
        .eq("business_id", conv.business_id).eq("wa_message_id", waId).select("id").single());
    }
    await service.from("whatsapp_conversations")
      .update({ last_message_at: now, last_preview: text.slice(0, 140) }).eq("id", conv.id);
    return json({ ok: true, message_id: msg?.id });
  } catch (e) {
    const err = (e as Error).message;
    await service.from("whatsapp_messages").insert({
      business_id: conv.business_id, conversation_id: conv.id, direction: "out",
      msg_type: "text", body: text, status: "failed", error: err.slice(0, 500), sent_by: uid,
    });
    return json({ error: err }, 502);
  }
});
