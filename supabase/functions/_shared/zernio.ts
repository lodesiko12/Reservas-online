// Envío de WhatsApp a través de Zernio (API v1). Lo usan whatsapp-send, whatsapp-reminders,
// zernio-webhook y zernio-sync para los negocios con businesses.whatsapp_provider = 'zernio'.

export const ZERNIO_BASE = "https://zernio.com/api/v1";

/** Teléfono en formato internacional sin '+'. Un número español de 9 cifras recibe el prefijo 34. */
export function intlPhone(phone: string): string {
  let d = (phone || "").replace(/[^\d]/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 9 && /^[6789]/.test(d)) d = `34${d}`;
  return d;
}

export function zernioKey(): string {
  const key = Deno.env.get("ZERNIO_API_KEY");
  if (!key) throw new Error("Falta el secreto ZERNIO_API_KEY.");
  return key;
}

// deno-lint-ignore no-explicit-any
async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${ZERNIO_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${zernioKey()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error;
    throw new Error(`Zernio ${res.status}: ${typeof e === "string" ? e : e?.message ?? data?.message ?? "error"}`);
  }
  return data;
}

export const zernioGet = (path: string) => call("GET", path);

/** Texto libre en una conversación existente (solo dentro de la ventana de 24 h). Devuelve el id del mensaje. */
export async function zernioSendText(accountId: string, conversationId: string, message: string): Promise<string> {
  const d = await call("POST", `/inbox/conversations/${encodeURIComponent(conversationId)}/messages`, { accountId, message });
  return d?.data?.messageId ?? d?.messageId ?? "";
}

/** Plantilla aprobada a un teléfono (abre la conversación si no existe). */
export async function zernioSendTemplate(
  accountId: string, phone: string, templateName: string, lang: string, params: string[],
): Promise<{ messageId: string; conversationId: string }> {
  const d = await call("POST", `/inbox/conversations`, {
    accountId,
    participantId: intlPhone(phone),
    templateName,
    templateLanguage: lang,
    templateParams: params,
  });
  return {
    messageId: d?.data?.messageId ?? d?.messageId ?? "",
    conversationId: d?.data?.conversationId ?? d?.conversationId ?? "",
  };
}

/** Marca la conversación como leída en WhatsApp (el paciente ve el doble check azul). */
export async function zernioMarkRead(accountId: string, conversationId: string): Promise<void> {
  await call("POST", `/inbox/conversations/${encodeURIComponent(conversationId)}/read`, { accountId });
}
