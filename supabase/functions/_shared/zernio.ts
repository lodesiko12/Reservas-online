// Envío de WhatsApp a través de Zernio (API v1). Lo usan whatsapp-send y whatsapp-reminders
// para los negocios con businesses.whatsapp_provider = 'zernio'.

const BASE = "https://zernio.com/api/v1";

/** Teléfono en formato internacional sin '+'. Un número español de 9 cifras recibe el prefijo 34. */
export function intlPhone(phone: string): string {
  let d = (phone || "").replace(/[^\d]/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 9 && /^[6789]/.test(d)) d = `34${d}`;
  return d;
}

async function post(path: string, body: unknown): Promise<string> {
  const key = Deno.env.get("ZERNIO_API_KEY");
  if (!key) throw new Error("Falta el secreto ZERNIO_API_KEY.");
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error;
    throw new Error(`Zernio ${res.status}: ${typeof e === "string" ? e : e?.message ?? data?.message ?? "error al enviar"}`);
  }
  return data?.data?.messageId ?? data?.messageId ?? "";
}

/** Texto libre en una conversación existente (solo dentro de la ventana de 24 h). */
export function zernioSendText(accountId: string, conversationId: string, message: string) {
  return post(`/inbox/conversations/${encodeURIComponent(conversationId)}/messages`, { accountId, message });
}

/** Plantilla aprobada a un teléfono (abre la conversación si no existe). */
export function zernioSendTemplate(accountId: string, phone: string, templateName: string, lang: string, params: string[]) {
  return post(`/inbox/conversations`, {
    accountId,
    participantId: intlPhone(phone),
    templateName,
    templateLanguage: lang,
    templateParams: params,
  });
}
