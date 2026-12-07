# Feature: Cards en 3 secciones (Producto/Serie/Administrador) + confianza por campo + campos nuevos

## Objetivo
Cada card de ficha debe mostrarse dividida VISUALMENTE en 3 secciones — PRODUCTO,
SERIE, ADMINISTRADOR — reflejando la relación de la BD (un producto tiene varias
series; una serie tiene un administrador). El MCP debe buscar toda la información
posible e indicar el % de CONFIANZA de la info buscada, por campo. Se amplía la lista
de campos de cada sección; los que falten se crean en la BD.

## Alcance (decisión del usuario)
- Ronda actual: **server Python + BD local (Docker)**. Verificación en vivo contra la
  BD local. (El Worker + migración en RDS staging = fase 2, después de validar.)
- Cambio de esquema: **migraciones SQL versionadas en el repo** aplicadas a la BD local
  ahora; producción (RDS staging) las aplica después.

## Estado verificado (information_schema, 2026-12-06)
BD local = Postgres 18.1 en Docker (host 172.18.0.2, localhost:5432), db `boba-fett-backend`.
- catalog_product: id, code, name, ticker_isin, manager, asset_class(jsonb),
  geographic_focus(jsonb), underlying(jsonb), currency, investment_horizon, created_at,
  is_deleted, deleted_at.
- catalog_product_series: id, product_code, series, management_fee_ter, flows_min,
  flows_max, return_min, return_max, created_at, is_deleted, deleted_at.
- catalog_product_series_admin: id, product_code, series, administrator, custody_fee,
  buy_commission, sell_commission, billing_currency, minimum_usd, min_commission_usd,
  created_at, is_deleted, deleted_at.

## Gap de campos vs. pedido
- **PRODUCTO (9 campos pedidos)**: TODOS existen. 0 columnas nuevas.
- **SERIE**: existen series/TER/flows_min-max/return_min-max. Faltan 6 columnas:
  | Pedido | Columna nueva | Tipo SQL | kind UI |
  |---|---|---|---|
  | Monto Mínimo de Ingreso (USD) | entry_minimum_usd | NUMERIC | num |
  | Permanencia mínima (meses) | min_permanence_months | NUMERIC | num |
  | Salida antes de plazo (permitida/no permitida) | early_exit | TEXT | text+enum |
  | Penalidad (%) | penalty_pct | NUMERIC | pct |
  | Tiene seguro (Sí/No) | has_insurance | BOOLEAN | bool (NUEVO) |
  | Fecha de Vencimiento | maturity_date | DATE | date (NUEVO) |
- **ADMINISTRADOR**: existen custodia/compra/venta/moneda cobro/mínimo/comisión mín.
  Falta 1 columna:
  | Pedido | Columna nueva | Tipo SQL | kind UI |
  |---|---|---|---|
  | Costo fijo de venta (USD) | fixed_sale_cost_usd | NUMERIC | num |
- TOTAL: **7 columnas nuevas** (6 en series, 1 en admin).

## Decisiones / supuestos (confirmar si algo no cuadra)
- **"Código" en SERIE y ADMIN**: esas tablas NO tienen código propio (se identifican por
  product_code + series + id). Supuesto: mostrar el `code` del producto (solo lectura)
  como encabezado de cada sección, para identificar a qué producto pertenece. Sin cambio
  de BD. CONFIRMAR si se esperaba un código único por fila.
- **Confianza por campo**: ya existe el mecanismo `confianza` (mapa 0-100) para productos
  WEB (los que Claude busca). Supuesto: la confianza aplica a la info BUSCADA y se muestra
  por campo en las 3 secciones; los productos ya en BD son autoritativos (sin confianza /
  100%). CONFIRMAR si se quiere confianza también sobre productos de BD.
- **Nuevos kinds**: `bool` (Sí/No) y `date` (YYYY-MM-DD). `early_exit` reutiliza el
  mecanismo de TEXT_ENUM (lista cerrada: "permitida" | "no permitida"). penalty/monto/
  costo/permanencia reutilizan pct/num existentes.
- **Almacenamiento pct**: penalty_pct se guarda como fracción (coerce /100, display *100),
  igual que management_fee_ter y las comisiones.

## TDD
No hay suite de tests automatizada en el repo (la migración CF se verificó en vivo, no por
TDD). Modo: **TDD off**. Checks funcionales por slice: aplicar migración + query de
verificación; ejecutar la tool del MCP e inspeccionar el output estructurado/visual.

