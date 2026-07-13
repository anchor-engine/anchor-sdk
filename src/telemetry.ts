import { appendFile } from 'node:fs/promises';
import type { DecisionEvent, DecisionEventSink } from './types.js';

/** Write newline-delimited JSON audit events to a caller-controlled local path. */
export class JsonlEventSink implements DecisionEventSink {
  constructor(private readonly path: string) {}

  async record(event: DecisionEvent): Promise<void> {
    await appendFile(this.path, `${JSON.stringify(event)}\n`, 'utf8');
  }
}
