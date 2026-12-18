// zernio-sync — Cron cada 5 min (x-cron-secret, verify_jwt = false). Para cada negocio con
// whatsapp_provider = 'zernio':
//   1. Salud: si la cuenta de Zernio/Meta se desconecta (p. ej. por no abrir la app de WhatsApp
//      Business en ~14 días) avisa en el panel y por push. Una vez cada 24 h como máximo.
//   2. Recuperación: pide a Zernio las conversaciones más recientes y guarda los mensajes que
//      el webhook no entregó (caída de Turnigo, reintentos agotados...). Idempotente.
//   3. Limpieza: borra los adjuntos que superan MEDIA_DAYS días.
// Con ?dry=1 no escribe nada: devuelve solo la FORMA (nombres de campo) de lo que responde Zernio.
import { createClient } from "jsr:@supabase/supabase-js@2";
import { json, handleOptions } from "../_shared/cors.ts";
import { zernioGet } from "../_shared/zernio.ts";
import { ingestZernioMessage, pushToStaff, PUSH_MAX_AGE_MS } from "../_shared/zernioIngest.ts";
import { storeMedia } from "../_shared/zernioMedia.ts";

const CONVERSATIONS = 10;   // conversaciones más recientes que se revisan en cada pasada
const MESSAGES = 10;        // últimos mensajes de cada una
const MEDIA_PER_RUN = 5;    // descargas de adjuntos por pasada
const ALERT_EVERY_MS = 24 * 3600 * 1000;

