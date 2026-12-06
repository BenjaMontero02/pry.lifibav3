# Funcionalidades del Sistema — App Fotos Evento Deportivo

> **Estado de implementación (2026-10).** Este documento es la especificación
> original. Diferencias con lo que hoy hace la app:
>
> - **Modelos**: detector SCRFD-10G (pack antelopev2) + embeddings AdaFace IR-101
>   (WebFace12M, ONNX). Si AdaFace no carga, se usa `glintr100` de antelopev2 como
>   respaldo y se avisa al operador.
> - **Captura de webcam**: se hace en el renderer (`getUserMedia`), no existe la
>   acción Python `capture_frame`.
> - **Celular como cámara**: en Escanear, la cámara «Celular (QR)» muestra un
>   código QR. Cualquier celular (iPhone o Android) lo escanea, abre una página
>   en su navegador —sin instalar nada— y su cámara pasa a ser la del escaneo;
>   desde la misma página se dispara y se cancela el escaneo y se ven las
>   indicaciones. El celular y la computadora tienen que estar en la misma red
>   local (sirve el hotspot del celular; no hace falta internet). El proceso
>   main levanta un servidor HTTPS local (`electron/phone-camera.js`, puerto
>   8443) con un certificado autofirmado (`electron/self-signed-cert.js`): por
>   eso el celular avisa una vez que «la conexión no es privada». El servidor
>   solo sirve la página y pasa la oferta/respuesta de WebRTC; el video va
>   directo del celular a la ventana del operador
>   (`src/windows/operator/phoneCameraLink.js`) y entra al mismo `<video>` que
>   la webcam. La dirección del QR lleva un token que cambia en cada arranque
>   de la app. Se conecta un celular por vez.
> - **Impresión**: sin diálogo, por CUPS de macOS (`lp`/`lpstat`/`lpoptions`,
>   `electron/cups.js`), no por `win32print`. No existe `print_photo`. Una cola
>   en el proceso main (`electron/print-queue.js`) reparte cada copia de cada
>   foto, como una hoja aparte, a la primera impresora activa que esté libre (sin
>   trabajos pendientes en CUPS). Cada impresora usa el papel, la calidad y las
>   demás opciones de driver que se le configuraron en Ajustes > Impresoras.
>   Si el PPD de la impresora informa el tamaño del papel, la foto no se manda
>   suelta: `electron/photo-layout.js` arma un PDF del tamaño exacto de la hoja,
>   con la foto centrada, márgenes parejos (iguales en los cuatro lados o
>   mínimos), giro automático y orientación EXIF, y CUPS lo imprime sin escalar.
>   El formato de la foto se reconoce por su contenido (no por la extensión) y
>   lo que no sea JPEG se convierte con `sips`, para que la hoja se arme siempre:
>   si la foto fuera suelta, CUPS la ajustaría contra el área imprimible del
>   driver y saldría descentrada. El papel va explícito en cada trabajo
>   (`PageSize`, más `EPIJ_Size` en Epson). Cada impresora tiene además una
>   corrección de centrado en milímetros (derecha / abajo) por si su mecanismo
>   deja la foto corrida.
>   Si un driver deja el trabajo colgado después de imprimir (el de HP para la
>   DeskJet 2130), la cola lo da por impreso cuando el estado propio del driver
>   pasa de ocupada a inactiva y lo saca de CUPS a la fuerza (Cancel-Job con
>   `purge-job`, por `ipptool`) para liberar la impresora en el momento: con un
>   cancelado común CUPS la deja tomada hasta `JobKillDelay` (300 s por defecto)
>   y la foto siguiente terminaba yendo a la otra impresora.
>   Ajustes ofrece valores recomendados por modelo (`electron/printer-presets.js`)
>   y, si el driver lo acepta, test de inyectores y limpieza de cabezales.
> - **Limpieza del índice**: canal IPC `index:clear` en Electron, no la acción
>   Python `clear_index`. Se rechaza si hay un indexado en curso.
> - **No implementado todavía**: `process_image` (A4 300 DPI, logo), las tablas
>   `eventos` e `impresiones` y el historial de impresiones (`prints:history`).
> - **Acciones Python reales**: `ping`, `index_photos`, `find_player` y
>   `self_check` (solo para el smoke del binario empaquetado). Una acción
>   desconocida devuelve error.
> - **Canales IPC reales**: ver `ipcMain.handle(...)` en `electron/main.js`
>   (`config:*`, `sourcepad:*`, `index:get-status`, `index:clear`, `print:*`,
>   `player:*`, `phone-camera:*`, `photos:open-external`, `python:request`).

---

## Python Service (`python/main.py`)

Corre como proceso hijo de Electron. Se comunica via stdin/stdout con JSON.
Recibe `{ "action": "...", "data": {} }` y responde `{ "ok": true, "result": {} }`.

---

### 1. Indexado de Fotos (`action: index_photos`)

- Recibe la ruta de la carpeta de fotos del evento
- Itera sobre todas las imágenes de la carpeta
- Por cada foto detecta **todas las caras** presentes usando InsightFace (RetinaFace)
- Genera un **embedding facial** por cada cara detectada (modelo Buffalo_L / ArcFace)
- Guarda los embeddings en un índice **FAISS** en disco
- Asocia cada embedding con la ruta de la foto de origen
- Reporta progreso mientras indexa (cantidad de fotos procesadas / total)
- Maneja fotos sin caras detectadas sin romper el proceso
- Soporta reinicio de indexado si se agregan fotos nuevas a la carpeta

---

### 2. Reconocimiento Facial (`action: find_player`)

