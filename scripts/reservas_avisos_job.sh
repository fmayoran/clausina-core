#!/usr/bin/env bash
# Resúmenes de reservas programados. Corre cada 5 minutos desde el cron del host.
#   · Resumen diario: a partir de las 9:00 (hora de Argentina), una vez por día, aunque no haya
#     reservas —"sin reservas hoy" también le dice al local que el sistema anda—. Si a las 12 no
#     salió (el host estuvo caído), ese día se saltea: un resumen de la mañana a la tarde confunde.
#   · Recordatorio de turno: en la hora previa al inicio de cada turno de hoy, sólo si tiene
#     reservas y no está bloqueado.
# Cada negocio lo activa en Reservas → Configuración (resumen_diario / recordatorio_turno).
# Un envío que falla avisa por Telegram a la agencia; no se reintenta solo, para no duplicar el
# canal que sí salió.
set -uo pipefail
export HOME=/root
export PATH="/usr/local/bin:/usr/bin:/bin"

MOTOR="/root/clausina/core"
LOG="/root/backups/verificacion/reservas_avisos.log"
mkdir -p "$(dirname "$LOG")"
PG=$(docker ps -q -f name=crm_pgvector.1.)
[ -z "$PG" ] && exit 1
psql(){ docker exec -i "$PG" psql -U postgres -d claude -t -A -q -c "$1"; }

TZ_AR="America/Argentina/Buenos_Aires"
PENDIENTES=$(psql "
  WITH ahora AS (SELECT (now() AT TIME ZONE '$TZ_AR') AS t),
  neg AS (SELECT n.id, n.slug, nc.config AS cfg FROM contenido.negocios n
            JOIN contenido.negocio_capacidad nc ON nc.negocio_id=n.id AND nc.capacidad='reservas' AND nc.habilitada
           WHERE n.activo)
  SELECT neg.slug||'|'||neg.id||'|dia:'||(ahora.t::date)||'||'
    FROM neg, ahora
   WHERE neg.cfg->>'resumen_diario'='true'
     AND ahora.t::time >= '09:00' AND ahora.t::time < '12:00'
     AND NOT EXISTS (SELECT 1 FROM contenido.reserva_aviso_envio e
                      WHERE e.negocio_id=neg.id AND e.clave='dia:'||(ahora.t::date))
  UNION ALL
  SELECT neg.slug||'|'||neg.id||'|turno:'||t.id||':'||(ahora.t::date)||'|'||t.id||'|'
    FROM neg, ahora, contenido.turno t
   WHERE neg.cfg->>'recordatorio_turno'='true'
     AND t.negocio_id=neg.id AND t.activo
     AND extract(isodow FROM ahora.t::date)::int = ANY(t.dias)
     AND ahora.t >= (ahora.t::date + t.hora_desde) - interval '1 hour'
     AND ahora.t <  (ahora.t::date + t.hora_desde)
     AND NOT EXISTS (SELECT 1 FROM contenido.bloqueo b WHERE b.negocio_id=neg.id
                      AND b.fecha=ahora.t::date AND (b.turno_id IS NULL OR b.turno_id=t.id))
     AND NOT EXISTS (SELECT 1 FROM contenido.reserva_aviso_envio e
                      WHERE e.negocio_id=neg.id AND e.clave='turno:'||t.id||':'||(ahora.t::date));")

[ -z "$PENDIENTES" ] && exit 0

while IFS='|' read -r SLUG NEG CLAVE TURNO _; do
  [ -z "$SLUG" ] && continue
  # Se reserva la clave antes de mandar: si otra corrida ya la tomó, ésta no manda nada.
  GANO=$(psql "INSERT INTO contenido.reserva_aviso_envio (negocio_id, clave) VALUES ('$NEG','$CLAVE')
               ON CONFLICT DO NOTHING RETURNING 1;")
  [ "$GANO" = "1" ] || continue
  if [ -n "$TURNO" ]; then
    OUT=$(node "$MOTOR/scripts/reservas_resumen.js" "$SLUG" --turno "$TURNO" --solo-si-hay 2>&1 | tail -1)
  else
    OUT=$(node "$MOTOR/scripts/reservas_resumen.js" "$SLUG" 2>&1 | tail -1)
  fi
  echo "$(date -Is) $SLUG $CLAVE $OUT" >> "$LOG"
  ESC=$(printf '%s' "$OUT" | sed "s/'/''/g")
  psql "UPDATE contenido.reserva_aviso_envio SET resultado=
          CASE WHEN left('$ESC',1)='{' THEN '$ESC'::jsonb ELSE jsonb_build_object('error','$ESC') END
        WHERE negocio_id='$NEG' AND clave='$CLAVE';" >/dev/null 2>&1

  case "$OUT" in
    *'"ok":true'*) ;;
    *)
      set -a; . "$MOTOR/plataforma.env" 2>/dev/null; set +a
      BOT="${TELEGRAM_BOT_TOKEN:-}"; CHAT="${TELEGRAM_CHAT_ID:-}"
      [ -z "$BOT" ] && { . /root/clausina/marcas/cortafuego/cortafuego.env 2>/dev/null; BOT="${TELEGRAM_BOT_TOKEN:-}"; CHAT="${TELEGRAM_CHAT_ID:-$CHAT}"; }
      if [ -n "$BOT" ] && [ -n "$CHAT" ]; then
        curl -s -o /dev/null "https://api.telegram.org/bot$BOT/sendMessage" \
          --data-urlencode "chat_id=$CHAT" \
          --data-urlencode "text=Resumen de reservas con problemas · $SLUG · $CLAVE
$(printf '%s' "$OUT" | cut -c1-600)"
      fi
      ;;
  esac
done <<< "$PENDIENTES"