## Slices
- [x] **S1 — Migraciones + esquema local (DONE).** migrations/0001_cards_3_secciones_add_fields.sql
      (idempotente, ADD COLUMN IF NOT EXISTS). Aplicado a la BD local (guard: aborta si el
      server no es local; confirmó 172.18.0.2 Docker). Verificado: 7/7 columnas presentes con
      el tipo correcto (early_exit text, has_insurance boolean, maturity_date date, el resto
      numeric). Commit: pendiente en este work-unit.
- [x] **S2 — Modelo de campos (Python) (DONE, verificado en vivo contra BD local).**
      editar.py: +6 Campo serie (entry_minimum_usd, min_permanence_months, early_exit,
      penalty_pct, has_insurance, maturity_date) + 1 admin (fixed_sale_cost_usd); nuevos kinds
      `bool` (Sí/No) y `date` (AAAA-MM-DD) en coerce/display; early_exit en TEXT_ENUM
      (permitida|no permitida); _campo_dict marca estricto+opciones para bool. ficha.py:
      _SQL_SERIES/_SQL_ADMIN, _cargar_por_codes y refrescar_card ahora SELECT las columnas
      nuevas (si no, campos_de_card daría KeyError). VERIFICADO: write+read+revert en BD-00252
      — los 7 campos con value/kind/estricto/opciones correctos; enum inválido rechazado con
      rollback. NOTA: repository.get_product + models.py (SeriesInfo/AdminSeriesInfo) NO se
      tocaron — esa ruta es la tool get_product/buscar_producto, no las cards; paridad opcional,
      diferida (se hará si se quiere exponer los campos nuevos también en get_product).
- [x] **S3 — Render 3 secciones en cards.html (DONE, datos verificados; visual pendiente).**
      Vista de LECTURA reestructurada: helper seccionesFinHTML agrupa los campos por `table`
      en PRODUCTO / SERIE / ADMINISTRADOR (orden SEC_FIN), cada sección con encabezado; el
      Código encabeza PRODUCTO; valor vacío = "—"; el badge de confianza acompaña a cada
      campo. Inmuebles conservan su layout. GRUPOS.admin "Custodio"→"Administrador".
      editar.py: etiquetas de producto alineadas al pedido (Nombre de Producto, Nombre Gestor,
      Clase de Activo, Foco Geográfico, Horizonte de inversión). Verificado: construir_cards
      agrupa product(8)/series(12)/admin(8) con los 7 campos nuevos; `node --check` del módulo
      OK. VISUAL: pendiente confirmación del usuario en claude.ai (fase Python local).
- [x] **S4 — Confianza por campo + búsqueda web de los 7 nuevos (DONE, verificado).**
      El render de confianza por campo ya salió con S3 (badge junto a cada campo en su sección).
      Extensión (decisión del usuario: sí): ProductoWeb +7 campos (monto_minimo_ingreso,
      permanencia_minima, salida_antes_plazo, penalidad, tiene_seguro, fecha_vencimiento,
      costo_fijo_venta); construir_cards mapea cada uno al prefill (penalidad vía _pct_uno_texto);
      _CONF_A_COLUMNAS +7 claves de confianza → columnas; confianza description ampliada;
      server.py _INSTRUCCIONES paso 3 ahora pide buscar esos campos + su confianza. VERIFICADO:
      card web con los 7 campos + confianza → todos los campos con value y % correctos.
- [~] **S5 (fase 2) — Portar al Worker (código DONE; deploy + migración staging = handoff).**
      Código portado a paridad con Python y `tsc --noEmit` exit 0:
      - fields.ts: Campo.kind += bool|date; etiquetas de producto/serie/admin alineadas al
        pedido; +6 Campo serie + 1 admin; SALIDA_PERMITIDAS en TEXT_ENUM (early_exit);
        display/coerce para bool (Sí/No) y date (AAAA-MM-DD, maneja el Date que devuelve pg sin
        corrimiento de zona); campoDict marca estricto+opciones["Sí","No"] para bool.
      - matching.ts + repository.ts: los 4 SELECT de series/admin que alimentan camposDeCard
        (SQL_SERIES/SQL_ADMIN, loadByCodes, fetchForRefresh) traen las 7 columnas nuevas.
        getProduct NO se tocó (misma decisión que Python: no alimenta las cards).
      - cards_ficha.ts: ProductoWebSchema +7 campos buscables; CONF_A_COLUMNAS +7 claves;
        construirCards mapea cada uno al prefill (penalidad vía pctUnoTexto).
      - cards.html: copiado desde Python (eran idénticos antes de S3).
      - index.ts: _INSTRUCCIONES paso 3 pide buscar los 7 campos nuevos + su confianza.
      VERIFICADO (sin deploy): tsc exit 0; unit-check aislado de fields.ts (14/14) para
      coerce/display de bool/date/pct + rechazo de bool/date inválidos.
      PENDIENTE (handoff al usuario, orden obligatorio): (1) migrar staging con la Alembic del
      backend (`cd boba-fett-v3/apps/backend && alembic upgrade head`, revisión 4ee7302ac66b);
      (2) DESPUÉS `wrangler deploy`; (3) verificar en vivo en claude.ai. No se puede desplegar
      antes de migrar staging: los SELECT nuevos romperían.

