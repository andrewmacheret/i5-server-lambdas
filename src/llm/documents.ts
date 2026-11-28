import { createHash } from 'node:crypto';
import { alertLink, alertText, wsdotDate, type WsdotAlert } from '../wsdot/alerts.ts';
import type { Document } from './answer.ts';

export const textHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

export const pageDocument = (text: string, fetchedAt: number): Document => ({ kind: 'page', text, fetchedAt });

export function alertDocument(alert: WsdotAlert, fetchedAt: number): Document {
  return {
    kind: 'alert',
    text: alertText(alert),
    fetchedAt,
    alert: {
      id: alert.AlertID,
      category: alert.EventCategory ?? 'Unknown',
      start: wsdotDate(alert.StartTime),
      end: wsdotDate(alert.EndTime),
      link: alertLink(alert.AlertID),
    },
  };
}
