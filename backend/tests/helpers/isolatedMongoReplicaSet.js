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

function findExecutableInPath(binaryNames) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);

  for (const dir of dirs) {
    for (const bin of binaryNames) {
      const candidate = path.join(dir, bin);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return '';
}

function resolveMongodExecutable() {
  const explicit = String(process.env.MONGOD_PATH || '').trim();
  if (explicit) {
    return explicit;
  }

  if (process.platform === 'win32') {
    const fromPath = findExecutableInPath(['mongod.exe', 'mongod.cmd', 'mongod']);
    if (fromPath) {
      return fromPath;
    }

    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
    for (const root of roots) {
      const serverRoot = path.join(root, 'MongoDB', 'Server');
      if (!fs.existsSync(serverRoot)) continue;
      let versions = [];
      try {
        versions = fs.readdirSync(serverRoot).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      } catch {
        versions = [];
      }
      for (const ver of versions) {
        const candidate = path.join(serverRoot, ver, 'bin', 'mongod.exe');
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
    return 'mongod.exe';
  }

  const fromPath = findExecutableInPath(['mongod']);
  if (fromPath) {
    return fromPath;
  }

  for (const fallback of ['/usr/bin/mongod', '/usr/local/bin/mongod', '/opt/homebrew/bin/mongod']) {
    if (fs.existsSync(fallback)) {
      return fallback;
    }
  }
  return 'mongod';
}

function waitForProcessExit(proc, timeoutMs) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let timer = null;
    const onExit = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(true);
    };
    proc.once('exit', onExit);
    timer = setTimeout(() => {
      proc.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
  });
}

async function awaitProcessTermination(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  try {
    proc.kill('SIGTERM');
  } catch {
    // Process already exited
  }
  const exitedGracefully = await waitForProcessExit(proc, 3000);
  if (!exitedGracefully && proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // Process already exited
    }
    await waitForProcessExit(proc, 3000);
  }
}

function cleanupTempDbDir(dbPath) {
  if (!dbPath) return;
  try {
    fs.rmSync(dbPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Ignore final Windows cleanup lock if OS is still releasing handle
  }
}

async function startIsolatedMongod({ replicaSet = true, rsName = 'rsWeGrowTest' } = {}) {
  const mongodPath = resolveMongodExecutable();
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

  let proc;
  let spawnError = null;
  let earlyExitCode = null;
  let earlyExitSignal = null;

  const onSpawnError = (err) => {
    spawnError = err;
  };
  const onEarlyExit = (code, signal) => {
    earlyExitCode = code;
    earlyExitSignal = signal;
  };

  try {
    proc = spawn(mongodPath, args, { stdio: 'ignore' });
    proc.once('error', onSpawnError);
    proc.once('exit', onEarlyExit);

    const directUri = `mongodb://127.0.0.1:${port}/wegrow_voice_ai_test?directConnection=true`;

    const assertProcessAlive = () => {
      if (spawnError) {
        throw new Error(
          `Failed to start isolated mongod (${mongodPath}): ${spawnError.message}`
        );
      }
      if (proc.exitCode !== null || earlyExitCode !== null || earlyExitSignal !== null) {
        const code = proc.exitCode ?? earlyExitCode;
        const signal = proc.signalCode ?? earlyExitSignal;
        throw new Error(
          `Isolated mongod exited prematurely before readiness (code=${code}, signal=${signal}).`
        );
      }
    };

    const start = Date.now();
    let connected = false;
    while (Date.now() - start < 20000) {
      assertProcessAlive();
      try {
        await mongoose.connect(directUri, { serverSelectionTimeoutMS: 500 });
        connected = true;
        break;
      } catch {
        assertProcessAlive();
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    if (!connected) {
      assertProcessAlive();
      throw new Error(`Timed out waiting for isolated mongod on 127.0.0.1:${port}.`);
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
        assertProcessAlive();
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
        assertProcessAlive();
        throw new Error('Isolated replica-set mongod did not become PRIMARY in time.');
      }
    }

    proc.removeListener('error', onSpawnError);
    proc.removeListener('exit', onEarlyExit);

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
        await awaitProcessTermination(proc);
        cleanupTempDbDir(dbPath);
      },
    };
  } catch (err) {
    if (proc) {
      proc.removeListener('error', onSpawnError);
      proc.removeListener('exit', onEarlyExit);
    }
    try {
      await disconnectDB();
    } catch {
      // Ignore
    }
    await awaitProcessTermination(proc);
    cleanupTempDbDir(dbPath);
    throw err;
  }
}

module.exports = {
  getFreePort,
  resolveMongodExecutable,
  awaitProcessTermination,
  startIsolatedMongod,
};
