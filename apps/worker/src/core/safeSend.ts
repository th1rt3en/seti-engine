/** The part of a WebSocket that a message needs. */
export interface Sendable {
  readonly readyState: number;
  send(message: string): void;
}

const OPEN = 1;

/**
 * Send a message to a page. A page that has just gone away is no error: a throw here would stop what the room is doing for everybody else
 * (the end of a game, for example). A failure on a connection that is still open is reported.
 */
export function safeSend(ws: Sendable, message: unknown, report: (e: unknown) => void): void {
  const text = JSON.stringify(message);
  try {
    ws.send(text);
  } catch (e) {
    if (ws.readyState === OPEN) report(e);
  }
}
