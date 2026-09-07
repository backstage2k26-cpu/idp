import express from 'express';
import Router from 'express-promise-router';
import { Config } from '@backstage/config';

import { DevLakeService } from './services/devlakeService';
import { createDoraDb } from './db';

export async function createRouter(
  config: Config,
): Promise<express.Router> {
  const router = Router();

  router.use(express.json());

  // Create MySQL connection pool
  const db = createDoraDb(config);

  // Pass MySQL pool to DevLakeService
  const devLakeService = new DevLakeService(db);

  router.get('/dora/:repo', async (req, res) => {
    try {
      console.log('Query:', req.query);

      const application =
        req.query.application as string | undefined;

      console.log('Application from query:', application);

      const metrics = await devLakeService.getMetrics(
        req.params.repo,
        application,
      );

      res.json(metrics);
    } catch (error) {
      console.error(error);

      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error',
      });
    }
  });

  router.get('/db-test', async (_, res) => {
    try {
      const [rows] = await db.query(
        'SELECT NOW() AS currentTime',
      );

      res.json(rows);
    } catch (error) {
      console.error(error);

      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error',
      });
    }
  });

  return router;
}