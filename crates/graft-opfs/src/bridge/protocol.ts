import type { OPFSCommitResult, OPFSSnapshot } from '../store/types.js'

export interface BridgeWriteTxnHandle {
  txnId: string
  volumeId: string
  baseSnapshot: OPFSSnapshot
}

export interface BridgeRequestMap {
  init: { req: undefined; res: { ok: true } }
  close: { req: undefined; res: { ok: true } }
  beginReadSnapshot: { req: { volumeId: string }; res: OPFSSnapshot }
  getHeadLSN: { req: { volumeId: string }; res: bigint | null }
  readPage: {
    req: { volumeId: string; pageNo: number; snapshot: OPFSSnapshot }
    res: Uint8Array | null
  }
  beginWrite: { req: { volumeId: string }; res: BridgeWriteTxnHandle }
  writeTxnReadPage: { req: { txnId: string; pageNo: number }; res: Uint8Array | null }
  writeTxnWritePage: { req: { txnId: string; pageNo: number; data: Uint8Array }; res: { ok: true } }
  writeTxnSoftTruncate: { req: { txnId: string; pageCount: number }; res: { ok: true } }
  writeTxnCommit: { req: { txnId: string }; res: OPFSCommitResult }
  writeTxnRollback: { req: { txnId: string }; res: { ok: true } }
}

export type BridgeMethod = keyof BridgeRequestMap

export interface BridgeRequest<M extends BridgeMethod = BridgeMethod> {
  id: string
  method: M
  payload: BridgeRequestMap[M]['req']
}

export interface BridgeSuccess<M extends BridgeMethod = BridgeMethod> {
  id: string
  ok: true
  result: BridgeRequestMap[M]['res']
}

export interface BridgeFailure {
  id: string
  ok: false
  error: {
    name: string
    message: string
    stack?: string
  }
}

export type BridgeResponse<M extends BridgeMethod = BridgeMethod> =
  | BridgeSuccess<M>
  | BridgeFailure
