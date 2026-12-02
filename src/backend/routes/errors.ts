import type { Response } from 'express';
import type { Telemetry } from '../telemetry';

let sink: Telemetry | null = null;

/** Set once at start; routes report through `failed` so the 500 body never carries the error text. */
export function setTelemetry(telemetry: Telemetry): void {
  sink = telemetry;
}

export function failed(res: Response, error: unknown, message: string): void {
  console.error(`${message}:`, error instanceof Error ? error.message : error);
  sink?.captureException(error, { event: message });
  if (!res.headersSent) res.status(500).json({ message });
}
