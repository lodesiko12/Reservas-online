import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { GitMerge } from "lucide-react";
import { supabase } from "../../lib/supabase";
import { useBusinessId, useProfessionals, type Customer } from "../hooks";
import { Modal, ConfirmDialog, Spinner } from "../../components/ui";

/* ------------------------------------------------------------------ */
/* Detección de posibles duplicados                                    */
/* ------------------------------------------------------------------ */

export type DuplicatePair = { key: string; a: Customer; b: Customer; kind: "igual" | "parecido" };

const fullName = (c: Pick<Customer, "full_name" | "last_name">) => `${c.full_name} ${c.last_name ?? ""}`.trim();

/** Minúsculas, sin tildes y con espacios simples: «María  Gómez» y «maria gomez» son lo mismo. */
export function normName(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Parejas que pueden ser la misma persona:
 *  - «igual»: mismo nombre completo (sin tildes ni mayúsculas).
 *  - «parecido»: el nombre de una ficha SIN teléfono es el principio del de otra
 *    (p. ej. «Carlos» y «Carlos Naharro García»), típico de las fichas importadas.
 * Solo sugiere: la decisión es siempre de una persona.
 */
export function findDuplicatePairs(customers: Customer[]): DuplicatePair[] {
  const items = customers.map((c) => {
    const n = normName(fullName(c));
    return { c, n, t: n.split(" ").filter(Boolean) };
  }).filter((x) => x.t.length > 0);
  const out: DuplicatePair[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const x = items[i], y = items[j];
      let kind: DuplicatePair["kind"] | null = null;
      if (x.n === y.n) kind = "igual";
      else {
        const [s, l] = x.t.length <= y.t.length ? [x, y] : [y, x];
        if (s.t.length < l.t.length && !s.c.phone && s.t.every((tok, idx) => l.t[idx] === tok)) kind = "parecido";
      }
      if (!kind) continue;
      const [a, b] = x.c.created_at <= y.c.created_at ? [x.c, y.c] : [y.c, x.c];
      out.push({ key: [a.id, b.id].sort().join("|"), a, b, kind });
    }
  }
  return out.sort((p, q) => (p.kind === q.kind ? fullName(p.a).localeCompare(fullName(q.a)) : p.kind === "igual" ? -1 : 1));
}

const dismissedKey = (bid: string) => `turnigo-duplicados-descartados:${bid}`;
function loadDismissed(bid: string): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(dismissedKey(bid)) ?? "[]") as string[]); } catch { return new Set(); }
}

/** Parejas pendientes de revisar (las marcadas «no es el mismo» se ocultan en este navegador). */
export function useDuplicatePairs(bid: string) {
  const { data: customers, isLoading } = useQuery({
    queryKey: ["customers-dup-scan", bid],
    enabled: !!bid,
    queryFn: async () => {
      const { data, error } = await supabase.from("customers").select("*").eq("business_id", bid).order("full_name").limit(3000);
      if (error) throw error;
      return data as Customer[];
    },
  });
  const [dismissed, setDismissed] = useState<Set<string>>(() => loadDismissed(bid));
  useEffect(() => { setDismissed(loadDismissed(bid)); }, [bid]);
  const pairs = useMemo(
    () => findDuplicatePairs(customers ?? []).filter((p) => !dismissed.has(p.key)),
    [customers, dismissed]
  );
  function dismiss(key: string) {
    const next = new Set(dismissed); next.add(key);
    try { localStorage.setItem(dismissedKey(bid), JSON.stringify([...next])); } catch { /* sin almacenamiento */ }
    setDismissed(next);
  }
  return { pairs, isLoading, dismiss };
}

/* ------------------------------------------------------------------ */
/* Ventana de fusión                                                   */
/* ------------------------------------------------------------------ */

/** Qué ficha conviene conservar por defecto: la que tiene teléfono; si no, la de más citas; si no, la más antigua. */
function defaultKeep(a: Customer, b: Customer): string {
  if (!!a.phone !== !!b.phone) return a.phone ? a.id : b.id;
  if (a.bookings_count !== b.bookings_count) return a.bookings_count > b.bookings_count ? a.id : b.id;
  return a.created_at <= b.created_at ? a.id : b.id;
}

