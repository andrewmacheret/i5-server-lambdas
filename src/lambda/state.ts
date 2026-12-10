import type { Answer } from '../llm/answer.ts';
import type { FailureKind, Usage } from '../llm/providers.ts';

// The JSON files the Lambdas pass between each other through the bucket.

/** refresh.json, written by every scheduled run */
export interface RefreshState {
  checkedAt: number | null;
  /** When WSDOT's page was last read and understood */
  fetchedAt: number | null;
  error: string | null;
  alertsCheckedAt: number | null;
  alertsError: string | null;
  liveCheckedAt: number | null;
  liveError: string | null;
  /** When the camera list was last saved. It's read once a day. */
  camerasCheckedAt: number | null;
  camerasError: string | null;
}

export const EMPTY_REFRESH: RefreshState = {
  checkedAt: null,
  fetchedAt: null,
  error: null,
  alertsCheckedAt: null,
  alertsError: null,
  liveCheckedAt: null,
  liveError: null,
  camerasCheckedAt: null,
  camerasError: null,
};

export interface ActiveAlert {
  hash: string;
  id: number;
  firstSeen: number;
  start: number | null;
  end: number | null;
}

/**
 * active.json: what WSDOT has up right now. Only written when it changes, which starts Publish.
 * `day` changes every day, so the timeline moves forward at least daily.
 */
export interface ActiveState {
  day: string;
  page: { hash: string; firstSeen: number } | null;
  alerts: ActiveAlert[];
}

export interface ModelResult {
  model: string;
  chain: number;
  promptVersion: string;
  /** The parsed answer, or null when the reply wasn't JSON */
  answer: Answer | null;
  errors: string[];
  warnings: string[];
  at: number;
  seconds: number;
  usage: Usage | null;
}

export interface Attempt {
  model: string;
  chain: number;
  at: number;
  /** "passed", "failed checks", or why the call failed */
  outcome: 'passed' | 'failed checks' | FailureKind;
  detail: string;
}

/** pages/<hash>/answer.json and alerts/<hash>/answer.json, written by Interpret */
export interface AnswerFile {
  kind: 'page' | 'alert';
  hash: string;
  updatedAt: number;
  /** Every chain has a passing answer or has no models left to try */
  done: boolean;
  /** Every answer, passing or not */
  results: ModelResult[];
  attempts: Attempt[];
  /** The notes from config/notes.json the models got */
  notes?: string[];
  /** When this reading started over because the notes changed */
  startedAt?: number;
  /** The last reading's passing answers and notes, shown until this reading has one */
  earlier?: { notes: string[]; results: ModelResult[] };
}

export const passing = (f: AnswerFile | null) => (f?.results ?? []).filter((r) => r.errors.length === 0 && r.answer !== null);

export interface ModelHealth {
  /** Calls today, by Seattle day */
  day: string;
  calls: number;
  /** Don't call before this */
  coolUntil: number | null;
  /** Overloads or timeouts in a row, for the backoff */
  failures: number;
  lastError: string | null;
}

/** model-state.json: each model's calls today and cooldown */
export type ModelState = Record<string, ModelHealth>;

/** publish-state.json */
export interface PublishState {
  /** The last page version with an answer, used while a new one is being read */
  noticePage: string | null;
  /**
   * Document events already logged, like "<hash>:answered:gemini-4-hydrogen,gpt-oss-120b",
   * "<hash>:answered:reviewed@<override hash>" or "<hash>:stuck", with ":notes@<hash of the notes>"
   * added when the reading used notes
   */
  logged: string[];
  emailDay: string;
  emailsToday: number;
  /** The current and last version of the page ("page") and each alert ("alert:<id>"), for the email's diff */
  versions: Record<string, { hash: string; previous: string | null }>;
}

export const EMPTY_PUBLISH: PublishState = { noticePage: null, logged: [], emailDay: '', emailsToday: 0, versions: {} };
