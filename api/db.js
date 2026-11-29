// LoEntrego · API — conexión a PostgreSQL
//  Toda escritura va en una transacción que le dice a la base quién la hace (app.usuario_id y app.ip):
//  así la auditoría anota a la persona y las reglas de la base (quién puede activar zonas, liquidar…) se cumplen.
'use strict';
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  application_name: 'loentrego-api',
  options: '-c timezone=America/Bogota',   // hora de Colombia desde que abre la conexión (sin una consulta aparte)
});

const q = (sql, params) => pool.query(sql, params);
const uno = async (sql, params) => (await pool.query(sql, params)).rows[0] || null;
const todos = async (sql, params) => (await pool.query(sql, params)).rows;

/** Corre fn(cliente) en una transacción a nombre de `quien` (uuid o null = sistema). */
async function tx(quien, ip, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.usuario_id', $1, true), set_config('app.ip', $2, true)", [quien || '', ip || '']);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

module.exports = { pool, q, uno, todos, tx };
