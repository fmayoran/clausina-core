#!/usr/bin/env node
// Planilla de reservas de la recepción -> PDF A4. Mismo patrón que tarjeta_render.js: la página
// la sirve el panel (/planilla) y acá, en el host, que es donde está el navegador, se imprime.
// La sesión la emite el propio panel; no hay credenciales en disco.
//
// Uso: planilla_render.js <negocio_slug> <salida.pdf> [fecha YYYY-MM-DD] [turno_id]
const { chromium } = require('/root/clausina/core/node_modules/playwright');
const { execFileSync } = require('child_process');

const [slug, salidaPdf, fecha, turno] = process.argv.slice(2);
const fin = (o) => { console.log(JSON.stringify(o)); process.exit(o.ok ? 0 : 1); };
if (!slug || !salidaPdf) fin({ ok: false, error: 'uso: planilla_render.js <slug> <salida.pdf> [fecha] [turno_id]' });

const BASE = process.env.PANEL_URL || 'https://panel.clausina.ar';

function enPanel(codigo, ...args) {
  const cid = execFileSync('docker', ['ps', '-q', '-f', 'name=clausina_panel'], { encoding: 'utf8' })
    .trim().split('\n')[0];
  if (!cid) throw new Error('el panel no está corriendo');
  return execFileSync('docker', ['exec', cid, 'node', '-e', codigo, ...args], { encoding: 'utf8' }).trim();
}

(async () => {
  let nav;
  try {
    // process.exit explícito: el pool de Postgres de db.js mantiene vivo el proceso (ver tarjeta_render.js).
    const token = enPanel(
      `const db=require('/app/db'), auth=require('/app/auth');
       db.getUsuarioPorEmail(process.argv[1]).then(u=>{
         if(!u){ process.exit(1); }
         process.stdout.write(auth.issue(u.id));
         process.exit(0);
       }).catch(()=>process.exit(1));`,
      process.env.TARJETA_USUARIO || 'fernando@clausina.ar');

    nav = await chromium.launch();
    // Hora de Argentina: la planilla dice a qué hora se generó, y el host corre en UTC.
    const ctx = await nav.newContext({ timezoneId: 'America/Argentina/Buenos_Aires', locale: 'es-AR' });
    const host = new URL(BASE).hostname;
    await ctx.addCookies([
      { name: 'cf_panel', value: token, domain: host, path: '/' },
      { name: 'cf_marca', value: slug, domain: host, path: '/' },
    ]);
    const p = await ctx.newPage();
    const qs = new URLSearchParams({ pdf: '1' });
    if (fecha) qs.set('fecha', fecha);
    if (turno) qs.set('turno', turno);
    await p.goto(`${BASE}/planilla?${qs}`, { waitUntil: 'networkidle', timeout: 45000 });
    await p.waitForSelector('body[data-listo="1"]', { timeout: 20000 });
    await p.emulateMedia({ media: 'print' });
    // preferCSSPageSize: manda el @page del HTML (A4 con márgenes de impresión).
    await p.pdf({ path: salidaPdf, printBackground: true, preferCSSPageSize: true });
    await nav.close();
    fin({ ok: true, pdf: salidaPdf });
  } catch (e) {
    try { if (nav) await nav.close(); } catch (_) {}
    fin({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
})();
