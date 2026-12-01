/**
 * Drives the REAL LavalinkMusic event handlers with fake nodes and a fake player (no network, no
 * Discord): a song that fails to load must be retried on another node before anyone hears "failed".
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Constants } from "shoukaku";

const NODES = ["millohost", "jirayu", "serenetia-plain"];

process.env.LAVALINK_NODES = JSON.stringify(
  NODES.map((name) => ({ name, url: `${name}.invalid:2333`, auth: "pw", secure: false })),
);
const { LavalinkMusic } = await import("../src/music/lavalink.ts");

const G = "g1";
const song = (
  id: string,
): { title: string; lengthMs: number; identifier: string; encoded: string; uri: string; isStream?: boolean } => ({
  title: `Song ${id}`,
  lengthMs: 200_000,
  identifier: id,
  encoded: `enc-${id}`,
  uri: `https://www.youtube.com/watch?v=${id}`,
});

class FakePlayer extends EventEmitter {
  track: string | null = null;
  position = 0;
  moves: Array<{ to: string; track: string | null; position: number }> = [];
  played: string[] = [];
  moveResult: boolean | Error = true;
  node: { name: string };
  constructor(node: string) {
    super();
    this.node = { name: node };
  }
  async move(to: string) {
    this.moves.push({ to, track: this.track, position: this.position });
    if (this.moveResult instanceof Error) throw this.moveResult;
    if (this.moveResult) this.node = { name: to };
    return this.moveResult;
  }
  async setGlobalVolume() {}
  async playTrack(o: any) {
    this.track = o.track.encoded;
    this.played.push(o.track.encoded);
  }
  async stopTrack() {}
}

const tick = () => new Promise((r) => setTimeout(r, 5));
const loadFailed = (p: FakePlayer, id: string, position = 0) => {
  p.emit("exception", { exception: { message: "All YouTube clients failed to resolve a stream", severity: "suspicious" } });
  p.emit("end", { reason: "loadFailed", track: { info: { identifier: id, position } } });
};

let warn: ReturnType<typeof spyOn>;
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
  log = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  log.mockRestore();
});

/** A bot with `connected` nodes up, a player on `on`, and `id` playing. */
function setup(opts: { on?: string; connected?: string[]; id?: string } = {}) {
  const music: any = new LavalinkMusic({ on() {}, once() {} } as any);
  for (const n of opts.connected ?? NODES) music.shoukaku.nodes.set(n, { name: n, state: Constants.State.CONNECTED });
  const player = new FakePlayer(opts.on ?? "millohost");
  music.shoukaku.players.set(G, player);
  const track = song(opts.id ?? "A");
  music.hook(G, player);
  music.setNowPlaying(G, track);
  const failed: Array<{ title: string; tried: number }> = [];
  music.onTrackFailed = (_g: string, t: any, tried: number) => failed.push({ title: t.title, tried });
  return { music, player, track, failed };
}

describe("a song that fails to load is retried on another node", () => {
  test("moves to the next node and replays the SAME song from 0 — not from the previous song's position", async () => {
    const { music, player, track, failed } = setup();
    player.position = 183_000; // left over from the previous song (Shoukaku never resets it)
    loadFailed(player, "A");
    await tick();
    expect(player.moves).toEqual([{ to: "jirayu", track: "enc-A", position: 0 }]);
    expect(player.node.name).toBe("jirayu");
    expect(music.now.get(G)).toBe(track); // the panel keeps showing the song
    expect(failed).toEqual([]);
  });

  test("a stream that broke mid-song resumes near where it died", async () => {
    const { player } = setup();
    loadFailed(player, "A", 125_400);
    await tick();
    expect(player.moves[0]).toEqual({ to: "jirayu", track: "enc-A", position: 125_400 });
  });

  test("a livestream always restarts from 0", async () => {
    const { music, player, track } = setup();
    track.isStream = true;
    loadFailed(player, "A", 125_400);
    await tick();
    expect(player.moves[0]?.position).toBe(0);
    expect(music.now.get(G)).toBe(track);
  });

  test("a node whose socket keeps dropping is tried last", async () => {
    const { music, player } = setup();
    music.shoukaku.emit("close", "jirayu", 1006, ""); // dropped just now
    loadFailed(player, "A");
    await tick();
    expect(player.moves[0]?.to).toBe("serenetia-plain");
  });

  test("only connected nodes are candidates", async () => {
    const { player } = setup({ connected: ["millohost", "serenetia-plain"] });
    loadFailed(player, "A");
    await tick();
    expect(player.moves[0]?.to).toBe("serenetia-plain");
  });

  test("the queue does not advance while the retry is in flight or after it worked", async () => {
    const { music, player } = setup();
    music.queueFor(G).push(song("B"));
    loadFailed(player, "A");
    await tick();
    expect(player.played).toEqual([]); // B was not started
    expect(music.getQueue(G).length).toBe(1);
  });

  test("a stray 'stopped' from the old node right after the hand-over does not clear 'now playing'", async () => {
    const { music, player, track } = setup();
    loadFailed(player, "A");
    await tick();
    player.emit("end", { reason: "stopped", track: { info: { identifier: "A" } } });
    expect(music.now.get(G)).toBe(track);
  });
});

