import type { ReactNode } from "react";
import { X } from "lucide-react";

export function Spinner({ className = "" }: { className?: string }) {
  return (
    <div className={`inline-block h-6 w-6 animate-spin rounded-full border-[3px] border-slate-200 border-t-brand-500 dark:border-slate-700 ${className}`} />
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 mb-6 flex-wrap">
      <div>
        <h1 className="text-[1.75rem] leading-tight text-slate-900 dark:text-slate-50">{title}</h1>
        {subtitle && <p className="text-sm text-slate-500 mt-1 dark:text-slate-400">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2 flex-wrap">{actions}</div>}
    </div>
  );
}

/** `featured`: tarjeta destacada en teal de marca (la cifra principal de una pantalla). */
export function StatCard({ label, value, hint, accent, featured }: { label: string; value: ReactNode; hint?: string; accent?: string; featured?: boolean }) {
  return (
    <div className={featured ? "card p-5 !bg-brand-500 !border-brand-500 dark:!bg-brand-600 dark:!border-brand-600" : "card p-5"}>
      <div className={`text-[13px] font-semibold ${featured ? "text-white/80" : "text-slate-500 dark:text-slate-400"}`}>{label}</div>
      <div className={`tg-display tg-num mt-2 leading-none ${featured ? "text-[2.5rem] text-white" : "text-[2rem] dark:text-slate-50"}`} style={accent && !featured ? { color: accent } : undefined}>{value}</div>
      {hint && <div className={`text-xs mt-1 ${featured ? "text-white/70" : "text-slate-400 dark:text-slate-500"}`}>{hint}</div>}
    </div>
  );
}

export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="card p-10 text-center">
      <p className="tg-display text-xl text-slate-700 dark:text-slate-200">{title}</p>
      {hint && <p className="text-sm text-slate-500 mt-1 dark:text-slate-400">{hint}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Modal({ open, onClose, title, children, width = "max-w-lg" }: {
  open: boolean; onClose: () => void; title: string; children: ReactNode; width?: string;
}) {
  if (!open) return null;
  return (
    <div className="tg-fade fixed inset-0 z-50 grid place-items-center p-4 bg-ink/55 backdrop-blur-[3px]" onClick={onClose}>
      <div className={`tg-pop card w-full ${width} max-h-[85vh] overflow-y-auto p-6 !rounded-[24px] shadow-[0_28px_60px_-14px_rgba(6,17,16,.4)]`} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4 sticky -top-6 -mt-6 pt-6 bg-white dark:bg-slate-900">
          <h2 className="text-xl dark:text-slate-50">{title}</h2>
          <button className="h-8 w-8 grid place-items-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 transition-colors" onClick={onClose} aria-label="Cerrar"><X size={18} strokeWidth={1.75} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Diálogo de confirmación en modal, para reemplazar window.confirm() —
 * no funciona en todos los navegadores (confirmado en vivo con el
 * navegador de pruebas de Claude: "confirm() is not supported"). */
export function ConfirmDialog({ open, title, message, confirmLabel = "Eliminar", onConfirm, onCancel }: {
  open: boolean; title: string; message: string; confirmLabel?: string; onConfirm: () => void; onCancel: () => void;
}) {
  if (!open) return null;
  return (
    <Modal open onClose={onCancel} title={title} width="max-w-sm">
      <p className="text-sm text-slate-600 dark:text-slate-300 mb-5">{message}</p>
      <div className="flex justify-end gap-2">
        <button className="btn-ghost" onClick={onCancel}>Cancelar</button>
        <button className="btn-danger" onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </Modal>
  );
}

export type PaymentMethod = "bizum" | "efectivo" | "tarjeta";
export const PAYMENT_METHOD_LABEL: Record<PaymentMethod, string> = { bizum: "Bizum", efectivo: "Efectivo", tarjeta: "Tarjeta" };

/** Pregunta cómo se ha cobrado una o varias sesiones; el método es obligatorio. */
export function PaymentMethodDialog({ open, count, onPick, onCancel }: {
  open: boolean; count: number; onPick: (m: PaymentMethod) => void; onCancel: () => void;
}) {
  if (!open) return null;
  return (
    <Modal open onClose={onCancel} title="¿Cómo se ha pagado?" width="max-w-sm">
      <p className="text-sm text-slate-600 dark:text-slate-300 mb-5">
        {count === 1 ? "Elige el método de pago de la sesión." : `Elige el método de pago de las ${count} sesiones.`}
      </p>
      <div className="grid grid-cols-3 gap-2">
        <button className="btn-primary" onClick={() => onPick("tarjeta")}>Tarjeta</button>
        <button className="btn-primary" onClick={() => onPick("bizum")}>Bizum</button>
        <button className="btn-primary" onClick={() => onPick("efectivo")}>Efectivo</button>
      </div>
      <div className="flex justify-end mt-4">
        <button className="btn-ghost" onClick={onCancel}>Cancelar</button>
      </div>
    </Modal>
  );
}

const STATUS_STYLES: Record<string, string> = {
  pendiente: "bg-amber-100 text-amber-700",
  confirmada: "bg-brand-100 text-brand-700",
  sentada: "bg-sky-100 text-sky-700",
  listo: "bg-purple-100 text-purple-700",
  cancelada: "bg-slate-100 text-slate-500",
  completada: "bg-green-100 text-green-700",
  no_show: "bg-red-100 text-red-700",
};
const STATUS_TEXT: Record<string, string> = {
  pendiente: "Pendiente", confirmada: "Confirmada", sentada: "En mesa", listo: "Listo", cancelada: "Cancelada", completada: "Completada", no_show: "Ausente",
};
const ORDER_STATUS_TEXT: Record<string, string> = {
  pendiente: "Por confirmar", confirmada: "Confirmado", listo: "Listo", cancelada: "Cancelado", completada: "Recogido", no_show: "No recogido",
};
/** `order`: vocabulario del modo encargo (recogido / no recogido…). */
export function StatusBadge({ status, order }: { status: string; order?: boolean }) {
  const text = order ? ORDER_STATUS_TEXT[status] : STATUS_TEXT[status];
  return (
    <span className={`badge gap-1.5 ${STATUS_STYLES[status] ?? "bg-slate-100"}`}>
      <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70" aria-hidden="true" />
      {text ?? STATUS_TEXT[status] ?? status}
    </span>
  );
}
