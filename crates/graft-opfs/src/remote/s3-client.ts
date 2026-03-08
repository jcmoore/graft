export interface S3ClientConfig {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  forcePathStyle?: boolean
  prefix?: string
}

export interface S3ListResult {
  keys: string[]
  nextContinuationToken: string | null
  isTruncated: boolean
}

const textEncoder = new TextEncoder()

export class S3Client {
  private readonly config: S3ClientConfig

  constructor(config: S3ClientConfig) {
    this.config = config
  }

  async headObject(key: string): Promise<Response> {
    return this.fetchSigned('HEAD', key)
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const response = await this.fetchSigned('GET', key)
    if (response.status === 404) {
      return null
    }
    if (!response.ok) {
      throw new Error(`S3 GET ${key} failed with ${response.status}`)
    }
    return new Uint8Array(await response.arrayBuffer())
  }

  async putObject(key: string, body: Uint8Array, contentType = 'application/octet-stream'): Promise<void> {
    const response = await this.fetchSigned('PUT', key, {
      body,
      contentType,
    })
    if (!response.ok) {
      throw new Error(`S3 PUT ${key} failed with ${response.status}`)
    }
  }

  async ensureBucket(): Promise<void> {
    const response = await this.fetchSignedAbsolute('PUT', this.buildUrl('', undefined, false))
    if (response.ok || response.status === 409) {
      return
    }
    throw new Error(`S3 create bucket failed with ${response.status}`)
  }

  async listPrefix(prefix: string, continuationToken?: string): Promise<S3ListResult> {
    const url = this.buildUrl('', {
      'list-type': '2',
      prefix: this.qualifyKey(prefix),
      ...(continuationToken ? { 'continuation-token': continuationToken } : {}),
    })

    const response = await this.fetchSignedAbsolute('GET', url)
    if (!response.ok) {
      throw new Error(`S3 LIST ${prefix} failed with ${response.status}`)
    }
    const xml = await response.text()
    return parseListBucketResult(xml, this.config.prefix)
  }

  private async fetchSigned(
    method: string,
    key: string,
    options: { body?: Uint8Array; contentType?: string } = {},
  ): Promise<Response> {
    const url = this.buildUrl(key)
    return this.fetchSignedAbsolute(method, url, options)
  }

  private async fetchSignedAbsolute(
    method: string,
    url: URL,
    options: { body?: Uint8Array; contentType?: string } = {},
  ): Promise<Response> {
    const now = new Date()
    const amzDate = toAmzDate(now)
    const dateStamp = amzDate.slice(0, 8)
    const body = options.body ?? new Uint8Array()
    const payloadHash = await sha256Hex(body)
    const headers = new Headers()
    headers.set('host', url.host)
    headers.set('x-amz-content-sha256', payloadHash)
    headers.set('x-amz-date', amzDate)
    if (this.config.sessionToken) {
      headers.set('x-amz-security-token', this.config.sessionToken)
    }
    if (options.contentType) {
      headers.set('content-type', options.contentType)
    }

    const canonicalHeaders = canonicalizeHeaders(headers)
    const signedHeaders = canonicalHeaders.map(([name]) => name).join(';')
    const canonicalRequest = [
      method,
      canonicalUri(url),
      canonicalQuery(url),
      canonicalHeaders.map(([name, value]) => `${name}:${value}\n`).join(''),
      signedHeaders,
      payloadHash,
    ].join('\n')

    const scope = `${dateStamp}/${this.config.region}/s3/aws4_request`
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      await sha256Hex(textEncoder.encode(canonicalRequest)),
    ].join('\n')

    const signingKey = await deriveSigningKey(
      this.config.secretAccessKey,
      dateStamp,
      this.config.region,
      's3',
    )
    const signature = toHex(await hmacSha256Raw(signingKey, textEncoder.encode(stringToSign)))
    headers.set(
      'authorization',
      [
        `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}`,
        `SignedHeaders=${signedHeaders}`,
        `Signature=${signature}`,
      ].join(', '),
    )

    return fetch(url, {
      method,
      headers,
      body: options.body ? toArrayBuffer(options.body) : undefined,
    })
  }

  private buildUrl(key: string, query?: Record<string, string>, includePrefix = true): URL {
    const endpoint = new URL(this.config.endpoint.endsWith('/') ? this.config.endpoint : `${this.config.endpoint}/`)
    const qualifiedKey = this.qualifyKey(key, includePrefix)
    if (this.config.forcePathStyle ?? true) {
      endpoint.pathname = `/${this.config.bucket}${qualifiedKey ? `/${qualifiedKey}` : ''}`
    } else {
      endpoint.hostname = `${this.config.bucket}.${endpoint.hostname}`
      endpoint.pathname = qualifiedKey ? `/${qualifiedKey}` : '/'
    }
    if (query) {
      for (const [name, value] of Object.entries(query)) {
        endpoint.searchParams.set(name, value)
      }
    }
    return endpoint
  }

  private qualifyKey(key: string, includePrefix = true): string {
    const trimmed = key.replace(/^\/+/, '')
    const prefix = this.config.prefix?.replace(/^\/+|\/+$/g, '')
    if (!includePrefix || !prefix) {
      return trimmed
    }
    return `${prefix}/${trimmed}`.replace(/\/+$/, '')
  }
}

function canonicalUri(url: URL): string {
  return url.pathname
    .split('/')
    .map((part) => encodeURIComponent(decodeURIComponent(part)))
    .join('/')
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams.entries()]
    .sort(([leftName, leftValue], [rightName, rightValue]) =>
      leftName === rightName ? leftValue.localeCompare(rightValue) : leftName.localeCompare(rightName),
    )
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&')
}

function canonicalizeHeaders(headers: Headers): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  headers.forEach((value, name) => {
    pairs.push([name.toLowerCase(), value.trim().replace(/\s+/g, ' ')])
  })
  return pairs.sort(([left], [right]) => left.localeCompare(right))
}

function toAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '')
}

async function sha256Hex(value: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(value))
  return toHex(new Uint8Array(digest))
}

async function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Promise<Uint8Array> {
  const kDate = await hmacSha256Raw(textEncoder.encode(`AWS4${secretAccessKey}`), textEncoder.encode(dateStamp))
  const kRegion = await hmacSha256Raw(kDate, textEncoder.encode(region))
  const kService = await hmacSha256Raw(kRegion, textEncoder.encode(service))
  return hmacSha256Raw(kService, textEncoder.encode('aws4_request'))
}

async function hmacSha256Raw(keyBytes: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, toArrayBuffer(message)))
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function parseListBucketResult(xml: string, configuredPrefix?: string): S3ListResult {
  const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => {
    const fullKey = decodeXml(match[1] ?? '')
    const prefix = configuredPrefix?.replace(/^\/+|\/+$/g, '')
    if (prefix && fullKey.startsWith(`${prefix}/`)) {
      return fullKey.slice(prefix.length + 1)
    }
    return fullKey
  })
  const nextToken = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1] ?? null
  const isTruncated = xml.includes('<IsTruncated>true</IsTruncated>')
  return {
    keys,
    nextContinuationToken: nextToken ? decodeXml(nextToken) : null,
    isTruncated,
  }
}

function decodeXml(value: string): string {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
}
