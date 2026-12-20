# Pruebas de sincronización (señal mala)

Simulan al trabajador con señal lenta, sin señal, respuestas perdidas y recargas de la app, contra
el servidor simulado (`tools/supabase-mock.js`). Requieren Node 18+ y Playwright con Chromium.

```bash
# desde la carpeta del proyecto, en otra terminal:
python3 -m http.server 8099
# luego:
cd tools/pruebas-sincronizacion
node renovar-durante-envio.js 18000   # renueva mientras el envío del abono está en camino
node respuestas-perdidas.js           # el servidor guarda pero la respuesta no llega
node cierre-con-envio-sin-respuesta.js            # la app se cierra con un envío sin respuesta
node cierre-con-envio-sin-respuesta.js sin-columna # servidor sin supabase/sincronizacion.sql
node estres.js 3                      # secuencia aleatoria (semilla 3); repetir con otras semillas
node dos-equipos.js 1                 # trabajador con señal mala y admin cambiando la misma ruta
node aviso-prestamos-admin.js         # aviso «préstamo no sumado» del cuadre del admin
node deshacer-prestamos.js            # borrar una cartulina de hoy y deshacer retanqueos (hoy y día cerrado)
node cobro-abonos.js                  # tocar el Cobro lleva a «Abonos del día»; un abono abre su cartulina
```

Cada prueba imprime OK o FALLA. Lo que se verifica: lo que tiene el celular es igual a lo que
tiene el servidor, «Préstamos» es la suma de la lista de préstamos y ninguna renovación queda sin
su préstamo en la ruta.
