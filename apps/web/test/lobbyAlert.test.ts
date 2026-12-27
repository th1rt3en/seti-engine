import { describe, expect, it } from "vitest";
import { type LobbySeats, joinedNames } from "../src/lib/lobbyAlert";

const lobby = (names: (string | null)[], you: number | null = 0, hostSeat = 0): LobbySeats => ({
  seats: names.map((name) => (name === null ? null : { name })),
  hostSeat,
  you,
  full: names.every((n) => n !== null),
});

describe("the alert of the host of a lobby", () => {
  it("names the players who have joined", () => {
    expect(joinedNames(lobby(["Al", null, null]), lobby(["Al", "Bo", null]))).toEqual(["Bo"]);
    expect(joinedNames(lobby(["Al", null, null]), lobby(["Al", "Bo", "Cy"]))).toEqual(["Bo", "Cy"]); // while the connection was lost
  });

  it("says nothing on the first message, when nobody is new and when somebody leaves", () => {
    expect(joinedNames(null, lobby(["Al", "Bo"]))).toEqual([]);
    expect(joinedNames(lobby(["Al", "Bo"]), lobby(["Al", "Bo"]))).toEqual([]);
    expect(joinedNames(lobby(["Al", "Bo"]), lobby(["Al", null]))).toEqual([]);
  });

  it("is for the host only, and not for an AI", () => {
    expect(joinedNames(lobby(["Al", "Bo", null], 1), lobby(["Al", "Bo", "Cy"], 1))).toEqual([]);
    expect(joinedNames(lobby(["Al", null], null), lobby(["Al", "Bo"], null))).toEqual([]);
    const withBot: LobbySeats = { ...lobby(["Al", null]), seats: [{ name: "Al" }, { name: "AI Alpha", bot: true }] };
    expect(joinedNames(lobby(["Al", null]), withBot)).toEqual([]);
  });
});
