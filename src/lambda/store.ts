// Imported up front, so a cold start loads the SDK during Lambda's init, which gets more CPU
// than the first request does
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/** Where the Lambdas keep everything, keyed like S3. See the README for the layout. */
export interface Store {
  get(key: string): Promise<string | null>;
  put(key: string, body: string, contentType?: string): Promise<void>;
}

export async function getJson<T>(store: Store, key: string): Promise<T | null> {
  const text = await store.get(key);
  return text === null ? null : (JSON.parse(text) as T);
}

export const putJson = (store: Store, key: string, value: unknown) =>
  store.put(key, JSON.stringify(value), 'application/json');

export const KEYS = {
  refresh: 'refresh.json',
  active: 'active.json',
  live: 'live.json',
  cameras: 'cameras.json',
  published: 'published.json',
  publishState: 'publish-state.json',
  modelState: 'model-state.json',
  modelConfig: 'config/models.json',
  notes: 'config/notes.json',
  sensorHistory: (day: string) => `sensors/history/${day}.json`,
  logIndex: 'log/index.json',
  log: (id: string) => `log/${id}.json`,
  folder: (kind: 'page' | 'alert', hash: string) => `${kind === 'page' ? 'pages' : 'alerts'}/${hash}`,
  document: (kind: 'page' | 'alert', hash: string) => `${KEYS.folder(kind, hash)}/document.json`,
  answer: (kind: 'page' | 'alert', hash: string) => `${KEYS.folder(kind, hash)}/answer.json`,
  override: (kind: 'page' | 'alert', hash: string) => `${KEYS.folder(kind, hash)}/override.json`,
  source: (kind: 'page' | 'alert', hash: string) => `${KEYS.folder(kind, hash)}/${kind === 'page' ? 'page.html' : 'alert.json'}`,
};

/** "pages/<hash>/answer.json" to its parts, or null for other keys */
export function parseDocumentKey(key: string): { kind: 'page' | 'alert'; hash: string; file: string } | null {
  const m = /^(pages|alerts)\/([0-9a-f]{16})\/([a-z.]+)$/.exec(key);
  return m ? { kind: m[1] === 'pages' ? 'page' : 'alert', hash: m[2], file: m[3] } : null;
}

export class S3Store implements Store {
  private readonly bucket: string;
  private readonly client = new S3Client({});

  constructor(bucket: string) {
    this.bucket = bucket;
  }

  async get(key: string): Promise<string | null> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return await res.Body!.transformToString();
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') return null;
      throw e;
    }
  }

  async put(key: string, body: string, contentType = 'application/json') {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }
}

/** Keeps everything in memory, for tests and the local API. Every write is logged, like S3's events. */
export class MemoryStore implements Store {
  readonly objects = new Map<string, string>();
  readonly writes: string[] = [];

  async get(key: string) {
    return this.objects.get(key) ?? null;
  }

  async put(key: string, body: string) {
    this.objects.set(key, body);
    this.writes.push(key);
  }

  /** Writes since the last call, oldest first */
  takeWrites(): string[] {
    return this.writes.splice(0);
  }
}
