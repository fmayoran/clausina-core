// Panel de publicaciones de Cortafuego — backend Node/Express (read-only).
// Sirve la UI estática (public/) + una API JSON. La SQL vive en db.js.
// Se sirve detrás del proxy de la landing en cortafuego.ar/panel/ (Nginx → este servicio).
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const archiver = require('archiver');
const db = require('./db');
const vnnox = require('./vnnox');

const app = express();
const PORT = Number(process.env.PORT || 3001);
// Base de los webhooks de n8n que disparan publicar/rechazar (mismos que usan mail y Telegram).
const N8N = (process.env.N8N_WEBHOOK_BASE || 'https://crm-n8n.dhmtev.easypanel.host/webhook').replace(/\/$/, '');
const BOT = process.env.TELEGRAM_BOT_TOKEN || '';
const CHAT = process.env.PANEL_TG_CHAT || '811183062';
const IG_TOKEN = process.env.IG_TOKEN || '';
const IG_USER_ID = process.env.IG_USER_ID || '27632458043024661';
const IG_API = 'https://graph.instagram.com/v19.0';

// Captura menciones entrantes (media donde nos etiquetan, edge /tags) y las deja en la cola
// como propuesta (origen='mencion') para que Fer decida: generar publicación o descartar. Avisa por Telegram.
async function refreshMenciones() {
  try {
    // El token/cuenta de IG es de Cortafuego: las menciones entrantes se atribuyen a esa marca.
    // Token: del perfil (DB, cifrado) con fallback al env. (Cuando cada marca tenga el suyo, esto se vuelve por-marca.)
    const pid = await db.getProyectoId('cortafuego');
    const tok = (await db.getIgToken('cortafuego')) || IG_TOKEN;
    if (!tok) return;
    const d = await fetch(`${IG_API}/${IG_USER_ID}/tags?fields=id,username,permalink,timestamp&limit=25&access_token=${tok}`, { signal: AbortSignal.timeout(10000) }).then(r => r.json());
    if (!d || !d.data) return;
    for (const m of d.data) {
      const nueva = await db.insertMencion(m.id, m.username || 'alguien', m.permalink || '', pid);
      if (nueva && BOT) {
        const txt = `Te etiquetaron en Instagram: @${m.username}. Quedó en la cola del panel para que decidas (generar publicación o descartar).\n${m.permalink || ''}`;
        await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, text: txt, disable_web_page_preview: false }) }).catch(() => {});
      }
    }
  } catch (e) { console.error('menciones', e.message); }
}

// Refresca las métricas de IG de las piezas publicadas y las cachea en la base.
// Insights de NUESTRA propia cuenta (el token de publicación tiene permiso). Stories viejas expiran → se saltean.
async function refreshMetricas() {
  const tok = (await db.getIgToken('cortafuego')) || IG_TOKEN;
  if (!tok) return;
  const metric = 'views,reach,likes,comments,saved,shares,total_interactions';
  let ok = 0;
  for (const id of await db.getPostIdsPublicados()) {
    try {
      const d = await fetch(`${IG_API}/${id}/insights?metric=${metric}&access_token=${tok}`, { signal: AbortSignal.timeout(10000) }).then(r => r.json());
      if (!d || !d.data) continue;               // p.ej. story expirada o métrica no soportada
      const v = {}; d.data.forEach(x => { v[x.name] = x.values && x.values[0] ? x.values[0].value : 0; });
      await db.upsertMetricas(id, v); ok++;
    } catch (_) { /* seguir con el resto */ }
  }
  console.log(`métricas refrescadas: ${ok}`);
}

// --- Sesión: usuario + cookie firmada (HMAC). Ver panel/auth.js y planes/USUARIOS_Y_ROLES.md ---
const auth = require('./auth');
const mail = require('./mail');
const tel = require('./telefono');
const gauth = require('./google_oauth');
const COOKIE_PATH = process.env.PANEL_COOKIE_PATH || '/panel';
const TTL_S = auth.TTL_S;

app.disable('x-powered-by');
// --- WhatsApp (públicos, ANTES de la sesión y del parser de JSON) -----------------
// La firma de Meta se calcula sobre el cuerpo CRUDO: si express.json lo parsea primero, ya no
// hay forma de reconstruir los bytes exactos y la validación queda inservible.
const wa = require('./whatsapp');
const reservaWa = require('./reserva_wa');   // asistente de reservas por WhatsApp (v2.0/F5e)
const faq = require('./faq');                 // respuestas frecuentes del canal (v2.0/F5h)

// Meta valida la URL con un GET antes de aceptarla. Sin esto no se puede completar el alta.
app.get('/webhook/whatsapp', (req, res) => {
  const q = req.query;
  if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === wa.VERIFY && wa.VERIFY) {
    return res.status(200).send(String(q['hub.challenge'] || ''));
  }
  res.sendStatus(403);
});

app.post('/webhook/whatsapp', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
  const crudo = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');

  // Se parsea ANTES de validar, pero sólo para saber a qué número le escribieron y con eso elegir
  // con qué secreto verificar. No se confía en nada del cuerpo hasta que la firma da: quien miente
  // sobre el número sigue sin poder firmar como su dueño.
  let cuerpo;
  try { cuerpo = JSON.parse(crudo.toString('utf8') || '{}'); } catch { return res.sendStatus(400); }
  const destino = (((cuerpo.entry || [])[0] || {}).changes || [])
    .map(c => ((c.value || {}).metadata || {}).phone_number_id).find(Boolean) || null;

  let secreto = null;
  try { secreto = await db.secretoDeNumero(destino); } catch (e) { console.error('secreto wa', e.message); }
  if (!wa.firmaValida(crudo, req.headers['x-hub-signature-256'], secreto ? [secreto] : [])) {
    // Se registra el rechazo (sin el cuerpo). Un 403 acá significa que el mensaje SÍ llegó y que
    // el problema es la llave — distinguirlo de "no llegó nada" es la mitad de cualquier
    // diagnóstico de alta, y desde la interfaz de Meta no se ve.
    console.log(`webhook whatsapp RECHAZADO: destino=${destino || 'desconocido'} ` +
      `secreto=${secreto ? 'cargado' : 'sin cargar'} firma=${req.headers['x-hub-signature-256'] ? 'presente' : 'ausente'}`);
    return res.sendStatus(403);
  }
  // Contestamos YA: si tardamos, Meta reintenta y el mismo mensaje llega varias veces.
  res.sendStatus(200);

  for (const m of wa.leerMensajes(cuerpo)) {
    try {
      if (await db.whatsappYaVisto(m.mensaje_id)) continue;   // reintento de Meta

      // ¿A qué número escribieron? Si es el de un negocio, del otro lado hay un CLIENTE FINAL, no
      // un operador: contestarle con el mensaje del panel sería desconcertante. Por ahora se
      // registra y no se responde; interpretar lo que pide es un paso posterior.
      const negocio = m.phone_number_id ? await db.negocioPorPhoneId(m.phone_number_id) : null;
      if (negocio) {
        // La hora de RECEPCIÓN, tomada antes de contestar. El mensaje entrante se guarda después
        // de que el asistente respondió —hace falta saber si lo atendió para el estado— y sin
        // esto quedaba registrado DESPUÉS de su propia respuesta: el inbox mostraba la conversación
        // al revés, con cada contestación arriba de la pregunta que la provocó.
        const recibido = new Date();
        // El entrante se guarda ANTES de contestar. Guardarlo después tenía un efecto que no se
        // veía: cuando el asistente se daba por vencido y marcaba "esto lo tiene que ver una
        // persona", esa marca cae sobre el último entrante que EXISTE, y el que la había
        // provocado todavía no estaba guardado. Así el inbox mostraba esperando el mensaje
        // anterior —un "Otra consulta", o directamente un "Hola buenas noches"— en vez de la
        // pregunta que nadie contestó, y con la hora equivocada. Le pasó a Gerson el 14/09 a las
        // 22:38. El estado se completa abajo, que es lo único que hacía falta esperar.
        await db.logWhatsapp({
          direccion: 'entrante', wa_id: m.wa_id, usuario_id: null, negocio_id: negocio.id,
          mensaje_id: m.mensaje_id, tipo: m.tipo, texto: m.texto, crudo: m.crudo,
          media_id: m.media_id, creado_en: recibido, estado: 'recibido',
        });
        // Del otro lado hay un CLIENTE FINAL, no un operador. Si el negocio tiene las reservas
        // abiertas, el asistente lo atiende; si no, se registra y no se contesta — mejor callar
        // que ofrecer algo que después no se puede cumplir.
        const atendido = await reservaWa.atender(negocio, m).catch(e => {
          console.error('reserva wa', e.message); return false;
        });
        await db.estadoMensaje(m.mensaje_id, atendido ? 'atendido_bot' : 'cliente_de_negocio')
          .catch(() => {});
        // Nota de voz: la transcripción llega después, del worker del host. Se la espera SIN
        // await — bloquear acá dejaría al resto del lote de Meta esperando a whisper.
        if (atendido && m.tipo === 'audio' && m.media_id) {
          reservaWa.seguirVoz(negocio, m).catch(e => console.error('seguir voz', e.message));
        }
        if (!atendido) console.log(`whatsapp: mensaje para ${negocio.slug} de ${m.wa_id} — registrado, sin responder`);
        continue;
      }

      const u = await db.getUsuarioPorWhatsapp(m.wa_id);
      await db.logWhatsapp({
        direccion: 'entrante', wa_id: m.wa_id, usuario_id: u && u.id,
        mensaje_id: m.mensaje_id, tipo: m.tipo, texto: m.texto, crudo: m.crudo,
        estado: u ? 'recibido' : 'sin_usuario',
      });

      // El canal autentica; el acceso lo da contenido.usuario. Mismo criterio que el SSO.
      if (!u) {
        await wa.enviarTexto(m.wa_id,
          'Hola. Este número es del panel de ClaUsina y todavía no reconozco el tuyo. ' +
          'Si trabajás con nosotros, pedile a tu administrador que lo cargue en tu cuenta.');
        continue;
      }

      // Fase 1: confirmamos identidad y qué negocios maneja. La interpretación del pedido viene
      // después, cuando el circuito de ida y vuelta esté probado.
      const negocios = (u.negocios || []).map(n => n.slug).join(', ') || 'ningún negocio asignado';
      const r = await wa.enviarTexto(m.wa_id,
        `Hola ${u.nombre.split(' ')[0]}. Te reconocí: trabajás sobre ${negocios}.\n\n` +
        'Todavía estoy aprendiendo a tomar pedidos por acá; en breve vas a poder mandarme ' +
        'requerimientos y aprobar piezas desde este chat.');
      await db.logWhatsapp({
        direccion: 'saliente', wa_id: m.wa_id, usuario_id: u.id, mensaje_id: r.id,
        tipo: 'text', texto: 'respuesta de identificación',
        estado: r.ok ? 'enviado' : 'error',
      });
    } catch (e) { console.error('whatsapp', e.message); }
  }

  // Estados de entrega de lo que mandamos. Un fallo acá es un mensaje que el panel daba por
  // enviado y no llegó: se avisa por Telegram, una vez por mensaje.
  for (const s of wa.leerEstados(cuerpo)) {
    try {
      const f = await db.estadoEntrega(s.mensaje_id, s.estado, s.error);
      if (!f) continue;
      console.log(`whatsapp NO ENTREGADO: ${f.negocio || '-'} → ${s.wa_id} — ${s.error || 'sin detalle'}`);
      if (BOT) {
        const txt = `WhatsApp no entregado${f.negocio ? ' · ' + f.negocio : ''}\n` +
          `Para: +${s.wa_id}\nQué era: ${(f.texto || f.tipo || '').slice(0, 120)}\n` +
          `Motivo (Meta): ${s.error || 'sin detalle'}`;
        fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: CHAT, text: txt }) }).catch(() => {});
      }
    } catch (e) { console.error('whatsapp estado', e.message); }
  }
});

app.use(express.json({ limit: '120mb' }));  // material/logo van como dataURL base64; un video sube ~33% -> holgura para archivos de ~85MB

// Públicos (sin sesión): health, pantalla de login y sus fuentes, login/logout.
app.get('/api/health', async (req, res) => { try { await db.health(); res.json({ ok: true }); } catch { res.status(500).json({ ok: false }); } });
app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), { maxAge: '30d' }));
// Assets que necesitan las pantallas ANTERIORES a la sesión (login, definir contraseña).
// El static de public/ se monta al final, detrás de la compuerta: sin esto esas páginas se
// dibujaban sin hoja de estilos y sin logo. Sólo estáticos inertes — el HTML y el JS del panel
// siguen detrás de la sesión.
// ═══════════════════ SUPERFICIE PÚBLICA (v2.0 / F5) ═══════════════════════════════════════
// TODO lo de este bloque lo consume gente SIN sesión, así que va ANTES de la compuerta de auth.
// Reglas que no se negocian acá adentro:
//   · el negocio tiene que haber marcado `publico` en su config de reservas — el silencio es no;
//   · se expone identidad y disponibilidad, nunca clientes ni reservas ajenas;
//   · hay límite por IP: sin sesión, cualquiera puede intentar llenar la agenda de un negocio.
const RATE = new Map();

/**
 * La IP del visitante, de forma que no se pueda falsificar.
 *
 * Antes se leía el PRIMER valor de X-Forwarded-For, y eso lo escribe quien quiera: mandando
 * `X-Forwarded-For: loquesea` se estrenaba un contador limpio en cada pedido y los límites de
 * esta sección —incluido el de probar códigos de invitación— dejaban de existir.
 * Traefik AGREGA al final la IP del par real, y esa es la única que el cliente no puede ni
 * sacar ni mover: por eso se lee la ÚLTIMA.
 *
 * Excepción: una cápsula que hace de puente (cortafuego.ar/reservar) sí conoce al visitante y
 * nosotros sólo vemos la salida de Cloudflare. Si no pudiera declararlo, todos los que entran
 * por el puente compartirían un puñado de IPs y se limitarían entre ellos. Se le cree sólo si
 * presenta el token de plataforma, comparado en tiempo constante.
 */
const PUENTE_TOKEN = process.env.PUENTE_TOKEN || '';
function ipCliente(req) {
  if (PUENTE_TOKEN) {
    const t = String(req.headers['x-puente-token'] || '');
    const a = Buffer.from(t), b = Buffer.from(PUENTE_TOKEN);
    // timingSafeEqual explota con largos distintos: se compara el largo antes.
    if (a.length === b.length && require('crypto').timingSafeEqual(a, b)) {
      const dec = String(req.headers['x-puente-ip'] || '').trim();
      if (dec) return dec.slice(0, 45);          // 45 = el largo máximo de una IPv6
    }
  }
  const xff = String(req.headers['x-forwarded-for'] || '')
    .split(',').map(x => x.trim()).filter(Boolean);
  return (xff.length ? xff[xff.length - 1] : '') || req.ip || '';
}

function limite(req, res, tope, ventanaMs) {
  const ip = ipCliente(req) || 'x';
  const ahora = Date.now();
  const k = req.path.split('/').slice(0, 4).join('/') + '|' + ip;
  const e = RATE.get(k);
  if (!e || ahora - e.desde > ventanaMs) { RATE.set(k, { desde: ahora, n: 1 }); return true; }
  if (e.n >= tope) { res.status(429).json({ error: 'demasiados_intentos' }); return false; }
  e.n++;
  return true;
}
// Poda: sin esto el Map crece para siempre, que es la misma lección del sqlite de n8n.
setInterval(() => {
  const corte = Date.now() - 3600e3;
  for (const [k, v] of RATE) if (v.desde < corte) RATE.delete(k);
}, 600e3).unref();

const ipHash = req => {
  const ip = ipCliente(req);
  // Hash y no la IP: para contar visitas alcanza, y una IP es un dato personal que no necesitamos.
  return ip ? require('crypto').createHash('sha256').update(ip + '|clausina').digest('hex').slice(0, 32) : null;
};

// Enlace corto de una acción: registra la apertura y manda a la página del negocio.
app.get('/a/:token', async (req, res) => {
  if (!limite(req, res, 60, 60e3)) return;
  try {
    const r = await db.registrarApertura(String(req.params.token), ipHash(req), req.headers.referer);
    if (!r) return res.status(404).send('Enlace no válido o dado de baja.');
    res.redirect(`/r/${r.link.slug}?c=${r.clickId}`);
  } catch (e) { console.error('link', e.message); res.status(500).send('Error'); }
});

// El enlace de una invitación. Resuelve solo a qué negocio pertenece: por eso el código es único
// en toda la plataforma y no por negocio — quien lo abre no tiene por qué saberlo.
app.get('/i/:codigo', async (req, res) => {
  if (!limite(req, res, 60, 60e3)) return;
  try {
    const r = await db.consultarInvitacion(String(req.params.codigo));
    // Un código inválido no manda a un 404 seco: se abre igual la página de reservas del negocio
    // si se puede saber cuál es, y ahí se explica qué pasó. Perder una reserva porque el código
    // venció es peor que el descuento.
    if (!r.ok && !r.invitacion) return res.status(404).send('Ese código de invitación no existe.');
    const inv = r.invitacion;
    res.redirect(`/r/${inv.negocio_slug}?inv=${encodeURIComponent(inv.codigo)}`);
  } catch (e) { console.error('invitacion link', e.message); res.status(500).send('Error'); }
});

// El pase: la invitación en versión imprimible o para mandar por mail. Es pública a propósito —
// el código YA es el secreto, y quien lo tiene es su dueño. Pedir una sesión para ver la propia
// invitación no protegería nada y la haría inservible como algo que se reenvía.
// La pieza apaisada con la que se ve la invitación al compartirla. Es pública porque la
// fotografía un navegador sin sesión, igual que el pase.
app.get('/publico/og/:id', (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'publico', 'og.html')));
app.get('/api/publico/og/:id', async (req, res) => {
  if (!limite(req, res, 60, 60e3)) return;
  try {
    const m = await db.muestraBeneficio(null, String(req.params.id));
    if (!m) return res.status(404).json({ ok: false });
    const sede = m.sede ? [m.sede.direccion, m.sede.localidad].filter(Boolean).join(', ') : null;
    res.json({ ok: true, negocio: m.negocio, nombre: m.nombre, texto: m.texto, tema: m.tema,
               descripcion: m.descripcion, condiciones: m.condiciones,
               logo: m.logo, logo_claro: m.logo_claro, marca: m.marca,
               whatsapp: m.whatsapp, web: m.web, sede,
               frente: m.frente_prev || m.frente });
  } catch (e) { console.error('og', e.message); res.status(500).json({ ok: false }); }
});

// La invitación digital. WhatsApp, Instagram y el mail no ejecutan el JavaScript de la página:
// arman la vista previa leyendo las etiquetas Open Graph del HTML crudo. Sin ellas, lo que llega
// es una línea de texto con el dominio 'panel.clausina.ar' — o sea, la invitación la manda
// ClaUsina y no el negocio, y la pieza diseñada no aparece por ningún lado.
//
// Por eso se inyectan acá, en el servidor: el título lleva el nombre del negocio y la imagen es
// la pieza que el beneficio definió como frente.
const PASE_HTML = path.join(__dirname, 'public', 'publico', 'pase.html');
app.get('/pase/:codigo', async (req, res) => {
  if (!limite(req, res, 60, 60e3)) return;
  try {
    const r = await db.consultarInvitacion(String(req.params.codigo));
    const i = r.invitacion;
    if (!r.ok || !i) return res.sendFile(PASE_HTML);
    const n = await db.negocioPublico(i.negocio_slug);
    const esc = t => String(t == null ? '' : t)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const negocio = (n && n.nombre) || i.negocio_nombre || '';
    const titulo = `${negocio} te invita`;
    const desc = [r.texto, i.beneficio, `Código ${i.codigo}`].filter(Boolean).join(' · ');
    // La pieza del frente es la invitación diseñada. Va la copia liviana: el PNG de imprenta pesa
    // megas y WhatsApp descarta las previas pesadas, así que la de 300 dpi dejaría la burbuja sin
    // imagen justo por ser demasiado buena. Sin frente cargado cae al logo, que al menos
    // identifica al negocio; nunca a una imagen de ClaUsina.
    // La pieza apaisada, primero: es la única que WhatsApp muestra a ancho completo. Si todavía
    // no se generó cae al frente —que se ve chico, pero se ve— y por último al logo.
    const img = i.og_url || i.frente_prev || i.frente_url || (n && (n.logo_claro || n.logo)) || '';
    const meta = [
      `<meta property="og:type" content="website">`,
      `<meta property="og:site_name" content="${esc(negocio)}">`,
      `<meta property="og:title" content="${esc(titulo)}">`,
      `<meta property="og:description" content="${esc(desc)}">`,
      img ? `<meta property="og:image" content="${esc(img)}">` : '',
      img ? `<meta property="og:image:alt" content="Invitación de ${esc(negocio)}">` : '',
      `<meta name="twitter:card" content="${img ? 'summary_large_image' : 'summary'}">`,
      `<meta name="twitter:title" content="${esc(titulo)}">`,
      `<meta name="twitter:description" content="${esc(desc)}">`,
      img ? `<meta name="twitter:image" content="${esc(img)}">` : '',
      `<meta name="description" content="${esc(desc)}">`,
    ].filter(Boolean).join('\n');
    const html = fs.readFileSync(PASE_HTML, 'utf8')
      .replace('<title>Invitación</title>', `<title>${esc(titulo)}</title>\n${meta}`);
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    res.send(html);
  } catch (e) { console.error('pase og', e.message); res.sendFile(PASE_HTML); }
});

// El pliego para imprenta: varias invitaciones en A6, frente y dorso. No genera el PDF acá —
// lo hace el navegador al imprimir, que además deja elegir impresora y márgenes. Meter un
// generador de PDF en la imagen del panel serían 700 MB para hacer lo mismo peor.
app.get('/pase/lote/:codigos', async (req, res) => {
  if (!limite(req, res, 20, 60e3)) return;
  res.sendFile(path.join(__dirname, 'public', 'publico', 'lote.html'));
});

