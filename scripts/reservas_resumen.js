#!/usr/bin/env node
// Resumen de reservas de un negocio: el de las 9 (día completo + próximos 7 días) o el
// recordatorio de un turno. Genera la planilla en PDF (planilla_render.js, en el host) y la manda
// desde el panel, que es quien tiene las credenciales: por mail (adjunta) y por WhatsApp (plantilla
// reservas_planilla, con el PDF subido a Meta por id —sin link público: lleva datos de clientes—).
//
// Uso: reservas_resumen.js <slug> [--fecha YYYY-MM-DD] [--turno <id>] [--canales mail,whatsapp]
//                          [--a correo@x] [--wa 11xxxxxxxx] [--solo-si-hay]
//   --a / --wa    manda a esa casilla / número en vez de los configurados (para probar)
//   --solo-si-hay no manda nada si no hay reservas (el recordatorio de un turno vacío no suma)
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const slug = args[0];
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const fecha = opt('--fecha'), turno = opt('--turno'), a = opt('--a'), waA = opt('--wa');
const canales = (opt('--canales') || 'mail,whatsapp').split(',');
const soloSiHay = args.includes('--solo-si-hay');
const fin = (o) => { console.log(JSON.stringify(o)); process.exit(o.ok ? 0 : 1); };
if (!slug) fin({ ok: false, error: 'uso: reservas_resumen.js <slug> [--fecha] [--turno] [--canales] [--a] [--wa] [--solo-si-hay]' });

const cid = execFileSync('docker', ['ps', '-q', '-f', 'name=clausina_panel'], { encoding: 'utf8' }).trim().split('\n')[0];
if (!cid) fin({ ok: false, error: 'el panel no está corriendo' });

const nombre = `planilla-${slug}-${fecha || 'hoy'}${turno ? '-turno' : ''}-${Date.now()}.pdf`;
const local = path.join('/tmp', nombre);

// Dentro del panel: datos, armado y envío. process.exit explícito por el pool de db.js.
const ENVIO = `
  const db=require('/app/db'), mail=require('/app/mail'), wa=require('/app/whatsapp'), tel=require('/app/telefono'), fs=require('fs');
  const [slug, fecha, turno, a, waA, archivo, soloSiHay, canales] = process.argv.slice(1);
  const DOW=['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
  const MES=['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  (async () => {
    const { Pool } = require('/app/node_modules/pg'); const pg = new Pool();
    const { rows: [n] } = await pg.query("SELECT n.id, nc.config->>'email_aviso' AS email, nc.config->>'whatsapp_aviso' AS wa FROM contenido.negocios n LEFT JOIN contenido.negocio_capacidad nc ON nc.negocio_id=n.id AND nc.capacidad='reservas' WHERE n.slug=$1", [slug]);
    if (!n) throw new Error('no existe el negocio');
    const p = await db.planillaReservas(n.id, { fecha: fecha || undefined, turnoId: turno || undefined });
    if (soloSiHay === '1' && !p.total_reservas) return { ok: true, enviado: false, motivo: 'sin reservas' };
    const d = new Date(p.fecha + 'T12:00:00');
    const fechaTxt = DOW[d.getDay()] + ' ' + d.getDate() + ' de ' + MES[d.getMonth()];
    const t = p.solo_turno && p.turnos[0];
    const adjunto = 'Reservas ' + p.negocio + ' ' + String(d.getDate()).padStart(2,'0') + '-' + String(d.getMonth()+1).padStart(2,'0') + (t ? ' ' + t.nombre : '') + '.pdf';
    const out = { ok: true };

    if (canales.includes('mail')) {
      const para = a || n.email;
      if (!para) out.mail = { enviado: false, motivo: 'sin mail de aviso' };
      else {
        const m = mail.resumenReservas(p);
        const r = await mail.enviar(para, m.subject, m.text, m.html, [{ filename: adjunto, path: archivo }]);
        out.mail = { enviado: r.ok, para, motivo: r.motivo };
        if (!r.ok) out.ok = false;
      }
    }

    if (canales.includes('whatsapp')) {
      const nums = waA ? [waA] : (String(n.wa || '').split(',').map(s => s.trim()).filter(Boolean).length
        ? String(n.wa).split(',').map(s => s.trim()).filter(Boolean)
        : (await db.destinatariosAviso(n.id)).map(u => u.whatsapp));
      const c = await db.getWhatsappNegocio(n.id, true);
      if (!nums.length) out.whatsapp = { enviado: false, motivo: 'sin número de aviso' };
      else if (!c || !c.wa_phone_id || !c.token) out.whatsapp = { enviado: false, motivo: 'el negocio no tiene WhatsApp' };
      else {
        const emisor = { phone_id: c.wa_phone_id, token: c.token };
        const up = await wa.subirMedia(fs.readFileSync(archivo), 'application/pdf', adjunto, emisor);
        if (!up.ok) { out.whatsapp = { enviado: false, motivo: 'subir PDF: ' + up.motivo }; out.ok = false; }
        else {
          const cuando = t ? 'Próximo turno, ' + t.nombre + ' ' + t.desde + ' h' : (p.es_hoy ? 'Hoy, ' : 'Reservas del ') + fechaTxt;
          const cuenta = p.total_reservas + (p.total_reservas === 1 ? ' reserva, ' : ' reservas, ') + p.total_cantidad + ' ' + (p.total_cantidad === 1 ? p.unidad_sing : p.unidad);
          out.whatsapp = [];
          for (const num of nums) {
            const r = await wa.enviarPlantilla(num, 'reservas_planilla', [p.negocio, cuando, cuenta], 'es_AR',
              { ...emisor, documento: { id: up.id, filename: adjunto } });
            await db.logWhatsapp({ direccion: 'saliente', wa_id: tel.normalizar(num), negocio_id: n.id,
              mensaje_id: r.id || null, tipo: 'template', texto: 'planilla de reservas · ' + cuando + ' · ' + cuenta,
              estado: r.ok ? 'enviado' : 'error', error: r.ok ? null : r.motivo });
            out.whatsapp.push({ para: num, enviado: r.ok, motivo: r.motivo });
            if (!r.ok) out.ok = false;
          }
        }
      }
    }
    return out;
  })().then(o => { try { fs.unlinkSync(archivo); } catch (_) {} ; console.log(JSON.stringify(o)); process.exit(o.ok ? 0 : 1); })
     .catch(e => { try { fs.unlinkSync(archivo); } catch (_) {} ; console.log(JSON.stringify({ ok: false, error: e.message })); process.exit(1); });
`;

try {
  const r = JSON.parse(execFileSync('node', [path.join(__dirname, 'planilla_render.js'), slug, local, fecha || '', turno || ''],
    { encoding: 'utf8', timeout: 120000 }).trim().split('\n').pop());
  if (!r.ok) fin({ ok: false, error: 'render: ' + r.error });
  execFileSync('docker', ['cp', local, `${cid}:/tmp/${nombre}`]);
  let salida;
  try {
    salida = execFileSync('docker', ['exec', cid, 'node', '-e', ENVIO, slug, fecha || '', turno || '', a || '', waA || '',
      `/tmp/${nombre}`, soloSiHay ? '1' : '', canales.join(',')], { encoding: 'utf8', timeout: 120000 });
  } catch (e) { salida = String(e.stdout || ''); }
  fin(JSON.parse(salida.trim().split('\n').pop() || '{"ok":false,"error":"sin salida"}'));
} catch (e) {
  fin({ ok: false, error: String((e.stdout || '') + (e.message || e)).slice(0, 300) });
} finally {
  try { fs.unlinkSync(local); } catch (_) {}
}