export function MergeCustomersModal({ a, b: initialB, onClose, onMerged }: {
  a: Customer; b?: Customer | null; onClose: () => void; onMerged?: (keptId: string) => void;
}) {
  const bid = useBusinessId();
  const qc = useQueryClient();
  const { data: pros } = useProfessionals();
  const [b, setB] = useState<Customer | null>(initialB ?? null);
  const [keepId, setKeepId] = useState(initialB ? defaultKeep(a, initialB) : "");
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Customer[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ keptId: string; bookings: number } | null>(null);

  useEffect(() => {
    const words = q.split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, "")).filter(Boolean);
    if (b || q.trim().length < 2 || words.length === 0) { setResults([]); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      let query = supabase.from("customers").select("*").eq("business_id", bid).neq("id", a.id);
      for (const w of words) query = query.or(`full_name.ilike.%${w}%,last_name.ilike.%${w}%`);
      const { data } = await query.order("full_name").limit(8);
      if (!cancelled) setResults((data as Customer[]) ?? []);
    }, 250);
    return () => { cancelled = true; clearTimeout(t); };
  }, [q, b, bid, a.id]);

  function choose(c: Customer) { setB(c); setKeepId(defaultKeep(a, c)); setQ(""); setResults([]); setError(null); }

  const proName = (id: string | null) => (id ? pros?.find((p) => p.id === id)?.name ?? "—" : "Sin responsable");
  const keep = b ? (keepId === a.id ? a : b) : null;
  const remove = b ? (keepId === a.id ? b : a) : null;
  const differentResponsible = !!b && !!a.professional_id && !!b.professional_id && a.professional_id !== b.professional_id;
  const bothPhones = !!keep && !!remove && !!keep.phone && !!remove.phone && keep.phone.replace(/\D/g, "") !== remove.phone.replace(/\D/g, "");

  async function merge() {
    if (!keep || !remove) return;
    setConfirming(false); setBusy(true); setError(null);
    const { data, error } = await (supabase as any).rpc("merge_customers", { p_keep: keep.id, p_remove: remove.id });
    setBusy(false);
    if (error) { setError(error.message); return; }
    qc.invalidateQueries();
    setDone({ keptId: keep.id, bookings: Number((data as any)?.moved?.bookings ?? 0) });
  }

  const card = (c: Customer) => (
    <label key={c.id} className={`block rounded-xl border p-3 cursor-pointer text-sm ${keepId === c.id ? "border-brand-500 bg-brand-50/50 dark:bg-brand-500/10" : "border-slate-200 dark:border-slate-700"}`}>
      <div className="flex items-start gap-2">
        <input type="radio" name="keep" className="mt-1" checked={keepId === c.id} onChange={() => setKeepId(c.id)} />
        <div className="min-w-0">
          <div className="font-semibold break-words">{fullName(c)}</div>
          <div className="text-slate-500 dark:text-slate-400">Teléfono: {c.phone ?? "—"}</div>
          <div className="text-slate-500 dark:text-slate-400 break-words">Email: {c.email ?? "—"}</div>
          <div className="text-slate-500 dark:text-slate-400">Citas: {c.bookings_count} · Responsable: {proName(c.professional_id)}</div>
          <div className="text-slate-400 dark:text-slate-500 text-xs">Alta: {new Date(c.created_at).toLocaleDateString("es-ES")}</div>
          <div className="text-xs font-semibold mt-1 text-brand-600 dark:text-brand-300">{keepId === c.id ? "Se conserva esta ficha" : "Se elimina (sus datos pasan a la otra)"}</div>
        </div>
      </div>
    </label>
  );

  if (done) {
    return (
      <Modal open onClose={() => { onClose(); onMerged?.(done.keptId); }} title="Pacientes fusionados" width="max-w-md">
        <p className="text-sm text-slate-600 dark:text-slate-300">
          Listo: ahora hay una sola ficha{done.bookings ? `, con ${done.bookings} cita${done.bookings === 1 ? "" : "s"} pasadas desde la otra` : ""}.
        </p>
        <div className="flex justify-end mt-4"><button className="btn-primary" onClick={() => { onClose(); onMerged?.(done.keptId); }}>Cerrar</button></div>
      </Modal>
    );
  }

  return (
    <Modal open onClose={onClose} title="Fusionar pacientes" width="max-w-2xl">
      <p className="text-sm text-slate-600 dark:text-slate-300 mb-4">
        Para cuando la misma persona está dos veces. Las citas, sesiones, informes, motivos de consulta y consentimientos pasan a la ficha que conserves.
      </p>

      {!b ? (
        <>
          <div className="mb-4">{card(a)}</div>
          <label className="label">¿Con qué ficha se fusiona?</label>
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Busca por nombre o apellidos…" autoComplete="off" />
          {q.trim().length >= 2 && results.length === 0 && <p className="text-xs text-slate-400 dark:text-slate-500 mt-2">Sin resultados.</p>}
          {results.length > 0 && (
            <ul className="mt-2 divide-y divide-slate-100 dark:divide-slate-800 rounded-lg border border-slate-200 dark:border-slate-700">
              {results.map((c) => (
                <li key={c.id}>
                  <button type="button" onClick={() => choose(c)} className="w-full text-left px-3 py-2 text-sm hover:bg-slate-50 dark:hover:bg-slate-800">
                    <span className="font-medium">{fullName(c)}</span>
                    <span className="text-slate-500 dark:text-slate-400"> · {c.phone ?? "sin teléfono"} · {c.bookings_count} cita{c.bookings_count === 1 ? "" : "s"}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <>
          <div className="grid sm:grid-cols-2 gap-3">{card(a)}{card(b)}</div>
          {!initialB && <button type="button" className="btn-ghost text-xs mt-2" onClick={() => setB(null)}>Elegir otra ficha</button>}

          {differentResponsible ? (
            <div className="mt-4 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              Tienen distinta profesional responsable ({proName(a.professional_id)} y {proName(b.professional_id)}). No se pueden fusionar hasta que la responsable de uno lo traspase.
              Si no son la misma persona, no hace falta hacer nada.
            </div>
          ) : (
            <ul className="mt-4 text-sm text-slate-600 dark:text-slate-300 list-disc pl-5 space-y-1">
              <li>Se conserva <strong>{keep ? fullName(keep) : ""}</strong>; la otra ficha se elimina.</li>
              <li>Se completan los datos que falten (teléfono, email, apellidos, etc.).</li>
              {bothPhones && <li>Los dos tienen teléfono distinto: se conserva el de la ficha elegida y el otro queda anotado en las notas.</li>}
              <li>Queda un registro de la fusión por si hace falta recuperar algo.</li>
            </ul>
          )}
        </>
      )}

      {error && <div className="mt-4 text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</div>}
      <div className="flex justify-end gap-2 mt-5">
        <button className="btn-ghost" onClick={onClose}>Cancelar</button>
        <button className="btn-primary" disabled={!b || differentResponsible || busy} onClick={() => setConfirming(true)}>
          {busy ? "Fusionando…" : "Fusionar"}
        </button>
      </div>

      <ConfirmDialog
        open={confirming}
        title="¿Fusionar estas fichas?"
        message={keep && remove ? `«${fullName(remove)}» se fusionará en «${fullName(keep)}» y su ficha se eliminará. Desde el panel no se puede deshacer.` : ""}
        confirmLabel="Fusionar"
        onConfirm={merge}
        onCancel={() => setConfirming(false)}
      />
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Lista de posibles duplicados                                        */
/* ------------------------------------------------------------------ */

export function DuplicatesModal({ dup, onClose }: { dup: ReturnType<typeof useDuplicatePairs>; onClose: () => void }) {
  const { data: pros } = useProfessionals();
  const [reviewing, setReviewing] = useState<DuplicatePair | null>(null);
  const proName = (id: string | null) => (id ? pros?.find((p) => p.id === id)?.name ?? "—" : "sin responsable");
  const line = (c: Customer) => `${c.phone ?? "sin teléfono"} · ${c.bookings_count} cita${c.bookings_count === 1 ? "" : "s"} · ${proName(c.professional_id)}`;

  return (
    <Modal open onClose={onClose} title="Posibles duplicados" width="max-w-3xl">
      <p className="text-sm text-slate-600 dark:text-slate-300 mb-4">
        Son solo sugerencias por el nombre: revisa cada pareja. Si no son la misma persona (hay nombres muy comunes), pulsa «No es el mismo».
      </p>
      {dup.isLoading ? <div className="grid place-items-center py-10"><Spinner /></div>
        : dup.pairs.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400 py-6 text-center">No hay duplicados por revisar.</p>
        : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[60vh] overflow-y-auto border border-slate-200 dark:border-slate-700 rounded-xl">
            {dup.pairs.map((p) => (
              <li key={p.key} className="p-3 flex flex-wrap items-center gap-3">
                <div className="flex-1 min-w-[16rem] text-sm">
                  <span className={`badge mr-2 ${p.kind === "igual" ? "bg-amber-100 text-amber-700" : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"}`}>
                    {p.kind === "igual" ? "Mismo nombre" : "Nombre parecido"}
                  </span>
                  <div className="mt-1"><strong>{fullName(p.a)}</strong> <span className="text-slate-500 dark:text-slate-400">· {line(p.a)}</span></div>
                  <div><strong>{fullName(p.b)}</strong> <span className="text-slate-500 dark:text-slate-400">· {line(p.b)}</span></div>
                  {!!p.a.professional_id && !!p.b.professional_id && p.a.professional_id !== p.b.professional_id && (
                    <div className="text-xs text-red-600 mt-1">Distinta responsable: probablemente no son la misma persona.</div>
                  )}
                </div>
                <div className="flex gap-2 shrink-0">
                  <button className="btn-ghost text-xs" onClick={() => dup.dismiss(p.key)}>No es el mismo</button>
                  <button className="btn-primary text-xs" onClick={() => setReviewing(p)}><GitMerge size={14} strokeWidth={1.75} aria-hidden="true" /> Revisar</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      <div className="flex justify-end mt-4"><button className="btn-ghost" onClick={onClose}>Cerrar</button></div>
      {reviewing && <MergeCustomersModal a={reviewing.a} b={reviewing.b} onClose={() => setReviewing(null)} />}
    </Modal>
  );
}
