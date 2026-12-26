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
node cambio-de-usuario.js             # dos cuentas en un celular: salir y entrar a mitad de una descarga lenta
node copia-incompleta.js              # copia del celular sin clientes o mezclada; borrados y cambios de otro equipo
node admin-muchos-clientes.js         # admin con 7.000 clientes: descarga por páginas y verificación liviana
node fotos.js                         # fotos y firmas aparte de la ficha: paso, sin señal, renovar, permisos
node seguros-cuadre.js                # «Cuadrar seguros» solo con lo guardado en el cierre de caja; lo de hoy pasa al próximo
```

Cada prueba imprime OK o FALLA. Lo que se verifica: lo que tiene el celular es igual a lo que
tiene el servidor, «Préstamos» es la suma de la lista de préstamos y ninguna renovación queda sin
su préstamo en la ruta.

Al entrar, al volver la señal y cada 15 minutos el celular compara su copia con el servidor
enviando solo claves y fechas, y baja solo lo que falta o cambió. `copia-incompleta.js` y
`admin-muchos-clientes.js` imprimen cuántos KB se descargan en cada caso.

Las fotos y firmas de los clientes van aparte de la ficha (`supabase/fotos.sql`, `js/core/photos.js`): la
ficha lleva solo una referencia corta, la foto se baja una vez y queda guardada en el celular.
`fotos.js` imprime cuánto pesa la descarga de los clientes con la foto adentro y sin ella.
