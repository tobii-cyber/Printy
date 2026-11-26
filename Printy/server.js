const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./database');
const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');

const app = express();
const PORT = process.env.PORT || 3000;

// REEMPLAZA ESTO POR TU ACCESS TOKEN REAL DE MERCADO PAGO
const client = new MercadoPagoConfig({ accessToken: 'APP_USR-5900628010575329-112007-7d97e8415c6bb151b6594e1a9e08ddc2-3858850673' });

const uploadDir = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Almacén temporal en memoria para pedidos que aún no se pagaron
const pedidosPendientesPago = new Map();

// Limpiar pedidos no pagados después de 2 horas para no llenar el disco con archivos basura
setInterval(() => {
    const limite = Date.now() - 2 * 60 * 60 * 1000;
    for (const [tempId, pedido] of pedidosPendientesPago.entries()) {
        if (pedido.creadoEn < limite) {
            for (const det of pedido.detalles) {
                fs.unlink(path.join(__dirname, det.ruta), () => {});
            }
            pedidosPendientesPago.delete(tempId);
        }
    }
}, 30 * 60 * 1000);

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (error) {
            if (error) reject(error);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (error, rows) => {
            if (error) reject(error);
            else resolve(rows);
        });
    });
}

function calcularPaginasDesdeRango(rangoStr, maxPaginas) {
    if (!rangoStr || rangoStr.trim() === '' || rangoStr.trim().toLowerCase() === 'todas') {
        return { cantidad: maxPaginas, texto: 'Todas' };
    }

    const paginasUnicas = new Set();
    const partes = rangoStr.split(',');

    for (const parte of partes) {
        const limpio = parte.trim();
        if (!limpio) continue;

        if (limpio.includes('-')) {
            const [inicioStr, finStr] = limpio.split('-');
            const inicio = parseInt(inicioStr, 10);
            const fin = parseInt(finStr, 10);

            if (isNaN(inicio) || isNaN(fin) || inicio < 1 || fin > maxPaginas || inicio > fin) {
                throw new Error(`Rango inválido: "${limpio}". El documento tiene ${maxPaginas} página(s).`);
            }
            for (let i = inicio; i <= fin; i++) {
                paginasUnicas.add(i);
            }
        } else {
            const num = parseInt(limpio, 10);
            if (isNaN(num) || num < 1 || num > maxPaginas) {
                throw new Error(`Página inválida: "${limpio}". El documento tiene ${maxPaginas} página(s).`);
            }
            paginasUnicas.add(num);
        }
    }

    if (paginasUnicas.size === 0) {
        throw new Error('Debes seleccionar al menos una página válida.');
    }

    return { cantidad: paginasUnicas.size, texto: rangoStr.trim() };
}

const extensionesPermitidas = new Set([
    '.pdf', '.jpg', '.jpeg', '.png',
    '.doc', '.docx', '.xls', '.xlsx',
    '.ppt', '.pptx'
]);

const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
        const extension = path.extname(file.originalname).toLowerCase();
        cb(null, `${Date.now()}-${crypto.randomUUID()}${extension}`);
    }
});

const upload = multer({
    storage,
    limits: { files: 20, fileSize: 25 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const extension = path.extname(file.originalname).toLowerCase();
        if (!extensionesPermitidas.has(extension)) {
            return cb(new Error(`Formato no permitido: ${extension || 'sin extensión'}`));
        }
        cb(null, true);
    }
});

function borrarArchivos(files = []) {
    for (const file of files) {
        if (file.path) fs.unlink(file.path, () => {});
    }
}

let colaPedidos = Promise.resolve();
function ejecutarEnCola(tarea) {
    const resultado = colaPedidos.then(tarea, tarea);
    colaPedidos = resultado.catch(() => {});
    return resultado;
}