// deno-lint-ignore no-explicit-any
function shape(o: any): any {
  if (Array.isArray(o)) return o.length ? [shape(o[0])] : [];
  if (o && typeof o === "object") return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, shape(v)]));
  return o === null ? "null" : typeof o;
}

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;
  const secret = Deno.env.get("CRON_SECRET");
  if (!secret || req.headers.get("x-cron-secret") !== secret) return json({ error: "No autorizado" }, 401);
  const dry = new URL(req.url).searchParams.get("dry") === "1";

  const service = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } }
  );

  const { data: rows } = await service.from("business_integrations")
    .select("business_id, zernio_account_id, zernio_status, zernio_status_alerted_at, businesses!inner(whatsapp_provider, whatsapp_inbox_enabled, is_active)")
    .not("zernio_account_id", "is", null)
    .eq("businesses.whatsapp_provider", "zernio");

  const out: Record<string, unknown> = { businesses: rows?.length ?? 0, recovered: 0, alerts: 0, mediaStored: 0, mediaDeleted: 0 };
  const sample: Record<string, unknown> = {};
  let mediaBudget = MEDIA_PER_RUN;

  // --- 1. Salud de las cuentas ---------------------------------------------------------
  // deno-lint-ignore no-explicit-any
  let accounts: any[] = [];
  try {
    const d = await zernioGet("/accounts");
    accounts = d?.accounts ?? d?.data ?? [];
    if (dry) sample.accounts = shape(accounts[0] ?? {});
  } catch (e) { out.healthError = (e as Error).message; }

  for (const row of rows ?? []) {
    const accountId = row.zernio_account_id as string;
    const a = accounts.find((x) => (x._id ?? x.id) === accountId);
    if (!out.healthError) {
      const bad = !a || a.isActive === false || (a.platformStatus && a.platformStatus !== "active") ||
        a.needsReconnection === true || (a.metadata?.metaStatus && a.metadata.metaStatus !== "CONNECTED");
      if (!dry) {
        if (bad) {
          const last = row.zernio_status_alerted_at ? new Date(row.zernio_status_alerted_at).getTime() : 0;
          if (row.zernio_status !== "bad" || Date.now() - last > ALERT_EVERY_MS) {
            await service.rpc("notify_business", {
              p_business_id: row.business_id, p_kind: "whatsapp_desconectado", p_push: true,
              p_title: "WhatsApp desconectado: abre la app WhatsApp Business en el móvil o vuelve a conectar el número",
            });
            await service.from("business_integrations")
              .update({ zernio_status: "bad", zernio_status_alerted_at: new Date().toISOString() }).eq("business_id", row.business_id);
            out.alerts = (out.alerts as number) + 1;
          }
        } else if (row.zernio_status !== "ok") {
          await service.from("business_integrations")
            .update({ zernio_status: "ok", zernio_status_alerted_at: null }).eq("business_id", row.business_id);
        }
      }
    }

    // --- 2. Recuperar mensajes perdidos --------------------------------------------------
    // deno-lint-ignore no-explicit-any
    const biz = (row as any).businesses;
    if (!biz?.whatsapp_inbox_enabled || !biz?.is_active) continue;
    try {
      const convList = await zernioGet(`/inbox/conversations?accountId=${encodeURIComponent(accountId)}&limit=${CONVERSATIONS}`);
      const convs = (convList?.data ?? convList?.conversations ?? []).slice(0, CONVERSATIONS);
      if (dry) sample.conversation = shape(convs[0] ?? {});
      for (const c of convs) {
        const cid = c.id ?? c._id;
        if (!cid) continue;
        const ml = await zernioGet(
          `/inbox/conversations/${encodeURIComponent(cid)}/messages?accountId=${encodeURIComponent(accountId)}&limit=${MESSAGES}&sortOrder=desc`);
        const msgs = ml?.messages ?? ml?.data ?? [];
        if (dry) sample.message = shape(msgs[0] ?? {});
        // La lista de mensajes de Zernio tiene otra forma que el webhook: se normaliza a la del webhook.
        // deno-lint-ignore no-explicit-any
        const norm = msgs.map((m: any) => ({
          ...m,
          platformMessageId: m.platformMessageId ?? m.id,
          text: m.text ?? m.message ?? null,
          sentAt: m.sentAt ?? m.createdAt,
          sender: m.sender ?? { phoneNumber: m.senderPhoneNumber, id: m.senderId, name: m.senderName },
        }));
        if (dry) { sample.directions = [...new Set(msgs.map((m: { direction?: string }) => m.direction))]; sample.idPrefix = String(norm[0]?.platformMessageId ?? "").slice(0, 5); break; }
        const ids = norm.map((m: { platformMessageId?: string }) => String(m.platformMessageId ?? "")).filter(Boolean);
        if (!ids.length) continue;
        const { data: have } = await service.from("whatsapp_messages")
          .select("wa_message_id").eq("business_id", row.business_id).in("wa_message_id", ids);
        const known = new Set((have ?? []).map((h) => h.wa_message_id));
        // Solo se recuperan mensajes posteriores a la conexión y de las últimas 48 h: el historial
        // anterior no se importa a Turnigo.
        const connectedAt = new Date(a?.metadata?.connectedAt ?? 0).getTime();
        const cutoff = Math.max(connectedAt, Date.now() - 48 * 3600 * 1000);
        // Del más antiguo al más reciente, para que la vista previa quede con el último.
        for (const m of [...norm].reverse()) {
          const id = String(m.platformMessageId ?? "");
          if (!id || known.has(id)) continue;
          if (!m.sentAt || new Date(m.sentAt).getTime() < cutoff) continue;
          const r = await ingestZernioMessage(service, row.business_id, m, { ...c, id: cid, participantId: c.participantId });
          if (!r?.inserted) continue;
          out.recovered = (out.recovered as number) + 1;
          if (r.incoming && Date.now() - new Date(r.ts).getTime() < PUSH_MAX_AGE_MS) {
            await pushToStaff(service, row.business_id, r.conversationId, r.name);
          }
          const att = m.attachments?.[0];
          if (att?.url && mediaBudget > 0) {
            mediaBudget--;
            await storeMedia(service, row.business_id, r.waMessageId, accountId, att);
            out.mediaStored = (out.mediaStored as number) + 1;
          }
        }
      }
    } catch (e) {
      console.error("sync", (e as Error).message);
      out.syncError = (e as Error).message;
    }
  }

  // --- 3. Limpieza de adjuntos caducados ------------------------------------------------
  if (!dry) {
    const { data: expired } = await service.from("whatsapp_messages")
      .select("id, media_path").not("media_path", "is", null).lt("media_expires_at", new Date().toISOString()).limit(100);
    if (expired?.length) {
      const { error } = await service.storage.from("whatsapp-media").remove(expired.map((e) => e.media_path as string));
      if (error) console.error("cleanup", error.message);
      else {
        await service.from("whatsapp_messages").update({ media_path: null, media_state: "expired" }).in("id", expired.map((e) => e.id));
        out.mediaDeleted = expired.length;
      }
    }
  }

  return json(dry ? { ...out, sample } : out);
});
