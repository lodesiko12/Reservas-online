import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "../lib/supabase";
import { useAuth } from "../lib/auth";
import { Spinner } from "./ui";

// Registro probatorio de consentimientos (tablas consent_records / consent_versions, migracion 0076).
// Solo lectura: lo escribe un trigger de la base de datos al registrarse una aceptacion en una reserva.
// Los tipos generados aun no conocen estas tablas, de ahi el `any`.
const db = supabase as any;

export type ConsentRecord = {
  id: string; business_id: string; customer_id: string | null; booking_id: string | null;
  kind: "informado" | "resena"; version: string | null; text_accepted: string;
  source: "widget" | "panel"; accepted_at: string; customer_name: string | null; customer_email: string | null;
};

const KIND_LABEL = { informado: "Consentimiento informado", resena: "Petición de opinión por correo" } as const;
const SOURCE_LABEL = {
  widget: "Lo aceptó el propio paciente al reservar online",
  panel: "Confirmado por el personal del centro al crear la cita",
} as const;

function fullDate(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("es-ES", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
    timeZone: tz, hour12: false,
  }).format(new Date(iso));
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function download(filename: string, content: string, mime: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Justificante imprimible (HTML) de una aceptacion: datos del registro + texto integral de la version aceptada. */
async function downloadCertificate(rec: ConsentRecord, businessName: string, tz: string) {
  let doc: { document_text: string; sha256: string; published_on: string; url: string | null } | null = null;
  if (rec.version) {
    const { data } = await db.from("consent_versions").select("document_text, sha256, published_on, url")
      .eq("business_id", rec.business_id).eq("version", rec.version).maybeSingle();
    doc = data ?? null;
  }
  const rows: [string, string][] = [
    ["Centro", businessName],
    ["Paciente", [rec.customer_name, rec.customer_email].filter(Boolean).join(" · ") || "—"],
    ["Documento", KIND_LABEL[rec.kind]],
    ["Fecha y hora de la aceptación", `${fullDate(rec.accepted_at, tz)} (${tz})`],
    ["Cómo se aceptó", SOURCE_LABEL[rec.source]],
    ["Versión del documento", rec.version ?? "No consta"],
    ["Texto de la casilla marcada", rec.text_accepted || "—"],
  ];
  if (doc) {
    rows.push(["Publicado el", doc.published_on]);
    if (doc.url) rows.push(["Dirección pública", doc.url]);
    rows.push(["Huella SHA-256 del texto", doc.sha256]);
  }
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Justificante de consentimiento</title>
<style>body{font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:760px;margin:32px auto;padding:0 20px;color:#0f172a;line-height:1.5}
h1{font-size:20px}h2{font-size:16px;margin-top:32px}table{border-collapse:collapse;width:100%}td{border:1px solid #cbd5e1;padding:8px 10px;vertical-align:top;font-size:14px}
td:first-child{width:36%;background:#f1f5f9;font-weight:600}pre{white-space:pre-wrap;font-family:inherit;font-size:13px;border:1px solid #cbd5e1;padding:14px;border-radius:6px}</style></head><body>
<h1>Justificante de consentimiento</h1>
<p>Registro generado por Turnigo a partir de la aceptación guardada en el momento de la reserva.</p>
<table>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>
${doc ? `<h2>Texto íntegro de la versión ${esc(rec.version ?? "")} aceptada</h2><pre>${esc(doc.document_text)}</pre>`
  : `<p><strong>No se conserva el texto íntegro de la versión aceptada.</strong></p>`}
</body></html>`;
  const stamp = new Date(rec.accepted_at).toISOString().slice(0, 10);
  download(`justificante-consentimiento-${stamp}-${rec.id.slice(0, 8)}.html`, html, "text/html;charset=utf-8");
}

/** Lista de aceptaciones de un paciente, con justificante descargable. */
export function PacienteConsentimientos({ customerId }: { customerId: string }) {
  const { business } = useAuth();
  const tz = business?.timezone ?? "Europe/Madrid";
  const [busy, setBusy] = useState<string | null>(null);
  const { data, isLoading, error } = useQuery({
    queryKey: ["consent-records", customerId],
    queryFn: async () => {
      const { data, error } = await db.from("consent_records").select("*").eq("customer_id", customerId)
        .order("accepted_at", { ascending: false });
      if (error) throw error;
      return (data ?? []) as ConsentRecord[];
    },
  });

  if (isLoading) return <div className="py-6 grid place-items-center"><Spinner /></div>;
  if (error) return <p className="text-sm text-red-600">No se pudo cargar el registro de consentimientos.</p>;
  if (!data?.length) {
    return (
      <p className="text-sm text-slate-500 dark:text-slate-400">
        No hay aceptaciones registradas para este paciente en Turnigo. Si firmó el consentimiento en papel, esa es su prueba.
      </p>
    );
  }
  return (
    <div className="space-y-3">
      {data.map((r) => (
        <div key={r.id} className="card p-4 text-sm">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div>
              <div className="font-medium">{KIND_LABEL[r.kind]}</div>
              <div className="text-slate-500 dark:text-slate-400">
                {fullDate(r.accepted_at, tz)} · versión {r.version ?? "sin registrar"}
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">{SOURCE_LABEL[r.source]}</div>
            </div>
            <button className="btn-ghost text-xs" disabled={busy === r.id}
              onClick={async () => { setBusy(r.id); try { await downloadCertificate(r, business?.name ?? "", tz); } finally { setBusy(null); } }}>
              {busy === r.id ? "Preparando…" : "Descargar justificante"}
            </button>
          </div>
          {r.text_accepted && <p className="text-xs text-slate-500 dark:text-slate-400 mt-2 italic">«{r.text_accepted}»</p>}
        </div>
      ))}
    </div>
  );
}

function csvCell(v: string): string {
  return `"${v.replace(/"/g, '""')}"`;
}

/** Botón que descarga el registro de todas las aceptaciones del negocio (CSV para Excel). */
export function ConsentCsvButton() {
  const { business } = useAuth();
  const tz = business?.timezone ?? "Europe/Madrid";
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function run() {
    if (!business) return;
    setBusy(true); setMsg(null);
    const { data, error } = await db.from("consent_records").select("*").eq("business_id", business.id)
      .order("accepted_at", { ascending: true }).limit(20000);
    setBusy(false);
    if (error) { setMsg(error.message); return; }
    const recs = (data ?? []) as ConsentRecord[];
    const head = ["Fecha y hora", "Documento", "Versión", "Cómo se aceptó", "Paciente", "Correo", "Texto de la casilla"];
    const lines = recs.map((r) => [
      fullDate(r.accepted_at, tz), KIND_LABEL[r.kind], r.version ?? "", SOURCE_LABEL[r.source],
      r.customer_name ?? "", r.customer_email ?? "", r.text_accepted,
    ].map(csvCell).join(";"));
    const csv = "﻿" + [head.map(csvCell).join(";"), ...lines].join("\r\n");
    download(`registro-consentimientos-${new Date().toISOString().slice(0, 10)}.csv`, csv, "text/csv;charset=utf-8");
    setMsg(`${recs.length} aceptaciones descargadas.`);
  }

  return (
    <div className="mt-4">
      <button className="btn-ghost" onClick={run} disabled={busy}>{busy ? "Preparando…" : "Descargar registro de aceptaciones (CSV)"}</button>
      {msg && <span className="text-xs text-slate-500 dark:text-slate-400 ml-3">{msg}</span>}
    </div>
  );
}
