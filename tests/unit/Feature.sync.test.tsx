import { describe, expect, it } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { createMockRoom, linkMockRooms } from "@baditaflorin/mesh-common/testing";
import { Feature } from "../../src/Feature";
import { config } from "../../src/config";

// These tests cover state that reaches a phone over the mesh, not just state its
// own UI would produce: junk written straight to the shared Yjs doc, rosters
// that disagree, and players who leave.

/**
 * One rendered Feature per name, each on its own mock room, all linked, so
 * every "phone" runs the real commit-reveal round.
 */
function joinPhones(...playerNames: string[]) {
  const rooms = playerNames.map((_, i) => createMockRoom({ peerId: `peer-${i}` }));
  const links = rooms.flatMap((a, i) =>
    rooms.slice(i + 1).map((b) => ({ ends: [a, b], unlink: linkMockRooms(a, b) })),
  );
  return rooms.map((room, i) => {
    room.doc.getMap("__mesh_names").set(room.peerId, playerNames[i]!);
    const view = render(<Feature room={room} config={config} />);
    const disconnect = () => links.filter((l) => l.ends.includes(room)).forEach((l) => l.unlink());
    return {
      room,
      screen: within(view.container),
      disconnect,
      leave() {
        disconnect();
        view.unmount();
      },
    };
  });
}

type Phone = ReturnType<typeof joinPhones>[number];

const ORDER_MODE = /a random running order/i;
const SANTA_MODE = /private gift pairing/i;

async function pressDraw(phone: Phone) {
  const button = phone.screen.getByRole("button", { name: /^draw —/i });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

/** Names in the running order `phone` currently shows. */
const orderOn = (phone: Phone) =>
  phone.screen
    .queryAllByRole("listitem")
    .map((li) => li.querySelector(".pk-order-name")!.textContent);

/** What `gone`'s heartbeat looks like to `phone` after 15+ seconds of silence. */
function dropFromRoster(phone: Phone, gone: Phone) {
  act(() => {
    phone.room.doc.getMap("__mesh_roster").set(gone.room.peerId, Date.now() - 60_000);
  });
}

describe("Feature — malformed shared `mode` doesn't crash the render", () => {
  it("falls back to the seed-gathering screen instead of throwing when pick:cfg.mode is garbage", () => {
    const room = createMockRoom();
    // Any peer can write straight to the CRDT doc (devtools, a stale client
    // build, a future bug) — this bypasses the mode-selection buttons, which
    // only ever write one of MODE_IDS.
    room.doc.getMap("pick:cfg").set("mode", "not-a-real-mode");
    room.doc.getMap("pick:phase").set("phase", "reveal");
    room.doc.getMap("pick:phase").set("epoch", 1);

    let container: HTMLElement | undefined;
    expect(() => {
      ({ container } = render(<Feature room={room} config={config} />));
    }).not.toThrow();

    expect(within(container!).getByText(/gathering the fair seed/i)).toBeInTheDocument();
  });
});

describe("Feature — reveal draws over a frozen player snapshot, not the live roster", () => {
  it("both phones keep the identical order even when their local rosters momentarily disagree", async () => {
    const [a, b] = joinPhones("Alex", "Bo");
    fireEvent.click(a!.screen.getByRole("button", { name: ORDER_MODE }));
    await pressDraw(a!);
    await waitFor(() => expect(orderOn(b!)).toHaveLength(2));

    // The network partitions after the draw synced, then a third peer's
    // heartbeat lands on B only (propagation lag, or clock skew around the
    // presence freshness window).
    a!.disconnect();
    act(() => {
      b!.room.doc.getMap("__mesh_names").set("peer-c", "Casey");
      b!.room.doc.getMap("__mesh_roster").set("peer-c", Date.now());
    });

    expect([...orderOn(a!)].sort()).toEqual(["Alex", "Bo"]);
    expect(orderOn(b!)).toEqual(orderOn(a!));
  });
});

describe("Feature — a player leaves after the draw", () => {
  async function drawThree(mode: RegExp) {
    const phones = joinPhones("Alex", "Bo", "Casey");
    const [a, b, c] = phones as [Phone, Phone, Phone];
    fireEvent.click(a.screen.getByRole("button", { name: mode }));
    await pressDraw(a);
    await waitFor(() => expect(b.screen.getByRole("button", { name: /reroll/i })).toBeEnabled());
    return { a, b, c };
  }

  async function expectOrderOfTwo(a: Phone, b: Phone) {
    await waitFor(() => {
      expect([...orderOn(a)].sort()).toEqual(["Alex", "Bo"]);
      expect(orderOn(b)).toEqual(orderOn(a));
    });
  }

  it("Reroll draws over the players who are still there", async () => {
    const { a, b, c } = await drawThree(ORDER_MODE);
    c.leave();
    dropFromRoster(a, c);

    fireEvent.click(a.screen.getByRole("button", { name: /reroll/i }));

    await expectOrderOfTwo(a, b);
  });

  it("recovers through Change mode when the leaver was still listed at Reroll", async () => {
    const { a, b, c } = await drawThree(ORDER_MODE);
    c.leave();
    // Within 15 s of leaving, Casey is still on the roster, so this round waits.
    fireEvent.click(a.screen.getByRole("button", { name: /reroll/i }));
    expect(a.screen.getByText(/gathering the fair seed/i)).toBeInTheDocument();

    dropFromRoster(a, c);
    fireEvent.click(a.screen.getByRole("button", { name: /change mode/i }));
    await pressDraw(a);

    await expectOrderOfTwo(a, b);
  });

  it("won't reroll Secret Santa with fewer than 3 players left", async () => {
    const { a, c } = await drawThree(SANTA_MODE);
    c.leave();
    dropFromRoster(a, c);

    expect(a.screen.getByRole("button", { name: /reroll/i })).toBeDisabled();
    expect(a.screen.getByText(/needs at least 3 players/i)).toBeInTheDocument();
  });
});