// Esta función ahora SOLO se llamará cuando Mercado Pago confirme el pago
async function guardarPedidoPagado(detalles, totalPaginas, total) {
    await dbRun('BEGIN IMMEDIATE');
    try {
        const resultado = await dbRun(
            `INSERT INTO pedidos (cantidad_archivos, total_paginas, total, estado) VALUES (?, ?, ?, 'Pagado')`,
            [detalles.length, totalPaginas, total]
        );

        const pedidoId = resultado.lastID;

        for (const detalle of detalles) {
            await dbRun(
                `INSERT INTO detalles_pedido
                 (pedido_id, nombre_archivo, ruta_archivo, paginas, rango_paginas, copias, modo_color, precio_por_pagina, subtotal)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    pedidoId,
                    detalle.nombre,
                    detalle.ruta,
                    detalle.paginas,
                    detalle.rangoPaginas,
                    detalle.copias,
                    detalle.modo,
                    detalle.precioPorPagina,
                    detalle.subtotal
                ]
            );
        }

        await dbRun('COMMIT');
        return pedidoId;
    } catch (error) {
        try { await dbRun('ROLLBACK'); } catch (_) {}
        throw error;
    }
}

app.get('/api/health', (_req, res) => {
    res.json({ ok: true, mensaje: 'Backend de Printy funcionando' });
});

app.get('/api/precios', async (_req, res) => {
    try {
        const filas = await dbAll('SELECT tipo, precio FROM precios ORDER BY tipo');
        const precios = {};
        for (const fila of filas) precios[fila.tipo] = fila.precio;
        res.json(precios);
    } catch (error) {
        res.status(500).json({ error: 'No se pudieron consultar los precios.' });
    }
});

// --------------------------------------------------
// 1. PREPARAR PAGO (NO GUARDA EN SQLITE TODAVÍA)
// --------------------------------------------------
app.post('/api/pedidos', upload.array('files', 20), async (req, res) => {
    const archivos = req.files || [];

    try {
        let items;
        try {
            items = JSON.parse(req.body.items || '[]');
        } catch (_error) {
            borrarArchivos(archivos);
            return res.status(400).json({ error: 'El campo items no contiene JSON válido.' });
        }

        if (!Array.isArray(items) || items.length === 0 || items.length !== archivos.length) {
            borrarArchivos(archivos);
            return res.status(400).json({ error: 'Error en la cantidad de archivos recibidos.' });
        }

        const filasPrecios = await dbAll('SELECT tipo, precio FROM precios');
        const precios = {};
        for (const fila of filasPrecios) precios[fila.tipo] = Number(fila.precio);

        let totalPaginas = 0;
        let total = 0;
        const detalles = [];

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const archivo = archivos[i];

            const paginasTotalesDoc = Number(item.totalPages || item.pages);
            const copias = Number(item.copies);
            const modo = item.colorMode;
            const pageRange = item.pageRange || 'Todas';

            if (!Number.isInteger(paginasTotalesDoc) || paginasTotalesDoc < 1 || !Number.isInteger(copias) || copias < 1) {
                borrarArchivos(archivos);
                return res.status(400).json({ error: `Cantidad de páginas o copias inválida en ${archivo.originalname}.` });
            }

            if (!Object.prototype.hasOwnProperty.call(precios, modo)) {
                borrarArchivos(archivos);
                return res.status(400).json({ error: `Modo de impresión inválido en ${archivo.originalname}.` });
            }

            let calculoRango;
            try {
                calculoRango = calcularPaginasDesdeRango(pageRange, paginasTotalesDoc);
            } catch (errRango) {
                borrarArchivos(archivos);
                return res.status(400).json({ error: `${archivo.originalname}: ${errRango.message}` });
            }

            const paginasAImprimir = calculoRango.cantidad;
            const precioPorPagina = precios[modo];
            const subtotal = Math.round(paginasAImprimir * copias * precioPorPagina * 100) / 100;

            totalPaginas += paginasAImprimir * copias;
            total += subtotal;

            detalles.push({
                nombre: archivo.originalname,
                ruta: path.relative(__dirname, archivo.path),
                paginas: paginasAImprimir,
                rangoPaginas: calculoRango.texto,
                copias,
                modo,
                precioPorPagina,
                subtotal
            });
        }

        total = Math.round(total * 100) / 100;

        // Generamos un ID temporal (todavía NO entra a SQLite)
        const tempId = crypto.randomUUID();
        pedidosPendientesPago.set(tempId, {
            detalles,
            totalPaginas,
            total,
            creadoEn: Date.now()
        });

        // Crear preferencia en Mercado Pago usando el tempId como referencia
        const preference = new Preference(client);
        const prefResponse = await preference.create({
            body: {
                items: [
                    {
                        id: tempId,
                        title: `Impresión Printy (${totalPaginas} pág.)`,
                        quantity: 1,
                        unit_price: Number(total),
                        currency_id: 'ARS'
                    }
                ],
                external_reference: tempId
            }
        });

        res.status(200).json({
            ok: true,
            mensaje: 'Orden lista para pagar.',
            tempId,
            cantidadArchivos: archivos.length,
            totalPaginas,
            total,
            preferenciaId: prefResponse.id,
            init_point: prefResponse.init_point
        });

    } catch (error) {
        console.error('Error al preparar el pago:', error);
        borrarArchivos(archivos);
        if (!res.headersSent) {
            res.status(500).json({ error: 'No se pudo generar la orden de pago.' });
        }
    }
});

// --------------------------------------------------
// 2. WEBHOOK: GUARDA EN SQLITE CUANDO SE APRUEBA EL PAGO
// --------------------------------------------------
app.post('/api/webhook', async (req, res) => {
    res.status(200).send('OK');
    const paymentId = req.query.id || req.body?.data?.id;
    const topic = req.query.topic || req.query.type || req.body?.type;

    if (topic === 'payment' && paymentId) {
        try {
            const paymentClient = new Payment(client);
            const paymentData = await paymentClient.get({ id: paymentId });

            if (paymentData.status === 'approved') {
                const tempId = paymentData.external_reference;
                const pedidoTemporal = pedidosPendientesPago.get(tempId);

                // Si existe en memoria, lo guardamos definitivamente en SQLite y lo sacamos de temporales
                if (pedidoTemporal) {
                    pedidosPendientesPago.delete(tempId);
                    const pedidoId = await ejecutarEnCola(() =>
                        guardarPedidoPagado(
                            pedidoTemporal.detalles,
                            pedidoTemporal.totalPaginas,
                            pedidoTemporal.total
                        )
                    );
                    console.log(`Pago aprobado: Pedido guardado en BD con ID #${pedidoId}`);
                }
            }
        } catch (error) {
            console.error('Error en el Webhook:', error.message);
        }
    }
});

// Ruta para que el frontend verifique si el pago ya se acreditó y obtenga el N° de pedido real
app.get('/api/estado-pago/:tempId', (req, res) => {
    const siguePendiente = pedidosPendientesPago.has(req.params.tempId);
    res.json({ pagado: !siguePendiente });
});

app.get('/api/pedidos', async (_req, res) => {
    try {
        const pedidos = await dbAll(
            `SELECT id, fecha, cantidad_archivos, total_paginas, total, estado FROM pedidos ORDER BY id DESC`
        );
        res.json(pedidos);
    } catch (error) {
        res.status(500).json({ error: 'No se pudieron consultar los pedidos.' });
    }
});

const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
}

app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    res.status(400).json({ error: error.message });
});

db.ready
    .then(() => {
        app.listen(PORT, '0.0.0.0', () => {
            console.log('Printy funcionando correctamente');
            console.log(`Puerto: ${PORT}`);
            console.log('IP: http://172.16.1.86:3000');
        });
    })
    .catch((error) => {
        console.error('Error:', error.message);
        process.exit(1);
    });
