import { buildApp } from './app.js';

const app = buildApp({ databasePath: process.env.DATABASE_PATH, logger: true });

try {
  await app.listen({
    host: process.env.HOST ?? '127.0.0.1',
    port: Number(process.env.PORT ?? 3000),
  });
} catch (error) {
  app.log.error(error);
  await app.close();
  process.exitCode = 1;
}
