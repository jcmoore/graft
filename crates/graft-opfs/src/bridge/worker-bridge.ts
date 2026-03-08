import type {
  AsyncGraftOPFSStore,
  AsyncOPFSWriteTxn,
  GraftOPFSLocalStore,
  OPFSWriteTxn,
} from '../store/types.js'
import type { BridgePort } from './bridge-port.js'
import type { BridgeFailure, BridgeMethod, BridgeRequest, BridgeSuccess } from './protocol.js'

export function attachStoreWorkerBridge(
  port: BridgePort,
  store: GraftOPFSLocalStore | AsyncGraftOPFSStore | Promise<GraftOPFSLocalStore | AsyncGraftOPFSStore>,
): () => void {
  const txns = new Map<string, OPFSWriteTxn | AsyncOPFSWriteTxn>()
  const storePromise = Promise.resolve(store)

  const onMessage = async (event: MessageEvent<unknown>) => {
    const request = event.data as BridgeRequest
    if (!request || typeof request !== 'object' || !('method' in request)) {
      return
    }
    try {
      const resolvedStore = await storePromise
      const result = await handleRequest(resolvedStore, txns, request)
      const response: BridgeSuccess<BridgeMethod> = {
        id: request.id,
        ok: true,
        result: result as any,
      }
      port.postMessage(response)
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      const response: BridgeFailure = {
        id: request.id,
        ok: false,
        error: {
          name: err.name,
          message: err.message,
          stack: err.stack,
        },
      }
      port.postMessage(response)
    }
  }

  port.addEventListener('message', onMessage)
  return () => port.removeEventListener('message', onMessage)
}

async function handleRequest(
  store: GraftOPFSLocalStore | AsyncGraftOPFSStore,
  txns: Map<string, OPFSWriteTxn | AsyncOPFSWriteTxn>,
  request: BridgeRequest<BridgeMethod>,
): Promise<unknown> {
  switch (request.method) {
    case 'init':
      store.init()
      return { ok: true }
    case 'close':
      store.close()
      return { ok: true }
    case 'beginReadSnapshot': {
      const payload = request.payload as { volumeId: string }
      return store.beginReadSnapshot(payload.volumeId)
    }
    case 'getHeadLSN': {
      const payload = request.payload as { volumeId: string }
      return store.getHeadLSN(payload.volumeId)
    }
    case 'readPage': {
      const payload = request.payload as {
        volumeId: string
        pageNo: number
        snapshot: Parameters<GraftOPFSLocalStore['readPage']>[2]
      }
      return store.readPage(
        payload.volumeId,
        payload.pageNo,
        payload.snapshot,
      )
    }
    case 'beginWrite': {
      const payload = request.payload as { volumeId: string }
      const txn = await store.beginWrite(payload.volumeId)
      txns.set(txn.txnId, txn)
      return {
        txnId: txn.txnId,
        volumeId: txn.volumeId,
        baseSnapshot: txn.baseSnapshot,
      }
    }
    case 'writeTxnReadPage': {
      const payload = request.payload as { txnId: string; pageNo: number }
      return requireTxn(txns, payload.txnId).readPage(payload.pageNo)
    }
    case 'writeTxnWritePage': {
      const payload = request.payload as { txnId: string; pageNo: number; data: Uint8Array }
      requireTxn(txns, payload.txnId).writePage(
        payload.pageNo,
        payload.data,
      )
      return { ok: true }
    }
    case 'writeTxnSoftTruncate': {
      const payload = request.payload as { txnId: string; pageCount: number }
      requireTxn(txns, payload.txnId).softTruncate(payload.pageCount)
      return { ok: true }
    }
    case 'writeTxnCommit': {
      const payload = request.payload as { txnId: string }
      const txn = requireTxn(txns, payload.txnId)
      txns.delete(payload.txnId)
      return txn.commit()
    }
    case 'writeTxnRollback': {
      const payload = request.payload as { txnId: string }
      const txn = requireTxn(txns, payload.txnId)
      txns.delete(payload.txnId)
      txn.rollback()
      return { ok: true }
    }
  }
}

function requireTxn(
  txns: Map<string, OPFSWriteTxn | AsyncOPFSWriteTxn>,
  txnId: string,
): OPFSWriteTxn | AsyncOPFSWriteTxn {
  const txn = txns.get(txnId)
  if (!txn) {
    throw new Error(`Unknown transaction '${txnId}'`)
  }
  return txn
}
