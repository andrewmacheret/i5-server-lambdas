import type { Published } from '../src/core/models.ts';
import { createHandler as apiHandler, type HttpEvent, type HttpResponse } from '../src/lambda/api.ts';
import { interpretKey } from '../src/lambda/interpret.ts';
import type { LogEntry, LogSummary } from '../src/lambda/log.ts';
import { publish } from '../src/lambda/publish.ts';
import type { ActiveState, AnswerFile, PublishState } from '../src/lambda/state.ts';
import { getJson, KEYS, MemoryStore, parseDocumentKey } from '../src/lambda/store.ts';
import type { CallModel, ModelConfig } from '../src/llm/providers.ts';
import { ProviderError } from '../src/llm/providers.ts';
import type { WsdotAlert } from '../src/wsdot/alerts.ts';
import { numberLines } from '../src/wsdot/simplify.ts';
import type { WsdotCamera } from '../src/wsdot/cameras.ts';
import type { Wsdot, WsdotTravelTime } from '../src/wsdot/sources.ts';
import { approvedAnswer, cameraFeed, DOCUMENTS } from './support.ts';

// The whole server in memory: S3 is a MemoryStore, each write starts the Lambda S3 would start,
// and WSDOT, the models and email are fakes the test controls.

/** Which saved document a prompt is about, found by its numbered text */
const BY_TEXT = new Map(Object.entries(DOCUMENTS).map(([name, doc]) => [numberLines(doc.text), name]));

export function documentIn(user: string): string {
  const m = /<text>\n([\s\S]*)\n<\/text>/.exec(user);
  const name = m && BY_TEXT.get(m[1]);
  if (!name) throw new Error(`The fake model doesn't know this document:\n${user.slice(0, 400)}`);
  return name;
}

/** What a fake model does: return text, or throw a ProviderError */
export type Behavior = (model: ModelConfig, document: string, call: number, user?: string) => string | ProviderError;

export const approved: Behavior = (_model, document) => JSON.stringify(approvedAnswer(document));

export interface Email {
  at: number;
  subject: string;
  body: string;
  html: string;
}

export class World {
  readonly store = new MemoryStore();
  now: number;
  html = '';
  pageError: string | null = null;
  alerts: WsdotAlert[] = [];
  travelTimes: WsdotTravelTime[] = [];
  cameras: WsdotCamera[] = cameraFeed();
  behavior: Behavior = approved;
  readonly calls: { at: number; model: string; document: string; user: string }[] = [];
  readonly emails: Email[] = [];
  readonly api: (event: HttpEvent) => Promise<HttpResponse | unknown>;

  constructor(now: number) {
    this.now = now;
    this.api = apiHandler(this.store, this.wsdot, () => this.now);
  }

  readonly wsdot: Wsdot = {
    page: async () => {
      if (this.pageError) throw new Error(this.pageError);
      return this.html;
    },
    alerts: async () => this.alerts,
    travelTimes: async () => this.travelTimes,
    cameras: async () => this.cameras,
  };

  readonly call: CallModel = async (model, user) => {
    const document = documentIn(user);
    this.calls.push({ at: this.now, model: model.id, document, user });
    const out = this.behavior(model, document, this.calls.length, user);
    if (out instanceof ProviderError) throw out;
    return { text: out, usage: { input: 1000, output: 500, thinking: null }, finish: 'stop' };
  };

  /** The scheduled refresh, then every Lambda its writes start, until nothing more happens */
  async tick(now = this.now) {
    this.now = now;
    await this.api({ refresh: true });
    await this.settle();
  }

  /** Runs the Lambdas S3 would start for each write, in order, like reserved concurrency 1 does */
  async settle() {
    for (let round = 0; round < 50; round++) {
      const writes = this.store.takeWrites();
      if (!writes.length) return;
      for (const key of writes) {
        const parsed = parseDocumentKey(key);
        if (parsed?.file === 'document.json') await interpretKey(this.store, key, this.call, () => this.now);
        if (key === KEYS.active || parsed?.file === 'answer.json' || parsed?.file === 'override.json') {
          await publish(this.store, async (subject, body, html) => void this.emails.push({ at: this.now, subject, body, html }), this.now);
        }
      }
    }
    throw new Error('The Lambdas kept starting each other');
  }

  async get(path: string, headers: Record<string, string> = {}, query: Record<string, string> = {}) {
    return (await this.api({ rawPath: path, headers, queryStringParameters: query, requestContext: { http: { method: 'GET' } } })) as HttpResponse;
  }

  published = () => getJson<Published>(this.store, KEYS.published);
  active = () => getJson<ActiveState>(this.store, KEYS.active);
  publishState = () => getJson<PublishState>(this.store, KEYS.publishState);
  /** Every log entry, oldest first */
  async log(): Promise<LogEntry[]> {
    const index = (await getJson<LogSummary[]>(this.store, KEYS.logIndex)) ?? [];
    return Promise.all(index.map(async (e) => (await getJson<LogEntry>(this.store, KEYS.log(e.id)))!));
  }

  answerFile = (kind: 'page' | 'alert', hash: string) => getJson<AnswerFile>(this.store, KEYS.answer(kind, hash));
}
