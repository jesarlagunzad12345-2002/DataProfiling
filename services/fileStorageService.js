const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createReadStream, createWriteStream } = require('node:fs');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { del, get, put } = require('@vercel/blob');

const STORAGE_PROVIDERS = new Set(['local', 'vercel_blob']);
const CONTENT_TYPES = new Map([
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
]);

class FileStorageConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FileStorageConfigurationError';
    this.status = 503;
  }
}

class StoredFileNotFoundError extends Error {
  constructor(message = 'The saved workbook is no longer available in storage.') {
    super(message);
    this.name = 'StoredFileNotFoundError';
    this.status = 409;
  }
}

function getWriteProvider() {
  const configuredProvider = process.env.FILE_STORAGE_PROVIDER;
  if (configuredProvider !== undefined && !STORAGE_PROVIDERS.has(configuredProvider)) {
    throw new FileStorageConfigurationError('FILE_STORAGE_PROVIDER must be local or vercel_blob.');
  }
  if (configuredProvider) return configuredProvider;
  return process.env.VERCEL ? 'vercel_blob' : 'local';
}

function assertBlobConfigured() {
  const hasStaticToken = Boolean(process.env.BLOB_READ_WRITE_TOKEN);
  const hasVercelOidcStore = Boolean(process.env.VERCEL && process.env.BLOB_STORE_ID);
  if (!hasStaticToken && !hasVercelOidcStore) {
    throw new FileStorageConfigurationError(
      'Connect a private Vercel Blob store to this project, or configure BLOB_READ_WRITE_TOKEN for local development.'
    );
  }
}

function getConfigurationError() {
  try {
    if (getWriteProvider() === 'vercel_blob') assertBlobConfigured();
    return null;
  } catch (error) {
    if (error instanceof FileStorageConfigurationError) return error.message;
    throw error;
  }
}

function contentTypeFor(name) {
  return CONTENT_TYPES.get(path.extname(name).toLowerCase())
    || 'application/octet-stream';
}

function getPrivateLocalPath(directory, name) {
  if (typeof name !== 'string' || !/^[0-9a-f-]{36}\.(xlsx|xls)$/i.test(name)) {
    throw new Error('The saved file path is invalid.');
  }
  const root = path.resolve(directory);
  const filePath = path.resolve(root, name);
  if (!filePath.startsWith(`${root}${path.sep}`)) {
    throw new Error('The saved file path is invalid.');
  }
  return filePath;
}

async function uploadPrivateFile(filePath, pathname, contentType) {
  assertBlobConfigured();
  if (typeof pathname !== 'string'
    || !/^(uploads|working-copies|exports)\/[0-9a-f-]{36}\.(xlsx|xls)$/i.test(pathname)) {
    throw new Error('The private storage pathname is invalid.');
  }
  const stats = await fs.stat(filePath);
  const result = await put(pathname, createReadStream(filePath), {
    access: 'private',
    addRandomSuffix: false,
    contentType: contentType || contentTypeFor(pathname),
    maximumSizeInBytes: stats.size
  });
  return {
    storageProvider: 'vercel_blob',
    blobPathname: result.pathname,
    contentType: result.contentType,
    fileSize: stats.size
  };
}

async function getPrivateBlob(pathname) {
  assertBlobConfigured();
  if (typeof pathname !== 'string'
    || !/^(uploads|working-copies|exports)\/[0-9a-f-]{36}\.(xlsx|xls)$/i.test(pathname)) {
    throw new StoredFileNotFoundError();
  }
  const result = await get(pathname, { access: 'private' });
  if (!result || result.statusCode !== 200 || !result.stream) {
    throw new StoredFileNotFoundError();
  }
  return result;
}

async function materializePrivateBlob(pathname, directory, filename) {
  const result = await getPrivateBlob(pathname);
  const tempDirectory = await fs.mkdtemp(path.join(directory || os.tmpdir(), 'clearsheet-file-'));
  const filePath = path.join(tempDirectory, filename);
  try {
    await pipeline(Readable.fromWeb(result.stream), createWriteStream(filePath, { flags: 'wx' }));
  } catch (error) {
    await fs.rm(tempDirectory, { recursive: true, force: true });
    throw error;
  }
  return {
    filePath,
    contentType: result.blob.contentType,
    fileSize: result.blob.size,
    async cleanup() {
      await fs.rm(tempDirectory, { recursive: true, force: true });
    }
  };
}

async function materializeStoredFile(record, {
  directory,
  localDirectory,
  localName
}) {
  if (!record || (record.storage_provider && record.storage_provider !== 'local')) {
    if (!record || record.storage_provider !== 'vercel_blob' || !record.blob_pathname) {
      throw new StoredFileNotFoundError();
    }
    return materializePrivateBlob(
      record.blob_pathname,
      directory,
      path.basename(record.blob_pathname)
    );
  }
  const filePath = getPrivateLocalPath(localDirectory, localName);
  try {
    await fs.access(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') throw new StoredFileNotFoundError();
    throw error;
  }
  return {
    filePath,
    contentType: record.content_type || contentTypeFor(localName),
    fileSize: Number(record.file_size) || null,
    async cleanup() {}
  };
}

async function deletePrivateBlob(pathname) {
  assertBlobConfigured();
  if (typeof pathname !== 'string'
    || !/^(uploads|working-copies|exports)\/[0-9a-f-]{36}\.(xlsx|xls)$/i.test(pathname)) {
    throw new Error('The private storage pathname is invalid.');
  }
  await del(pathname, { access: 'private' });
}

async function writePrivateBlobToResponse(pathname, response, {
  contentType,
  filename
}) {
  const result = await getPrivateBlob(pathname);
  response.set('Content-Type', contentType || result.blob.contentType);
  response.set('X-Content-Type-Options', 'nosniff');
  response.set('Content-Disposition', `attachment; filename="${String(filename).replace(/["\\\r\n]/g, '_')}"`);
  response.set('Cache-Control', 'private, no-store');
  await pipeline(Readable.fromWeb(result.stream), response);
}

module.exports = {
  FileStorageConfigurationError,
  StoredFileNotFoundError,
  getWriteProvider,
  getConfigurationError,
  contentTypeFor,
  getPrivateLocalPath,
  uploadPrivateFile,
  getPrivateBlob,
  materializeStoredFile,
  deletePrivateBlob,
  writePrivateBlobToResponse
};
