// The few pages opened by hand in Safari.
import { randomId } from "./util.js";

export const esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

const CSS = `body{font:17px/1.5 -apple-system,system-ui,sans-serif;background:#0f1a15;color:#eaf4ee;max-width:34rem;margin:0 auto;padding:1.5rem}
h1{font-size:1.5rem;font-weight:500}h2{font-size:1.1rem;margin-top:2rem}a{color:#9fdcb7}p,li{color:#c9dbd1}
label{display:block;margin:1rem 0}input,select,button,textarea{font:inherit;width:100%;box-sizing:border-box;padding:.7rem;border-radius:.6rem;border:1px solid #3b5547;background:#17261f;color:inherit;margin-top:.3rem}
button{background:#9fdcb7;color:#0f1a15;border:0;font-weight:600;margin-top:.8rem}button.alt{background:#24382e;color:#eaf4ee}.bad{color:#ff9b8a}.ok{color:#9fdcb7}`;

export function page(title, body, { script = "", status = 200 } = {}) {
  const nonce = randomId(16);
  return new Response(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style nonce="${nonce}">${CSS}</style><h1>${esc(title)}</h1>${body}${script && `<script nonce="${nonce}">${script}</script>`}</html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`
    }
  });
}

export const setupPage = missing => page("Preparar los secretos", `
<p>Todo ocurre dentro de tu iPad: esta página no envía nada a ningún sitio.</p>
${missing.length ? `<p class="bad">Faltan en Cloudflare: ${missing.map(esc).join(", ")}</p>` : `<p class="ok">Los tres secretos ya están guardados. Sigue en <a href="/connect">/connect</a>.</p>`}
<h2>1. Clave privada → EB_PRIVATE_KEY</h2>
<label>Elige el archivo .pem<input type="file" id="f"></label><button id="c1" disabled>Copiar la clave</button><p id="m1"></p>
<h2>2. Application ID → EB_APP_ID</h2>
<p>Cópialo del panel de Enable Banking. Suele ser también el nombre del archivo .pem.</p>
<h2>3. Contraseña de la app → APP_TOKEN</h2>
<p>Crea una nueva y guárdala en Contraseñas: la necesitarás en /connect y en la app.</p>
<input id="t" readonly aria-label="APP_TOKEN"><button id="g">Crear token</button><button id="c2" class="alt" disabled>Copiar el token</button><p id="m2"></p>`, { script: `
const $=i=>document.getElementById(i);let pem="";
$("f").onchange=async()=>{const f=$("f").files[0];pem=f?await f.text():"";const ok=/-----BEGIN (RSA )?PRIVATE KEY-----/.test(pem);
$("c1").disabled=!ok;$("m1").textContent=ok?"Clave correcta. Pulsa copiar.":"Ese archivo no es una clave privada .pem";$("m1").className=ok?"ok":"bad"};
const copy=async(v,m)=>{try{await navigator.clipboard.writeText(v);m.textContent="Copiado. Pégalo en Cloudflare.";m.className="ok"}catch(e){m.textContent="No se ha podido copiar.";m.className="bad"}};
$("c1").onclick=()=>copy(pem,$("m1"));
$("g").onclick=()=>{$("t").value=[...crypto.getRandomValues(new Uint8Array(32))].map(b=>b.toString(16).padStart(2,"0")).join("");$("c2").disabled=false};
$("c2").onclick=()=>copy($("t").value,$("m2"));` });

export const connectPage = (message = "", status = 200) => page("Conectar mis bancos", `${message}
<form method="post" action="/connect">
<input type="text" name="username" value="personal-finance" autocomplete="username" hidden>
<label>Token de la app (APP_TOKEN)<input type="password" name="token" autocomplete="current-password" required></label>
<label>Banco<select name="bank"><option value="revolut">Revolut</option><option value="bunq">bunq</option></select></label>
<label>País con el que lo vinculaste (dos letras)<input name="country" value="NL" maxlength="2" autocapitalize="characters" autocomplete="off"></label>
<button name="action" value="authorise">Autorizar la lectura</button>
<button name="action" value="check" class="alt">Comprobar la configuración</button>
</form><p>Solo se pide permiso para ver saldos y movimientos. Este servidor no puede hacer pagos.</p>`, { status });

export const importPage = r => page(`${r.bank} conectado`, `
<p>Cuentas: ${r.accounts}. El permiso caduca el ${esc(new Date(r.validUntil).toLocaleDateString("es-ES", { dateStyle: "long", timeZone: "Europe/Madrid" }))}.</p>
<p id="m">Descargando el historial… no cierres esta página.</p><p><a href="/connect">Conectar otro banco</a></p>`, { script: `
(async()=>{const m=document.getElementById("m");try{for(let i=0;i<60;i++){
const r=await fetch("/import",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({key:${JSON.stringify(r.importKey)}})});
const d=await r.json();if(!r.ok)throw new Error(d.message||d.error);
if(d.errors.length)throw new Error(d.errors.map(e=>e.error).join(", "));
if(!d.more){m.textContent="Listo: "+d.transactions+" movimientos guardados.";m.className="ok";return}
m.textContent="Descargando el historial… "+d.transactions+" movimientos. No cierres esta página."}
m.textContent="El historial es largo: el resto se descargará solo durante las próximas horas."}
catch(e){m.textContent="La descarga se ha parado ("+e.message+"). El servidor lo volverá a intentar solo.";m.className="bad"}})();` });