// Piezas publicadas, para usarlas de frente del impreso.
app.get('/api/publico/:slug/piezas', async (req, res) => {
  if (!limite(req, res, 60, 60e3)) return;
  try {
    const n = await db.negocioPublico(String(req.params.slug));
    if (!n) return res.status(404).json({ error: 'no_disponible' });
    res.json({ piezas: await db.piezasPublicadas(n.id) });
  } catch (e) { console.error('piezas publicas', e.message); res.status(500).json({ error: 'error' }); }
});

app.get('/api/publico/pase/:codigo', async (req, res) => {
  if (!limite(req, res, 60, 60e3)) return;
  try {
    const r = await db.consultarInvitacion(String(req.params.codigo));
    const i = r.invitacion;
    if (!r.ok) {
      // Aunque no sirva, se dice de qué negocio es para poder ofrecer reservar igual.
      return res.json({ ok: false, mensaje: r.mensaje, negocio_slug: i ? i.negocio_slug : null });
    }
    const n = await db.negocioPublico(i.negocio_slug);
    res.json({
      ok: true, codigo: i.codigo, texto: r.texto, etiqueta: i.etiqueta,
      // El nombre del beneficio titula la invitación ("Invitación especial · Primeros Clientes")
      // y la descripción explica qué incluye. Los dos salen impresos.
      nombre: i.beneficio, descripcion: i.beneficio_descripcion || null,
      vence_en: i.vence_en, usos_max: i.usos_max,
      condiciones: await db.condicionesLegibles(i.negocio_id, i.condiciones),
      negocio: i.negocio_nombre, negocio_slug: i.negocio_slug,
      // La marca y el logo salen del negocio: el pase es suyo, no de ClaUsina.
      logo: n ? n.logo : null, logo_claro: n ? n.logo_claro : null,
      marca: n ? n.marca : null,
      // Sobre qué base se dibuja: lo decide el beneficio, no el modo de la marca.
      tema: i.tema || 'claro',
      whatsapp: n ? n.whatsapp : null,
      // Para el pie: dónde queda, dónde encontrarlos. Sin esto, una invitación reenviada a
      // alguien que no conoce el lugar no le dice ni la dirección.
      web: n ? n.web : null, instagram: n ? n.instagram : null, sede: n ? n.sede : null,
      // El frente que el negocio indicó para esta campaña. El pliego lo usa por defecto.
      frente: i.frente_url || null,
      frente_codigo: i.frente_numero ? db.codigoPieza('grafica', i.frente_numero) : null,
      // El formato del papel lo define la pieza del frente: sin esto el navegador imprime A4 y
      // la tarjeta sale flotando en el medio de una hoja.
      frente_mm: i.frente_ancho ? [Math.round(i.frente_ancho), Math.round(i.frente_alto)] : null,
    });
  } catch (e) { console.error('pase', e.message); res.status(500).json({ ok: false }); }
});

// La página pública de reservas de un negocio.
app.get('/r/:slug', async (req, res) => {
  if (!limite(req, res, 120, 60e3)) return;
  try {
    const n = await db.negocioPublico(String(req.params.slug));
    if (!n) return res.status(404).send('Este negocio no tiene reservas abiertas al público.');
    // El negocio elige por dónde recibe. Con 'whatsapp' se redirige acá y no en la landing, para
    // que valga también para los links ya repartidos: invitaciones, campañas, el QR de la mesa.
    // El código de invitación viaja en el mensaje para que no haya que volver a tipearlo.
    const cfg = await db.getConfigReservas(n.id);
    if (cfg.via_publica === 'whatsapp') {
      const codigo = String(req.query.inv || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 12);
      const url = await db.urlReservaWhatsapp(n.id, codigo || null);
      // Sin número configurado no se redirige a ninguna parte: sigue la página, que funciona.
      if (url) return res.redirect(302, url);
    }
    res.sendFile(path.join(__dirname, 'public', 'publico', 'reservar.html'));
  } catch (e) { console.error('publico', e.message); res.status(500).send('Error'); }
});

app.get('/api/publico/:slug', async (req, res) => {
  if (!limite(req, res, 120, 60e3)) return;
  try {
    const n = await db.negocioPublico(String(req.params.slug));
    if (!n) return res.status(404).json({ error: 'no_disponible' });
    const { id, ...publico } = n;          // el uuid interno no sale
    res.json(publico);
  } catch (e) { console.error('publico', e.message); res.status(500).json({ error: 'error' }); }
});

// Lo que consulta una LANDING (otro dominio) para saber si tiene que mostrar el botón.
// Con CORS abierto sólo para este endpoint: es información pública y la pide un origen distinto.
app.get('/api/publico/:slug/landing', async (req, res) => {
  if (!limite(req, res, 300, 60e3)) return;
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'public, max-age=300');
  try {
    const o = await db.ofertaLanding(String(req.params.slug));
    const propio = o.web_host; delete o.web_host;   // interno: no sale al público
    // req.protocol dice http detrás del proxy: hay que mirar el encabezado. Una landing en
    // https que incruste un enlace http lo ve bloqueado por contenido mixto.
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    // Una cápsula puede servir las reservas desde el dominio del propio negocio, con un Worker
    // que hace de puente (cortafuego.ar/reservar). Cuando lo hace, pide por encabezado que los
    // enlaces salgan con SU host y no con el del panel; si no, el botón devolvería al visitante
    // a panel.clausina.ar y el puente no serviría de nada.
    // Se acepta SÓLO si coincide con el dominio que el negocio tiene declarado: el encabezado lo
    // puede mandar cualquiera, y sin esta comprobación este endpoint —que es público y con CORS
    // abierto— devolvería felizmente una URL de reservas en un dominio ajeno.
    const pedido = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase();
    const host = (propio && (pedido === propio || pedido === 'www.' + propio))
      ? pedido : req.get('host');
    // La respuesta se cachea 5 minutos: sin esto un intermediario podría servirle a una landing
    // la URL armada para la otra.
    res.set('Vary', 'X-Forwarded-Host');
    if (o.reservas) o.reservas.url = `${proto}://${host}${o.reservas.url}`;
    res.json(o);
  } catch (e) { console.error('landing', e.message); res.status(500).json({ error: 'error' }); }
});

// Qué da un código, para mostrarlo antes de pedir fecha, turno y datos. Validar recién al final,
// después de que la persona cargó todo, es la peor versión posible de esto.
app.get('/api/publico/:slug/invitacion/:codigo', async (req, res) => {
  if (!limite(req, res, 30, 60e3)) return;
  try {
    const n = await db.negocioPublico(String(req.params.slug));
    if (!n) return res.status(404).json({ error: 'no_disponible' });
    const r = await db.consultarInvitacion(String(req.params.codigo), n.id);
    // Hacia afuera va sólo lo que la persona necesita saber: qué le toca y hasta cuándo. Nada
    // de a quién más se le mandó, cuántos usos lleva ni de qué campaña es.
    if (!r.ok) return res.json({ ok: false, mensaje: r.mensaje });
    res.json({ ok: true, texto: r.texto, vence_en: r.invitacion.vence_en,
               condiciones: await db.condicionesLegibles(n.id, r.invitacion.condiciones) });
  } catch (e) { console.error('inv publica', e.message); res.status(500).json({ error: 'error' }); }
});

app.get('/api/publico/:slug/disponibilidad', async (req, res) => {
  if (!limite(req, res, 120, 60e3)) return;
  try {
    const n = await db.negocioPublico(String(req.params.slug));
    if (!n) return res.status(404).json({ error: 'no_disponible' });
    const { desde, hasta } = rango(req, Math.min(n.anticipacion_max_dias || 30, 60));
    res.json({ desde, hasta, turnos: await db.disponibilidadPublica(n.id, desde, hasta) });
  } catch (e) { console.error('disp publica', e.message); res.status(500).json({ error: 'error' }); }
});

app.post('/api/publico/:slug/reserva', async (req, res) => {
  // Más apretado que las lecturas: crear consume capacidad real del negocio.
  if (!limite(req, res, 6, 600e3)) return;
  try {
    const n = await db.negocioPublico(String(req.params.slug));
    if (!n) return res.status(404).json({ error: 'no_disponible' });
    const b = req.body || {};
    // Trampa para robots: un campo que una persona no ve y por lo tanto no completa.
    if (String(b.web || '').trim()) return res.status(400).json({ ok: false, error: 'invalido' });
    if (!String(b.cliente_nombre || '').trim() || !String(b.cliente_telefono || '').trim()) {
      return res.status(409).json({ ok: false, error: 'sin_cliente' });
    }
    const click = /^[0-9a-f-]{36}$/i.test(String(b.click || '')) ? b.click : null;
    const linkId = click ? await db.linkDeApertura(click, n.id) : null;
    const r = await db.crearReserva(n.id, {
      turno_id: b.turno_id, fecha: b.fecha, cantidad: b.cantidad,
      cliente_nombre: b.cliente_nombre, cliente_telefono: b.cliente_telefono,
      cliente_email: b.cliente_email, notas: b.notas,
      consentimiento: b.consentimiento === true,
      canal: 'landing', link_id: linkId,
      invitacion_codigo: String(b.invitacion || '').trim() || null,
    });
    if (click) await db.marcarCompletado(click, r.id);
    // Después de responder: el visitante no tiene que esperar a que Meta conteste.
    setImmediate(() => avisarReserva(r.id, 'negocio'));
    setImmediate(() => avisarReservaMail(r.id));
    // Con auto-confirmar nadie la confirma desde el panel, que es lo que dispara el WhatsApp al
    // cliente: sin esto, quien reservó por la web sólo veía la pantalla y no le quedaba nada.
    if (r.estado === 'confirmada') setImmediate(() => confirmarConTarjeta(r.id));
    // Hacia afuera no se devuelve cuánto quedó libre: es información del negocio.
    res.json({ ok: true, estado: r.estado });
  } catch (e) {
    // NO se usa resError acá: adjunta `detalle`, que en varios errores es la config entera del
    // negocio (fuente de verdad, auto-confirmar). Hacia afuera va sólo el código.
    if (RES_ERR.has(e.code) || String(e.code || '').startsWith('inv_')) {
      return res.status(409).json({ ok: false, error: e.code });
    }
    console.error('reserva publica', e.message);
    res.status(500).json({ ok: false, error: 'error' });
  }
});
// ═══════════════════ FIN DE LA SUPERFICIE PÚBLICA ═════════════════════════════════════════

const ASSETS_PUBLICOS = /\.(css|svg|png|jpe?g|ico|webp|woff2?)$/i;
// Ni el CSS ni el JS pueden cachearse 30 días. Esta ruta gana sobre la de abajo —que sí pone
// `no-cache` para html/js/css— porque va primero, así que cada arreglo quedaba invisible en el
// navegador hasta que venciera el caché. Pasó varias veces seguidas: se corregía el selector de
// biblioteca, se deployaba, y del otro lado seguía viéndose igual.
// El CSS se arregló primero y el JS quedó afuera por descuido, que es peor: un `panel.js` viejo no
// se ve mal, se comporta mal, y el síntoma es "le doy y no hace nada".
// Se revalida con ETag: si no cambió, la respuesta es un 304 vacío. El costo es un pedido
// condicional por carga; el de equivocarse es no poder arreglar la pantalla.
const estaticoPublico = express.static(path.join(__dirname, 'public'), {
  index: false, dotfiles: 'ignore',
  setHeaders: (res, p) => res.setHeader('Cache-Control',
    /\.(css|js)$/.test(p) ? 'no-cache' : 'public, max-age=2592000'),
});
app.use((req, res, next) => {
  // El filtro va acá, no en las opciones de express.static: `static` sirve todo lo que encuentre.
  // Dejamos pasar sólo estáticos inertes; el HTML y el JS del panel siguen detrás de la sesión.
  if (req.method !== 'GET' || !ASSETS_PUBLICOS.test(req.path)) return next();
  res.set('X-Content-Type-Options', 'nosniff');
  return estaticoPublico(req, res, next);
});
// Almacén de medios de la agencia (volumen persistente /app/media): imágenes para panel, IG, landings, creativo. Público.
// Almacén de medios. NO se puede cerrar entero: al publicar, Instagram descarga el archivo
// desde su propio servidor (sin cookie), y hoy 219 piezas apuntan a `ig/` y 6 a `biblioteca/`.
// Cerrarlas rompería la publicación. `manual/` queda abierta a propósito: el manual de marca
// está pensado para compartirse por link.
// Lo puramente interno sí se cierra: material de trabajo, referencias y assets de marca.
// PENDIENTE: URLs firmadas al publicar, para poder cerrar también ig/ y biblioteca/.
/**
 * Miniatura de un archivo del media store. El selector de la biblioteca mostraba los originales:
 * con 444 MB cargados y fotos de hasta 5 MB, abrirlo era esperar. Acá se genera una vez, se
 * guarda al lado y de ahí en más se sirve del disco.
 *
 * ffmpeg y no una librería de imágenes: ya está en el contenedor —lo pusimos para comprimir
 * video— y sirve igual para sacarle un cuadro a un video, que es lo que hace falta para que los
 * videos también tengan tapa en el selector.
 */
const THUMB_DIR = '/app/media/.thumbs';
const THUMB_ANCHOS = [200, 320, 480];
function thumbSeguro(rel) {
  // Nada de subir de directorio ni de rutas absolutas: sólo lo que cuelga del media store.
  const limpio = path.posix.normalize(String(rel || '')).replace(/^(\.\.(\/|$))+/, '');
  if (!limpio || limpio.startsWith('/') || limpio.includes('..')) return null;
  return limpio;
}
app.get('/api/miniatura', async (req, res) => {
  try {
    const rel = thumbSeguro(req.query.p);
    if (!rel) return res.status(400).end();
    const w = THUMB_ANCHOS.includes(+req.query.w) ? +req.query.w : 320;
    const origen = path.join('/app/media', rel);
    if (!fs.existsSync(origen)) return res.status(404).end();
    const destino = path.join(THUMB_DIR, String(w), rel.replace(/\.[^./]+$/, '') + '.webp');
    if (!fs.existsSync(destino)) {
      fs.mkdirSync(path.dirname(destino), { recursive: true });
      // -frames:v 1 sirve para los dos casos: de una foto saca la foto, de un video el primer
      // cuadro. Sin esto un .mp4 no tendría con qué mostrarse y quedaría un hueco gris.
      await new Promise((ok, mal) => {
        execFile('ffmpeg', ['-y', '-i', origen, '-frames:v', '1',
                            '-vf', `scale=${w}:-1:force_original_aspect_ratio=decrease`,
                            '-quality', '72', destino],
          { timeout: 20000 }, (e) => e ? mal(e) : ok());
      });
    }
    res.set('Cache-Control', 'private, max-age=604800');
    res.type('image/webp').sendFile(destino);
  } catch (e) {
    // Si no se pudo miniaturizar, el original: lento, pero se ve.
    const rel = thumbSeguro(req.query.p);
    if (rel) return res.redirect(302, '/media/' + rel.split('/').map(encodeURIComponent).join('/'));
    res.status(500).end();
  }
});

// `auditoria/` va cerrada: el informe trae gasto de pauta, CPM, qué canal está fallando y la
// estrategia recomendada. Es material interno del negocio, no una pieza para compartir por link
// como el manual de marca. La URL además es medio adivinable —slug y fecha—, así que abierta sería
// una filtración esperando a que alguien pruebe.
const MEDIA_PRIVADA = ['material', 'referencias', 'creativo', 'marca', 'auditoria'];
app.use('/media', (req, res, next) => {
  const carpeta = req.path.split('/').filter(Boolean)[0] || '';
  if (!MEDIA_PRIVADA.includes(carpeta)) return next();
  const tok = auth.readToken(auth.readCookie(req));
  return tok && tok.uid ? next() : res.status(403).end();
}, express.static('/app/media', { maxAge: '30d' }));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
// Públicos para la PANTALLA: el reproductor (kiosco) y la playlist activa que poolea.
app.get('/play', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'public', 'pantalla-play.html')); });
// Player público: la pantalla viene por query param (?pantalla=<slug>); default = la pantalla activa.
app.get('/api/pantalla/activo', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    // Preview: el player puede pedir UN programa concreto (?programa=<id>), esté activo o no.
    // Sirve para ver cómo queda la pantalla antes de activar. No cambia nada de lo que se emite.
    if (req.query.programa) return res.json(await db.getProgramaPlaylist(String(req.query.programa)));
    const pa = req.query.pantalla ? await db.getPantallaPorSlug(String(req.query.pantalla)) : await db.getPantallaActiva();
    res.json(pa ? await db.getActivoPlaylist(pa.id) : { version: 'none', nombre: null, items: [] });
  } catch (e) { console.error('activo', e.message); res.status(500).json({ error: 'db', items: [] }); }
});
app.post('/api/login', async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim();
    const pw = String((req.body && req.body.password) || '');
    if (!email || !pw) return res.status(401).json({ ok: false });
    const u = await db.getUsuarioPorEmail(email);
    if (!u || !auth.verifyPassword(pw, u.password_hash)) return res.status(401).json({ ok: false });
    db.tocarAcceso(u.id).catch(() => {});
    res.set('Set-Cookie', auth.cookieHeader(auth.issue(u.id), COOKIE_PATH, TTL_S));
    res.json({ ok: true, nombre: u.nombre, admin: auth.esAdmin(u) });
  } catch (e) { console.error('login', e.message); res.status(500).json({ ok: false }); }
});
app.post('/api/logout', (req, res) => {
  res.set('Set-Cookie', auth.cookieHeader('', COOKIE_PATH, 0));
  res.json({ ok: true });
});

// --- Entrar con Google (públicos) --------------------------------------------------
// El SSO autentica; el acceso lo sigue dando contenido.usuario. Si Google no está configurado,
// la pantalla de login no muestra el botón y todo sigue funcionando con contraseña.
const baseUrl = req => process.env.PANEL_URL ||
  `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.headers.host}`;
const redirectUri = req => `${baseUrl(req)}/auth/google/callback`;

app.get('/api/auth/config', (req, res) => res.json({ google: auth.googleActivo() }));

// --- Definir contraseña sin haber entrado nunca (públicos) -------------------------
// Cierra el círculo: antes la contraseña sólo se podía definir DESDE ADENTRO, así que quien no
// quisiera usar Google no tenía forma de entrar la primera vez.

app.get('/clave', (req, res) => res.sendFile(path.join(__dirname, 'public', 'clave.html')));

/** Valida el enlace antes de mostrar el formulario, para no hacer escribir en vano. */
app.get('/api/clave/estado', async (req, res) => {
  try {
    const u = await db.getUsuarioPorToken(auth.tokenHash(String(req.query.t || '')));
    res.json(u ? { ok: true, email: u.email, nombre: u.nombre } : { ok: false });
  } catch (e) { console.error('clave estado', e.message); res.status(500).json({ ok: false }); }
});

app.post('/api/clave/definir', async (req, res) => {
  try {
    const b = req.body || {};
    const nueva = String(b.nueva || '');
    if (nueva.length < 8) return res.status(400).json({ error: 'datos', mensaje: 'La contraseña necesita 8 caracteres o más.' });
    const u = await db.getUsuarioPorToken(auth.tokenHash(String(b.t || '')));
    if (!u) return res.status(400).json({ error: 'token', mensaje: 'El enlace venció o ya se usó. Pedí uno nuevo.' });
    await db.consumirToken(u.id, auth.hashPassword(nueva));   // un solo uso: el token se quema
    // Lo dejamos adentro directamente: ya probó que controla la casilla.
    db.tocarAcceso(u.id).catch(() => {});
    res.set('Set-Cookie', auth.cookieHeader(auth.issue(u.id), COOKIE_PATH, TTL_S));
    res.json({ ok: true });
  } catch (e) { console.error('clave definir', e.message); res.status(500).json({ error: 'db' }); }
});

/** Olvidé mi contraseña. Responde siempre igual: si dijera "ese mail no existe", cualquiera
 *  podría averiguar quién tiene cuenta. */
app.post('/api/clave/olvide', async (req, res) => {
  try {
    const email = String((req.body || {}).email || '').trim();
    if (email) {
      const u = await db.getUsuarioPorEmail(email);
      if (u) {
        const t = auth.tokenNuevo();
        await db.guardarToken(u.id, auth.tokenHash(t), 1);   // 1 hora: es un reseteo, no una invitación
        const msg = mail.recuperacion({ nombre: u.nombre, url: `${baseUrl(req)}/clave?t=${t}` });
        await mail.enviar(u.email, msg.subject, msg.text, msg.html);
      }
    }
    res.json({ ok: true });
  } catch (e) { console.error('clave olvide', e.message); res.json({ ok: true }); }
});

app.get('/auth/google', (req, res) => {
  // Absoluto: un relativo desde /auth/google resuelve a /auth/login, que no existe.
  if (!auth.googleActivo()) return res.redirect('/login?e=nogoogle');
  const st = auth.estadoNuevo();
  // El estado va en cookie de vida corta: sin esto, un tercero podría plantar un callback.
  res.set('Set-Cookie', `${auth.STATE_COOKIE}=${st}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
  res.redirect(auth.urlDeGoogle(redirectUri(req), st));
});

app.get('/auth/google/callback', async (req, res) => {
  const limpiarEstado = () => res.append('Set-Cookie', `${auth.STATE_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  try {
    if (!auth.googleActivo()) return res.redirect('/login?e=nogoogle');
    const enviado = String(req.query.state || '');
    const guardado = (req.headers.cookie || '').split(';').map(x => x.trim())
      .find(x => x.startsWith(auth.STATE_COOKIE + '='));
    const esperado = guardado ? decodeURIComponent(guardado.slice(auth.STATE_COOKIE.length + 1)) : '';
    if (!enviado || enviado !== esperado || !auth.estadoValido(enviado)) { limpiarEstado(); return res.redirect('/login?e=estado'); }
    if (!req.query.code) { limpiarEstado(); return res.redirect('/login?e=cancelado'); }

    const perfil = await auth.canjearCodigo(String(req.query.code), redirectUri(req));
    limpiarEstado();
    if (!perfil) return res.redirect('/login?e=google');

    const u = await db.getUsuarioPorEmail(perfil.email);
    // Acá está la diferencia con un alta libre: si el mail no fue dado de alta, no entra.
    if (!u) return res.redirect('/login?e=sinacceso&m=' + encodeURIComponent(perfil.email));

    db.tocarAcceso(u.id).catch(() => {});
    res.append('Set-Cookie', auth.cookieHeader(auth.issue(u.id), COOKIE_PATH, TTL_S));
    res.redirect('/');
  } catch (e) { console.error('google', e.message); limpiarEstado(); res.redirect('/login?e=google'); }
});

// Compuerta: todo lo demás (datos, acciones, board) requiere sesión válida Y un usuario vivo.
// La cookie lleva el uid, así que a partir de acá cada request sabe quién pide — que es la
// condición para poder validar el negocio activo contra sus permisos.
app.use(async (req, res, next) => {
  const tok = auth.readToken(auth.readCookie(req));
  if (tok && tok.uid) {
    try {
      const u = await db.getUsuario(tok.uid);
      // Un usuario desactivado o borrado pierde la sesión aunque la cookie siga firmada.
      if (u) { req.usuario = u; return next(); }
    } catch (e) { console.error('sesion', e.message); return res.status(500).json({ error: 'db' }); }
  }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'auth' });
  return res.redirect('login');
});

