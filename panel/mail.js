'use strict';
/**
 * Envío de mail del panel. Hoy sale por la casilla configurada en MAIL_USER (Gmail con
 * contraseña de aplicación); cuando esté la de Workspace, se cambian las variables y sale desde
 * clausina.ar firmado con DKIM, sin tocar este archivo.
 *
 * Best-effort a propósito: que falle un mail NO puede hacer fracasar el alta de un usuario.
 * El usuario ya quedó creado y con acceso; la invitación se puede reenviar.
 */
const nodemailer = require('nodemailer');

const USER = process.env.MAIL_USER || '';
const PASS = process.env.MAIL_PASS || '';
const FROM = process.env.MAIL_FROM || 'ClaUsina';
// Remitente visible. Se autentica con MAIL_USER, pero el mail sale desde esta dirección: así las
// invitaciones vienen de una casilla de la agencia y no de la personal de quien administra.
// Requiere que el alias esté dado de alta como "Enviar como" en Gmail. Si no está, dejar vacío.
const REMITENTE = process.env.MAIL_REMITENTE || USER;
const PANEL_URL = process.env.PANEL_URL || 'https://panel.clausina.ar';

const activo = () => !!(USER && PASS);

let _tx = null;
function transporte() {
  if (!_tx) _tx = nodemailer.createTransport({ service: 'gmail', auth: { user: USER, pass: PASS } });
  return _tx;
}

async function enviar(to, subject, text, html, adjuntos) {
  if (!activo()) return { ok: false, motivo: 'sin_credenciales' };
  try {
    // Mandamos texto Y html: el cliente de correo elige. El texto no es un descarte — es lo que
    // ven los lectores de pantalla y lo que queda si el html no carga.
    // adjuntos: [{ filename, path }] — formato de nodemailer (la planilla en PDF, por ejemplo).
    await transporte().sendMail({ from: `${FROM} <${REMITENTE}>`, to, subject, text, html,
                                  attachments: adjuntos || undefined });
    return { ok: true };
  } catch (e) {
    console.error('mail', e.message);
    return { ok: false, motivo: e.message };
  }
}

/**
 * Invitación. Lleva un enlace de un solo uso para definir contraseña: con Google alcanzaría
 * (el mail ya prueba la identidad), pero sin el enlace quien NO quiera usar Google queda sin
 * forma de entrar la primera vez — la contraseña sólo se podía definir desde adentro.
 */
