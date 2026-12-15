const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');

function blocked(method) {
  return () => {
    fs.appendFileSync(process.env.FIXTURE_NETWORK_LOG, `${method}\n`);
    throw new Error(`Network is disabled by the test fixture: ${method}`);
  };
}

const net = require('node:net');
net.Socket.prototype.connect = blocked('net.Socket.connect');
for (const name of ['http', 'https']) {
  const protocol = require(`node:${name}`);
  protocol.request = blocked(`${name}.request`);
  protocol.get = blocked(`${name}.get`);
}
globalThis.fetch = blocked('fetch');
syncBuiltinESMExports();
