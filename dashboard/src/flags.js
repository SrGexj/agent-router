// Ajustes del servidor que cambian lo que se pinta. Hoy uno: los importes en dólares (ROUTER_SHOW_USD=1).
// Apagado por defecto: con suscripción no se paga por token y el $ equivalente en API confunde. Estado de módulo
// (las funciones de captions/compact son puras y no tienen contexto de React); App lo rellena desde /api/config.
import { useEffect, useState } from "react";

let usdVisible = false;

export const showUsd = () => usdVisible;
export const setShowUsd = (v) => { usdVisible = v === true; };

// Pide /api/config una vez; un fallo de red o un servidor antiguo dejan los dólares ocultos.
export function useServerConfig() {
  const [, bump] = useState(0);
  useEffect(() => {
    let closed = false;
    fetch("/api/config")
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (closed || !json) return;
        setShowUsd(json.showUsd);
        bump((n) => n + 1);
      })
      .catch(() => {});
    return () => { closed = true; };
  }, []);
}
