import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "../lib/supabase";

/** Motivo de consulta de una cita (dato de salud). La RLS solo devuelve la fila a quien tiene acceso
 * clínico al paciente; para el resto no aparece nada. Al mostrarse queda registrado el acceso. */
export function ConsultationReason({ bookingId, customerId }: { bookingId: string; customerId: string | null }) {
  const { data } = useQuery({
    queryKey: ["consultation-reason", bookingId],
    enabled: !!customerId,
    queryFn: async () => {
      const { data, error } = await supabase.from("booking_consultation_reasons")
        .select("reason").eq("booking_id", bookingId).maybeSingle();
      if (error) throw error;
      return data?.reason ?? null;
    },
  });
  const logged = useRef(false);
  useEffect(() => {
    if (data && customerId && !logged.current) {
      logged.current = true;
      void (supabase as any).rpc("log_clinical_access", { p_customer: customerId, p_action: "ver_motivo_consulta" });
    }
  }, [data, customerId]);

  if (!data) return null;
  return (
    <div className="flex justify-between gap-4">
      <span className="text-slate-500 dark:text-slate-400 shrink-0">Motivo de consulta</span>
      <span className="font-medium text-right whitespace-pre-wrap break-words">{data}</span>
    </div>
  );
}