const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function invitacion({ nombre, negocios, urlClave }) {
  const lista = (negocios || []).length ? negocios.join(', ') : '';

  const text =
`Hola ${nombre}:

Ya tenés acceso al panel de ClaUsina.
${lista ? `\nVas a poder trabajar sobre: ${lista}.\n` : ''}
Para entrar, abrí ${PANEL_URL}

Podés ingresar de dos maneras:
  · Con tu cuenta de Google, usando esta misma dirección.
  · Con una contraseña que definas vos${urlClave ? `: ${urlClave}` : ''}

La primera vez te vamos a pedir un par de datos de contacto.

Si no esperabas este correo, ignoralo.

— ClaUsina`;

  // HTML de correo: tablas y estilos en línea. Nada de flex, grid ni hojas externas — la mitad
  // de los clientes de mail los ignora. Fondo claro a propósito: el modo oscuro de Gmail y
  // Outlook invierte colores de forma impredecible y un diseño oscuro termina ilegible.
  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Tu acceso al panel de ClaUsina</title></head>
<body style="margin:0;padding:0;background:#F0EDE7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F0EDE7;padding:32px 16px;">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #E2DED6;">

    <tr><td style="background:#0C0C0A;padding:26px 30px;">
      <span style="font-family:Georgia,'Times New Roman',serif;font-size:24px;font-weight:700;color:#F5F2EC;letter-spacing:-0.4px;">Cla<span style="color:#CCF24D;">U</span>sina<span style="color:#CCF24D;">.</span></span>
    </td></tr>

    <tr><td style="padding:34px 30px 8px;">
      <h1 style="margin:0 0 16px;font-family:Georgia,'Times New Roman',serif;font-size:22px;line-height:1.3;color:#0C0C0A;font-weight:700;">Hola ${esc(nombre)}, ya tenés acceso</h1>
      <p style="margin:0 0 18px;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#3A3A38;">
        Te dimos de alta en el panel de ClaUsina, desde donde vas a revisar y aprobar el contenido antes de que salga publicado.
      </p>
      ${lista ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;"><tr>
        <td style="border-left:3px solid #CCF24D;padding:2px 0 2px 14px;">
          <div style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#8A8F98;margin-bottom:3px;">Trabajás sobre</div>
          <div style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;color:#0C0C0A;font-weight:600;">${esc(lista)}</div>
        </td></tr></table>` : ''}
    </td></tr>

    <tr><td align="center" style="padding:6px 30px 26px;">
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td style="background:#CCF24D;border-radius:8px;">
          <a href="${PANEL_URL}" style="display:inline-block;padding:13px 30px;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;font-weight:700;color:#0C0C0A;text-decoration:none;">Entrar al panel</a>
        </td></tr></table>
    </td></tr>

    <tr><td style="padding:0 30px 30px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F5F1;border-radius:10px;">
        <tr><td style="padding:18px 20px;">
          <div style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#8A8F98;margin-bottom:10px;">Cómo entrar</div>
          <p style="margin:0 0 8px;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:1.55;color:#3A3A38;">
            <b style="color:#0C0C0A;">Con Google</b> — tocá “Entrar con Google” y usá esta misma dirección de correo. No hace falta crear ninguna contraseña.
          </p>
          <p style="margin:0;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:1.55;color:#3A3A38;">
            <b style="color:#0C0C0A;">Con contraseña</b> — si preferís no usar Google, ${urlClave ? `<a href="${urlClave}" style="color:#4d6800;font-weight:600;">definí tu contraseña acá</a>. El enlace vale 7 días.` : 'definila desde Mi cuenta una vez adentro.'}
          </p>
        </td></tr>
      </table>
      <p style="margin:18px 0 0;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:1.55;color:#8A8F98;">
        La primera vez te vamos a pedir un par de datos de contacto. Si no esperabas este correo, ignoralo.
      </p>
    </td></tr>

    <tr><td style="background:#F7F5F1;border-top:1px solid #E2DED6;padding:16px 30px;">
      <span style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;color:#8A8F98;">ClaUsina · <a href="https://clausina.ar" style="color:#8A8F98;">clausina.ar</a></span>
    </td></tr>

  </table>
</td></tr></table>
</body></html>`;

  return { subject: 'Tu acceso al panel de ClaUsina', text, html };
}

function recuperacion({ nombre, url }) {
  const text =
`Hola ${nombre}:

Pediste recuperar el acceso al panel de ClaUsina.

Definí una contraseña nueva acá:
${url}

El enlace vale 1 hora y se puede usar una sola vez.

Si no fuiste vos, ignorá este correo: tu contraseña actual sigue funcionando.

— ClaUsina`;

  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Recuperar el acceso</title></head>
<body style="margin:0;padding:0;background:#F0EDE7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F0EDE7;padding:32px 16px;">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #E2DED6;">
    <tr><td style="background:#0C0C0A;padding:26px 30px;">
      <span style="font-family:Georgia,'Times New Roman',serif;font-size:24px;font-weight:700;color:#F5F2EC;letter-spacing:-0.4px;">Cla<span style="color:#CCF24D;">U</span>sina<span style="color:#CCF24D;">.</span></span>
    </td></tr>
    <tr><td style="padding:34px 30px 10px;">
      <h1 style="margin:0 0 14px;font-family:Georgia,'Times New Roman',serif;font-size:22px;line-height:1.3;color:#0C0C0A;font-weight:700;">Recuperar tu acceso</h1>
      <p style="margin:0 0 6px;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#3A3A38;">
        Hola ${esc(nombre)}, definí una contraseña nueva con el botón de abajo.
      </p>
    </td></tr>
    <tr><td align="center" style="padding:14px 30px 24px;">
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td style="background:#CCF24D;border-radius:8px;">
          <a href="${url}" style="display:inline-block;padding:13px 30px;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;font-weight:700;color:#0C0C0A;text-decoration:none;">Definir contraseña</a>
        </td></tr></table>
    </td></tr>
    <tr><td style="padding:0 30px 30px;">
      <p style="margin:0;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:13px;line-height:1.55;color:#8A8F98;">
        El enlace vale 1 hora y se usa una sola vez. Si no fuiste vos, ignorá este correo: tu contraseña actual sigue funcionando.
      </p>
    </td></tr>
    <tr><td style="background:#F7F5F1;border-top:1px solid #E2DED6;padding:16px 30px;">
      <span style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;color:#8A8F98;">ClaUsina · <a href="https://clausina.ar" style="color:#8A8F98;">clausina.ar</a></span>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;

  return { subject: 'Recuperar el acceso al panel de ClaUsina', text, html };
}

/**
 * Aviso al local de una reserva que entró de afuera. Es el respaldo del WhatsApp y el registro
 * buscable: lleva todo lo que el local necesita para atender sin abrir el panel.
 */
function reservaNueva({ negocio, cuando, cantidad, confirmada, cliente, telefono, email, notas, canal }) {
  const estado = confirmada ? 'Confirmada' : 'Pendiente de confirmar';
  const origen = { landing: 'la página web', whatsapp: 'WhatsApp', agente: 'un agente externo' }[canal] || canal || '';
  const url = `${PANEL_URL}/reservas`;
  const filas = [
    ['Cuándo', cuando], ['Cantidad', cantidad], ['Estado', estado],
    ['Cliente', cliente || 'sin nombre'], ['Teléfono', telefono], ['Mail', email],
    ['Notas', notas], ['Entró por', origen],
  ].filter(([, v]) => String(v || '').trim());

  const text =
`Nueva reserva en ${negocio}

${filas.map(([k, v]) => `${k}: ${v}`).join('\n')}
${confirmada ? '' : '\nHay que confirmarla desde el panel: hasta entonces el cliente no recibe la confirmación.\n'}
Ver en el panel: ${url}

— ClaUsina`;

  const fuente = "-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";
  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Nueva reserva</title></head>
<body style="margin:0;padding:0;background:#F0EDE7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F0EDE7;padding:32px 16px;">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #E2DED6;">
    <tr><td style="background:#0C0C0A;padding:26px 30px;">
      <span style="font-family:Georgia,'Times New Roman',serif;font-size:24px;font-weight:700;color:#F5F2EC;letter-spacing:-0.4px;">Cla<span style="color:#CCF24D;">U</span>sina<span style="color:#CCF24D;">.</span></span>
    </td></tr>
    <tr><td style="padding:34px 30px 6px;">
      <div style="font-family:${fuente};font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#8A8F98;margin-bottom:6px;">${esc(negocio)}</div>
      <h1 style="margin:0 0 18px;font-family:Georgia,'Times New Roman',serif;font-size:22px;line-height:1.3;color:#0C0C0A;font-weight:700;">Nueva reserva · ${esc(cantidad)}</h1>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F5F1;border-radius:10px;">
        ${filas.map(([k, v]) => `<tr>
          <td style="padding:9px 16px;font-family:${fuente};font-size:12px;color:#8A8F98;white-space:nowrap;vertical-align:top;width:90px;">${esc(k)}</td>
          <td style="padding:9px 16px 9px 0;font-family:${fuente};font-size:15px;color:#0C0C0A;${k === 'Estado' ? `font-weight:700;color:${confirmada ? '#2E7D32' : '#C2563D'};` : ''}">${esc(v)}</td>
        </tr>`).join('')}
      </table>
      ${confirmada ? '' : `<p style="margin:16px 0 0;font-family:${fuente};font-size:14px;line-height:1.55;color:#3A3A38;">Hay que confirmarla desde el panel: hasta entonces el cliente no recibe la confirmación.</p>`}
    </td></tr>
    <tr><td align="center" style="padding:20px 30px 30px;">
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td style="background:#CCF24D;border-radius:8px;">
          <a href="${url}" style="display:inline-block;padding:13px 30px;font-family:${fuente};font-size:15px;font-weight:700;color:#0C0C0A;text-decoration:none;">Ver en el panel</a>
        </td></tr></table>
    </td></tr>
    <tr><td style="background:#F7F5F1;border-top:1px solid #E2DED6;padding:16px 30px;">
      <span style="font-family:${fuente};font-size:12px;color:#8A8F98;">Te llega porque esta casilla figura como aviso de reservas de ${esc(negocio)}. Se cambia en el panel, Reservas → Configuración.</span>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;

  const subject = `${confirmada ? 'Reserva' : 'Reserva por confirmar'} · ${negocio} · ${cuando} · ${cantidad}`;
  return { subject, text, html };
}

/**
 * Resumen de reservas (el de las 9 o el recordatorio de un turno). El cuerpo es una versión
 * compacta para leer en el celular; la planilla completa, para imprimir, va adjunta en PDF.
 * `p` es lo que devuelve db.planillaReservas.
 */
function resumenReservas(p) {
  const DOW = ['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
  const MES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const d = new Date(p.fecha + 'T12:00:00');
  const fecha = `${DOW[d.getDay()]} ${d.getDate()} de ${MES[d.getMonth()]}`;
  const turno = p.solo_turno && p.turnos[0];
  const titulo = turno ? `${turno.nombre}, ${turno.desde} h` : (p.es_hoy ? 'Reservas de hoy' : 'Reservas');
  const cuenta = `${p.total_reservas} ${p.total_reservas === 1 ? 'reserva' : 'reservas'} · ${p.total_cantidad} ${p.total_cantidad === 1 ? p.unidad_sing : p.unidad}`;
  const subject = `${p.negocio} · ${turno ? 'Próximo turno: ' + turno.nombre + ' ' + turno.desde : titulo + ', ' + fecha} · ${cuenta}`;
  const fuente = "-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";

  const textoTurnos = p.turnos.map(t => {
    const cab = `${t.nombre.toUpperCase()} (${t.desde} a ${t.hasta}) — ${t.ocupado}/${t.capacidad} ${p.unidad}`;
    if (t.bloqueo != null) return `${cab}\n  Cerrado${t.bloqueo ? ': ' + t.bloqueo : ''}`;
    if (!t.reservas.length) return `${cab}\n  Sin reservas`;
    return cab + '\n' + t.reservas.map(r =>
      `  · ${r.cliente} — ${r.cantidad}${r.estado === 'solicitada' ? ' [POR CONFIRMAR]' : ''}${r.notas ? ' — ' + r.notas : ''}${r.telefono ? ' — ' + r.telefono : ''}`).join('\n');
  }).join('\n\n');
  const textoProx = p.proximos.length
    ? '\n\nPróximos 7 días:\n' + p.proximos.map(x => {
        const xd = new Date(x.fecha + 'T12:00:00');
        return `  ${DOW[xd.getDay()].slice(0, 3)} ${xd.getDate()}/${xd.getMonth() + 1}: ${x.cantidad} ${p.unidad} (${x.reservas} ${x.reservas === 1 ? 'reserva' : 'reservas'})`;
      }).join('\n')
    : '';
  const text = `${p.negocio} — ${titulo}, ${fecha}\n${cuenta}\n\n${textoTurnos}${textoProx}\n\nLa planilla para imprimir va adjunta en PDF.\n\n— ClaUsina`;

  // Con la identidad del NEGOCIO, no de la agencia: este mail lo lee la recepción, todos los
  // días, y tiene que sentirse parte del local. Oscuro como la página de reservas. Las fuentes de
  // marca se piden, pero muchos clientes de correo no las cargan: el respaldo es condensado.
  const m = p.marca || {};
  const C = { fondo: m.fondo || '#0C0C0A', sup: m.superficie || '#16161A', txt: m.texto || '#F5F2EC',
              ten: m.tenue || '#8A8F98', lin: m.linea || '#2A2A33', ac: m.acento || '#CCF24D' };
  const fTit = `${m.fuente_titulo ? `'${m.fuente_titulo}',` : ''}Impact,'Arial Narrow',sans-serif`;
  const fTxt = `${m.fuente_texto ? `'${m.fuente_texto}',` : ''}'Arial Narrow',${fuente}`;
  const fams = [m.fuente_titulo, m.fuente_texto].filter(Boolean)
    .map(f => 'family=' + encodeURIComponent(f).replace(/%20/g, '+') + ':wght@400;600;700').join('&');
  const logo = p.logo
    ? `<img src="${esc(p.logo)}" alt="${esc(p.negocio)}" height="44" style="display:block;height:44px;max-width:220px;border:0;">`
    : `<span style="font-family:${fTit};font-size:28px;color:${C.txt};letter-spacing:1px;">${esc(p.negocio)}</span>`;

  const filas = t => {
    if (t.bloqueo != null) return `<tr><td colspan="2" style="padding:12px 16px;font-family:${fTxt};font-size:16px;color:#FF8A70;font-weight:600;">Cerrado${t.bloqueo ? ': ' + esc(t.bloqueo) : ''}</td></tr>`;
    if (!t.reservas.length) return `<tr><td colspan="2" style="padding:12px 16px;font-family:${fTxt};font-size:16px;color:${C.ten};font-style:italic;">Sin reservas</td></tr>`;
    return t.reservas.map(r => `<tr>
      <td style="padding:12px 16px;border-top:1px solid ${C.lin};font-family:${fTxt};vertical-align:top;">
        <div style="font-size:18px;font-weight:700;color:${C.txt};">${esc(r.cliente)}</div>
        ${r.telefono ? `<div style="font-size:14px;color:${C.ten};margin-top:2px;">${esc(r.telefono)}</div>` : ''}
        ${r.estado === 'solicitada' ? `<div style="display:inline-block;margin-top:6px;font-size:12px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:#FF8A70;background:#3A1D16;border-radius:4px;padding:2px 7px;">Por confirmar</div>` : ''}
        ${r.beneficio ? `<div style="display:inline-block;margin-top:6px;font-size:12px;font-weight:700;color:#9BD88A;background:#1B2A17;border-radius:4px;padding:2px 7px;">${esc(r.beneficio)}</div>` : ''}
        ${r.notas ? `<div style="font-size:15px;color:${C.txt};opacity:.85;margin-top:5px;">${esc(r.notas)}</div>` : ''}
      </td>
      <td style="padding:10px 16px;border-top:1px solid ${C.lin};font-family:${fTit};font-size:32px;line-height:1;color:${C.ac};text-align:right;vertical-align:top;white-space:nowrap;">${r.cantidad}</td>
    </tr>`).join('');
  };
  const bloques = p.turnos.map(t => `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;background:${C.sup};border:1px solid ${C.lin};border-radius:10px;">
      <tr><td style="padding:12px 16px;border-bottom:2px solid ${C.ac};">
        <span style="font-family:${fTit};font-size:22px;letter-spacing:1px;color:${C.txt};text-transform:uppercase;">${esc(t.nombre)}</span>
        <span style="font-family:${fTxt};font-size:15px;color:${C.ten};"> &nbsp;${esc(t.desde)} a ${esc(t.hasta)} h</span>
      </td><td style="padding:12px 16px;border-bottom:2px solid ${C.ac};text-align:right;font-family:${fTxt};font-size:15px;color:${C.txt};white-space:nowrap;">
        <b>${t.ocupado}</b> ${esc(t.ocupado === 1 ? p.unidad_sing : p.unidad)}
      </td></tr>
      ${filas(t)}
    </table>`).join('');
  const prox = p.proximos.length ? `
    <div style="font-family:${fTit};font-size:18px;letter-spacing:1px;text-transform:uppercase;color:${C.txt};margin:10px 0 2px;">Próximos 7 días</div>
    <div style="font-family:${fTxt};font-size:14px;color:${C.ten};margin-bottom:8px;">${esc(p.unidad)} reservados por día</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.sup};border:1px solid ${C.lin};border-radius:10px;"><tr>
      ${p.proximos.map(x => { const xd = new Date(x.fecha + 'T12:00:00'); return `<td align="center" style="padding:10px 2px;font-family:${fTxt};">
        <div style="font-size:12px;color:${C.ten};text-transform:uppercase;">${DOW[xd.getDay()].slice(0, 3)} ${xd.getDate()}</div>
        <div style="font-family:${fTit};font-size:26px;line-height:1.1;color:${x.cantidad ? C.txt : C.lin};">${x.cantidad}</div>
        <div style="font-size:11px;color:${C.ten};">${x.cantidad ? esc(x.cantidad === 1 ? p.unidad_sing : p.unidad) : '&nbsp;'}</div></td>`; }).join('')}
    </tr></table>` : '';

  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">
${fams ? `<link href="https://fonts.googleapis.com/css2?${fams}&display=swap" rel="stylesheet">` : ''}
<title>${esc(titulo)}</title></head>
<body style="margin:0;padding:0;background:${C.fondo};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.fondo};padding:24px 12px;">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;">
    <tr><td style="padding:8px 6px 22px;">${logo}</td></tr>
    <tr><td style="padding:0 6px;">
      <div style="font-family:${fTit};font-size:40px;line-height:1;letter-spacing:1px;color:${C.txt};text-transform:uppercase;">${esc(titulo)}</div>
      <div style="font-family:${fTit};font-size:24px;letter-spacing:1px;color:${C.ac};text-transform:uppercase;margin-top:4px;">${esc(fecha)}</div>
      <div style="font-family:${fTxt};font-size:18px;color:${C.txt};margin:14px 0 20px;">${esc(cuenta)}</div>
      ${p.pendientes ? `<div style="font-family:${fTxt};font-size:16px;font-weight:600;color:#FF8A70;background:#3A1D16;border-radius:8px;padding:10px 14px;margin-bottom:16px;">${p.pendientes} ${p.pendientes === 1 ? 'reserva está' : 'reservas están'} por confirmar.</div>` : ''}
      ${bloques}
      ${prox}
      <p style="margin:22px 0 0;font-family:${fTxt};font-size:15px;line-height:1.5;color:${C.ten};">La planilla para imprimir en la recepción va adjunta en PDF.</p>
    </td></tr>
    <tr><td style="padding:26px 6px 0;">
      <div style="border-top:1px solid ${C.lin};padding-top:12px;font-family:${fuente};font-size:12px;line-height:1.5;color:${C.ten};">Te llega porque esta casilla figura como aviso de reservas de ${esc(p.negocio)}. Se cambia en el panel, Reservas → Configuración.</div>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
  return { subject, text, html };
}

module.exports = { activo, enviar, invitacion, recuperacion, reservaNueva, resumenReservas };
