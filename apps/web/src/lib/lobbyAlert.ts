// Who has joined a lobby since the last message of the room, for the alert of its host (turnSound.ts).
export interface LobbySeats {
  seats: ({ name: string; bot?: true } | null)[];
  hostSeat: number;
  you: number | null;
  full: boolean;
}

/** The names of the players who took a seat between two lobby messages; empty unless the reader is the host. An AI is added by the host, so it is not told. */
export function joinedNames(before: LobbySeats | null, now: LobbySeats | null): string[] {
  if (before === null || now === null || now.you === null || now.you !== now.hostSeat) return [];
  return now.seats.flatMap((s, i) => (s === null || s.bot || i === now.you || before.seats[i]?.name === s.name ? [] : [s.name]));
}
