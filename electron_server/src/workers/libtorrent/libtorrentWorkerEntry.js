'use strict';

const Logger = require('../../utils/logger');
const { LibtorrentWorker } = require('./libtorrentWorker');

const worker = new LibtorrentWorker({
  worker: process,
  Logger,
  initUtil: { pathCache: process.env.PATH_CACHE || '' },
});

process.on('message', msg => {
  Promise.resolve(worker.handleMessage(msg)).catch(err => {
    Logger.error('[libtorrentWorkerEntry] unhandled message error', err);
  });
});

process.on('SIGTERM', () => {
  worker.stop({}).then(() => process.exit(0)).catch(() => process.exit(0));
});

Logger.info('[libtorrentWorkerEntry] ready');
