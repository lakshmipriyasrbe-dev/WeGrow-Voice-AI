const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const { connectDB, disconnectDB } = require('../../src/config/db');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
    server.on('error', reject);
  });
}

async function startIsolatedMongod({ replicaSet = true, rsName = 'rsWeGrowTest' } = {}) {
  const mongodPath =
    process.env.MONGOD_PATH || 'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe';
  const port = await getFreePort();
  const dbPath = fs.mkdtempSync(
    path.join(os.tmpdir(), replicaSet ? 'wegrow-test-rs-' : 'wegrow-test-standalone-')
  );

  const args = replicaSet
    ? [
        '--replSet',
        rsName,
        '--port',
        String(port),
        '--bind_ip',
        '127.0.0.1',
        '--dbpath',
        dbPath,
        '--oplogSize',
        '50',
      ]
    : ['--port', String(port), '--bind_ip', '127.0.0.1', '--dbpath', dbPath];

  const proc = spawn(mongodPath, args, { stdio: 'ignore' });
  const directUri = `mongodb://127.0.0.1:${port}/wegrow_voice_ai_test?directConnection=true`;

  try {
    const start = Date.now();
    while (Date.now() - start < 20000) {
      try {
        await mongoose.connect(directUri, { serverSelectionTimeoutMS: 500 });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }

    if (replicaSet) {
      const admin = mongoose.connection.db.admin();
      await admin.command({
        replSetInitiate: {
          _id: rsName,
          members: [{ _id: 0, host: `127.0.0.1:${port}` }],
        },
      });
      let ready = false;
      while (Date.now() - start < 25000) {
        try {
          const hello = await admin.command({ hello: 1 });
          if (hello && hello.isWritablePrimary === true) {
            ready = true;
            break;
          }
        } catch {
          // Wait for PRIMARY election
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      if (!ready) {
        throw new Error('Isolated replica-set mongod did not become PRIMARY in time.');
      }
    }

    await mongoose.disconnect();
    await connectDB(directUri);

    return {
      proc,
      dbPath,
      directUri,
      async stop() {
        try {
          await disconnectDB();
        } catch {
          // Ignore disconnect error
        }
        if (proc.exitCode === null) {
          proc.kill('SIGTERM');
          await Promise.race([
            new Promise((resolve) => proc.once('exit', resolve)),
            new Promise((resolve) => setTimeout(resolve, 3000)),
          ]);
          if (proc.exitCode === null) {
            proc.kill('SIGKILL');
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        }
        try {
          fs.rmSync(dbPath, { recursive: true, force: true });
        } catch {
          // Ignore Windows cleanup delay
        }
      },
    };
  } catch (err) {
    try {
      await disconnectDB();
    } catch {
      // Ignore
    }
    if (proc.exitCode === null) {
      proc.kill('SIGKILL');
    }
    try {
      fs.rmSync(dbPath, { recursive: true, force: true });
    } catch {
      // Ignore
    }
    throw err;
  }
}

module.exports = {
  getFreePort,
  startIsolatedMongod,
};