describe("when every node failed", () => {
  test("tries each node once, then tells the requester and moves on to the next queued song", async () => {
    const { music, player, failed } = setup();
    music.queueFor(G).push(song("B"));
    loadFailed(player, "A"); // millohost fails → jirayu
    await tick();
    loadFailed(player, "A"); // jirayu fails → serenetia-plain
    await tick();
    expect(player.moves.map((m) => m.to)).toEqual(["jirayu", "serenetia-plain"]);
    expect(failed).toEqual([]);
    loadFailed(player, "A"); // serenetia-plain fails → nothing left
    await tick();
    expect(player.moves.length).toBe(2); // no fourth move
    expect(failed).toEqual([{ title: "Song A", tried: 3 }]);
    expect(player.played).toEqual(["enc-B"]); // queue moved on
    expect(music.now.get(G)?.identifier).toBe("B");
  });

  test("single-node setup: no failover possible → notified straight away", async () => {
    const { music, player, failed } = setup({ connected: ["millohost"] });
    loadFailed(player, "A");
    await tick();
    expect(player.moves).toEqual([]);
    expect(failed).toEqual([{ title: "Song A", tried: 1 }]);
    expect(music.now.has(G)).toBe(false); // back to idle, queue empty
  });

  test("a node that refuses the move: give up instead of looping", async () => {
    const { music, player, failed } = setup();
    player.moveResult = new Error("REST timeout");
    loadFailed(player, "A");
    await tick();
    expect(player.moves.length).toBe(1);
    expect(failed.length).toBe(1);
    expect(music.now.has(G)).toBe(false);
  });

  test("move() returning false (target not connected any more) also gives up", async () => {
    const { player, failed } = setup();
    player.moveResult = false;
    loadFailed(player, "A");
    await tick();
    expect(failed.length).toBe(1);
  });

  test("a new song gets a fresh chance on every node", async () => {
    const { music, player } = setup();
    loadFailed(player, "A");
    await tick();
    expect(music.failover.count(G)).toBe(2); // millohost (failed) + jirayu (target)
    await music.startTrack(G, player, song("B")); // a new song starts
    expect(music.failover.count(G)).toBe(0);
  });
});

describe("edge cases", () => {
  test("the song was skipped/stopped while the failure was being handled: nothing is moved", async () => {
    const { music, player, track } = setup();
    music.setNowPlaying(G, song("C")); // someone else's song is current now
    const ok = await music.recoverFailedTrack(G, player, track, {});
    expect(ok).toBe(true);
    expect(player.moves).toEqual([]);
  });

  test("a failure report about an old song (stale) is ignored", async () => {
    const { music, player, failed } = setup({ id: "B" });
    loadFailed(player, "A"); // A is not the current song any more
    await tick();
    expect(player.moves).toEqual([]);
    expect(failed).toEqual([]);
    expect(music.now.get(G)?.identifier).toBe("B");
  });

  test("an exception alone does not wipe 'now playing' (the 'end' that follows decides)", () => {
    const { music, player, track } = setup();
    player.emit("exception", { exception: { message: "boom", severity: "fault" } });
    expect(music.now.get(G)).toBe(track);
  });

  test("a song that finishes normally still advances the queue", async () => {
    const { music, player } = setup();
    music.queueFor(G).push(song("B"));
    player.emit("end", { reason: "finished", track: { info: { identifier: "A" } } });
    await tick();
    expect(player.played).toEqual(["enc-B"]);
    expect(player.moves).toEqual([]);
  });

  test("an onTrackFailed handler that throws does not break the queue", async () => {
    const { music, player } = setup({ connected: ["millohost"] });
    music.onTrackFailed = () => {
      throw new Error("ui broke");
    };
    music.queueFor(G).push(song("B"));
    loadFailed(player, "A");
    await tick();
    expect(player.played).toEqual(["enc-B"]);
  });
});

describe("log noise from a flapping node", () => {
  test("one 'closed' line per node per 10 min; the rest are only counted", () => {
    const { music } = setup();
    const closed = () => warn.mock.calls.filter((c: any[]) => String(c[0]).includes("closed")).length;
    for (let i = 0; i < 25; i++) music.shoukaku.emit("close", "jirayu", 1006, "");
    expect(closed()).toBe(1);
    expect(music.closeLog.get("jirayu").skipped).toBe(24);
    music.shoukaku.emit("close", "millohost", 1006, ""); // another node still reports
    expect(closed()).toBe(2);
  });

  test("'ready' is quiet during a flapping streak but printed for a first connect", () => {
    const { music } = setup();
    const ready = () => log.mock.calls.filter((c: any[]) => String(c[0]).includes("ready")).length;
    music.shoukaku.emit("ready", "jirayu"); // first connect
    expect(ready()).toBe(1);
    music.shoukaku.emit("close", "jirayu", 1006, "");
    music.shoukaku.emit("ready", "jirayu"); // reconnect right after
    music.shoukaku.emit("close", "jirayu", 1006, "");
    music.shoukaku.emit("ready", "jirayu");
    expect(ready()).toBe(1);
  });

  test("the close time is still recorded for every drop, even the unprinted ones", () => {
    const { music } = setup();
    music.shoukaku.emit("close", "jirayu", 1006, "");
    const first = music.lastClose.get("jirayu");
    expect(typeof first).toBe("number");
    music.shoukaku.emit("close", "jirayu", 1006, "");
    expect(music.lastClose.get("jirayu")).toBeGreaterThanOrEqual(first);
  });
});