// Quién soy: lo usa el front para saber qué mostrar y qué esconder.
app.get('/api/yo', async (req, res) => {
  const u = req.usuario;
  // El negocio activo NO está resuelto todavía: esta ruta se registra antes de esa compuerta a
  // propósito, porque tiene que contestar aunque el usuario no tenga ningún negocio (es la que
  // manda al onboarding). Se resuelve acá en chico, con el mismo criterio, para poder informar
  // los permisos DEL negocio que se está mirando. Sin esto los permisos salían vacíos y el menú
  // le escondía TODO al operador, incluso lo suyo.
  let negocioId = null;
  try {
    const propios = (u.negocios || []).map(n => n.slug);
    const pedido = readMarca(req);
    const slug = auth.esAdmin(u) ? (pedido || 'cortafuego')
      : (pedido && propios.includes(pedido) ? pedido : propios[0]);
    if (slug) negocioId = await db.getProyectoId(slug);
  } catch (_) {}
  res.json({
    id: u.id, nombre: u.nombre, email: u.email,
    whatsapp: u.whatsapp || '', cargo: u.cargo || '',
    // No devolvemos el hash, sólo si existe: la pantalla necesita saber si pedir la actual.
    tiene_password: !!u.password_hash,
    admin: auth.esAdmin(u),
    // El front lo usa para mandar al onboarding antes de dejar entrar al panel.
    perfil_completo: !!u.perfil_completado_en,
    negocios: auth.esAdmin(u) ? 'todos' : (u.negocios || []).map(n => ({ slug: n.slug, rol: n.rol })),
    // Permisos EN EL NEGOCIO ACTIVO, para que el menú y las solapas no ofrezcan puertas que el
    // servidor va a cerrar. La decisión sigue siendo del servidor; esto es sólo no mentirle a
    // quien mira la pantalla.
    rol: auth.rolEn(u, negocioId),
    secciones: auth.seccionesDe(u, negocioId),
    configura: auth.puedeConfigurar(u, negocioId),
  });
});

/** Eco de cómo se va a interpretar el número. La salvaguarda real contra un mal parseo es que
 *  la persona lo vea antes de guardar. */
app.get('/api/telefono/eco', async (req, res) => {
  try {
    const v = String(req.query.v || '');
    const ok = !!tel.clave(v);
    // Avisar acá es mejor que fallar al guardar: lo ve mientras escribe.
    const enUso = ok ? await db.whatsappEnUso(v, req.usuario && req.usuario.id) : null;
    res.json({ lindo: tel.lindo(v), norm: tel.normalizar(v), ok, en_uso: !!enUso });
  } catch (e) { console.error('eco tel', e.message); res.status(500).json({ ok: false }); }
});

// Mi cuenta: lo completa la propia persona, no el admin. El WhatsApp lo tipea el dueño del
// número, que es quien lo sabe bien.
app.put('/api/mi-cuenta', async (req, res) => {
  try {
    const b = req.body || {};
    const nombre = String(b.nombre || '').trim();
    const whatsapp = String(b.whatsapp || '').trim();
    if (!nombre) return res.status(400).json({ error: 'datos', mensaje: 'Poné tu nombre.' });
    if (!whatsapp) return res.status(400).json({ error: 'datos', mensaje: 'Poné tu WhatsApp: por ahí te vamos a avisar.' });
    if (!tel.clave(whatsapp)) return res.status(400).json({ error: 'datos', mensaje: 'Ese número no parece válido. Revisalo.' });
    // Un número, un usuario: si estuviera en dos, un mensaje entrante sería de dueño desconocido.
    if (await db.whatsappEnUso(whatsapp, req.usuario.id)) {
      return res.status(409).json({ error: 'duplicado', mensaje: 'Ese número ya está cargado en otra cuenta. Si es tuyo, pedile al administrador que lo libere.' });
    }
    await db.completarPerfil(req.usuario.id, { nombre, whatsapp, cargo: String(b.cargo || '').trim() });
    res.json({ ok: true });
  } catch (e) { console.error('mi-cuenta', e.message); res.status(500).json({ error: 'db' }); }
});

// Contraseña propia: entrar con Google es cómodo, pero no todos lo quieren. El que prefiera
// una contraseña se la define acá, y a partir de ahí tiene las dos puertas.
app.put('/api/mi-cuenta/password', async (req, res) => {
  try {
    const b = req.body || {};
    const nueva = String(b.nueva || '');
    if (nueva.length < 8) {
      return res.status(400).json({ error: 'datos', mensaje: 'La contraseña necesita 8 caracteres o más.' });
    }
    // Si YA tiene una, hay que probar que la sabe: una sesión robada no debería alcanzar para
    // cambiarla. Si no tiene (entró con Google), la define directo.
    const u = await db.getUsuarioPorEmail(req.usuario.email);
    if (u && u.password_hash && !auth.verifyPassword(String(b.actual || ''), u.password_hash)) {
      return res.status(400).json({ error: 'actual', mensaje: 'La contraseña actual no coincide.' });
    }
    await db.actualizarUsuario(req.usuario.id, { password_hash: auth.hashPassword(nueva) });
    res.json({ ok: true });
  } catch (e) { console.error('mi-password', e.message); res.status(500).json({ error: 'db' }); }
});


// --- Marca activa (multi-tenant): cookie cf_marca -> negocio_id en req. Default cortafuego. ---
const MARCA_COOKIE = 'cf_marca';
function readMarca(req) {
  const c = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(MARCA_COOKIE + '='));
  return c ? decodeURIComponent(c.slice(MARCA_COOKIE.length + 1)) : '';
}
app.use(async (req, res, next) => {
  try {
    // ESTE es el punto que cerraba el agujero: antes se tomaba el slug de la cookie tal cual,
    // así que editarla en el navegador daba acceso al negocio de otro. Ahora se valida contra
    // los permisos del usuario. Al resolverse acá, las 67 rutas que usan req.negocioId quedan
    // cubiertas sin tocarlas una por una.
    const u = req.usuario;
    const admin = auth.esAdmin(u);
    const propios = (u.negocios || []).map(n => n.slug);
    const pedido = readMarca(req);

    let slug;
    if (admin) {
      slug = pedido || 'cortafuego';
    } else if (pedido && propios.includes(pedido)) {
      slug = pedido;
    } else if (propios.length) {
      slug = propios[0];               // pidió uno que no es suyo (o ninguno): cae en el primero propio
    } else {
      return res.status(403).json({ error: 'sin_negocio', mensaje: 'Tu usuario no tiene ningún negocio asignado.' });
    }

    let pid = await db.getProyectoId(slug);
    if (!pid && admin) { slug = 'cortafuego'; pid = await db.getProyectoId('cortafuego'); }
    if (!pid) return res.status(403).json({ error: 'sin_negocio' });

    req.negocio = slug; req.negocioId = pid;
    req.rol = auth.rolEn(u, pid);
    next();
  } catch (e) { console.error('marca', e.message); res.status(500).json({ error: 'marca' }); }
});

/* ── Secciones que alcanza el rol ──────────────────────────────────────────────────
 *
 * Un rol acotado —hoy `operador`— sólo llega a lo suyo, y eso se decide ACÁ y no en el menú:
 * esconder una entrada del menú no impide escribir la URL, y las 60 y pico de rutas de negocio
 * contestarían igual. Al resolverse junto al negocio, quedan cubiertas todas de una vez.
 *
 * Para los roles sin límite (admin, aprobador, editor) esto no hace nada: `seccionesDe` les
 * devuelve null y se sale en la primera línea. El riesgo de este filtro alcanza sólo al rol nuevo.
 *
 * Por eso mismo la lista es una ALLOWLIST y no una lista de prohibidas: una ruta que nadie mapeó
 * queda fuera del alcance del rol acotado en vez de quedar abierta por olvido. Si mañana el
 * operador necesita algo que no está acá, se agrega a mano y se ve lo que se está abriendo.
 */
const SECCION_DE_RUTA = [
  [/^\/api\/reservas/, 'reservas'],
  [/^\/api\/clientes/, 'clientes'],
  [/^\/api\/(whatsapp|inbox)/, 'whatsapp'],
  [/^\/api\/piezas/, 'instagram'],
  [/^\/api\/pauta|^\/api\/campanias/, 'pauta'],
  [/^\/api\/grafica/, 'grafica'],
  [/^\/api\/landing/, 'landing'],
  [/^\/api\/invitaciones|^\/api\/beneficios/, 'invitaciones'],
  [/^\/api\/biblioteca/, 'biblioteca'],
];
// Lo que necesita cualquiera para que el panel funcione: quién soy, qué negocios tengo, el
// selector, una miniatura. Negarlo no protege nada y deja la pantalla rota.
const RUTAS_COMUNES = /^\/api\/(yo|negocios|telefono|miniatura|logout|capacidades|status)/;

app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  const secciones = auth.seccionesDe(req.usuario, req.negocioId);
  if (secciones === null) return next();                 // rol sin límite: nada cambia
  if (RUTAS_COMUNES.test(req.path)) return next();
  const par = SECCION_DE_RUTA.find(([re]) => re.test(req.path));
  if (par && secciones.includes(par[1])) return next();
  return res.status(403).json({ error: 'sin_permiso', mensaje: 'Tu usuario no tiene acceso a esta sección.' });
});

// Compuertas reutilizables.
const soloAdmin = (req, res, next) =>
  auth.esAdmin(req.usuario) ? next() : res.status(403).json({ error: 'solo_admin' });
/** Turnos, capacidad, bloqueos, enlaces públicos: la forma del negocio, no su operación diaria. */
const soloConfigura = (req, res, next) =>
  auth.puedeConfigurar(req.usuario, req.negocioId)
    ? next() : res.status(403).json({ error: 'sin_permiso', mensaje: 'Tu usuario no puede cambiar la configuración.' });
// Aprobar / rechazar / publicar: la compuerta humana de la plataforma.
const soloAprobador = (req, res, next) =>
  auth.puedeAprobar(req.usuario, req.negocioId) ? next() : res.status(403).json({ error: 'sin_permiso' });

// Lista de marcas (para el selector) + cuál está activa en esta sesión.
// --- Usuarios (solo admin) --------------------------------------------------------
app.get('/api/usuarios', soloAdmin, async (req, res) => {
  try { res.json({ usuarios: await db.getUsuarios() }); }
  catch (e) { console.error('usuarios', e.message); res.status(500).json({ error: 'db' }); }
});

app.post('/api/usuarios', soloAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const email = String(b.email || '').trim();
    const nombre = String(b.nombre || '').trim();
    const pw = String(b.password || '');
    if (!email || !nombre) {
      return res.status(400).json({ error: 'datos', mensaje: 'Hacen falta el nombre y el email.' });
    }
    // La contraseña es OPCIONAL: con el SSO andando, un usuario de negocio entra con Google y
    // nunca elige una. Sin hash, verifyPassword() devuelve false y esa vía simplemente no existe
    // para él. El admin puede ponerle una después si hace falta.
    if (pw && pw.length < 8) {
      return res.status(400).json({ error: 'datos', mensaje: 'La contraseña necesita 8 caracteres o más.' });
    }
    if (b.whatsapp && await db.whatsappEnUso(b.whatsapp, null)) {
      return res.status(409).json({ error: 'duplicado', mensaje: 'Ese WhatsApp ya está cargado en otra cuenta.' });
    }
    const id = await db.crearUsuario({
      email, nombre,
      password_hash: pw ? auth.hashPassword(pw) : null,
      rol_plataforma: b.rol_plataforma === 'admin' ? 'admin' : 'usuario',
      telegram_chat_id: b.telegram_chat_id, whatsapp: b.whatsapp,
    });
    if (Array.isArray(b.negocios)) await db.setNegociosDeUsuario(id, b.negocios);

    // Invitación: best-effort. Si el mail falla, el usuario YA quedó creado y con acceso —
    // lo que no puede pasar es que un problema de correo haga fracasar el alta.
    let invitacion = { ok: false, motivo: 'no_solicitada' };
    if (b.invitar !== false) {
      const slugs = (await db.getNegocios())
        .filter(n => (b.negocios || []).some(x => x.negocio_id === n.id))
        .map(n => n.nombre);
      // 7 días para la invitación: es un alta, no una urgencia.
      const t = auth.tokenNuevo();
      await db.guardarToken(id, auth.tokenHash(t), 24 * 7);
      const msg = mail.invitacion({ nombre, negocios: slugs, urlClave: `${baseUrl(req)}/clave?t=${t}` });
      invitacion = await mail.enviar(email, msg.subject, msg.text, msg.html);
      if (invitacion.ok) await db.marcarInvitado(id);
    }
    res.json({ ok: true, id, invitacion });
  } catch (e) {
    if (String(e.message).includes('idx_usuario_email')) {
      return res.status(409).json({ error: 'duplicado', mensaje: 'Ya existe un usuario con ese email.' });
    }
    console.error('crear usuario', e.message); res.status(500).json({ error: 'db' });
  }
});

// Reenviar la invitación: para el que nunca entró, o si el mail se perdió.
// OJO: tiene que quedar DESPUÉS de la declaración de soloAdmin — `const` no se hoistea y el
// proceso muere al arrancar. `node --check` no lo detecta: es error de ejecución, no de sintaxis.
app.post('/api/usuarios/:id/invitar', soloAdmin, async (req, res) => {
  try {
    const u = await db.getUsuario(String(req.params.id));
    if (!u) return res.status(404).json({ error: 'no_existe' });
    const t = auth.tokenNuevo();
    await db.guardarToken(u.id, auth.tokenHash(t), 24 * 7);   // reenviar invalida el enlace anterior
    const msg = mail.invitacion({ nombre: u.nombre, negocios: (u.negocios || []).map(n => n.slug),
                                  urlClave: `${baseUrl(req)}/clave?t=${t}` });
    const r = await mail.enviar(u.email, msg.subject, msg.text, msg.html);
    if (r.ok) await db.marcarInvitado(u.id);
    res.json(r.ok ? { ok: true } : { error: 'mail', mensaje: 'No se pudo enviar: ' + r.motivo });
  } catch (e) { console.error('invitar', e.message); res.status(500).json({ error: 'db' }); }
});

app.put('/api/usuarios/:id', soloAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const id = String(req.params.id);
    // Un admin no puede quitarse a sí mismo el rol ni desactivarse: sería quedarse afuera.
    if (id === req.usuario.id && (b.rol_plataforma === 'usuario' || b.activo === false)) {
      return res.status(400).json({ error: 'auto', mensaje: 'No podés quitarte a vos mismo el acceso de administrador.' });
    }
    const pw = String(b.password || '');
    if (pw && pw.length < 8) return res.status(400).json({ error: 'datos', mensaje: 'La contraseña necesita 8 caracteres o más.' });
    if (b.whatsapp && await db.whatsappEnUso(b.whatsapp, id)) {
      return res.status(409).json({ error: 'duplicado', mensaje: 'Ese WhatsApp ya está cargado en otra cuenta.' });
    }
    await db.actualizarUsuario(id, {
      nombre: b.nombre, rol_plataforma: b.rol_plataforma,
      telegram_chat_id: b.telegram_chat_id, whatsapp: b.whatsapp, activo: b.activo,
      password_hash: pw ? auth.hashPassword(pw) : undefined,
    });
    if (Array.isArray(b.negocios)) await db.setNegociosDeUsuario(id, b.negocios);
    res.json({ ok: true });
  } catch (e) { console.error('editar usuario', e.message); res.status(500).json({ error: 'db' }); }
});

app.get('/api/negocios', async (req, res) => {
  try {
    // Un usuario de negocio sólo ve los suyos en el selector.
    const admin = auth.esAdmin(req.usuario);
    const propios = new Set((req.usuario.negocios || []).map(n => n.slug));
    const negocios = (await db.getNegocios())
      .filter(m => admin || propios.has(m.slug))
      // `id` lo necesita la pantalla de usuarios para asignar negocios. Es aditivo: los demás
      // consumidores siguen leyendo por slug.
      // `ig_handle` lo usa la previsualización de una publicación: sin la cuenta, el simulacro
      // de Instagram no se parece a Instagram.
      .map(m => ({ id: m.id, slug: m.slug, nombre: m.nombre, activo: m.activo, logo: m.logo,
                   prefijo: m.prefijo, ig_handle: m.ig_handle }));
    res.json({ negocios, activa: req.negocio });
  } catch (e) { console.error('marcas', e.message); res.status(500).json({ error: 'db' }); }
});

// Dashboard de la Agencia: todos los proyectos con descripción + indicadores (no scopeado a una marca).
app.get('/api/agencia', soloAdmin, async (req, res) => {
  try { res.json(await db.getResumenAgencia()); }
  catch (e) { console.error('agencia', e.message); res.status(500).json({ error: 'db' }); }
});

// Cambia la marca activa de la sesión (valida contra las marcas conocidas).
app.post('/api/negocio', async (req, res) => {
  const slug = String((req.body && req.body.slug) || '');
  const ok = (await db.getNegocios()).some(m => m.slug === slug);
  if (!ok) return res.status(400).json({ ok: false, error: 'negocio_invalido' });
  res.set('Set-Cookie', `${MARCA_COOKIE}=${encodeURIComponent(slug)}; Path=${COOKIE_PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=${TTL_S}`);
  res.json({ ok: true });
});

// Llama al webhook de n8n y devuelve el status HTTP. Timeout amplio: el publish sube media y poolea.
// Reintenta ante fallo de RED/DNS (el hostname de n8n resuelve intermitentemente desde el
// contenedor -> EAI_AGAIN / "fetch failed"). No reintenta si n8n responde un status HTTP
// (eso no lanza): un rechazo real se respeta. Sólo los errores de conexión se reintentan.
async function callWebhook(url, tries = 5) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(90000) });
      return r.status;
    } catch (e) {
      lastErr = e;
      await new Promise(res => setTimeout(res, 350 * (i + 1)));
    }
  }
  throw lastErr;
}

app.get('/api/piezas', async (req, res) => {
  try {
    const canal = ['instagram', 'aviso'].includes(req.query.canal) ? req.query.canal : undefined;
    res.json(await db.getPiezas(canal, req.negocioId));
  } catch (e) { console.error('piezas', e.message); res.status(500).json({ error: 'db' }); }
});

app.get('/api/requerimientos', async (req, res) => {
  try { res.json(await db.getRequerimientos(req.negocioId)); }
  catch (e) { console.error('requerimientos', e.message); res.status(500).json({ error: 'db' }); }
});

app.get('/api/status', async (req, res) => {
  try { res.json(await db.getStatus(req.negocioId)); }
  catch (e) { console.error('status', e.message); res.status(500).json({ error: 'db' }); }
});

// Sala de máquinas: pulso del motor (pipeline agregado + latido de procesos). No scopeado a una marca.
app.get('/api/maquinas', soloAdmin, async (req, res) => {
  try { res.json(await db.getMaquinas()); }
  catch (e) { console.error('maquinas', e.message); res.status(500).json({ error: 'db' }); }
});

