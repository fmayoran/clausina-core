-- Registro de los resúmenes de reservas que ya salieron (el de las 9 y el recordatorio de cada
-- turno). La tarea corre cada 5 minutos: sin este registro, el resumen de las 9 saldría doce veces
-- entre las 9 y las 10. La clave es 'dia:<fecha>' o 'turno:<turno_id>:<fecha>', y se inserta
-- ANTES de enviar: si dos corridas se pisan, sólo una gana la fila y sólo esa manda.
CREATE TABLE IF NOT EXISTS contenido.reserva_aviso_envio (
  negocio_id uuid        NOT NULL REFERENCES contenido.negocios(id) ON DELETE CASCADE,
  clave      text        NOT NULL,
  creado_en  timestamptz NOT NULL DEFAULT now(),
  resultado  jsonb,
  PRIMARY KEY (negocio_id, clave)
);
