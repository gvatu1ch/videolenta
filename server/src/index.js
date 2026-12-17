import { createApp } from './app.js';
import { loadConfig, storageProblems } from './config.js';
import { mailChannel, mailWarnings } from './mail.js';

const config = loadConfig();
const { app } = await createApp({ config });

// Node's default requestTimeout (5 minutes) would cut off a large upload.
// Render itself allows a response to run for a long time; the body streams to storage.
const server = app.listen(config.port, '0.0.0.0', () => {
  const problems = storageProblems(config);
  console.log(`МяуТап слушает 0.0.0.0:${config.port}`);
  const where = config.storageBackend === 'disk' ? ` (${config.dataDir})` : ` (${config.s3.bucket})`;
  console.log(`Хранилище: ${config.storageBackend}${where}${config.storageFallback ? ', S3 не задан, файлы только до перезапуска' : ''}`);
  console.log(`Ключ загрузки: ${config.uploadKey ? 'включён' : 'выключен'}`);
  console.log(`Почта: ${mailChannel(config.mail)}`);
  for (const line of mailWarnings(config.mail)) console.error(line);
  console.log(`Лимит размера: ${config.maxUploadMb} МБ`);
  if (problems.length) {
    console.error(`Хранилище не настроено. Задайте: ${problems.join(', ')}`);
  }
});

server.requestTimeout = 0;
server.timeout = 0;

server.on('error', (err) => {
  console.error(err);
  process.exit(1);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 20_000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