// Perfil del proyecto (registro de marca, por marca activa). Lo consume el creativo.
// Capacidades de la marca activa: qué funcionalidades usa (habilitada) y si están configuradas.
app.get('/api/capacidades', async (req, res) => {
  try { res.json(await db.getCapacidades(req.negocioId)); }
  catch (e) { console.error('capacidades', e.message); res.status(500).json({ error: 'db' }); }
});
// Generar/regenerar el estilo, y el manual de marca (jobs del creativo).
app.post('/api/estilo/generar', async (req, res) => {
  try {
    const r = await db.pedirGeneracion(req.negocioId, 'estilo');
    res.status(r.ok ? 200 : 409).json(r);
  } catch (e) { console.error('estilo-gen', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
app.post('/api/manual/generar', async (req, res) => {
  try {
    const r = await db.pedirGeneracion(req.negocioId, 'manual');
    res.status(r.ok ? 200 : 409).json(r);
  } catch (e) { console.error('manual-gen', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
app.get('/api/generacion', async (req, res) => {
  try { res.json(await db.getGeneracion(req.negocioId)); }
  catch (e) { console.error('generacion', e.message); res.status(500).json({ error: 'db' }); }
});

// --- Gráfica: material promocional (folletos, afiches, vía pública) ---
app.get('/api/grafica/formatos', (req, res) => res.json(db.FORMATOS));
app.get('/api/grafica', async (req, res) => {
  try {
    const descartadas = req.query.descartadas === '1';
    const [piezas, ocultas] = await Promise.all([
      db.getGraficas(req.negocioId, { descartadas }),
      db.contarGraficasDescartadas(req.negocioId),
    ]);
    // La cuenta viaja siempre: es lo que permite ofrecer "ver las descartadas" sin traerlas.
    res.json({ piezas, descartadas: ocultas });
  } catch (e) { console.error('grafica', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/grafica/:id', async (req, res) => {
  try {
    const g = await db.getGrafica(req.negocioId, req.params.id);
    if (!g) return res.status(404).json({ error: 'no_existe' });
    res.json(g);
  } catch (e) { console.error('grafica-get', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/grafica', async (req, res) => {
  try {
    const r = await db.crearGrafica(req.negocioId, req.body || {});
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) { console.error('grafica-crear', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
// Iterar: nueva versión con la instrucción de cambio (parte del diseño anterior).
// Renombrar: no genera versión ni toca el diseño.
app.post('/api/grafica/:id/nombre', async (req, res) => {
  try { res.json(await db.renombrarGrafica(req.negocioId, req.params.id, (req.body || {}).nombre)); }
  catch (e) { console.error('grafica-nombre', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
// Reencuadre de la foto: instantáneo y sin director de arte.
app.post('/api/grafica/:id/encuadre', async (req, res) => {
  try { res.json(await db.ajustarEncuadre(req.negocioId, req.params.id, req.body || {})); }
  catch (e) { console.error('grafica-encuadre', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
app.post('/api/grafica/:id/iterar', async (req, res) => {
  try {
    const r = await db.iterarGrafica(req.negocioId, req.params.id, req.body || {});
    res.status(r.ok ? 200 : 409).json(r);
  } catch (e) { console.error('grafica-iterar', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
// Duplicar: una pieza nueva igual a otra, con otro nombre. No pide aprobador — crear un
// borrador no publica nada; lo que sí la pide es aprobarlo.
app.post('/api/grafica/:id/duplicar', async (req, res) => {
  try {
    const r = await db.duplicarGrafica(req.negocioId, req.params.id, (req.body || {}).nombre);
    res.status(r.ok ? 200 : 404).json(r);
  } catch (e) { console.error('grafica-duplicar', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
app.post('/api/grafica/:id/estado', soloAprobador, async (req, res) => {
  try { res.json(await db.estadoGrafica(req.negocioId, req.params.id, (req.body || {}).estado)); }
  catch (e) { console.error('grafica-estado', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
// Fondo subido desde disco para una pieza.
app.post('/api/grafica/fondo', async (req, res) => {
  try {
    const { mediaPath } = await guardarMaterialDisco(req.body, path.posix.join('grafica', req.negocio));
    res.json({ ok: true, url: `https://${req.get('host')}/media/` + mediaPath.split('/').map(encodeURIComponent).join('/') });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'upload' }); }
});

// Salud del sistema: última verificación de integridad (cron cada 30 min).
app.get('/api/verificacion', soloAdmin, async (req, res) => {
  try { res.json(await db.getVerificacion() || { chequeos: [], cuando: null }); }
  catch (e) { console.error('verificacion', e.message); res.status(500).json({ error: 'db' }); }
});

app.get('/api/salud-externa', soloAdmin, async (req, res) => {
  try { res.json(await db.getSaludExterna() || { chequeos: [], cuando: null }); }
  catch (e) { console.error('salud externa', e.message); res.status(500).json({ error: 'db' }); }
});

// Lente de Instagram: config de PLATAFORMA (la agencia, no una marca). El token se guarda
// cifrado y es write-only: nunca vuelve al navegador (solo decimos si está cargado).
app.get('/api/plataforma/lente', soloAdmin, async (req, res) => {
  try { res.json(await db.getLente()); }
  catch (e) { console.error('lente', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/plataforma/lente', soloAdmin, async (req, res) => {
  try {
    const r = await db.guardarLente(req.body || {});
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) { console.error('lente-set', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
// Probar la lente contra Instagram: confirma que el token anda ANTES de que falle un alta.
app.post('/api/plataforma/lente/probar', soloAdmin, async (req, res) => {
  try {
    const { ig_lente_id } = await db.getLente();
    const tok = await db.getLenteToken();
    if (!ig_lente_id || !tok) return res.json({ ok: false, error: 'Falta la cuenta o el token' });
    const r = await fetch(`https://graph.facebook.com/v21.0/${ig_lente_id}` +
      `?fields=username,followers_count&access_token=${encodeURIComponent(tok)}`).then(x => x.json());
    if (r.error) return res.json({ ok: false, error: String(r.error.message).slice(0, 140) });
    res.json({ ok: true, username: r.username, followers: r.followers_count });
  } catch (e) { res.json({ ok: false, error: 'No se pudo consultar a Instagram' }); }
});

// Descubrimiento: analizar la presencia digital pública de una marca que todavía no existe,
// para pre-cargar el wizard. El análisis lo hace un job (worker); acá solo encolamos y consultamos.
app.post('/api/negocios/descubrir', soloAdmin, async (req, res) => {
  try {
    const r = await db.crearDescubrimiento(req.body || {});
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) { console.error('descubrir', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
app.get('/api/negocios/descubrir/:id', soloAdmin, async (req, res) => {
  try {
    const d = await db.getDescubrimiento(req.params.id);
    if (!d) return res.status(404).json({ error: 'no_existe' });
    res.json(d);
  } catch (e) { console.error('descubrir-get', e.message); res.status(500).json({ error: 'db' }); }
});

// Alta de marca (wizard "Sumá una marca").
app.post('/api/negocios/crear', soloAdmin, async (req, res) => {
  try {
    const r = await db.crearNegocio(req.body || {});
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) { console.error('crear-marca', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// Grilla de agencia: todas las marcas y qué tiene configurada cada una (cross-marca).
app.get('/api/capacidades/todas', soloAdmin, async (req, res) => {
  try { res.json(await db.getCapacidadesTodas()); }
  catch (e) { console.error('capacidades-todas', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/capacidades/:cap', soloAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const r = await db.setCapacidad(req.negocioId, req.params.cap, { habilitada: !!b.habilitada, config: b.config });
    res.status(r.ok ? 200 : 409).json(r);
  } catch (e) { console.error('capacidad-set', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// --- WhatsApp del negocio (v2.0 / F5d) ----------------------------------------------------
app.get('/api/whatsapp/config', soloConfigura, async (req, res) => {
  try { res.json(await db.getWhatsappNegocio(req.negocioId) || {}); }
  catch (e) { console.error('wa config', e.message); res.status(500).json({ error: 'db' }); }
});
app.put('/api/whatsapp/config', soloConfigura, async (req, res) => {
  try { res.json(await db.guardarWhatsappNegocio(req.negocioId, req.body || {})); }
  catch (e) {
    if (e.code === 'no_enc_key') return res.status(409).json({ ok: false, error: e.code });
    console.error('wa guardar', e.message); res.status(500).json({ ok: false, error: 'db' });
  }
});
app.post('/api/whatsapp/verificar', soloConfigura, async (req, res) => {
  try { res.json(await db.verificarWhatsappNegocio(req.negocioId)); }
  catch (e) { console.error('wa verificar', e.message); res.status(500).json({ error: 'db' }); }
});

// --- Canal de WhatsApp: configurador e inbox (v2.0 / F5f) ---------------------------------
app.get('/api/whatsapp/canal', soloConfigura, async (req, res) => {
  try {
    res.json({ config: await db.getCanalWhatsapp(req.negocioId), disponibles: db.CAPS_BOT });
  } catch (e) { console.error('wa canal', e.message); res.status(500).json({ error: 'db' }); }
});
app.put('/api/whatsapp/canal', soloConfigura, async (req, res) => {
  try { res.json(await db.guardarCanalWhatsapp(req.negocioId, req.body || {})); }
  catch (e) { console.error('wa canal guardar', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// Borradores de respuestas frecuentes. El modelo pone las PREGUNTAS (las conoce del rubro) y sólo
// contesta las que puede fundar en datos del negocio; el resto las deja vacías, que es la forma de
// mostrarle a Fer qué falta cargar. No se guarda nada acá: eso lo decide una persona en la pantalla.
app.post('/api/whatsapp/faq/sugerir', soloConfigura, async (req, res) => {
  try {
    if (!faq.disponible()) return res.status(503).json({ error: 'sin_clave' });
    res.json({ entradas: await faq.sugerir(await db.fichaNegocio(req.negocioId)) || [] });
  } catch (e) { console.error('faq sugerir', e.message); res.status(500).json({ error: 'ia' }); }
});

// --- Invitaciones (v2.0 / F6) --------------------------------------------------------------
app.get('/api/invitaciones/beneficios', async (req, res) => {
  try {
    const bs = await db.getBeneficios(req.negocioId);
    res.json({
      // El texto se arma en el servidor y no en la pantalla: el mismo beneficio se muestra igual
      // en el panel, en la página pública y en WhatsApp, y hay una sola versión de esa frase.
      beneficios: bs.map(b => ({ ...b, texto: db.textoBeneficio(b) })),
      tipos: db.TIPOS_BENEFICIO,
      turnos: (await db.getTurnos(req.negocioId)).filter(t => t.activo),
    });
  } catch (e) { console.error('beneficios', e.message); res.status(500).json({ error: 'db' }); }
});

const guardarBen = async (req, res) => {
  try {
    const b = await db.guardarBeneficio(req.negocioId, req.params.id || null, req.body || {});
    res.json({ ok: true, beneficio: b });
  } catch (e) {
    // El motivo va al frente: "no se pudo guardar" obliga a adivinar cuál de los campos falló.
    const msg = { falta_nombre: 'Poné un nombre.', tipo_invalido: 'Elegí un tipo.',
                  valor_invalido: 'El valor no es válido (el porcentaje no puede pasar de 100).',
                  no_encontrado: 'Ese beneficio no existe.' }[e.code];
    if (msg) return res.status(400).json({ ok: false, mensaje: msg });
    console.error('beneficio guardar', e.message); res.status(500).json({ ok: false, mensaje: 'Error del servidor.' });
  }
};
app.post('/api/invitaciones/beneficios', guardarBen);
app.put('/api/invitaciones/beneficios/:id', guardarBen);

// Ver cómo va a quedar la invitación ANTES de emitir códigos e imprimirlos. Devuelve lo mismo
// que el pase real, armado desde el beneficio, con un código de mentira bien marcado: descubrir
// que el frente o las condiciones estaban mal después de la tirada sale caro.
// El detrás del número de "reservadas": quiénes son y en qué estado están.
app.get('/api/invitaciones/beneficios/:id/reservas', async (req, res) => {
  try { res.json({ reservas: await db.reservasDeBeneficio(req.negocioId, String(req.params.id)) }); }
  catch (e) { console.error('reservas beneficio', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/invitaciones/beneficios/:id/muestra', async (req, res) => {
  try {
    const m = await db.muestraBeneficio(req.negocioId, String(req.params.id));
    if (!m) return res.status(404).json({ ok: false, mensaje: 'Ese beneficio no existe.' });
    res.json(m);
  } catch (e) { console.error('muestra beneficio', e.message); res.status(500).json({ ok: false }); }
});
app.get('/pase/muestra/:id', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'publico', 'pase.html'));
});

app.get('/api/invitaciones/piezas', async (req, res) => {
  try { res.json({ piezas: await db.piezasPublicadas(req.negocioId) }); }
  catch (e) { console.error('piezas', e.message); res.status(500).json({ error: 'db' }); }
});

app.get('/api/invitaciones', async (req, res) => {
  try {
    const is = await db.getInvitaciones(req.negocioId, { beneficio_id: req.query.beneficio_id });
    res.json({ invitaciones: is.map(i => ({ ...i, texto: db.textoBeneficio(i) })) });
  } catch (e) { console.error('invitaciones', e.message); res.status(500).json({ error: 'db' }); }
});

app.post('/api/invitaciones/emitir', async (req, res) => {
  try {
    res.json({ ok: true, invitaciones: await db.emitirInvitaciones(req.negocioId, req.body || {}) });
  } catch (e) {
    if (e.code === 'beneficio_invalido') return res.status(400).json({ ok: false, mensaje: 'Elegí un beneficio.' });
    if (e.code === 'vence_pasado') return res.status(400).json({ ok: false,
      mensaje: 'Esa fecha de vencimiento ya pasó: los códigos nacerían vencidos.' });
    console.error('emitir', e.message); res.status(500).json({ ok: false, mensaje: 'Error del servidor.' });
  }
});

app.post('/api/invitaciones/:id/anular', async (req, res) => {
  try { res.json(await db.anularInvitacion(req.negocioId, req.params.id)); }
  catch (e) { console.error('anular', e.message); res.status(500).json({ ok: false }); }
});

app.get('/api/whatsapp/inbox', async (req, res) => {
  try { res.json({ conversaciones: await db.getInbox(req.negocioId) }); }
  catch (e) { console.error('wa inbox', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/whatsapp/inbox/:waId', async (req, res) => {
  try { res.json({ mensajes: await db.getConversacionInbox(req.negocioId, req.params.waId) }); }
  catch (e) { console.error('wa conversacion', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/whatsapp/inbox/:waId/atendido', async (req, res) => {
  try { res.json(await db.marcarAtendido(req.negocioId, req.params.waId)); }
  catch (e) { console.error('wa atendido', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
// Cerrar: la conversación deja de esperar a una persona. Es explícito y no se dispara al abrir el
// hilo — el caso típico es "ya le contesté por el otro número", que el panel no tiene forma de ver.
app.post('/api/whatsapp/inbox/:waId/cerrar', async (req, res) => {
  try { res.json({ ok: await db.cerrarConversacion(req.negocioId, req.params.waId) }); }
  catch (e) { console.error('wa cerrar', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
// Responder a mano. Sólo funciona DENTRO de la ventana de 24 h; fuera de ella Meta exige
// plantilla, y devolvemos el motivo para que la pantalla lo pueda decir.
app.post('/api/whatsapp/inbox/:waId/responder', async (req, res) => {
  try {
    const texto = String((req.body || {}).texto || '').trim();
    if (!texto) return res.status(400).json({ ok: false, error: 'sin_texto' });
    const cfgWa = await db.getWhatsappNegocio(req.negocioId, true);
    if (!cfgWa || !cfgWa.wa_phone_id || !cfgWa.token) {
      return res.status(409).json({ ok: false, error: 'sin_numero' });
    }
    const r = await wa.enviarTexto(req.params.waId, texto,
      { phone_id: cfgWa.wa_phone_id, token: cfgWa.token });
    await db.logWhatsapp({
      direccion: 'saliente', wa_id: req.params.waId, usuario_id: req.usuario.id,
      negocio_id: req.negocioId, mensaje_id: r.id, tipo: 'text', texto,
      estado: r.ok ? 'enviado' : 'error',
    });
    if (r.ok) await db.marcarAtendido(req.negocioId, req.params.waId);
    res.status(r.ok ? 200 : 409).json(r.ok ? { ok: true } : { ok: false, error: 'envio', detalle: r.motivo });
  } catch (e) { console.error('wa responder', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// --- Avisos de reserva por WhatsApp (v2.0 / F5c) ------------------------------------------
// NUNCA en el camino crítico: la reserva ya está tomada cuando esto corre. Si WhatsApp falla, se
// registra y se sigue — perder el aviso es molesto, perder la reserva es grave.
const DIAS_SEM = ['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
const MESES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
function cuandoLegible(fecha, turno, hora) {
  const d = new Date(fecha + 'T12:00:00');
  return `${DIAS_SEM[d.getDay()]} ${d.getDate()} de ${MESES[d.getMonth()]}, ${turno} ${hora}`;
}
const UNI_PLUR = { personas:'personas', cubiertos:'cubiertos', canchas:'canchas',
                   mesas:'mesas', lugares:'lugares', cupos:'cupos' };

/**
 * Confirmación al cliente en forma de tarjeta. Si no tenemos su teléfono no hay a dónde mandarla,
 * y si el negocio no tiene WhatsApp propio tampoco: en los dos casos se cae al aviso de texto,
 * que ya sabe manejar esas faltas.
 */
async function confirmarConTarjeta(reservaId) {
  try {
    const r = await db.datosParaAviso(reservaId);
    if (!r || !r.cliente_telefono) return avisarReserva(reservaId, 'cliente');
    // El teléfono que cargó el cliente en la web viene sin país ("1164338963"): a WhatsApp hay
    // que darle el número completo o el envío se pierde sin decir a quién.
    const waId = tel.normalizar(r.cliente_telefono);
    if (!waId) return avisarReserva(reservaId, 'cliente');
    await db.pedirTarjeta(r.negocio_id, reservaId, waId);
  } catch (e) {
    console.error('confirmar con tarjeta', e.message);
    avisarReserva(reservaId, 'cliente');
  }
}

async function avisarReserva(reservaId, quien) {
  try {
    const r = await db.datosParaAviso(reservaId);
    if (!r) return;
    const cuando = cuandoLegible(r.fecha, r.turno, r.hora_desde);
    const cantidad = `${r.cantidad} ${UNI_PLUR[r.unidad] || 'personas'}`;
    let envios = [], numeros = [];
    // Las plantillas están dadas de alta en la cuenta DEL NEGOCIO, no en la de la agencia: una
    // plantilla de WhatsApp pertenece a una WABA y no existe fuera de ella. Mandando desde el
    // número de ClaUsina, Meta contesta "Template name does not exist in the translation" y el
    // aviso se pierde entero. Pasó de verdad: las reservas que entraban por la web no le avisaban
    // a nadie, y aparecían recién cuando alguien miraba el panel de casualidad.
    const cfgNeg = await db.getWhatsappNegocio(r.negocio_id, true);
    if (!cfgNeg || !cfgNeg.wa_phone_id || !cfgNeg.token) {
      console.log(`aviso ${quien} reserva ${reservaId}: el negocio no tiene WhatsApp propio`);
      return;
    }
    const emisor = { phone_id: cfgNeg.wa_phone_id, token: cfgNeg.token };
    if (quien === 'negocio') {
      // Si el negocio eligió a qué números avisar, van ahí y sólo ahí. Si no, a sus usuarios.
      const elegidos = String(r.whatsapp_aviso || '').split(',').map(s => s.trim()).filter(Boolean);
      const dest = elegidos.length ? elegidos.map(n => ({ whatsapp: n }))
                                   : await db.destinatariosAviso(r.negocio_id);
      numeros = dest.map(u => u.whatsapp);
      // reserva_aviso dice el estado real ("confirmada" o "pendiente de confirmación"). La vieja
      // reserva_nueva tenía "Queda pendiente de confirmación" fijo en el texto, y con
      // auto-confirmar le decía al local que una reserva ya confirmada estaba pendiente.
      // Mientras reserva_aviso no esté aprobada en la WABA del negocio, Meta la rechaza al
      // enviar y se cae a la vieja: el aviso no se corta.
      const estadoTxt = r.estado === 'confirmada' ? 'confirmada' : 'pendiente de confirmación';
      envios = dest.map(async u => {
        const x = await wa.enviarPlantilla(u.whatsapp, 'reserva_aviso',
          [r.negocio, r.cliente || 'sin nombre', cuando, cantidad, estadoTxt], 'es_AR', emisor);
        return x.ok ? x : wa.enviarPlantilla(u.whatsapp, 'reserva_nueva',
          [r.negocio, r.cliente || 'sin nombre', cuando, cantidad], 'es_AR', emisor);
      });
    } else if (quien === 'cliente' && r.cliente_telefono) {
      // Al cliente final se le escribe desde el número DEL NEGOCIO: tiene que ver el nombre del
      // lugar donde reservó. Mandarle un mensaje de "ClaUsina" a un comensal es la forma más
      // rápida de que lo reporte.
      numeros = [r.cliente_telefono];
      envios = [wa.enviarPlantilla(r.cliente_telefono, 'reserva_confirmada',
        [r.negocio, cuando, cantidad], 'es_AR', emisor)];
    }
    if (!envios.length) { console.log(`aviso ${quien} reserva ${reservaId}: sin destinatarios`); return; }
    const res = await Promise.all(envios);
    // Se registra cada envío con su wamid: es lo que permite que el webhook después diga si se
    // entregó. Sin esto, un aviso aceptado por Meta y nunca entregado no dejaba rastro.
    for (const [i, x] of res.entries()) {
      await db.logWhatsapp({
        direccion: 'saliente', wa_id: tel.normalizar(numeros[i]), negocio_id: r.negocio_id,
        mensaje_id: x.id || null, tipo: 'template',
        texto: `${quien === 'negocio' ? 'aviso de reserva al local' : 'confirmación de reserva'} · ${cuando} · ${cantidad}`,
        estado: x.ok ? 'enviado' : 'error', error: x.ok ? null : x.motivo,
      });
    }
    const fallas = res.filter(x => !x.ok).map(x => x.motivo);
    console.log(`aviso ${quien} reserva ${reservaId}: ${res.filter(x => x.ok).length}/${res.length} enviados` +
      (fallas.length ? ` — fallas: ${fallas.join(' | ')}` : ''));
  } catch (e) { console.error('avisarReserva', e.message); }
}

// El mail al local va aparte del WhatsApp a propósito: es su respaldo, así que no puede depender
// de que el negocio tenga WhatsApp andando. Va a la casilla configurada en Reservas, no a todos
// los usuarios del panel.
async function avisarReservaMail(reservaId) {
  try {
    const r = await db.datosParaAviso(reservaId);
    if (!r || !r.email_aviso) return;
    const m = mail.reservaNueva({
      negocio: r.negocio, cuando: cuandoLegible(r.fecha, r.turno, r.hora_desde),
      cantidad: `${r.cantidad} ${UNI_PLUR[r.unidad] || 'personas'}`,
      confirmada: r.estado === 'confirmada', cliente: r.cliente, telefono: r.cliente_telefono,
      email: r.cliente_email, notas: r.notas, canal: r.canal,
    });
    const res = await mail.enviar(r.email_aviso, m.subject, m.text, m.html);
    console.log(`aviso mail reserva ${reservaId}: ${res.ok ? 'enviado' : 'falló — ' + res.motivo}`);
  } catch (e) { console.error('avisarReservaMail', e.message); }
}

// --- Reservas (v2.0 / F4) ---------------------------------------------------------------
const RES_ERR = new Set(['cantidad_fuera','fecha_invalida','turno_invalido',
  'turno_no_aplica','muy_pronto','muy_lejos','bloqueado','sin_lugar','sin_cliente',
  'cliente_invalido','sin_nombre','sin_dias','horario_invalido','ya_bloqueado','con_reservas',
  'estado_invalido','wa_aviso_invalido','wa_aviso_propio']);
const resError = (res, e, donde) => {
  if (RES_ERR.has(e.code)) return res.status(409).json({ ok: false, error: e.code, detalle: e.detalle });
  console.error(donde, e.message);
  return res.status(500).json({ ok: false, error: 'db' });
};
const hoyISO = () => new Date().toISOString().slice(0, 10);
const masDias = (iso, n) => new Date(Date.parse(iso + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
// Ventana pedida, acotada: una consulta de dos años se convierte en un cálculo enorme por gusto.
function rango(req, porDefecto = 42) {
  const desde = /^\d{4}-\d{2}-\d{2}$/.test(req.query.desde || '') ? req.query.desde : hoyISO();
  let hasta = /^\d{4}-\d{2}-\d{2}$/.test(req.query.hasta || '') ? req.query.hasta : masDias(desde, porDefecto);
  if (hasta > masDias(desde, 366)) hasta = masDias(desde, 366);
  if (hasta < desde) hasta = desde;
  return { desde, hasta };
}

app.get('/api/reservas/config', async (req, res) => {
  try {
    const [cfg, turnos] = await Promise.all([db.getConfigReservas(req.negocioId), db.getTurnos(req.negocioId)]);
    res.json({ config: cfg, turnos, unidades: db.UNIDADES });
  } catch (e) { console.error('reservas-config', e.message); res.status(500).json({ error: 'db' }); }
});
app.put('/api/reservas/config', soloConfigura, async (req, res) => {
  try { res.json(await db.guardarConfigReservas(req.negocioId, req.body || {}, auth.esAdmin(req.usuario))); }
  catch (e) { resError(res, e, 'guardar config reservas'); }
});
app.post('/api/reservas/turnos', soloConfigura, async (req, res) => {
  try { res.json(await db.guardarTurno(req.negocioId, null, req.body || {})); }
  catch (e) { resError(res, e, 'crear turno'); }
});
app.put('/api/reservas/turnos/:id', soloConfigura, async (req, res) => {
  try {
    const r = await db.guardarTurno(req.negocioId, req.params.id, req.body || {});
    res.status(r.ok ? 200 : 404).json(r);
  } catch (e) { resError(res, e, 'editar turno'); }
});
app.delete('/api/reservas/turnos/:id', soloConfigura, async (req, res) => {
  try {
    const r = await db.borrarTurno(req.negocioId, req.params.id);
    res.status(r.ok ? 200 : 404).json(r);
  } catch (e) { resError(res, e, 'borrar turno'); }
});

app.put('/api/landing/expone', async (req, res) => {
  try { res.json(await db.guardarQueExponeLanding(req.negocioId, req.body || {})); }
  catch (e) {
    if (e.code === 'sin_landing') return res.status(409).json({ ok: false, error: e.code });
    console.error('landing expone', e.message); res.status(500).json({ ok: false, error: 'db' });
  }
});

// --- Enlaces de acción (v2.0 / F5) -------------------------------------------------------
app.get('/api/acciones', soloConfigura, async (req, res) => {
  try { res.json({ links: await db.getLinks(req.negocioId), piezas: await db.getPiezasParaAccion(req.negocioId) }); }
  catch (e) { console.error('acciones', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/acciones', soloConfigura, async (req, res) => {
  try { res.json(await db.crearLink(req.negocioId, req.body || {})); }
  catch (e) { resError(res, e, 'crear accion'); }
});
app.post('/api/acciones/:id/activo', soloConfigura, async (req, res) => {
  try {
    const r = await db.setLinkActivo(req.negocioId, req.params.id, (req.body || {}).activo);
    res.status(r.ok ? 200 : 404).json(r);
  } catch (e) { resError(res, e, 'activo accion'); }
});

app.get('/api/reservas/bloqueos', async (req, res) => {
  try { const { desde, hasta } = rango(req, 120); res.json({ bloqueos: await db.getBloqueos(req.negocioId, desde, hasta) }); }
  catch (e) { console.error('bloqueos', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/reservas/bloqueos', soloConfigura, async (req, res) => {
  try { res.json(await db.crearBloqueo(req.negocioId, req.body || {})); }
  catch (e) { resError(res, e, 'crear bloqueo'); }
});
app.delete('/api/reservas/bloqueos/:id', soloConfigura, async (req, res) => {
  try {
    const r = await db.borrarBloqueo(req.negocioId, req.params.id);
    res.status(r.ok ? 200 : 404).json(r);
  } catch (e) { resError(res, e, 'borrar bloqueo'); }
});

app.get('/api/reservas/disponibilidad', async (req, res) => {
  try { const { desde, hasta } = rango(req); res.json({ desde, hasta, dias: await db.getDisponibilidad(req.negocioId, desde, hasta) }); }
  catch (e) { console.error('disponibilidad', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/reservas', async (req, res) => {
  try {
    const { desde, hasta } = rango(req);
    res.json({ reservas: await db.getReservas(req.negocioId, { desde, hasta, estado: req.query.estado }) });
  } catch (e) { console.error('reservas', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/reservas', async (req, res) => {
  try { res.json(await db.crearReserva(req.negocioId, req.body || {})); }
  catch (e) { resError(res, e, 'crear reserva'); }
});
// Marcar que la invitación se aplicó de verdad. Lo hace una persona del salón: es el segundo
// momento —el de la cuenta— que ClaUsina no puede ver y por eso alguien tiene que confirmarlo.
app.post('/api/reservas/:id/invitacion', async (req, res) => {
  try {
    const u = await db.invitacionDeReserva(req.params.id);
    if (!u) return res.status(404).json({ ok: false, mensaje: 'Esa reserva no tiene invitación.' });
    res.json(await db.cerrarUso(req.negocioId, u.uso_id, (req.body || {}).estado, (req.body || {}).notas));
  } catch (e) {
    if (e.code === 'estado_invalido') return res.status(400).json({ ok: false });
    console.error('uso invitacion', e.message); res.status(500).json({ ok: false });
  }
});

// La tarjeta de la reserva: una imagen que cierra el circuito por WhatsApp. La dibuja el
// navegador y la fotografía el host (scripts/tarjeta_job.sh); acá sólo viven la página y sus
// datos, para que el diseño se pueda mirar y corregir en el panel como cualquier otra pantalla.
app.get('/tarjeta/:id', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'publico', 'tarjeta.html'));
});
// Planilla de la recepción: la página imprimible y sus datos. La misma página es la que el host
// convierte en PDF para el resumen diario y el recordatorio de cada turno.
app.get('/planilla', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'publico', 'planilla.html'));
});
app.get('/api/reservas/planilla', async (req, res) => {
  try {
    const turno = /^[0-9a-f-]{36}$/i.test(String(req.query.turno || '')) ? req.query.turno : null;
    const p = await db.planillaReservas(req.negocioId, { fecha: req.query.fecha, turnoId: turno });
    if (!p) return res.status(404).json({ ok: false, error: 'sin negocio' });
    res.json(p);
  } catch (e) { console.error('planilla', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
app.get('/api/reservas/:id/tarjeta', async (req, res) => {
  try {
    const t = await db.reservaTarjeta(req.negocioId, String(req.params.id));
    if (!t) return res.status(404).json({ ok: false, error: 'no existe esa reserva' });
    res.json(t);
  } catch (e) { console.error('tarjeta', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

app.post('/api/reservas/:id/estado', async (req, res) => {
  try {
    const estado = (req.body || {}).estado;
    const r = await db.cambiarEstadoReserva(req.negocioId, req.params.id, estado);
    // Al cliente se le avisa sólo cuando su pedido pasa a confirmado: es la respuesta que
    // está esperando. Los otros cambios de estado son internos del negocio.
    // Al confirmar se manda la TARJETA, la misma pieza que ya recibe quien reserva por WhatsApp:
    // mismo diseño que la invitación y, si no hubo invitación, sin el recuadro del código. El
    // worker decide cómo entregarla —foto suelta si hay chat abierto, plantilla con cabecera si
    // no— y cae al texto si la plantilla con foto no está disponible.
    if (r.ok && estado === 'confirmada') setImmediate(() => confirmarConTarjeta(req.params.id));
    res.status(r.ok ? 200 : 409).json(r);
  } catch (e) { resError(res, e, 'estado reserva'); }
});

// --- Clientes (v2.0 / F3) ---------------------------------------------------------------
// Todo pasa por req.negocioId, que el middleware ya validó contra los permisos del usuario:
// no hay forma de leer ni tocar la base de otro negocio desde acá.
app.get('/api/clientes', async (req, res) => {
  try { res.json(await db.getClientes(req.negocioId, { q: req.query.q, limit: req.query.limit, offset: req.query.offset })); }
  catch (e) { console.error('clientes', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/clientes', async (req, res) => {
  try { res.json(await db.crearCliente(req.negocioId, req.body || {})); }
  catch (e) {
    if (e.code === 'tel_repetido' || e.code === 'sin_datos') return res.status(409).json({ ok: false, error: e.code });
    console.error('crear cliente', e.message); res.status(500).json({ ok: false, error: 'db' });
  }
});
app.put('/api/clientes/:id', async (req, res) => {
  try {
    const r = await db.actualizarCliente(req.negocioId, req.params.id, req.body || {});
    res.status(r.ok ? 200 : 404).json(r);
  } catch (e) {
    if (e.code === 'tel_repetido' || e.code === 'sin_datos') return res.status(409).json({ ok: false, error: e.code });
    console.error('actualizar cliente', e.message); res.status(500).json({ ok: false, error: 'db' });
  }
});
app.delete('/api/clientes/:id', async (req, res) => {
  try {
    const r = await db.borrarCliente(req.negocioId, req.params.id, req.query.con_reservas === '1');
    res.status(r.ok ? 200 : 404).json(r);
  } catch (e) {
    // Tiene reservas: no es un error del sistema, es una decisión que le toca a quien borra.
    if (e.code === 'con_reservas') return res.status(409).json({ ok: false, error: e.code, detalle: e.detalle });
    console.error('borrar cliente', e.message); res.status(500).json({ ok: false, error: 'db' });
  }
});
// Exportar: contracara de "los datos son del negocio". Cualquiera que vea el negocio puede
// llevarse su base; no es una operación privilegiada, es un derecho del dueño del dato.
// Bajarse la base entera de comensales no es atender el salón: es llevarse el activo del
// negocio. Queda del lado de quien administra. Borrar un cliente suelto sí se deja: un duplicado
// cargado a mano lo arregla quien lo cargó.
app.get('/api/clientes/exportar', soloConfigura, async (req, res) => {
  try {
    const csv = await db.exportarClientes(req.negocioId);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="clientes-${req.negocio || 'negocio'}.csv"`);
    res.send(csv);
  } catch (e) { console.error('exportar clientes', e.message); res.status(500).json({ error: 'db' }); }
});
// Borrado en bloque (el negocio se va). Solo admin y con confirmación explícita del slug:
// un borrado de toda la base de un cliente no puede depender de un solo clic.
app.post('/api/clientes/borrar-todo', soloAdmin, async (req, res) => {
  try {
    if (String((req.body || {}).confirmar || '') !== req.negocio) {
      return res.status(400).json({ ok: false, error: 'confirmacion_invalida' });
    }
    res.json(await db.borrarTodosLosClientes(req.negocioId));
  } catch (e) { console.error('borrar todos los clientes', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// Perfil se absorbió dentro de Identidad (v2.0 / F2). El archivo perfil.html sigue en disco pero
// ya no se navega: esto evita que un enlace viejo o un favorito caigan en una página huérfana.
app.get('/perfil', (req, res) => res.redirect(301, '/identidad'));

// Identidad estructurada (v2.0 / F1). Los catálogos son públicos dentro del panel; la ficha va
// scopeada por negocio como todo el resto (el middleware ya resolvió req.negocioId).
app.get('/api/identidad/catalogos', async (req, res) => {
  try { res.json(await db.getCatalogosIdentidad()); }
  catch (e) { console.error('identidad-catalogos', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/identidad', async (req, res) => {
  try { res.json(await db.getIdentidad(req.negocioId)); }
  catch (e) { console.error('identidad', e.message); res.status(500).json({ error: 'db' }); }
});
app.put('/api/identidad', async (req, res) => {
  try { res.json(await db.guardarIdentidad(req.negocioId, req.body || {}, req.usuario && req.usuario.id)); }
  catch (e) { console.error('guardar identidad', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
// Qué atributos se le ofrecen a cada rubro. Config de plataforma, no de un negocio.
app.put('/api/identidad/atributo-mapeo', soloAdmin, async (req, res) => {
  try {
    const { codigo, actividades } = req.body || {};
    if (!codigo) return res.status(400).json({ ok: false, error: 'falta_codigo' });
    res.json(await db.setMapeoAtributo(String(codigo), actividades));
  } catch (e) {
    console.error('atributo-mapeo', e.message);
    res.status(e.code === 'no_existe' ? 404 : 500).json({ ok: false, error: e.code || 'db' });
  }
});

// Geocodificación de sedes contra Nominatim (OpenStreetMap): sin clave y sin costo. Su política
// pide User-Agent identificable y un pedido por segundo — se cumple porque lo dispara una persona
// apretando un botón, de a una sede. El resultado NO se guarda solo: se propone y alguien confirma.
let _geoUltimo = 0;

// Muchas direcciones reales son ESQUINAS ("Av. Valentín Vergara 3200 y Calle 32", "Robles 6414
// esq. Las Flores") y Nominatim no las parsea: devuelve cero resultados. En vez de rendirse, se
// prueban variantes cada vez menos precisas y se etiqueta cada resultado con la que lo encontró,
// para que quien elige sepa si está mirando el número exacto o sólo la cuadra.
function variantesGeo(q) {
  const partes = q.split(',').map(s => s.trim()).filter(Boolean);
  const calle = partes[0] || '';
  const resto = partes.slice(1);
  const vs = [{ q, precision: 'exacta' }];
  const sinEsquina = calle.replace(/\s+(y|esq\.?|esquina)\s+.*$/i, '').trim();
  if (sinEsquina && sinEsquina !== calle) {
    vs.push({ q: [sinEsquina, ...resto].join(', '), precision: 'sin la esquina' });
  }
  const sinNumero = sinEsquina.replace(/\s*\d[\d/.-]*\s*$/, '').trim();
  if (sinNumero && sinNumero !== sinEsquina) {
    vs.push({ q: [sinNumero, ...resto].join(', '), precision: 'calle, sin altura' });
  }
  if (resto.length) vs.push({ q: resto.join(', '), precision: 'solo la localidad' });
  return vs;
}

async function pedirNominatim(q) {
  const espera = 1100 - (Date.now() - _geoUltimo);
  if (espera > 0) await new Promise(r => setTimeout(r, espera));
  _geoUltimo = Date.now();
  const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&countrycodes=ar&q='
    + encodeURIComponent(q);
  const r = await fetch(url, { headers: { 'User-Agent': 'ClaUsina/1.0 (panel.clausina.ar)' } });
  if (!r.ok) throw new Error('nominatim ' + r.status);
  return await r.json();
}

app.get('/api/geocodificar', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 5) return res.status(400).json({ error: 'consulta_corta' });
  try {
    for (const v of variantesGeo(q)) {
      const datos = await pedirNominatim(v.q);
      if (datos && datos.length) {
        return res.json({
          consulta: v.q, precision: v.precision,
          resultados: datos.map(d => ({
            nombre: d.display_name, lat: Number(d.lat), lon: Number(d.lon),
            tipo: d.type, precision: v.precision,
          })),
        });
      }
    }
    res.json({ resultados: [] });
  } catch (e) { console.error('geocodificar', e.message); res.status(502).json({ error: 'geocodificador' }); }
});

app.get('/api/perfil', async (req, res) => {
  try { res.json(await db.getPerfil(req.negocioId)); }
  catch (e) { console.error('perfil', e.message); res.status(500).json({ error: 'db' }); }
});
app.put('/api/perfil', async (req, res) => {
  try {
    const cuerpo = { ...(req.body || {}), usuario_id: req.usuario && req.usuario.id };
    res.json({ ok: await db.guardarPerfil(req.negocioId, cuerpo) });
  } catch (e) {
    // Un recorte grande no es un error del servidor: es una pregunta. 409 y el detalle, para que
    // la pantalla pueda decir cuánto se está por perder antes de que se pierda.
    if (e.code === 'recorte_grande') return res.status(409).json({ ok: false, error: e.code, detalle: e.detalle });
    console.error('guardar perfil', e.message); res.status(500).json({ ok: false, error: e.code || 'db' });
  }
});

// Versiones anteriores de un texto largo del perfil, y su contenido.
app.get('/api/perfil/historial/:campo', async (req, res) => {
  try { res.json({ versiones: await db.getTextoHistorial(req.negocioId, String(req.params.campo)) }); }
  catch (e) { console.error('historial perfil', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/perfil/version/:id', async (req, res) => {
  try {
    const v = await db.getTextoVersion(req.negocioId, Number(req.params.id));
    if (!v) return res.status(404).json({ error: 'no_existe' });
    res.json(v);
  } catch (e) { console.error('version perfil', e.message); res.status(500).json({ error: 'db' }); }
});

// Subir/actualizar el logo de la marca activa: imagen (dataUrl base64) -> media store -> setea el campo logo.
const LOGO_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/gif': 'gif' };
app.post('/api/perfil/logo', async (req, res) => {
  try {
    const dataUrl = String((req.body && req.body.dataUrl) || '');
    const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!m || !LOGO_EXT[m[1]]) return res.status(400).json({ ok: false, error: 'imagen_invalida' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 5 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'muy_grande' });
    // Cuál de las dos variantes se está subiendo. El nombre del archivo las distingue: si las dos
    // se llamaran igual, revisar el media store a mano sería adivinar.
    const claro = String((req.body && req.body.variante) || '') === 'claro';
    // Los logos NO van a `marca/`: esa carpeta está cerrada porque es material de trabajo, y el
    // logo tiene que poder verlo cualquiera — la invitación, la página pública de reservas y el
    // manual de marca son públicos. Detrás de la sesión se ve bien en el panel y desaparece
    // para el invitado, que es el único que importa.
    const dir = path.join('/app/media', 'logos', req.negocio);
    await fs.promises.mkdir(dir, { recursive: true });
    const fname = `logo${claro ? '-claro' : ''}-${Date.now()}.${LOGO_EXT[m[1]]}`;
    await fs.promises.writeFile(path.join(dir, fname), buf);
    const url = `https://${req.get('host')}/media/logos/${req.negocio}/${fname}`;
    await db.setLogo(req.negocioId, url, claro ? 'claro' : 'oscuro');
    res.json({ ok: true, url });
  } catch (e) { console.error('logo upload', e.message); res.status(500).json({ ok: false, error: 'upload' }); }
});

// --- Skills: las instrucciones de los agentes. Son de la AGENCIA, no de un negocio. ---------
app.get('/api/skills', soloAdmin, async (req, res) => {
  try { res.json({ skills: await db.getSkills() }); }
  catch (e) { console.error('skills', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/skills/:slug', soloAdmin, async (req, res) => {
  try {
    const sk = await db.getSkill(String(req.params.slug));
    if (!sk) return res.status(404).json({ error: 'no_existe' });
    res.json(sk);
  } catch (e) { console.error('skill', e.message); res.status(500).json({ error: 'db' }); }
});
app.put('/api/skills/:slug', soloAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await db.guardarSkill(String(req.params.slug), b, req.usuario && req.usuario.id,
                                   b.confirmar_recorte === true));
  } catch (e) {
    if (e.code === 'recorte_grande') return res.status(409).json({ ok: false, error: e.code, detalle: e.detalle });
    if (e.code === 'no_encontrado') return res.status(404).json({ ok: false });
    console.error('skill guardar', e.message); res.status(500).json({ ok: false });
  }
});
app.get('/api/skills/:slug/historial', soloAdmin, async (req, res) => {
  try { res.json({ versiones: await db.getSkillHistorial(String(req.params.slug)) }); }
  catch (e) { res.status(500).json({ error: 'db' }); }
});
app.get('/api/skills/version/:id', soloAdmin, async (req, res) => {
  try {
    const v = await db.getSkillVersion(Number(req.params.id));
    if (!v) return res.status(404).json({ error: 'no_existe' });
    res.json(v);
  } catch (e) { res.status(500).json({ error: 'db' }); }
});

// --- Campañas (v2.0 / F7) ------------------------------------------------------------------
app.get('/api/campanias/catalogos', (req, res) =>
  res.json({ objetivos: db.OBJETIVOS_CAMPANIA, tipos: db.TIPOS_ACCION,
             enganches: db.ENGANCHES, enganche_por_tipo: db.ENGANCHE_POR_TIPO }));
app.get('/api/campanias', async (req, res) => {
  try { res.json({ campanias: await db.getCampanias(req.negocioId) }); }
  catch (e) { console.error('campanias', e.message); res.status(500).json({ error: 'db' }); }
});
// ANTES que '/api/campanias/:id': Express resuelve por orden de registro, y si esta va despues,
// 'creativos' se interpreta como un id de campania y la ruta nunca se ejecuta. Ya paso una vez con
// el listado de pauta. Toda ruta con segmento fijo va arriba de la que tiene parametro.
app.get('/api/campanias/creativos', async (req, res) => {
  try { res.json(await db.getCreativosDisponibles(req.negocioId)); }
  catch (e) { console.error('campania-creativos', e.message); res.status(500).json({ error: 'db' }); }
});

app.get('/api/campanias/:id', async (req, res) => {
  try {
    const c = await db.getCampania(req.negocioId, req.params.id);
    if (!c) return res.status(404).json({ error: 'no_existe' });
    res.json(c);
  } catch (e) { console.error('campania', e.message); res.status(500).json({ error: 'db' }); }
});
const guardarCamp = async (req, res) => {
  try { res.json(await db.guardarCampania(req.negocioId, req.params.id || null, req.body || {})); }
  catch (e) {
    const msg = { falta_nombre: 'Poné un nombre.', falta_desde: 'Poné la fecha de inicio.',
                  ventana_invalida: 'La campaña no puede terminar antes de empezar.',
                  no_encontrado: 'Esa campaña no existe.' }[e.code];
    if (msg) return res.status(400).json({ ok: false, mensaje: msg });
    console.error('campania guardar', e.message); res.status(500).json({ ok: false, mensaje: 'Error del servidor.' });
  }
};
app.post('/api/campanias', guardarCamp);
app.put('/api/campanias/:id', guardarCamp);
app.post('/api/campanias/:id/estado', async (req, res) => {
  try { res.json(await db.estadoCampania(req.negocioId, req.params.id, (req.body || {}).estado)); }
  catch (e) { res.status(400).json({ ok: false }); }
});

// El creativo propone las acciones. Se pide con la campaña en borrador y sin acciones.
app.post('/api/campanias/:id/propuesta', async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await db.pedirPropuestaCampania(req.negocioId, req.params.id, b.instruccion,
      { iterar: b.iterar === true, sobre_accion: b.sobre_accion }));
  } catch (e) { console.error('propuesta campania', e.message); res.status(500).json({ ok: false }); }
});
app.get('/api/campanias/:id/propuestas', async (req, res) => {
  try { res.json({ versiones: await db.getPropuestasCampania(req.negocioId, req.params.id) }); }
  catch (e) { res.status(500).json({ error: 'db' }); }
});
app.get('/api/campanias/:id/propuesta', async (req, res) => {
  try { res.json(await db.getPropuestaCampania(req.negocioId, req.params.id) || { estado: null }); }
  catch (e) { console.error('propuesta campania', e.message); res.status(500).json({ error: 'db' }); }
});
// El circuito en dos pasos: el plan se edita y se aprueba; recién ahí se piden las acciones.
app.get('/api/campanias/:id/propuesta/estado', async (req, res) => {
  try { res.json(await db.getEstadoPropuesta(req.negocioId, req.params.id)); }
  catch (e) { console.error('estado propuesta', e.message); res.status(500).json({ error: 'db' }); }
});
app.put('/api/campanias/:id/propuesta/:pid', async (req, res) => {
  try { res.json(await db.guardarResumenPropuesta(req.negocioId, req.params.id, req.params.pid, (req.body || {}).resumen)); }
  catch (e) { console.error('guardar propuesta', e.message); res.status(500).json({ ok: false }); }
});
app.post('/api/campanias/:id/propuesta/:pid/aprobar', async (req, res) => {
  try { res.json(await db.aprobarPropuesta(req.negocioId, req.params.id, req.params.pid)); }
  catch (e) { console.error('aprobar propuesta', e.message); res.status(500).json({ ok: false }); }
});
app.post('/api/campanias/:id/propuesta/:pid/materializar', async (req, res) => {
  try { res.json(await db.materializarPropuesta(req.negocioId, req.params.id, req.params.pid)); }
  catch (e) { console.error('materializar propuesta', e.message); res.status(500).json({ ok: false }); }
});
app.post('/api/campanias/:id/propuesta/:pid/aceptar', async (req, res) => {
  try { res.json(await db.aceptarSugerencia(req.negocioId, req.params.id, req.params.pid, Number((req.body || {}).indice))); }
  catch (e) { console.error('aceptar sugerencia', e.message); res.status(500).json({ ok: false }); }
});

// Qué se le puede colgar a una acción de cada clase: siempre cosas que el negocio YA tiene.
app.get('/api/campanias/opciones/:tipo', async (req, res) => {
  try { res.json({ opciones: await db.opcionesAccion(req.negocioId, String(req.params.tipo)) }); }
  catch (e) { console.error('opciones accion', e.message); res.status(500).json({ error: 'db' }); }
});
const guardarAcc = async (req, res) => {
  try { res.json(await db.guardarAccion(req.negocioId, req.params.id, req.params.accion || null, req.body || {})); }
  catch (e) {
    const msg = { falta_nombre: 'Poné un nombre para la acción.', tipo_invalido: 'Elegí un tipo.',
                  no_encontrado: 'No existe.' }[e.code];
    if (msg) return res.status(400).json({ ok: false, mensaje: msg });
    console.error('accion guardar', e.message); res.status(500).json({ ok: false, mensaje: 'Error del servidor.' });
  }
};
app.post('/api/campanias/:id/acciones', guardarAcc);
app.put('/api/campanias/:id/acciones/:accion', guardarAcc);
app.post('/api/campanias/:id/acciones/:accion/confirmar', async (req, res) => {
  try {
    const r = await db.confirmarAccion(req.negocioId, req.params.id, req.params.accion);
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) { console.error('confirmar accion', e.message); res.status(500).json({ ok: false }); }
});
app.delete('/api/campanias/:id/acciones/:accion', async (req, res) => {
  try { res.json(await db.borrarAccion(req.negocioId, req.params.id, req.params.accion)); }
  catch (e) { res.status(500).json({ ok: false }); }
});

// Canje en el mostrador: el código en la mano, sin reserva. Lo usa el público de paso.
app.post('/api/invitaciones/canjear', async (req, res) => {
  try { res.json(await db.canjearEnMostrador(req.negocioId, (req.body || {}).codigo, req.body || {})); }
  catch (e) { console.error('canjear', e.message); res.status(500).json({ ok: false, mensaje: 'Error del servidor.' }); }
});

// --- Landing del proyecto (cambios con borrador -> preview -> aprobación -> producción) ---
app.get('/api/landing', async (req, res) => {
  try { res.json(await db.getLandingCambios(req.negocioId)); }
  catch (e) { console.error('landing list', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/landing', async (req, res) => {
  try { const id = await db.crearLandingCambio(req.negocioId, (req.body || {}).requerimiento);
    res.json(id ? { ok: true, id } : { ok: false, error: 'requerimiento vacío' }); }
  catch (e) { console.error('landing crear', e.message); res.status(500).json({ ok: false }); }
});
app.post('/api/landing/:id/aprobar', soloAprobador, async (req, res) => {
  try { res.json({ ok: await db.aprobarLanding(req.negocioId, req.params.id) }); }
  catch (e) { console.error('landing aprobar', e.message); res.status(500).json({ ok: false }); }
});
app.post('/api/landing/:id/rechazar', soloAprobador, async (req, res) => {
  try { res.json({ ok: await db.rechazarLanding(req.negocioId, req.params.id, (req.body || {}).motivo) }); }
  catch (e) { console.error('landing rechazar', e.message); res.status(500).json({ ok: false }); }
});

// --- Auditoría de presencia digital del proyecto ---
app.get('/api/auditoria', soloAdmin, async (req, res) => {
  try { res.json(await db.getAuditoria(req.negocioId, req.query.canal)); }
  catch (e) { console.error('auditoria', e.message); res.status(500).json({ error: 'db' }); }
});
// Generarla: el panel deja el pedido y un job del host la corre. Tarda minutos.
app.post('/api/auditoria', soloAdmin, async (req, res) => {
  try { res.json(await db.pedirAuditoria(req.negocioId, req.usuario && req.usuario.id)); }
  catch (e) { console.error('pedir auditoria', e.message); res.status(500).json({ ok: false }); }
});
app.get('/api/auditoria/estado', soloAdmin, async (req, res) => {
  try { res.json(await db.estadoAuditoria(req.negocioId) || { estado: null }); }
  catch (e) { console.error('estado auditoria', e.message); res.status(500).json({ error: 'db' }); }
});

// Pauta (Meta Marketing API, read-only): último snapshot sincronizado por cf-pauta-sync.
app.get('/api/pauta', async (req, res) => {
  try { res.json(await db.getPauta(req.negocioId)); }
  catch (e) { console.error('pauta', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/pauta/evolucion', async (req, res) => {
  try { res.json(await db.getPautaEvolucion(req.negocioId)); }
  catch (e) { console.error('pauta-evol', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/pauta/refrescar', async (req, res) => {
  try { res.json({ ok: await db.pedirRefrescoPauta() }); }
  catch (e) { console.error('pauta-refrescar', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// Campañas de pauta: propuestas del creativo + su ciclo de aprobación.
// La ruta es /api/pauta/campanias y NO /api/campanias: ese path ya lo tomaba el listado de
// campañas de comunicación, registrado más arriba, y Express le da el pedido a la primera que
// coincide. Resultado: la pantalla de Pauta mostraba campañas de comunicación y esta ruta era
// código muerto. Se descubrió al no aparecer el botón Activar de una campaña que sí existía.
app.get('/api/pauta/campanias', async (req, res) => {
  try { res.json(await db.getPautaCampanias(req.negocioId)); }
  catch (e) { console.error('pauta-campanias', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/campanias/solicitar', async (req, res) => {
  try { const b = req.body || {};
    res.json({ ok: true, id: await db.crearSolicitudCampania(req.negocioId, b.instruccion, b.piezas) }); }
  catch (e) { console.error('campania-solicitar', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/campanias/:id/aprobar', soloAprobador, async (req, res) => {
  try { res.json({ ok: await db.aprobarCampania(req.negocioId, req.params.id) }); }
  catch (e) { console.error('campania-aprobar', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/campanias/:id/rechazar', soloAprobador, async (req, res) => {
  try { res.json({ ok: await db.rechazarCampania(req.negocioId, req.params.id, (req.body || {}).motivo) }); }
  catch (e) { console.error('campania-rechazar', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/campanias/:id/descartar', soloAprobador, async (req, res) => {
  try { res.json({ ok: await db.descartarCampania(req.negocioId, req.params.id) }); }
  catch (e) { console.error('campania-descartar', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/campanias/:id/activar', soloAprobador, async (req, res) => {
  try { res.json({ ok: await db.activarCampania(req.negocioId, req.params.id) }); }
  catch (e) { console.error('campania-activar', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/campanias/:id/pausar', soloAprobador, async (req, res) => {
  try { res.json({ ok: await db.pausarCampania(req.negocioId, req.params.id) }); }
  catch (e) { console.error('campania-pausar', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/campanias/:id/reintentar', async (req, res) => {
  try { res.json({ ok: await db.reintentarCampania(req.negocioId, req.params.id) }); }
  catch (e) { console.error('campania-reintentar', e.message); res.status(500).json({ error: 'db' }); }
});
// Ajustes de una propuesta de pauta antes de aprobarla (presupuesto y ventana). No es PUT
// /api/campanias/:id: ese path ya lo tomaba el alta de campañas de comunicación, que es otra cosa.
// Escape de HTML para la página de retorno: ahí se muestran textos que vienen de Google y de
// excepciones, o sea de afuera. Interpolar eso crudo en HTML es una inyección esperando.
const escHtml = (t) => String(t == null ? '' : t)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// ── OAuth de Google ──────────────────────────────────────────────────────────────────────────
// El VPS no tiene navegador, así que el flujo lo recibe el PANEL: Google devuelve a la persona
// acá, el servidor canjea el código y guarda el refresh token cifrado. Nunca pasa por el
// navegador ni hay que pegarlo a mano en ningún lado.
app.get('/api/google/oauth/iniciar', soloAdmin, (req, res) => {
  if (!gauth.configurado()) {
    return res.status(503).json({ error: 'sin_credenciales',
      detalle: 'Falta el cliente OAuth de Google (GOOGLE_OAUTH_CLIENT_ID/SECRET).' });
  }
  const plataforma = String(req.query.plataforma || 'google_ads');
  res.json({ url: gauth.urlAutorizacion({ negocioId: req.negocioId, plataforma,
                                          usuarioId: req.usuario && req.usuario.id }) });
});

// El retorno de Google. Devuelve una PÁGINA, no JSON: acá aterriza una persona en su navegador.
app.get('/oauth/google/callback', soloAdmin, async (req, res) => {
  const pagina = (titulo, cuerpo, ok) => res.set('Content-Type', 'text/html; charset=utf-8').send(
    `<!doctype html><meta charset="utf-8"><title>${titulo}</title>
     <body style="font:15px/1.6 system-ui;background:#0c0c0a;color:#e8e6e1;padding:48px;max-width:44rem">
     <h1 style="font-size:1.3rem;color:${ok ? '#5ec27a' : '#FF6B4A'}">${titulo}</h1>
     <p>${cuerpo}</p><p><a href="/pauta" style="color:#1ec9ff">Volver al panel</a></p>`);
  try {
    if (req.query.error) return pagina('No se autorizó', 'Google devolvió: ' + escHtml(req.query.error), false);
    const st = gauth.leerEstado(req.query.state);
    // El state firmado es lo que impide que un link armado por un tercero cuelgue SU cuenta de
    // Google en el negocio de otro. Sin state válido no se guarda nada.
    if (!st) return pagina('Enlace vencido o inválido', 'Volvé a empezar la conexión desde el panel.', false);
    const tok = await gauth.canjear(String(req.query.code || ''));
    await db.guardarPautaCuenta(st.negocioId, st.plataforma, { token: tok.refresh_token });
    pagina('Cuenta de Google conectada',
           'Ya podés elegir la cuenta publicitaria en el panel. El permiso queda guardado cifrado; ' +
           'para revocarlo, desconectá la cuenta desde el panel o desde tu cuenta de Google.', true);
  } catch (e) {
    console.error('google oauth', e.message);
    pagina('No se pudo completar la conexión', escHtml(e.message), false);
  }
});

app.get('/api/colaboraciones', async (req, res) => {
  try { res.json({ items: await db.getColaboracionesExternas(req.negocioId) }); }
  catch (e) { console.error('colaboraciones', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/pauta/cuentas', async (req, res) => {
  try { res.json({ cuentas: await db.getPautaCuentas(req.negocioId), oauth: gauth.configurado() }); }
  catch (e) { console.error('pauta-cuentas', e.message); res.status(500).json({ error: 'db' }); }
});

app.post('/api/campanias/:id/ajustes', soloAprobador, async (req, res) => {
  try {
    const r = await db.editarPautaCampania(req.negocioId, req.params.id, req.body || {});
    res.status(r.ok ? 200 : 409).json(r);
  }
  catch (e) { console.error('campania-ajustes', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/campanias/:id/creativo', async (req, res) => {
  try {
    const b = req.body || {};
    // Acepta una pieza o varias: las propuestas viejas mandan `pieza_id` suelto.
    const ids = Array.isArray(b.pieza_ids) ? b.pieza_ids : (b.pieza_id ? [b.pieza_id] : []);
    const r = await db.setCreativosCampania(req.negocioId, req.params.id, ids);
    res.status(r.ok ? 200 : 409).json(r);
  }
  catch (e) { console.error('campania-creativo', e.message); res.status(500).json({ error: 'db' }); }
});

// Stremea una foto de Telegram (resuelve file_id -> file_path -> bytes, con el token server-side).
async function proxyTelegramPhoto(res, fileId) {
  if (!fileId) return res.status(404).end();
  if (!BOT) return res.status(503).end();
  const gf = await fetch(`https://api.telegram.org/bot${BOT}/getFile?file_id=${encodeURIComponent(fileId)}`, { signal: AbortSignal.timeout(8000) }).then(r => r.json());
  const fp = gf && gf.result && gf.result.file_path;
  if (!fp) return res.status(404).end();
  const img = await fetch(`https://api.telegram.org/file/bot${BOT}/${fp}`, { signal: AbortSignal.timeout(8000) });
  if (!img.ok) return res.status(502).end();
  const ct = img.headers.get('content-type');
  res.set('Content-Type', (ct && ct.startsWith('image/')) ? ct : 'image/jpeg');
  res.set('Cache-Control', 'public, max-age=3600');
  res.send(Buffer.from(await img.arrayBuffer()));
}

// Proxy de la miniatura de un requerimiento (foto que mandó Fer por Telegram, media_file_id legacy).
app.get('/api/brief/:id/media', async (req, res) => {
  try {
    const m = await db.getBriefMedia(req.params.id);
    if (!m || m.media_type !== 'photo') return res.status(404).end();
    await proxyTelegramPhoto(res, m.media_file_id);
  } catch (e) { console.error('brief media', e.message); res.status(500).end(); }
});

// Proxy de la miniatura de un material puntual de la galería (preview en el modal).
app.get('/api/material/:mid/media', async (req, res) => {
  try {
    const m = await db.getMaterialFile(req.params.mid);
    if (!m) return res.status(404).end();
    if (m.media_path) return res.redirect('/media/' + m.media_path.split('/').map(encodeURIComponent).join('/'));  // media store en disco
    if (m.media_type !== 'photo') return res.status(404).end();
    await proxyTelegramPhoto(res, m.media_file_id);   // legacy: material viejo en Telegram
  } catch (e) { console.error('material media', e.message); res.status(500).end(); }
});

// --- Acciones sobre pendientes (protegidas por la sesión del panel) ---
// El navegador manda solo el id de la pieza; el server resuelve el token y llama a n8n.
// Acciones canal-aware: Instagram → webhooks n8n (Graph API); Aviso → estado directo en la base.
app.post('/api/piezas/:id/aprobar', soloAprobador, async (req, res) => {
  try {
    const p = await db.getPiezaCanal(req.params.id);
    if (!p || p.estado !== 'pendiente_aprobacion') return res.status(409).json({ ok: false, error: 'no_pendiente' });
    if (p.canal === 'aviso') return res.json({ ok: await db.avisoEstado(req.params.id, 'publicada') });
    // Lo que Instagram no va a aceptar se frena acá. Si se manda igual, el publicador marca la
    // pieza aprobada, Instagram la rechaza y queda trabada sin manera de volver a revisión.
    const noVa = db.motivoInpublicable(p);
    if (noVa) return res.status(409).json({ ok: false, error: 'inpublicable', mensaje: noVa });
    if (req.body && Array.isArray(req.body.colaboradores)) await db.setColaboradores(req.params.id, req.body.colaboradores);
    let status;
    try {
      status = await callWebhook(`${N8N}/cf-pub-publish?token=${encodeURIComponent(p.token)}`);
    } catch (netErr) {
      // No se pudo ni contactar al publicador (n8n): DNS/red. Es reintentar, no un error de la pieza.
      console.error('aprobar sin conexión a n8n', netErr.message);
      return res.status(503).json({ ok: false, error: 'sin_conexion' });
    }
    res.json({ ok: status >= 200 && status < 300, status });
  } catch (e) { console.error('aprobar', e.message); res.status(500).json({ ok: false, error: 'webhook' }); }
});

// Devuelve a revisión una pieza que quedó trabada en 'aprobada' sin llegar a Instagram (el
// publicador falló a mitad de camino). Sin esto la pieza no se puede ni editar ni reintentar.
app.post('/api/piezas/:id/reabrir', soloAprobador, async (req, res) => {
  const msg = {
    no_existe: 'No encontré esa pieza.',
    ya_publicada: 'Esa pieza ya salió en Instagram.',
    no_trabada: 'Esa pieza no está trabada.',
    muy_pronto: 'Puede seguir publicándose. Esperá unos minutos antes de reabrirla.',
  };
  try {
    const r = await db.reabrirPieza(req.negocioId, req.params.id);
    res.status(r.ok ? 200 : 409).json(r.ok ? r : { ...r, mensaje: msg[r.error] || 'No se pudo.' });
  } catch (e) { console.error('reabrir', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// Estado de una pieza (para confirmar que la publicación async de n8n efectivamente ocurrió).
app.get('/api/piezas/:id/estado', async (req, res) => {
  try {
    const p = await db.getPiezaCanal(req.params.id);
    if (!p) return res.status(404).json({ error: 'no_existe' });
    res.json({ estado: p.estado });
  } catch (e) { console.error('pieza-estado', e.message); res.status(500).json({ error: 'db' }); }
});

app.post('/api/piezas/:id/rechazar', soloAprobador, async (req, res) => {
  try {
    const motivo = String((req.body && req.body.motivo) || '').trim().slice(0, 500);
    if (!motivo) return res.status(400).json({ ok: false, error: 'motivo_requerido' });
    const p = await db.getPiezaCanal(req.params.id);
    if (!p || p.estado !== 'pendiente_aprobacion') return res.status(409).json({ ok: false, error: 'no_pendiente' });
    if (p.canal === 'aviso') return res.json({ ok: await db.avisoEstado(req.params.id, 'rechazada', motivo) });
    const url = `${N8N}/cf-pub-decide?token=${encodeURIComponent(p.token)}&accion=rechazar&motivo=${encodeURIComponent(motivo)}`;
    const status = await callWebhook(url);
    res.json({ ok: status >= 200 && status < 300, status });
  } catch (e) { console.error('rechazar', e.message); res.status(500).json({ ok: false, error: 'webhook' }); }
});

app.post('/api/piezas/:id/descartar', soloAprobador, async (req, res) => {
  try {
    const p = await db.getPiezaCanal(req.params.id);
    if (!p) return res.status(404).json({ ok: false, error: 'no_existe' });
    // Una pieza RECHAZADA y escalada también se descarta: es justo la que quedó esperando que
    // alguien decida. No va por el webhook, que sólo actualiza si está pendiente — el botón estaba
    // en la tarjeta y el servidor contestaba 409, así que no había forma de sacarla de la lista.
    if (p.estado === 'rechazada') {
      const quien = (req.usuario && (req.usuario.nombre || req.usuario.email)) || 'Fer';
      const ok = await db.descartarPiezaRechazada(req.negocioId, req.params.id, quien);
      return ok ? res.json({ ok: true }) : res.status(409).json({ ok: false, error: 'no_descartable' });
    }
    if (p.estado !== 'pendiente_aprobacion') return res.status(409).json({ ok: false, error: 'no_pendiente' });
    if (p.canal === 'aviso') return res.json({ ok: await db.avisoEstado(req.params.id, 'descartada') });
    const status = await callWebhook(`${N8N}/cf-pub-decide?token=${encodeURIComponent(p.token)}&accion=descartar`);
    res.json({ ok: status >= 200 && status < 300, status });
  } catch (e) { console.error('descartar', e.message); res.status(500).json({ ok: false, error: 'webhook' }); }
});

// --- Propuestas del creativo + gestión de la cola de requerimientos ---
app.post('/api/proponer', async (req, res) => {
  try {
    const enfasis = String((req.body && req.body.enfasis) || '').trim().slice(0, 1000);
    const canal = req.body && req.body.canal === 'aviso' ? 'aviso' : 'instagram';
    const cantidad = Math.min(8, Math.max(1, parseInt(req.body && req.body.cantidad, 10) || 5));
    const material = Array.isArray(req.body && req.body.material) ? req.body.material : [];
    await db.pedirPropuestas(enfasis, canal, cantidad, req.negocioId, material);
    res.json({ ok: true });
  } catch (e) { console.error('proponer', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// Staging de material para un pedido de propuestas (aún sin solicitud): guarda a disco y
// devuelve el media_path; /api/proponer lo vincula. Imagen por base64; video por streaming+ffmpeg.
app.post('/api/proponer/material', async (req, res) => {
  try {
    const { mediaPath, mediaType, filename } = await guardarMaterialDisco(req.body, path.posix.join('material/prop', req.negocio));
    res.json({ ok: true, media_path: mediaPath, media_type: mediaType, filename });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'upload' }); }
});
// Adjuntar material ELIGIÉNDOLO de la biblioteca: copia el archivo al staging del pedido.
app.post('/api/proponer/material-biblioteca', async (req, res) => {
  try {
    const srcRel = String((req.body && req.body.media_path) || '').replace(/^\/+/, '').replace(/^media\//, '');
    if (!srcRel || srcRel.includes('..')) return res.status(400).json({ ok: false, error: 'ruta' });
    const src = path.join('/app/media', srcRel);
    const ext = ((srcRel.match(/\.([a-z0-9]{2,5})$/i) || [, ''])[1] || 'jpg').toLowerCase();
    const rel = path.posix.join('material/prop', req.negocio, crypto.randomUUID() + '.' + ext);
    const dst = path.join('/app/media', rel);
    await fs.promises.mkdir(path.dirname(dst), { recursive: true });
    await fs.promises.copyFile(src, dst);
    const mediaType = (req.body && req.body.tipo === 'video') ? 'video' : 'photo';
    res.json({ ok: true, media_path: rel, media_type: mediaType, filename: (req.body && req.body.filename) || null });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'copy' }); }
});
app.post('/api/proponer/material-video', async (req, res) => {
  const tmp = path.join('/tmp', 'up_' + crypto.randomUUID() + '.src');
  try {
    const filename = decodeURIComponent(String(req.headers['x-filename'] || 'video.mp4')).slice(0, 120);
    const MAX = 600 * 1024 * 1024;
    if (Number(req.headers['content-length'] || 0) > MAX) { const e = new Error('El video supera los 600MB'); e.http = 413; throw e; }
    await recibirStream(req, tmp, MAX);
    const rel = path.posix.join('material/prop', req.negocio, crypto.randomUUID() + '.mp4');
    const abs = path.join('/app/media', rel);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await comprimirVideo(tmp, abs);
    res.json({ ok: true, media_path: rel, media_type: 'video', filename: filename.replace(/\.[^.]+$/, '') });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'upload' }); }
  finally { fs.promises.unlink(tmp).catch(() => {}); }
});

app.post('/api/requerimientos/:id/activar', async (req, res) => {
  try { res.json({ ok: await db.activarReq(req.params.id) }); }
  catch (e) { console.error('activar', e.message); res.status(500).json({ ok: false }); }
});

app.post('/api/requerimientos/:id/descartar', async (req, res) => {
  try { res.json({ ok: await db.descartarReq(req.params.id) }); }
  catch (e) { console.error('descartar req', e.message); res.status(500).json({ ok: false }); }
});

// "Generar publicación": guarda los comentarios y manda el requerimiento al circuito -> 'pendiente'.
app.post('/api/requerimientos/:id/generar', async (req, res) => {
  try {
    const comentarios = String((req.body && req.body.comentarios) || '').trim();
    res.json({ ok: await db.generarReq(req.params.id, comentarios) });
  } catch (e) { console.error('generar req', e.message); res.status(500).json({ ok: false }); }
});

// "Pedir nueva versión": guarda comentarios y manda la propuesta a que el creativo reescriba el concepto -> 'revisar'.
app.post('/api/requerimientos/:id/revisar', async (req, res) => {
  try {
    const comentarios = String((req.body && req.body.comentarios) || '').trim();
    if (!comentarios) return res.status(400).json({ ok: false, error: 'comentarios_requerido' });
    res.json({ ok: await db.revisarReq(req.params.id, comentarios) });
  } catch (e) { console.error('revisar req', e.message); res.status(500).json({ ok: false }); }
});

// Biblioteca de medios de la marca activa: piezas + material aportado + assets de marca (logos).
app.get('/api/biblioteca', async (req, res) => {
  try {
    await db.ensureCarpetasBiblioteca(req.negocioId);
    const data = await db.getBiblioteca(req.negocioId);
    // Logo actual del perfil (puede ser URL del media store o de la landing; distinto del archivo en disco).
    const logoUrl = (data.logo && /^(https?:\/\/|\/media\/)/.test(data.logo)) ? data.logo : null;
    const logoBase = logoUrl ? decodeURIComponent(logoUrl.split('?')[0].split('/').pop() || '') : null;
    let marca = [];
    try {
      // Dos carpetas: `marca/` (assets de trabajo, cerrada) y `logos/` (pública). Las dos son
      // material de marca para quien mira la biblioteca; la separación es de permisos, no de uso.
      const items = [];
      for (const carpeta of ['marca', 'logos']) {
        const dir = path.join('/app/media', carpeta, req.negocio);
        const files = await fs.promises.readdir(dir).catch(() => []);
        for (const f of files.filter(x => !x.startsWith('.'))) {
          const st = await fs.promises.stat(path.join(dir, f)).catch(() => null);
          items.push({
            url: `/media/${carpeta}/` + encodeURIComponent(req.negocio) + '/' + encodeURIComponent(f),
            filename: f, tipo: /\.(mp4|webm|mov)$/i.test(f) ? 'video' : 'image',
            fecha: st ? st.mtime : null,
          });
        }
      }
      marca = items.filter(it => it.filename !== logoBase).sort((a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0));
    } catch (_) { /* sin carpeta de marca todavía */ }
    // El logo del perfil va primero (sea del store o de la landing).
    if (logoUrl) marca.unshift({ url: logoUrl, filename: logoBase || 'logo de marca', tipo: /\.(mp4|webm|mov)$/i.test(logoUrl) ? 'video' : 'image', fecha: null });
    // Espacio por carpeta (stat de los archivos en disco; Piezas es externa -> sin tamaño).
    const fbytes = async rel => { try { const st = await fs.promises.stat(path.join('/app/media', String(rel).replace(/^\/?(media\/)?/, ''))); return st.size; } catch { return 0; } };
    const sumB = async arr => (await Promise.all(arr.map(fbytes))).reduce((a, b) => a + b, 0);
    const [bEnProcI, bTerm, bMat, bMarca] = await Promise.all([
      sumB(data.items.filter(i => i.carpeta === 'En proceso').map(i => i.media_path)),
      sumB(data.items.filter(i => i.carpeta === 'Terminado').map(i => i.media_path)),
      sumB(data.material.map(m => m.media_path)),
      sumB(marca.filter(m => /^\/media\//.test(m.url)).map(m => m.url)),
    ]);
    const folderSizes = { 'En proceso': bEnProcI + bMat, 'Terminado': bTerm, 'Marca': bMarca };
    res.json({ piezas: data.piezas, material: data.material, marca, items: data.items || [], carpetas: data.carpetas || [], trabajando: data.trabajando || [], folderSizes });
  } catch (e) { console.error('biblioteca', e.message); res.status(500).json({ error: 'db' }); }
});

// Subir un archivo nuevo al taller (a una carpeta).
app.post('/api/biblioteca/subir', async (req, res) => {
  try {
    const carpeta = String((req.body && req.body.carpeta) || 'En proceso').slice(0, 60);
    const { mediaPath, mediaType, filename } = await guardarMaterialDisco(req.body, path.posix.join('biblioteca', req.negocio));
    const id = await db.crearItemBiblioteca(req.negocioId, mediaPath, mediaType, filename, carpeta);
    res.json({ ok: true, id });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'upload' }); }
});

// Subida de VIDEO por streaming crudo + compresión ffmpeg (para archivos grandes que no
// caben en el límite de base64). El cuerpo es el video tal cual; metadatos en headers.
app.post('/api/biblioteca/subir-video', async (req, res) => {
  const tmp = path.join('/tmp', 'up_' + crypto.randomUUID() + '.src');
  try {
    const carpeta = String(req.headers['x-carpeta'] || 'En proceso').slice(0, 60);
    const filename = decodeURIComponent(String(req.headers['x-filename'] || 'video.mp4')).slice(0, 120);
    const MAX = 600 * 1024 * 1024;  // 600MB de entrada (se comprime a mucho menos)
    if (Number(req.headers['content-length'] || 0) > MAX) { const e = new Error('El video supera los 600MB'); e.http = 413; throw e; }
    await recibirStream(req, tmp, MAX);
    const rel = path.posix.join('biblioteca', req.negocio, crypto.randomUUID() + '.mp4');
    const abs = path.join('/app/media', rel);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await comprimirVideo(tmp, abs);
    const nombre = filename.replace(/\.[^.]+$/, '');
    const id = await db.crearItemBiblioteca(req.negocioId, rel, 'video', nombre, carpeta);
    res.json({ ok: true, id });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'upload' }); }
  finally { fs.promises.unlink(tmp).catch(() => {}); }
});
// Descargar material de la biblioteca: 1 ítem = el archivo tal cual; varios = un .zip.
// Seguridad: solo se sirve lo que pertenece al negocio activo (path del media store con su slug,
// o una URL que exista como media de una pieza suya). Nada de rutas arbitrarias.
app.post('/api/biblioteca/descargar', async (req, res) => {
  try {
    const pedidos = ((req.body || {}).items || []).slice(0, 200);
    if (!pedidos.length) return res.status(400).json({ error: 'sin_items' });

    // Prefijos del media store que son de este negocio.
    const okPrefijos = ['biblioteca/', 'material/prop/', 'avisos/', 'marca/'].map(p => p + req.negocio + '/');
    const local = u => {
      let s = String(u || '').trim()
        .replace(/^https?:\/\/[^/]+\/media\//, '').replace(/^\/?media\//, '');
      if (!s || s.includes('..')) return null;
      return okPrefijos.some(p => s.startsWith(p)) ? s : null;
    };
    // URLs externas (piezas publicadas): validarlas contra la DB de este negocio.
    const externas = pedidos.map(i => String(i.url || '')).filter(u => /^https?:/.test(u) && !local(u));
    const validas = externas.length ? await db.urlsDeMediaDelNegocio(req.negocioId, externas) : new Set();

    const arch = [];
    for (const it of pedidos) {
      const rel = local(it.url);
      const nombre = String(it.nombre || 'archivo').replace(/[/\\?%*:|"<>]/g, '-').slice(0, 80);
      if (rel) arch.push({ tipo: 'disco', ruta: path.join('/app/media', rel), nombre, ext: (rel.match(/\.[a-z0-9]+$/i) || [''])[0] });
      else if (validas.has(String(it.url))) arch.push({ tipo: 'url', url: String(it.url), nombre, ext: (String(it.url).match(/\.[a-z0-9]+(?=($|\?))/i) || [''])[0] });
    }
    if (!arch.length) return res.status(403).json({ error: 'sin_acceso' });

    const nombreCon = a => a.nombre.toLowerCase().endsWith(a.ext.toLowerCase()) ? a.nombre : (a.nombre + a.ext);

    if (arch.length === 1) {                       // uno solo: el archivo, sin zip
      const a = arch[0];
      res.set('Content-Disposition', `attachment; filename="${nombreCon(a)}"`);
      if (a.tipo === 'disco') {
        if (!fs.existsSync(a.ruta)) return res.status(404).json({ error: 'no_existe' });
        return fs.createReadStream(a.ruta).pipe(res);
      }
      const r = await fetch(a.url, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) return res.status(502).json({ error: 'origen' });
      res.set('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
      return res.end(Buffer.from(await r.arrayBuffer()));
    }

    const hoy = new Date().toISOString().slice(0, 10);
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename="biblioteca-${req.negocio}-${hoy}.zip"`);
    const archive = archiver('zip', { store: true });   // imágenes/videos ya vienen comprimidos
    archive.on('error', e => { console.error('zip bib', e.message); if (!res.headersSent) res.status(500).end(); });
    archive.pipe(res);
    const usados = new Set();
    for (const a of arch) {
      let n = nombreCon(a), i = 1;
      while (usados.has(n)) { n = nombreCon(a).replace(/(\.[^.]+)?$/, `-${++i}$1`); }   // sin pisar nombres repetidos
      usados.add(n);
      try {
        if (a.tipo === 'disco') { if (fs.existsSync(a.ruta)) archive.file(a.ruta, { name: n }); }
        else {
          const r = await fetch(a.url, { signal: AbortSignal.timeout(30000) });
          if (r.ok) archive.append(Buffer.from(await r.arrayBuffer()), { name: n });
        }
      } catch (e) { console.error('zip bib item', a.nombre, e.message); }
    }
    await archive.finalize();
  } catch (e) { console.error('descargar bib', e.message); if (!res.headersSent) res.status(500).json({ error: 'zip' }); }
});

// Preservar un asset (p.ej. material aportado, que se depura) copiándolo a la base "Terminado".
app.post('/api/biblioteca/preservar', async (req, res) => {
  try {
    const srcRel = String((req.body && req.body.media_path) || '').replace(/^\/+/, '').replace(/^media\//, '');
    if (!srcRel || srcRel.includes('..')) return res.status(400).json({ ok: false });
    const src = path.join('/app/media', srcRel);
    const ext = ((srcRel.match(/\.([a-z0-9]{2,5})$/i) || [, ''])[1] || 'jpg').toLowerCase();
    const rel = path.posix.join('biblioteca', req.negocio, crypto.randomUUID() + '.' + ext);
    const dst = path.join('/app/media', rel);
    await fs.promises.mkdir(path.dirname(dst), { recursive: true });
    await fs.promises.copyFile(src, dst);
    const tipo = (req.body && req.body.tipo === 'video') ? 'video' : 'image';
    const id = await db.crearItemBiblioteca(req.negocioId, rel, tipo, (req.body && req.body.nombre) || null, 'Terminado', 'aportado');
    res.json({ ok: true, id });
  } catch (e) { console.error('preservar', e.message); res.status(500).json({ ok: false }); }
});
// Crear / borrar carpeta del taller.
app.post('/api/biblioteca/carpeta', async (req, res) => {
  try {
    const nombre = String((req.body && req.body.nombre) || '').trim();
    if (!nombre) return res.status(400).json({ ok: false, error: 'nombre_requerido' });
    res.json({ ok: await db.crearCarpetaBiblioteca(req.negocioId, nombre) });
  } catch (e) { console.error('biblio carpeta', e.message); res.status(500).json({ ok: false }); }
});
app.delete('/api/biblioteca/carpeta/:nombre', async (req, res) => {
  try { res.json({ ok: await db.delCarpetaBiblioteca(req.negocioId, decodeURIComponent(req.params.nombre)) }); }
  catch (e) { console.error('biblio del carpeta', e.message); res.status(500).json({ ok: false }); }
});
// Mover / borrar un ítem del taller.
app.post('/api/biblioteca/item/:id/mover', async (req, res) => {
  try {
    const carpeta = String((req.body && req.body.carpeta) || '').trim();
    if (!carpeta) return res.status(400).json({ ok: false, error: 'carpeta_requerida' });
    res.json({ ok: await db.moverItemBiblioteca(req.negocioId, req.params.id, carpeta) });
  } catch (e) { console.error('biblio mover', e.message); res.status(500).json({ ok: false }); }
});
app.delete('/api/biblioteca/item/:id', async (req, res) => {
  try {
    const row = await db.delItemBiblioteca(req.negocioId, req.params.id);
    if (row && row.media_path) borrarMediaFile(row.media_path);
    res.json({ ok: !!row });
  } catch (e) { console.error('biblio del item', e.message); res.status(500).json({ ok: false }); }
});

// Pedido al bibliotecario: crear/editar un asset (instruccion + fuente opcional). Lo procesa el worker.
app.post('/api/biblioteca/solicitar', async (req, res) => {
  try {
    const instruccion = String((req.body && req.body.instruccion) || '').trim();
    if (!instruccion) return res.status(400).json({ ok: false, error: 'instruccion_requerida' });
    const origenUrl = (req.body && req.body.origen_url) ? String(req.body.origen_url).slice(0, 1000) : null;
    const origenTipo = (req.body && req.body.origen_tipo === 'video') ? 'video' : (origenUrl ? 'image' : null);
    const id = await db.crearSolicitudBiblioteca(req.negocioId, instruccion, origenUrl, origenTipo);
    res.json({ ok: true, id });
  } catch (e) { console.error('biblio solicitar', e.message); res.status(500).json({ ok: false }); }
});

// Borrar un asset/solicitud del bibliotecario (y su archivo).
app.delete('/api/biblioteca/generado/:id', async (req, res) => {
  try {
    const row = await db.delSolicitudBiblioteca(req.negocioId, req.params.id);
    if (row && row.resultado_path) borrarMediaFile(row.resultado_path);
    res.json({ ok: !!row });
  } catch (e) { console.error('biblio del', e.message); res.status(500).json({ ok: false }); }
});

// Bitácora de generación de una pieza (cómo la armó el creativo: lógica + herramientas).
app.get('/api/piezas/:id/bitacora', async (req, res) => {
  try { const b = await db.getBitacora(req.params.id); b ? res.json(b) : res.status(404).json({ error: 'no_existe' }); }
  catch (e) { console.error('bitacora', e.message); res.status(500).json({ error: 'db' }); }
});

// Galería de materiales aportados a un requerimiento (para el modal de interacción).
app.get('/api/requerimientos/:id/materiales', async (req, res) => {
  try { res.json(await db.getMateriales(req.params.id)); }
  catch (e) { console.error('materiales', e.message); res.status(500).json({ error: 'db' }); }
});

// Quitar un material de la galería (antes de generar).
// Borra del media store un archivo relativo (guard contra path traversal; media_path viene de nuestra DB).
function borrarMediaFile(rel) {
  if (!rel || rel.includes('..') || rel.startsWith('/')) return;
  fs.promises.unlink(path.join('/app/media', rel)).catch(() => {});
}
app.delete('/api/requerimientos/:id/material/:mid', async (req, res) => {
  try { const row = await db.delMaterial(req.params.id, req.params.mid); if (row) borrarMediaFile(row.media_path); res.json({ ok: !!row }); }
  catch (e) { console.error('del material', e.message); res.status(500).json({ ok: false }); }
});

// Guarda un archivo (dataURL base64) en el media store en disco (/app/media/<subdir>/<uuid>.<ext>)
// y devuelve {mediaPath, mediaType, filename}. Reemplaza a Telegram: el Bot API descarga hasta 20MB,
// insuficiente para videos. El volumen es el mismo que lee el creativo (host) — sin límite de tamaño.
// Comprime un video a calidad apta para Instagram (H.264, máx 1080px de ancho, faststart).
// Reduce mucho el peso de videos de celular (4K) sin pérdida visible en feed/reels.
function comprimirVideo(src, dst) {
  return new Promise((resolve, reject) => {
    const args = ['-i', src, '-vf', "scale='min(1080,iw)':-2", '-c:v', 'libx264', '-crf', '26',
      '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart', '-y', dst];
    const ff = spawn('ffmpeg', args);
    let err = '';
    ff.stderr.on('data', d => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    ff.on('error', e => reject(new Error('ffmpeg no disponible: ' + e.message)));
    ff.on('close', code => code === 0 ? resolve() : reject(new Error('No se pudo comprimir el video')));
  });
}

// Duración real del video (ffprobe): así el aviso no depende de que el usuario la adivine.
function duracionVideo(src) {
  return new Promise(resolve => {
    const ff = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', src]);
    let out = '';
    ff.stdout.on('data', d => { out += d; });
    ff.on('error', () => resolve(null));
    ff.on('close', () => { const s = Math.round(parseFloat(out)); resolve(Number.isFinite(s) && s > 0 ? s : null); });
  });
}

// Cuadro de portada del video: sin esto la tarjeta del aviso se ve como un rectángulo negro.
function posterVideo(src, dst) {
  return new Promise(resolve => {
    const ff = spawn('ffmpeg', ['-ss', '1', '-i', src, '-vframes', '1', '-q:v', '3', '-y', dst]);
    ff.on('error', () => resolve(false));
    ff.on('close', code => resolve(code === 0 && fs.existsSync(dst)));
  });
}

// Recibe el video crudo por streaming (sin base64) a un archivo temporal. Devuelve la ruta temp.
function recibirStream(req, tmp, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const ws = fs.createWriteStream(tmp);
    const fail = (e) => { try { ws.destroy(); } catch {} fs.promises.unlink(tmp).catch(() => {}); reject(e); };
    req.on('data', c => { size += c.length; if (size > max) { try { req.destroy(); } catch {} fail(Object.assign(new Error('El video es demasiado grande'), { http: 413 })); } });
    ws.on('error', fail); req.on('error', fail);
    ws.on('finish', () => resolve(size));
    req.pipe(ws);
  });
}

async function guardarMaterialDisco(body, subdir) {
  const dataUrl = String((body && body.dataUrl) || '');
  const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) { const e = new Error('archivo_invalido'); e.http = 400; throw e; }
  const mime = m[1];
  const buf = Buffer.from(m[2], 'base64');
  const mediaType = mime.startsWith('video/') ? 'video' : 'photo';
  const filename = String((body && body.filename) || (mediaType === 'video' ? 'material.mp4' : 'material.jpg'));
  const ext = ((filename.match(/\.([a-z0-9]{2,5})$/i) || [, ''])[1] || (mediaType === 'video' ? 'mp4' : 'jpg')).toLowerCase();
  const rel = path.posix.join(subdir, `${crypto.randomUUID()}.${ext}`);
  const abs = path.join('/app/media', rel);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, buf);
  return { mediaPath: rel, mediaType, filename };
}

// Sube un archivo (base64) al bot como documento (preserva calidad) y devuelve {fileId, mediaType, filename}.
// Lanza un Error con .http para que el handler responda el status correcto.
async function subirMaterialTg(body, caption) {
  if (!BOT) { const e = new Error('sin_bot'); e.http = 503; throw e; }
  const dataUrl = String((body && body.dataUrl) || '');
  const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) { const e = new Error('archivo_invalido'); e.http = 400; throw e; }
  const mime = m[1];
  const buf = Buffer.from(m[2], 'base64');
  const mediaType = mime.startsWith('video/') ? 'video' : 'photo';
  const filename = String((body && body.filename) || (mediaType === 'video' ? 'material.mp4' : 'material.jpg'));
  const fd = new FormData();
  fd.append('chat_id', CHAT);
  fd.append('caption', caption);
  fd.append('document', new Blob([buf], { type: mime }), filename);
  const tg = await fetch(`https://api.telegram.org/bot${BOT}/sendDocument`, { method: 'POST', body: fd, signal: AbortSignal.timeout(60000) }).then(r => r.json());
  const fileId = tg && tg.result && tg.result.document && tg.result.document.file_id;
  if (!fileId) { const e = new Error('telegram'); e.http = 502; throw e; }
  return { fileId, mediaType, filename };
}

// Aportar material desde el panel: el archivo se suma a la galería del requerimiento. NO dispara la
// generación (eso lo hace el botón "Generar publicación").
app.post('/api/requerimientos/:id/material', async (req, res) => {
  try {
    const { mediaPath, mediaType, filename } = await guardarMaterialDisco(req.body, path.posix.join('material/req', req.params.id));
    const mat = await db.addMaterial(req.params.id, mediaPath, mediaType, filename);
    if (!mat) return res.status(409).json({ ok: false, error: 'estado' });
    res.json({ ok: true, material: mat });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'upload' }); }
});

// Agregar material a una propuesta ELIGIÉNDOLO de la biblioteca: se copia el archivo a la propuesta.
app.post('/api/requerimientos/:id/material-biblioteca', async (req, res) => {
  try {
    const srcRel = String((req.body && req.body.media_path) || '').replace(/^\/+/, '').replace(/^media\//, '');
    if (!srcRel || srcRel.includes('..')) return res.status(400).json({ ok: false, error: 'ruta' });
    const src = path.join('/app/media', srcRel);
    const ext = ((srcRel.match(/\.([a-z0-9]{2,5})$/i) || [, ''])[1] || 'jpg').toLowerCase();
    const rel = path.posix.join('material/req', req.params.id, crypto.randomUUID() + '.' + ext);
    const dst = path.join('/app/media', rel);
    await fs.promises.mkdir(path.dirname(dst), { recursive: true });
    await fs.promises.copyFile(src, dst);
    const tipo = (req.body && req.body.tipo === 'video') ? 'video' : 'image';
    const mat = await db.addMaterial(req.params.id, rel, tipo, (req.body && req.body.filename) || null);
    if (!mat) { await fs.promises.unlink(dst).catch(() => {}); return res.status(409).json({ ok: false, error: 'estado' }); }
    res.json({ ok: true, material: mat });
  } catch (e) { console.error('material-biblioteca', e.message); res.status(500).json({ ok: false }); }
});

// --- Carrusel de una pieza en aprobación: reordenar, sumar y quitar fotos ---
// Va con soloAprobador porque cambia lo que se va a publicar: es parte de la revisión, no de
// prepararla. La pieza sigue pendiente después de tocarla; sigue haciendo falta aprobarla.
const errCarr = {
  no_existe: 'No encontré esa pieza o esa foto.',
  canal: 'Esto es sólo para publicaciones de Instagram.',
  no_pendiente: 'Sólo se puede editar mientras está pendiente de aprobación.',
  desincronizado: 'La pieza cambió mientras la editabas. Recargá y probá de nuevo.',
  url_invalida: 'La imagen tiene que estar en una URL pública https.',
  url_inaccesible: 'No pude descargar esa imagen. Instagram tampoco va a poder.',
  no_es_imagen: 'Los slides del carrusel tienen que ser imágenes.',
  repetida: 'Esa foto ya está en el carrusel.',
  tope: 'Instagram admite hasta 10 fotos por carrusel.',
  minimo: 'Un carrusel necesita al menos 2 fotos. Para dejar una sola, pedí la modificación al creativo.',
};
const resCarr = (res, r) => res.status(r.ok ? 200 : 409)
  .json(r.ok ? r : { ...r, mensaje: errCarr[r.error] || 'No se pudo.' });

app.patch('/api/piezas/:id/carrusel', soloAprobador, async (req, res) => {
  try { resCarr(res, await db.reordenarCarrusel(req.negocioId, req.params.id, (req.body || {}).orden)); }
  catch (e) { console.error('carrusel-orden', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});
app.post('/api/piezas/:id/carrusel', soloAprobador, async (req, res) => {
  try {
    const b = req.body || {};
    // Tres orígenes, una sola puerta: una URL pública tal cual, un ítem de la biblioteca, o un
    // archivo de disco que primero se guarda en el media store. Instagram descarga la imagen
    // desde afuera, así que en los tres casos termina siendo una URL pública de este host.
    let url = String(b.url || '').trim();
    if (!url && b.dataUrl) {
      const { mediaPath } = await guardarMaterialDisco(b, path.posix.join('carrusel', req.negocio));
      url = `https://${req.get('host')}/media/` + mediaPath.split('/').map(encodeURIComponent).join('/');
    } else if (!url && b.media_path) {
      url = `https://${req.get('host')}/media/` + String(b.media_path).split('/').map(encodeURIComponent).join('/');
    }
    resCarr(res, await db.agregarSlide(req.negocioId, req.params.id, { url }));
  } catch (e) { res.status(e.http || 500).json({ ok: false, mensaje: e.message || 'No se pudo subir.' }); }
});
app.delete('/api/piezas/:id/carrusel/:mid', soloAprobador, async (req, res) => {
  try { resCarr(res, await db.quitarSlide(req.negocioId, req.params.id, req.params.mid)); }
  catch (e) { console.error('carrusel-del', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// --- Chat sobre una pieza: un hilo por pieza, asincrónico ---
app.get('/api/piezas/:id/chat', async (req, res) => {
  try { const r = await db.getChatPieza(req.negocioId, req.params.id);
    res.status(r.ok ? 200 : 404).json(r); }
  catch (e) { console.error('chat-leer', e.message); res.status(500).json({ ok: false }); }
});
app.post('/api/piezas/:id/chat', async (req, res) => {
  try {
    const r = await db.escribirEnChat(req.negocioId, req.params.id, (req.body || {}).texto);
    res.status(r.ok ? 200 : 409).json(r);
  } catch (e) { console.error('chat-escribir', e.message); res.status(500).json({ ok: false }); }
});

// --- Lo que el creativo aprendió de las correcciones, esperando el visto ---
app.get('/api/aprendizaje', async (req, res) => {
  try { res.json(await db.getAprendizajes(req.negocioId)); }
  catch (e) { console.error('aprendizaje', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/aprendizaje/destilar', async (req, res) => {
  try { const r = await db.pedirAprendizaje(req.negocioId); res.status(r.ok ? 200 : 409).json(r); }
  catch (e) { console.error('aprendizaje-destilar', e.message); res.status(500).json({ ok: false }); }
});
// Aceptar es lo único que toca el brief, y por eso pide permiso de aprobador: cambia el criterio
// con el que van a trabajar todos los agentes de ahí en más.
app.post('/api/aprendizaje/:id/:accion', soloAprobador, async (req, res) => {
  try {
    const ac = req.params.accion;
    if (!['aceptar', 'descartar'].includes(ac)) return res.status(400).json({ ok: false });
    const r = await db.decidirAprendizaje(req.negocioId, req.params.id, ac === 'aceptar');
    res.status(r.ok ? 200 : 409).json(r);
  } catch (e) { console.error('aprendizaje-decidir', e.message); res.status(500).json({ ok: false }); }
});

// --- Material aportado al RECHAZAR una pieza (se adjunta al brief que la generó, para la corrección) ---
app.get('/api/piezas/:id/materiales', async (req, res) => {
  try { res.json(await db.getMaterialesPorPieza(req.params.id)); }
  catch (e) { console.error('materiales pieza', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/piezas/:id/material', async (req, res) => {
  try {
    const { mediaPath, mediaType, filename } = await guardarMaterialDisco(req.body, path.posix.join('material/pieza', req.params.id));
    const mat = await db.addMaterialPorPieza(req.params.id, mediaPath, mediaType, filename);
    if (!mat) return res.status(409).json({ ok: false, error: 'no_pendiente' });
    res.json({ ok: true, material: mat });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'upload' }); }
});
app.delete('/api/piezas/:id/material/:mid', async (req, res) => {
  try { const row = await db.delMaterialPorPieza(req.params.id, req.params.mid); if (row) borrarMediaFile(row.media_path); res.json({ ok: !!row }); }
  catch (e) { console.error('del material pieza', e.message); res.status(500).json({ ok: false }); }
});

// --- Programación de pantalla (privado) — a nivel PANTALLA, cross-proyecto (no usa la marca activa) ---
// Resuelve la pantalla destino: ?pantalla=<slug> o la pantalla activa por defecto.
async function resolvePantalla(req) {
  return req.query.pantalla ? db.getPantallaPorSlug(String(req.query.pantalla)) : db.getPantallaActiva();
}
// --- Avisos cargados A MANO (material ya listo: no lo hizo el creativo) ---
// Entran por la misma puerta que los del creativo: nacen 'pendiente_aprobacion'.
const urlMedia = (req, rel) => `https://${req.get('host')}/media/` +
  rel.split('/').map(encodeURIComponent).join('/');

// 1) Desde la BIBLIOTECA: el archivo ya está en el media store, solo lo apuntamos.
app.post('/api/avisos/manual', async (req, res) => {
  try {
    const b = req.body || {};
    const rel = String(b.media_path || '').replace(/^\/+/, '').replace(/^media\//, '');
    if (!rel || rel.includes('..')) return res.status(400).json({ ok: false, error: 'media_requerida' });

    // Un video SIEMPRE necesita póster: sin él la tarjeta se ve negra y la vista de programación
    // intenta meter un .mp4 dentro de un <img> (no se ve nada). Si vino de la biblioteca no lo
    // trae, así que lo sacamos acá del archivo que ya está en disco.
    let poster = b.poster_url || null;
    if (b.tipo === 'video' && !poster) poster = await asegurarPoster(req, rel);

    const r = await db.crearAvisoManual(req.negocioId, {
      titulo: b.titulo, duracion_s: b.duracion_s, momento: b.momento,
      tipo: b.tipo, url: urlMedia(req, rel), poster_url: poster,
    });
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) { console.error('aviso-manual', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

// Póster de un video que ya vive en el media store. Reusa el .jpg si ya lo generamos antes.
async function asegurarPoster(req, rel) {
  try {
    const abs = path.join('/app/media', rel);
    if (!fs.existsSync(abs)) return null;
    const relPost = rel.replace(/\.[^.]+$/, '') + '.jpg';
    const absPost = path.join('/app/media', relPost);
    if (!fs.existsSync(absPost) && !(await posterVideo(abs, absPost))) return null;
    return urlMedia(req, relPost);
  } catch (_) { return null; }
}

// 2) Desde DISCO (imagen, dataURL). Guarda en el media store bajo avisos/<marca>/.
app.post('/api/avisos/subir', async (req, res) => {
  try {
    const { mediaPath, mediaType } = await guardarMaterialDisco(req.body, path.posix.join('avisos', req.negocio));
    res.json({ ok: true, media_path: mediaPath, tipo: mediaType });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'upload' }); }
});

// 3) Desde DISCO (video, streaming + compresión). Devuelve además la duración real y el póster,
//    para que el usuario no tenga que adivinar ni vea una tarjeta negra.
app.post('/api/avisos/subir-video', async (req, res) => {
  const tmp = path.join('/tmp', 'av_' + crypto.randomUUID() + '.src');
  try {
    const MAX = 600 * 1024 * 1024;
    if (Number(req.headers['content-length'] || 0) > MAX) { const e = new Error('El video supera los 600MB'); e.http = 413; throw e; }
    await recibirStream(req, tmp, MAX);
    const base = crypto.randomUUID();
    const rel = path.posix.join('avisos', req.negocio, base + '.mp4');
    const abs = path.join('/app/media', rel);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await comprimirVideo(tmp, abs);
    const relPost = path.posix.join('avisos', req.negocio, base + '.jpg');
    const okPost = await posterVideo(abs, path.join('/app/media', relPost));
    res.json({
      ok: true, media_path: rel, tipo: 'video',
      duracion_s: await duracionVideo(abs),
      poster_url: okPost ? urlMedia(req, relPost) : null,
    });
  } catch (e) { res.status(e.http || 500).json({ ok: false, error: e.message || 'upload' }); }
  finally { fs.promises.unlink(tmp).catch(() => {}); }
});

// --- Contactos de la marca (dueño, community manager, pauta…) ---
app.get('/api/contactos', async (req, res) => {
  try { res.json(await db.getContactos(req.negocioId)); }
  catch (e) { console.error('contactos', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/contactos', async (req, res) => {
  try { res.json(await db.guardarContactos(req.negocioId, (req.body || {}).contactos)); }
  catch (e) { console.error('contactos-set', e.message); res.status(500).json({ ok: false, error: 'db' }); }
});

app.get('/api/avisos-aprobados', async (req, res) => {
  try { res.json(await db.getAvisosAprobados()); }   // de TODOS los proyectos (mix)
  catch (e) { console.error('avisos-aprob', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/programas', async (req, res) => {
  try { const pa = await resolvePantalla(req); res.json(pa ? await db.getProgramas(pa.id) : []); }
  catch (e) { console.error('programas', e.message); res.status(500).json({ error: 'db' }); }
});
app.get('/api/programas/:id', async (req, res) => {
  try {
    const pa = await resolvePantalla(req); if (!pa) return res.status(404).json({ error: 'sin_pantalla' });
    const p = await db.getPrograma(req.params.id, pa.id); p ? res.json(p) : res.status(404).json({ error: 'no_existe' });
  } catch (e) { console.error('programa', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/programas', async (req, res) => {
  try {
    const pa = await resolvePantalla(req); if (!pa) return res.status(409).json({ ok: false, error: 'sin_pantalla' });
    res.json({ ok: true, id: await db.crearPrograma(String((req.body && req.body.nombre) || 'Programa').slice(0, 120), pa.id) });
  } catch (e) { console.error('crear prog', e.message); res.status(500).json({ ok: false }); }
});
app.put('/api/programas/:id', async (req, res) => {
  try {
    const pa = await resolvePantalla(req); if (!pa) return res.status(409).json({ ok: false, error: 'sin_pantalla' });
    const nombre = req.body && req.body.nombre != null ? String(req.body.nombre).slice(0, 120) : null;
    const piezas = Array.isArray(req.body && req.body.piezas) ? req.body.piezas : [];
    res.json({ ok: await db.guardarPrograma(req.params.id, nombre, piezas, pa.id) });
  } catch (e) { console.error('guardar prog', e.message); res.status(500).json({ ok: false }); }
});
app.post('/api/programas/:id/activar', soloAprobador, async (req, res) => {
  try { const pa = await resolvePantalla(req); res.json({ ok: pa ? await db.activarPrograma(req.params.id, pa.id) : false }); }
  catch (e) { console.error('activar prog', e.message); res.status(500).json({ ok: false }); }
});
app.delete('/api/programas/:id', async (req, res) => {
  try { const pa = await resolvePantalla(req); res.json({ ok: pa ? await db.eliminarPrograma(req.params.id, pa.id) : false }); }
  catch (e) { console.error('del prog', e.message); res.status(500).json({ ok: false }); }
});

// Descarga del programa como .zip autocontenido: los mp4 en orden + manifest.json (para reproducir offline en la pantalla).
app.get('/api/programas/:id/download', async (req, res) => {
  try {
    const pa = await resolvePantalla(req); if (!pa) return res.status(404).json({ error: 'sin_pantalla' });
    const prog = await db.getPrograma(req.params.id, pa.id);
    if (!prog) return res.status(404).json({ error: 'no_existe' });
    const items = (prog.items || []).filter(it => it.media && it.media.url);
    if (!items.length) return res.status(409).json({ error: 'programa_vacio' });
    const slug = (prog.nombre || 'programa').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'programa';
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename="programa-${slug}.zip"`);
    const archive = archiver('zip', { store: true });   // store: el mp4 ya está comprimido, no recomprimir
    archive.on('error', e => { console.error('zip', e.message); if (!res.headersSent) res.status(500).end(); });
    archive.pipe(res);
    const manifest = { programa: prog.nombre, generado: new Date().toISOString(), reproduccion: 'loop, en orden', items: [] };
    let idx = 0;
    for (const it of items) {
      idx++;
      const label = (it.marca_slug || 'aviso') + '-' + String(it.numero).padStart(4, '0');
      const fname = `${String(idx).padStart(2, '0')}_${label}.mp4`;
      try {
        const r = await fetch(it.media.url, { signal: AbortSignal.timeout(30000) });
        if (!r.ok) { console.error('zip fetch', it.media.url, r.status); continue; }
        archive.append(Buffer.from(await r.arrayBuffer()), { name: fname });
        manifest.items.push({ orden: idx, archivo: fname, marca: it.marca_slug, numero: it.numero, titulo: it.titulo_interno, duracion_s: it.duracion_s || 10 });
      } catch (e) { console.error('zip item', it.numero, e.message); }
    }
    archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
    await archive.finalize();
  } catch (e) { console.error('download prog', e.message); if (!res.headersSent) res.status(500).json({ error: 'zip' }); }
});

// --- VNNOX: entrega del programa a la pantalla DOOH (nube de Novastar) ---
// Estado/diagnóstico: si está configurado + lista de players y su estado online.
app.get('/api/pantalla/vnnox', async (req, res) => {
  try {
    if (!vnnox.configured()) return res.json({ configurado: false });
    const r = await vnnox.listPlayers();
    const players = (r.json && r.json.rows) ? r.json.rows.map(p => ({
      playerId: p.playerId, name: p.name, sn: p.sn, online: p.onlineStatus === 1, width: p.width, height: p.height,
    })) : [];
    res.json({ configurado: true, status: r.status, players, targets: vnnox.PLAYER_IDS });
  } catch (e) { console.error('vnnox status', e.message); res.status(500).json({ configurado: true, error: 'vnnox' }); }
});

// Publica un programa a la pantalla: calcula md5+size de cada video y llama a /v2/player/program/normal.
app.post('/api/programas/:id/enviar-pantalla', soloAprobador, async (req, res) => {
  try {
    if (!vnnox.configured()) return res.status(503).json({ ok: false, error: 'vnnox_no_configurado' });
    const pa = await resolvePantalla(req); if (!pa) return res.status(404).json({ ok: false, error: 'sin_pantalla' });
    const prog = await db.getPrograma(req.params.id, pa.id);
    if (!prog) return res.status(404).json({ ok: false, error: 'no_existe' });
    const items = (prog.items || []).filter(it => it.media && it.media.url);
    if (!items.length) return res.status(409).json({ ok: false, error: 'programa_vacio' });
    const vids = [];
    for (const it of items) {
      const r = await fetch(it.media.url, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) return res.status(502).json({ ok: false, error: 'media_inaccesible', url: it.media.url, status: r.status });
      const buf = Buffer.from(await r.arrayBuffer());
      vids.push({
        url: it.media.url,
        md5: crypto.createHash('md5').update(buf).digest('hex'),
        size: buf.length,
        durMs: (it.duracion_s || 10) * 1000,
        label: (it.marca_slug || 'aviso') + '-' + String(it.numero).padStart(4, '0'),
      });
    }
    const fecha = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const playerIds = (pa.vnnox_player_ids && pa.vnnox_player_ids.length) ? pa.vnnox_player_ids : null;
    const out = await vnnox.publishProgram(vids, playerIds, `${prog.nombre} · ${fecha}`);
    const ok = out.status >= 200 && out.status < 300;
    res.json({ ok, status: out.status, resp: out.json });
  } catch (e) { console.error('enviar-pantalla', e.message); res.status(500).json({ ok: false, error: 'vnnox' }); }
});

// --- Pantallas (gestión multi-pantalla, nivel plataforma) ---
const slugify = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'pantalla';
const toIds = v => Array.isArray(v) ? v.map(x => String(x).trim()).filter(Boolean)
  : String(v || '').split(',').map(x => x.trim()).filter(Boolean);
const pantallaBody = b => ({
  nombre: String((b && b.nombre) || '').slice(0, 120) || 'Pantalla',
  ubicacion: b && b.ubicacion != null ? String(b.ubicacion).slice(0, 200) : null,
  ancho: b && b.ancho ? (parseInt(b.ancho, 10) || null) : null,
  alto: b && b.alto ? (parseInt(b.alto, 10) || null) : null,
  vnnox_player_ids: toIds(b && b.vnnox_player_ids),
  activo: !(b && b.activo === false),
});

app.get('/api/pantallas', async (req, res) => {
  try {
    const rows = await db.getPantallas();
    let onMap = null;                                   // estado online por player (best-effort vía VNNOX)
    if (vnnox.configured()) {
      try { const r = await vnnox.listPlayers(); onMap = {}; ((r.json && r.json.rows) || []).forEach(p => { onMap[p.playerId] = p.onlineStatus === 1; }); }
      catch (_) { onMap = null; }
    }
    const out = [];
    for (const p of rows) out.push({
      ...p,
      online: onMap ? (p.vnnox_player_ids || []).some(id => onMap[id]) : null,
      programa: await db.getProgramaActivo(p.id),   // programa activo + sus avisos (para el tablero)
    });
    res.json(out);
  } catch (e) { console.error('pantallas', e.message); res.status(500).json({ error: 'db' }); }
});
app.post('/api/pantallas', async (req, res) => {
  try {
    const d = pantallaBody(req.body);
    d.slug = slugify((req.body && req.body.slug) || d.nombre);
    const id = await db.crearPantalla(d);
    res.json({ ok: true, id, slug: d.slug });
  } catch (e) {
    if (String(e.message).includes('duplicate')) return res.status(409).json({ ok: false, error: 'slug_duplicado' });
    console.error('crear pantalla', e.message); res.status(500).json({ ok: false });
  }
});
app.put('/api/pantallas/:id', async (req, res) => {
  try { res.json({ ok: await db.actualizarPantalla(req.params.id, pantallaBody(req.body)) }); }
  catch (e) { console.error('upd pantalla', e.message); res.status(500).json({ ok: false }); }
});
app.delete('/api/pantallas/:id', async (req, res) => {
  try { const r = await db.eliminarPantalla(req.params.id); r.ok ? res.json({ ok: true }) : res.status(409).json(r); }
  catch (e) { console.error('del pantalla', e.message); res.status(500).json({ ok: false }); }
});

app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders: (res, p) => { if (/\.(html|js|css)$/.test(p)) res.setHeader('Cache-Control', 'no-cache'); }
}));

app.listen(PORT, () => console.log(`cortafuego-panel escuchando en :${PORT}`));

// Métricas y menciones: refresco al arrancar y cada 30 min.
setTimeout(refreshMetricas, 10000);
setInterval(refreshMetricas, 30 * 60 * 1000);
setTimeout(refreshMenciones, 16000);
setInterval(refreshMenciones, 30 * 60 * 1000);
