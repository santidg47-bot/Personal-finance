# Servidor de Personal Finance

Cloudflare Worker con base de datos D1 que lee Revolut y bunq con Enable Banking. **Solo lectura:** `src/enablebanking.js` tiene la lista cerrada de llamadas permitidas y ninguna es de pagos.

- El reloj se despierta cada hora, pero cada cuenta se lee cada 6 horas: los bancos permiten unas 4 lecturas automáticas al día.
- `POST /sync` es el botón de actualizar. Úsalo solo cuando la persona lo pulse: avisa al banco de que está presente y no gasta ese cupo.
- Un movimiento se reconoce por cuenta + `entry_reference` (más importe y divisa), nunca por `transaction_id`, que cambia. Si falta la referencia, se usa una huella con fecha, importe y descripción.

## Puesta en marcha desde el iPad

**Nunca pegues la clave .pem, el Application ID ni el token en GitHub ni en un chat.** Solo en Cloudflare.

### 1. Crear la base de datos
1. Entra en <https://dash.cloudflare.com> y abre **Storage & databases → D1 SQL database**.
2. Pulsa **Create Database**, nombre `personal-finance`, y **Create**.
3. Copia el **Database ID** (letras y números con guiones). No es secreto.
4. Ese ID va en `wrangler.jsonc`, en lugar de `PEGAR-AQUI-EL-ID-DE-LA-BASE-DE-DATOS`. El cambio tiene que estar en la rama `main` antes de seguir.

Las tablas se crean solas.

### 2. Conectar el repositorio
1. En Cloudflare, abre **Workers & Pages → Create application → GitHub**.
2. Da acceso solo al repositorio `Personal-finance` y elígelo.
3. Rellena:
   - Nombre del proyecto: `personal-finance` (tiene que ser exactamente ese)
   - Build command: vacío
   - Deploy command: `npx wrangler deploy`
   - Root directory (puede estar en los ajustes avanzados): `server`
   - Rama de producción: `main`
4. Pulsa **Save and Deploy**. Al acabar verás una dirección como `https://personal-finance.TU-NOMBRE.workers.dev`. Guárdala.

Desde entonces, cada cambio en `main` se publica solo.

### 3. Guardar los tres secretos
Abre en Safari `https://personal-finance.TU-NOMBRE.workers.dev/setup`. Te ayuda a copiar la clave y a crear el token, sin enviar nada.

En otra pestaña, en Cloudflare: tu Worker → **Settings → Variables and Secrets → Add**, tipo **Secret**:

| Variable name | Value |
|---|---|
| `EB_PRIVATE_KEY` | El archivo .pem entero |
| `EB_APP_ID` | El Application ID de Enable Banking |
| `APP_TOKEN` | El token creado en `/setup`. Guárdalo también en Contraseñas |

Pulsa **Deploy** y recarga `/setup`: debe decir que los tres están guardados.

### 4. Añadir la dirección de vuelta en Enable Banking
En su panel: **API applications** → los tres puntos de tu aplicación → editar. Añade a las direcciones de redirección, sin borrar las que haya:

`https://personal-finance.TU-NOMBRE.workers.dev/callback`

### 5. Autorizar los bancos
1. Abre `/connect`, pega el token y pulsa **Comprobar la configuración**. Tienen que salir cuatro ✓.
2. Elige Revolut, el país con el que lo vinculaste y **Autorizar la lectura**. Acepta en el banco.
3. Al volver, no cierres la página hasta que diga **Listo**: justo después de autorizar es cuando el banco entrega el historial largo.
4. Repite con bunq.

Para renovar un permiso caducado, repite solo este paso. No se duplica nada.

### Si algo falla
- **La publicación falla:** Worker → **Deployments → View build history**. Lo habitual es que el nombre no sea `personal-finance`, que falte `server` como Root directory o que no se haya puesto el ID de la base de datos.
- **Saldos sin actualizar:** `GET /balances` indica el último error de cada cuenta. `ASPSP_RATE_LIMIT_EXCEEDED` se arregla solo a las 6 horas.
- **Token perdido o visto por alguien:** crea otro en `/setup` y sustituye `APP_TOKEN` en Cloudflare.

## API para la app

Todas llevan `Authorization: Bearer APP_TOKEN` y devuelven también:

```json
"permissions": [{ "bank": "Revolut", "valid_until": "2027-06-28T10:00:00.000Z", "days_left": 180, "status": "ok", "renew_url": "https://…/connect" }]
```

`status` es `ok`, `expiring` (14 días o menos) o `expired`.

| Llamada | Qué hace |
|---|---|
| `GET /transactions?since=2026-12-01` | Movimientos del banco. `amount` negativo = gasto. Si `next` no es null, repetir con `&after=` ese valor |
| `GET /balances` | Saldo por cuenta, última lectura y último error |
| `PUT /transactions/:id/category` | `{ "category": "Food" }`, o `null` para quitarla |
| `POST /manual` | `{ "entries": [ … ] }` con los apuntes tal como los guarda la app (`pf-tx-v1`), hasta 500. Repetir un `id` lo actualiza |
| `GET /manual?since=2026-12-01` | Los apuntes guardados. `possible_duplicate_of` señala un movimiento del banco que parece el mismo |
| `DELETE /manual/:id` | Borra un apunte |
| `POST /sync` | Actualizar ahora. Repetir mientras `more` sea `true` |

**Al conectar la app:** `sw.js` guarda para siempre todas las respuestas GET que no son de navegación. Hay que excluir las de este servidor o la app verá siempre los primeros datos.

## Pruebas

`npm install && npm test`: el Worker real en el entorno local de Cloudflare, contra un banco inventado.
