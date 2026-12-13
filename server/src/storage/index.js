export async function createStorage(config) {
  if (config.storageBackend === 's3') {
    const { createS3Storage } = await import('./s3.js');
    return createS3Storage(config);
  }
  if (config.storageBackend === 'disk') {
    const { createDiskStorage } = await import('./disk.js');
    return createDiskStorage(config);
  }
  throw new Error(`Неизвестное хранилище: ${config.storageBackend}`);
}
