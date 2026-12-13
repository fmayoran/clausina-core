-- Estado de ENTREGA de los WhatsApp salientes. Meta acepta el envío (devuelve un wamid) y recién
-- después, por el webhook, informa si se entregó, se leyó o falló. Hasta hoy el panel sólo
-- procesaba los mensajes entrantes, así que todo saliente quedaba "enviado" para siempre.
-- Pasó el 13/12: la cuenta de Cortafuego tenía el medio de pago caído (141006), Meta aceptaba
-- cada aviso de reserva y no entregaba ninguno, y el panel decía que habían salido.
ALTER TABLE contenido.whatsapp_mensaje
  ADD COLUMN IF NOT EXISTS error     text,
  ADD COLUMN IF NOT EXISTS estado_en timestamptz;

-- El webhook busca el saliente por su wamid en cada cambio de estado.
CREATE INDEX IF NOT EXISTS idx_wa_msg_saliente_id
  ON contenido.whatsapp_mensaje (mensaje_id) WHERE direccion = 'saliente' AND mensaje_id IS NOT NULL;
