import mysql, { Pool } from 'mysql2/promise';
import { Config } from '@backstage/config';

export function createDoraDb(config: Config): Pool {
  const db = config.getConfig('dora.database.connection');

  return mysql.createPool({
    host: db.getString('host'),
    port: db.getNumber('port'),
    user: db.getString('user'),
    password: db.getString('password'),
    database: db.getString('database'),
    waitForConnections: true,
    connectionLimit: db.getOptionalNumber('connectionLimit') ?? 10,
  });
}