## Propiedad del esquema (shared DB) — migración movida al backend
La BD `boba-fett-backend` es compartida y su dueño es el backend (boba-fett-v3 → apps/backend,
Alembic). Este MCP es SOLO consumidor del esquema. La `migrations/0001` local fue RETIRADA y sus
7 columnas ahora viven en la revisión Alembic del backend `4ee7302ac66b_add_card_section_fields_
to_catalog` (down_revision c9a4e6d2f815). Ver migrations/README.md. Las tablas catalog_* se
mantienen con migraciones a mano (fuera del metadata de autogenerate), así que no hay riesgo de
drift por autogenerate. Regla: una sola fuente de verdad (Alembic del backend); nunca correr una
segunda herramienta de migraciones contra esta BD.

## Refinamiento post-merge (lista de campos autoritativa)
El usuario fijó la lista de campos por sección como autoritativa: la card debe mostrar
SOLO esos campos. Único campo fuera de lista en las secciones: `administrator` ("Custodio")
en ADMINISTRADOR (la lista pedida tiene 7 campos admin y no incluye el nombre del custodio).
Decisión del usuario (AskUserQuestion): "Solo quitar Custodio" — se mantiene el chrome de la
card (título Gestor·Producto·Serie, Valor, Similitud BD, descripción, Fuentes).
- Quitado `administrator` del whitelist de campos editables en editar.py (_ADMIN) y
  worker/src/fields.ts (ADMIN). El guardado sigue funcionando: ambos paths defaultean
  administrator="-" al insertar filas admin (editar.py _crear pop; repository.ts crearProducto).
- VERIFICADO: Python → sección admin con exactamente los 7 campos pedidos, sin `administrator`;
  Worker → tsc --noEmit exit 0. Rama fix/cards-admin-sin-custodio.

## Refinamiento: serie/admin derivados por regla (no búsqueda web)
Problema reportado: en cards web/nuevas, SERIE y ADMINISTRADOR salían casi siempre "—".
Causa (verificada contra los skills del usuario sabbi-bd-cliente-nuevo-v3 y
sabbi-retorno-esperado-asset-class): esos datos no están en la web pública — se DERIVAN por
regla (TER=comisión×1.18; rentabilidad topada por subyacente/CMA) o se defaultean a 0 (comercial
del administrador). El MCP pedía "buscarlos en web" → mismatch.
Decisión del usuario: opción 2 (ajustar instrucciones). server.py _INSTRUCCIONES y
worker/src/index.ts paso 3 reescritos: PRODUCTO se busca en web; SERIE se deriva con las reglas
de Sabbi (referencia los skills por nombre + reglas inline: TER×1.18, topes por subyacente,
monto/costo fijo → 0, campos de contrato solo si están en la ficha); confianza media/baja para
derivados. Verificado: Python importa con las instrucciones nuevas; Worker tsc exit 0.

6 campos de ADMINISTRADOR (custody_fee, buy_commission, sell_commission, billing_currency,
minimum_usd, min_commission_usd) NO existen en el modelo ProductoWeb ni en el prefill (solo
costo_fijo_venta tiene clave web), así que en cards web quedan "—".
DECISIÓN DEL USUARIO (resuelta): dejarlos en "—", SIN cambio de código. Se alinea con el
skill: la regla de faltantes carga estos campos en 0, pero el formato de la pestaña 3
(`0.00%;-0.00%;"-"`) DISPLAYEA ese 0 como "-". O sea "—" en la card web ya coincide con cómo el
skill los muestra sin dato. Los valores reales (0 o tarifa conocida como custodia UBS 1,35%) se
cargan cuando el producto entra a la BD con el skill. No se agregan al modelo ProductoWeb.

## Checks de aceptación
- Las 7 columnas existen en la BD local con el tipo correcto.
- La card muestra 3 secciones claramente separadas con sus campos.
- Los campos nuevos se leen y se pueden editar/guardar (coerción correcta por tipo).
- La confianza por campo se muestra en la info buscada.
- Paridad Python (fase 1) verificada en vivo contra la BD local.

## Next step
S1: escribir y aplicar las migraciones a la BD local.
