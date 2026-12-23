'use strict';
const http = require('node:http');
const HOST = '127.0.0.1', PORT = 17632, MAXIMUM = 65536;
const listeners = new WeakMap();
const unavailable = () => new Response('{}', {status: 503,
  headers: {'content-type': 'application/json', 'cache-control': 'private, no-store'}});

/** Transport only, no policy/credential/authority creation. The caller supplies
 * the separately reviewed Web handler. The listener has no configurable public
 * interface and never logs request bodies, headers or upstream errors. */
function createStandardPrivatePolicyListener({handleRequest = async () => unavailable()} = {}) {
  if (typeof handleRequest !== 'function') throw new Error('Private policy handler required');
  let listening = false;
  const server = http.createServer({requestTimeout: 5000, headersTimeout: 5000,
    connectionsCheckingInterval: 1000, maxHeaderSize: 16384}, async (req, res) => {
    let result;
    try {
      const original = req.url;
      if (req.method !== 'POST' || typeof original !== 'string' ||
          !/^\/callbacks\/[a-z_]{1,80}$/.test(original)) result = unavailable();
      else {
        const declared = req.headers['content-length'];
        if (declared !== undefined && (typeof declared !== 'string' || !/^\d{1,6}$/.test(declared) || Number(declared) > MAXIMUM)) throw new Error('private_request_bound');
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAXIMUM) throw new Error('private_request_bound');
          chunks.push(chunk);
        }
        const headers = new Headers();
        for (const name of ['authorization', 'content-type']) {
          const value = req.headers[name];
          if (typeof value === 'string' && value.length <= 8192) headers.set(name, value);
        }
        let deadline;
        try {
          result = await Promise.race([
            handleRequest(new Request('http://' + HOST + ':' + PORT + original,
              {method: 'POST', headers, body: Buffer.concat(chunks, size)})),
            new Promise(resolve => {deadline = setTimeout(() => resolve(unavailable()), 8000); deadline.unref();}),
          ]);
        } finally {clearTimeout(deadline);}
        if (!(result instanceof Response)) result = unavailable();
      }
      const reader = result.body?.getReader(), chunks = []; let size = 0;
      if (reader) for (;;) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.length;
        if (size > MAXIMUM) {await reader.cancel(); throw new Error('private_response_bound');}
        chunks.push(Buffer.from(part.value));
      }
      res.writeHead(result.status, {'content-type': 'application/json', 'cache-control': 'private, no-store', 'connection': 'close'});
      res.end(Buffer.concat(chunks, size));
    } catch {
      if (!res.headersSent) res.writeHead(503, {'content-type': 'application/json', 'cache-control': 'private, no-store', 'connection': 'close'});
      res.end('{}');
    }
  });
  server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
  server.setTimeout(8000, socket => socket.destroy());
  server.maxConnections = 16; server.maxRequestsPerSocket = 1;
  server.on('error', () => {listening = false;});
  server.on('close', () => {listening = false;});
  const result = Object.freeze({
    start: () => new Promise(resolve => {
      if (server.listening) {listening = true; resolve(true); return;}
      const onError = () => {server.removeListener('listening', onListening); resolve(false);};
      const onListening = () => {server.removeListener('error', onError); listening = true; resolve(true);};
      server.once('error', onError); server.once('listening', onListening);
      server.listen(PORT, HOST);
    }),
    close: () => new Promise(resolve => {
      listening = false;
      if (!server.listening) {resolve(); return;}
      server.close(() => resolve()); server.closeIdleConnections();
    }),
    isListening: () => listening && server.listening,
  });
  listeners.set(result, {server, handleRequest});
  return result;
}
function inspectStandardPrivatePolicyListener(listener, expectedHandler) {
  const record = listeners.get(listener);
  if (!record || record.handleRequest !== expectedHandler || !record.server.listening) return null;
  const address = record.server.address();
  return address && typeof address === 'object' && address.address === HOST && address.port === PORT
    ? Object.freeze({address: HOST, port: PORT}) : null;
}
module.exports = {createStandardPrivatePolicyListener, inspectStandardPrivatePolicyListener};