- Recibe un frame capturado desde la webcam (celu via DroidCam/Camo)
- Detecta la cara del jugador en el frame usando InsightFace
- Genera el embedding de esa cara
- Busca en el índice FAISS las fotos más similares usando distancia coseno
- Devuelve la lista de rutas de fotos donde aparece el jugador, ordenadas por similitud
- Maneja el caso de que no se detecte ninguna cara en el frame
- Maneja el caso de que no se encuentren coincidencias por encima del umbral mínimo

---

### 3. Captura de Webcam (`action: capture_frame`)

- Accede a la webcam virtual expuesta por DroidCam/Camo en Windows
- Captura un frame en el momento solicitado
- Devuelve la imagen como base64 para previsualización en la UI
- Maneja el caso de que la cámara no esté disponible o desconectada

---

### 4. Procesamiento de Imagen para Impresión (`action: process_image`)

- Recibe la ruta de la foto seleccionada
- Redimensiona la imagen al tamaño de papel configurado (A4 a 300 DPI)
- Aplica corrección básica de color y contraste si es necesario
- Opcionalmente agrega overlay con logo del evento
- Guarda una imagen temporal lista para imprimir

---

### 5. Impresión (`action: print_photo`)

- Recibe la ruta de la imagen procesada
- Envía la imagen a la impresora **Epson L395** usando los drivers de Windows (`win32api` / `win32print`)
- Confirma que la orden fue enviada correctamente
- Maneja errores de impresora no disponible o sin papel

---

### 6. Limpieza del Índice (`action: clear_index`)

- Borra el índice FAISS del disco
- Borra los embeddings guardados
- Usado al finalizar el evento para no retener datos biométricos

---

## Node.js — Electron Main Process (`electron/main.js` y módulos)

Orquesta toda la aplicación. Gestiona las ventanas, la base de datos local, la carpeta de fotos y la comunicación con el Python service.

---

### 1. Gestión de Ventanas

- Abre **dos BrowserWindow** al iniciar, una por monitor
- Ventana 1 (operador): panel de control, visor de cámara, estado del sistema
- Ventana 2 (jugador): galería de fotos para selección
- Mantiene ambas ventanas sincronizadas via IPC

---

### 2. Ciclo de Vida del Python Service

- Al arrancar la app, levanta `face-print.exe` como proceso hijo con `child_process`
- Mantiene el proceso vivo durante toda la sesión
- Mata el proceso al cerrar la app
- Maneja crashes del proceso Python y lo reinicia automáticamente

---

### 3. Gestión de la Carpeta de Fotos

- Permite configurar la ruta de la carpeta de fotos del evento
- Escanea la carpeta y lista todas las imágenes disponibles
- Observa la carpeta con un file watcher para detectar fotos nuevas agregadas
- Al detectar fotos nuevas notifica al usuario para re-indexar
- Importa fotos desde otra carpeta (la tarjeta de la cámara o lo que deja el fotógrafo) con el botón «Importar fotos...» de la vista Fotos: recorre también las subcarpetas y las mueve (o copia) a la carpeta del evento
  - Nunca pisa una foto: si el nombre ya existe (la cámara vuelve a arrancar en 0001) la nueva se guarda como `IMG_0001-2.JPG`, `-3`, ...
  - Si el nombre y el contenido coinciden, la foto ya estaba importada y no se duplica
  - Cada foto se copia con un nombre temporal y recién completa toma su nombre; el original se borra solo después de eso
  - Los RAW de Nikon (`.NEF`, cámaras en modo RAW + JPG) no se copian. Al mover, el `.NEF` se borra del origen cuando el JPG de la misma toma (mismo nombre, misma carpeta) ya quedó en el evento; un `.NEF` sin JPG nunca se toca
  - Los demás archivos que no son fotos compatibles (otros RAW, videos) y las carpetas ocultas quedan en el origen
- Sirve las imágenes locales al frontend via protocolo personalizado de Electron (`app://`)

---

### 4. Base de Datos Local (SQLite)

Usando `better-sqlite3` directamente en el main process.

Tablas:

- **eventos**: nombre del evento, fecha, ruta de carpeta de fotos, estado del índice
- **impresiones**: registro de cada impresión realizada (foto, timestamp, estado)
- **configuracion**: impresora seleccionada, ruta de carpeta, ajustes generales

---

### 5. Comunicación con Python Service (python-bridge.js)

- Función genérica `sendToPython(action, data)` que devuelve una Promise
- Serializa el mensaje como JSON y lo escribe en stdin del proceso Python
- Escucha stdout y parsea la respuesta JSON
- Maneja timeouts si Python no responde en un tiempo razonable
- Cola de mensajes para evitar condiciones de carrera

---

### 6. IPC con el Frontend (React)

Handlers registrados en `ipcMain`:

| Canal | Descripción |
|---|---|
| `index:start` | Dispara el indexado de fotos en Python |
| `index:status` | Devuelve el estado actual del indexado |
| `player:scan` | Captura frame y busca al jugador en las fotos |
| `photos:list` | Devuelve las fotos encontradas para un jugador |
| `print:enqueue` | Agrega las fotos seleccionadas (con N copias) a la cola de impresión |
| `config:get` | Lee la configuración guardada |
| `config:set` | Guarda configuración |
| `folder:select` | Abre el diálogo nativo para elegir carpeta de fotos |
| `prints:history` | Devuelve el historial de impresiones del evento |

---

## Consideraciones Generales

- **Sin internet**: Todo corre local, sin dependencias externas en tiempo de ejecución
- **Datos biométricos**: Los embeddings faciales se borran al finalizar el evento (`clear_index`)
- **Empaquetado**: Python service compilado con PyInstaller, Electron empaquetado con electron-builder + NSIS
- **Tamaño estimado del instalador**: ~1.2 GB incluyendo modelos de InsightFace
