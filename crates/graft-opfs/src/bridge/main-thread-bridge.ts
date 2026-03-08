import type { BridgePort } from './bridge-port.js'
import { randomId } from '../core/random-id.js'
import type {
  BridgeMethod,
  BridgeRequest,
  BridgeResponse,
  BridgeWriteTxnHandle,
} from './protocol.js'
import type {
  AsyncGraftOPFSStore,
  AsyncOPFSWriteTxn,
  OPFSCommitResult,
  OPFSSnapshot,
} from '../store/types.js'

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
}

export class WorkerBackedGraftOpfsStore implements AsyncGraftOPFSStore {
  private readonly port: BridgePort
  private readonly pending = new Map<string, PendingRequest>()
  private readonly onMessage: (event: MessageEvent<unknown>) => void

  constructor(port: BridgePort) {
    this.port = port
    this.onMessage = (event) => {
      const response = event.data as BridgeResponse
      if (!response || typeof response !== 'object' || !('id' in response)) {
        return
      }
      const pending = this.pending.get(response.id)
      if (!pending) {
        return
      }
      this.pending.delete(response.id)
      if (response.ok) {
        pending.resolve(response.result)
      } else {
        const error = new Error(response.error.message)
        error.name = response.error.name
        error.stack = response.error.stack
        pending.reject(error)
      }
    }
    this.port.addEventListener('message', this.onMessage)
  }

  async init(): Promise<void> {
    await this.request('init', undefined)
  }

  async beginReadSnapshot(volumeId: string): Promise<OPFSSnapshot> {
    return this.request('beginReadSnapshot', { volumeId })
  }

  async beginWrite(volumeId: string): Promise<AsyncOPFSWriteTxn> {
    const handle = await this.request('beginWrite', { volumeId })
    return new WorkerBackedWriteTxn(this, handle)
  }

  async readPage(
    volumeId: string,
    pageNo: number,
    snapshot: OPFSSnapshot,
  ): Promise<Uint8Array | null> {
    return this.request('readPage', { volumeId, pageNo, snapshot })
  }

  async getHeadLSN(volumeId: string): Promise<bigint | null> {
    return this.request('getHeadLSN', { volumeId })
  }

  async close(): Promise<void> {
    try {
      await this.request('close', undefined)
    } finally {
      this.port.removeEventListener('message', this.onMessage)
    }
  }

  request<M extends BridgeMethod>(
    method: M,
    payload: BridgeRequest<M>['payload'],
  ): Promise<any> {
    const id = randomId()
    const message: BridgeRequest<M> = { id, method, payload }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.port.postMessage(message)
    })
  }
}

class WorkerBackedWriteTxn implements AsyncOPFSWriteTxn {
  readonly txnId: string
  readonly volumeId: string
  readonly baseSnapshot: OPFSSnapshot
  private readonly bridge: WorkerBackedGraftOpfsStore

  constructor(bridge: WorkerBackedGraftOpfsStore, handle: BridgeWriteTxnHandle) {
    this.bridge = bridge
    this.txnId = handle.txnId
    this.volumeId = handle.volumeId
    this.baseSnapshot = handle.baseSnapshot
  }

  async readPage(pageNo: number): Promise<Uint8Array | null> {
    return this.bridge.request('writeTxnReadPage', { txnId: this.txnId, pageNo })
  }

  async writePage(pageNo: number, data: Uint8Array): Promise<void> {
    await this.bridge.request('writeTxnWritePage', { txnId: this.txnId, pageNo, data })
  }

  async softTruncate(pageCount: number): Promise<void> {
    await this.bridge.request('writeTxnSoftTruncate', { txnId: this.txnId, pageCount })
  }

  async commit(): Promise<OPFSCommitResult> {
    return this.bridge.request('writeTxnCommit', { txnId: this.txnId })
  }

  async rollback(): Promise<void> {
    await this.bridge.request('writeTxnRollback', { txnId: this.txnId })
  }
}
