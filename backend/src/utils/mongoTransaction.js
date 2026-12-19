const mongoose = require('mongoose');

class TransactionsUnsupportedError extends Error {
  constructor(
    message = 'MongoDB transactions are required for protected Step 5C processing, but the active database deployment does not support multi-document transactions (replica set or sharded cluster required).'
  ) {
    super(message);
    this.name = 'TransactionsUnsupportedError';
    this.statusCode = 503;
    this.code = 'TRANSACTIONS_UNSUPPORTED';
  }
}

async function probeMongoTransactionSupport(connection = mongoose.connection) {
  if (!connection || connection.readyState !== 1 || !connection.db) {
    return {
      supported: false,
      topology: 'disconnected',
      reason: 'MONGODB_NOT_CONNECTED',
    };
  }

  try {
    const hello = await connection.db.admin().command({ hello: 1 });
    if (hello && hello.setName) {
      if (hello.isWritablePrimary === true) {
        return {
          supported: true,
          topology: 'replica_set',
          reason: 'TRANSACTIONS_SUPPORTED',
        };
      }
      return {
        supported: false,
        topology: 'replica_set_non_primary',
        reason: 'REPLICA_SET_NOT_WRITABLE_PRIMARY',
      };
    }

    if (hello && hello.msg === 'isdbgrid') {
      return {
        supported: true,
        topology: 'sharded',
        reason: 'TRANSACTIONS_SUPPORTED',
      };
    }

    return {
      supported: false,
      topology: 'standalone',
      reason: 'STANDALONE_MONGODB_UNSUPPORTED',
    };
  } catch {
    return {
      supported: false,
      topology: 'unknown',
      reason: 'TOPOLOGY_PROBE_FAILED',
    };
  }
}

async function supportsMongoTransactions(connection = mongoose.connection) {
  const probe = await probeMongoTransactionSupport(connection);
  return probe.supported;
}

async function ensureTransactionSupportOrThrow(connection = mongoose.connection) {
  const probe = await probeMongoTransactionSupport(connection);
  if (!probe.supported) {
    throw new TransactionsUnsupportedError(
      `MongoDB transactions are unavailable (${probe.topology}: ${probe.reason}). Replica set or sharded cluster is required for protected Step 5C processing.`
    );
  }
  return probe;
}

function isTransactionsUnsupportedError(err) {
  if (!err) return false;
  if (err instanceof TransactionsUnsupportedError || err.code === 'TRANSACTIONS_UNSUPPORTED') {
    return true;
  }
  if (err.code === 20 || err.codeName === 'IllegalOperation') {
    return true;
  }
  const msg = String(err.message || '');
  return /transaction numbers are only allowed on a replica set member or mongos|transactions?\s+(are\s+)?not supported|replica set member or mongos/i.test(
    msg
  );
}

function isWriteConflictError(err) {
  if (!err) return false;
  if (err.code === 112) return true;
  if (typeof err.hasErrorLabel === 'function' && err.hasErrorLabel('TransientTransactionError')) {
    return true;
  }
  return Array.isArray(err.errorLabels) && err.errorLabels.includes('TransientTransactionError');
}

/**
 * Executes protected multi-document Step 5C work strictly inside a MongoDB snapshot/majority transaction.
 * Fails closed with 503 TRANSACTIONS_UNSUPPORTED whenever the connected MongoDB topology does not
 * support multi-document transactions. Never falls back to non-transactional workFn(null).
 */
async function runInMongoTransaction(
  workFn,
  { connection = mongoose.connection, onWriteConflict = null } = {}
) {
  if (typeof workFn !== 'function') {
    throw new Error('runInMongoTransaction requires a transactional callback.');
  }

  await ensureTransactionSupportOrThrow(connection);

  let session = null;
  try {
    session = await connection.startSession();
    session.startTransaction({
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });

    const result = await workFn(session);
    await session.commitTransaction();
    return result;
  } catch (err) {
    if (session && session.inTransaction()) {
      try {
        await session.abortTransaction();
      } catch {
        // Preserve root error if abort cleanup also fails.
      }
    }
    if (isTransactionsUnsupportedError(err)) {
      throw new TransactionsUnsupportedError(
        'MongoDB rejected transaction execution. Protected Step 5C processing requires a transaction-capable replica set or sharded cluster.'
      );
    }
    if (typeof onWriteConflict === 'function' && isWriteConflictError(err)) {
      throw await onWriteConflict(err);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession();
    }
  }
}

module.exports = {
  TransactionsUnsupportedError,
  probeMongoTransactionSupport,
  supportsMongoTransactions,
  ensureTransactionSupportOrThrow,
  isTransactionsUnsupportedError,
  isWriteConflictError,
  runInMongoTransaction,
};
