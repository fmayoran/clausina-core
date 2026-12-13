#!/usr/bin/env node
// Resumen de reservas de un negocio: el de las 9 (día completo + próximos 7 días) o el
// recordatorio de un turno. Genera la planilla en PDF (planilla_render.js, en el host) y la manda
// por mail adjunta desde el panel, que es quien tiene las credenciales de correo.
//
// Uso: reservas_resumen.js <slug> [--fecha YYYY-MM-DD] [--turno <id>] [--a correo@x] [--solo-si-hay]
//   --a           manda a esa casilla en vez de la configurada (para probar el formato)
//   --solo-si-hay no manda nada si no hay reservas (el recordatorio de un turno vacío no suma)
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const slug = args[0];
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const fecha = opt('--fecha'), turno = opt('--turno'), a = opt('--a');
const soloSiHay = args.includes('--solo-si-hay');
const fin = (o) => { console.log(JSON.stringify(o)); process.exit(o.ok ? 0 : 1); };
if (!slug) fin({ ok: false, error: 'uso: reservas_resumen.js <slug> [--fecha] [--turno] [--a] [--solo-si-hay]' });

const cid = execFileSync('docker', ['ps', '-q', '-f', 'name=clausina_panel'], { encoding: 'utf8' }).trim().split('\n')[0];
if (!cid) fin({ ok: false, error: 'el panel no está corriendo' });

const nombre = `planilla-${slug}-${fecha || 'hoy'}${turno ? '-turno' : ''}-${Date.now()}.pdf`;
const local = path.join('/tmp', nombre);
try {
  const r = JSON.parse(execFileSync('node', [path.join(__dirname, 'planilla_render.js'), slug, local, fecha || '', turno || ''],
    { encoding: 'utf8', timeout: 120000 }).trim().split('\n').pop());
  if (!r.ok) fin({ ok: false, error: 'render: ' + r.error });
  execFileSync('docker', ['cp', local, `${cid}:/tmp/${nombre}`]);

  // Dentro del panel: datos, armado del mail y envío. process.exit explícito por el pool de db.js.
  const salida = execFileSync('docker', ['exec', cid, 'node', '-e', `
    const db=require('/app/db'), mail=require('/app/mail'), fs=require('fs');
    const [slug, fecha, turno, a, archivo, soloSiHay] = process.argv.slice(1);
    (async () => {
      const { Pool } = require('/app/node_modules/pg'); const pg = new Pool();
      const { rows: [n] } = await pg.query("SELECT n.id, nc.config->>'email_aviso' AS email FROM contenido.negocios n LEFT JOIN contenido.negocio_capacidad nc ON nc.negocio_id=n.id AND nc.capacidad='reservas' WHERE n.slug=$1", [slug]);
      if (!n) throw new Error('no existe el negocio');
      const p = await db.planillaReservas(n.id, { fecha: fecha || undefined, turnoId: turno || undefined });
      if (soloSiHay === '1' && !p.total_reservas) return { ok: true, enviado: false, motivo: 'sin reservas' };
      const para = a || n.email;
      if (!para) return { ok: true, enviado: false, motivo: 'el negocio no tiene mail de aviso' };
      const m = mail.resumenReservas(p);
      const d = new Date(p.fecha + 'T12:00:00');
      const adjunto = 'Reservas ' + p.negocio + ' ' + String(d.getDate()).padStart(2,'0') + '-' + String(d.getMonth()+1).padStart(2,'0') + (p.solo_turno ? ' ' + p.turnos[0].nombre : '') + '.pdf';
      const r = await mail.enviar(para, m.subject, m.text, m.html, [{ filename: adjunto, path: archivo }]);
      return { ok: r.ok, enviado: r.ok, para, asunto: m.subject, motivo: r.motivo };
    })().then(o => { try { fs.unlinkSync(archivo); } catch (_) {} ; console.log(JSON.stringify(o)); process.exit(o.ok ? 0 : 1); })
       .catch(e => { try { fs.unlinkSync(archivo); } catch (_) {} ; console.log(JSON.stringify({ ok: false, error: e.message })); process.exit(1); });
  `, slug, fecha || '', turno || '', a || '', `/tmp/${nombre}`, soloSiHay ? '1' : ''], { encoding: 'utf8', timeout: 120000 });
  fin(JSON.parse(salida.trim().split('\n').pop()));
} catch (e) {
  fin({ ok: false, error: String((e.stdout || '') + (e.message || e)).slice(0, 300) });
} finally {
  try { fs.unlinkSync(local); } catch (_) {}
}
