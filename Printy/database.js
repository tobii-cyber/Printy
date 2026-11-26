const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(__dirname, 'printy.db');

const db = new sqlite3.Database(dbPath, (error) => {
    if (error) {
        console.error('Error al conectar con la base de datos:', error.message);
    } else {
        console.log('Base de datos conectada correctamente.');
    }
});

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (error) {
            if (error) {
                reject(error);
            } else {
                resolve({
                    lastID: this.lastID,
                    changes: this.changes
                });
            }
        });
    });
}

db.ready = (async () => {
    await run('PRAGMA foreign_keys = ON');

    await run(`
        CREATE TABLE IF NOT EXISTS pedidos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fecha DATETIME DEFAULT CURRENT_TIMESTAMP,
            cantidad_archivos INTEGER NOT NULL,
            total_paginas INTEGER NOT NULL,
            total REAL NOT NULL,
            estado TEXT DEFAULT 'Pendiente'
        )
    `);

    await run(`
        CREATE TABLE IF NOT EXISTS detalles_pedido (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            pedido_id INTEGER NOT NULL,
            nombre_archivo TEXT NOT NULL,
            ruta_archivo TEXT NOT NULL,
            paginas INTEGER NOT NULL,
            rango_paginas TEXT DEFAULT 'Todas',
            copias INTEGER NOT NULL,
            modo_color TEXT NOT NULL,
            precio_por_pagina REAL NOT NULL,
            subtotal REAL NOT NULL,
            FOREIGN KEY (pedido_id)
                REFERENCES pedidos(id) ON DELETE CASCADE
        )
    `);

    await run(`
        CREATE TABLE IF NOT EXISTS precios (
            tipo TEXT PRIMARY KEY,
            precio REAL NOT NULL CHECK (precio >= 0)
        )
    `);

    await run(`
        INSERT OR IGNORE INTO precios (tipo, precio)
        VALUES
            ('bw', 20.00),
            ('color', 150.00)
    `);

    console.log('Tablas y precios inicializados correctamente.');
})();

module.exports = db;