// Descarga de adjuntos de WhatsApp desde Zernio y guardado en el bucket privado `whatsapp-media`.
// Meta borra el archivo a los pocos días, así que se copia al llegar. Se conserva MEDIA_DAYS días
// (zernio-sync lo elimina después). Son datos de salud: bucket privado y solo lectura para el personal.
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { zernioKey } from "./zernio.ts";

export const MEDIA_DAYS = 15;
const MAX_BYTES = 20 * 1024 * 1024;
const EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
  "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr",
  "video/mp4": "mp4", "video/3gpp": "3gp", "application/pdf": "pdf",
};

/** Solo se envía la clave de Zernio a hosts de Zernio. */
function trustedUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && (u.hostname === "zernio.com" || u.hostname === "api.zernio.com") ? u : null;
  } catch { return null; }
}

export async function storeMedia(
  service: SupabaseClient,
  businessId: string,
  waMessageId: string,
  accountId: string,
  // deno-lint-ignore no-explicit-any
  att: any,
): Promise<void> {
  const { data: msg } = await service.from("whatsapp_messages")
    .select("id, conversation_id, media_state").eq("business_id", businessId).eq("wa_message_id", waMessageId).maybeSingle();
  if (!msg || msg.media_state === "stored") return;

  const fail = () => service.from("whatsapp_messages").update({ media_state: "failed" }).eq("id", msg.id);
  const url = trustedUrl(String(att?.url ?? ""));
  if (!url) { await fail(); return; }
  if (!url.searchParams.has("accountId")) url.searchParams.set("accountId", accountId);

  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${zernioKey()}` }, signal: AbortSignal.timeout(40000) });
    if (!res.ok) { console.error("media download", res.status); await fail(); return; }
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > MAX_BYTES) { await fail(); return; }
    const blob = await res.blob();
    if (blob.size > MAX_BYTES) { await fail(); return; }
    const mime = (att?.mimeType || res.headers.get("content-type") || "application/octet-stream").split(";")[0].trim();
    const ext = EXT[mime] ?? "bin";
    const path = `${businessId}/${msg.conversation_id}/${msg.id}.${ext}`;
    const { error: upErr } = await service.storage.from("whatsapp-media").upload(path, blob, { contentType: mime, upsert: true });
    if (upErr) { console.error("media upload", upErr.message); await fail(); return; }
    await service.from("whatsapp_messages").update({
      media_path: path, media_mime: mime, media_name: att?.name ? String(att.name).slice(0, 200) : null,
      media_state: "stored", media_expires_at: new Date(Date.now() + MEDIA_DAYS * 24 * 3600 * 1000).toISOString(),
    }).eq("id", msg.id);
  } catch (e) {
    console.error("media error", (e as Error).message);
    await fail();
  }
}
