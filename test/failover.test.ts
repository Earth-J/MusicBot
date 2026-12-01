import { describe, expect, test } from "bun:test";
import { FailoverTracker, failoverStartMs, steadiestFirst } from "../src/music/failover.ts";

describe("FailoverTracker", () => {
  test("offers the first candidate that has not failed the song yet, in the order given", () => {
    const f = new FailoverTracker();
    const nodes = ["millohost", "jirayu", "serenetia"];
    f.markTried("g1", "millohost");
    expect(f.next("g1", nodes)).toBe("jirayu");
    f.markTried("g1", "jirayu");
    expect(f.next("g1", nodes)).toBe("serenetia");
  });

  test("null once every connected node has been tried (the song is given up on)", () => {
    const f = new FailoverTracker();
    f.markTried("g1", "a");
    f.markTried("g1", "b");
    expect(f.next("g1", ["a", "b"])).toBeNull();
    expect(f.count("g1")).toBe(2);
  });

  test("a node that is not connected simply is not in the candidate list", () => {
    const f = new FailoverTracker();
    f.markTried("g1", "a");
    expect(f.next("g1", ["a"])).toBeNull(); // b is down → nothing left
    expect(f.next("g1", [])).toBeNull();
  });

  test("a failed node is never offered twice, even if it keeps failing", () => {
    const f = new FailoverTracker();
    f.markTried("g1", "a");
    f.markTried("g1", "a");
    f.markTried("g1", "b"); // the target is marked before the move
    expect(f.next("g1", ["a", "b", "c"])).toBe("c");
    expect(f.count("g1")).toBe(2);
  });

  test("reset (a new song started) gives every node a fresh chance", () => {
    const f = new FailoverTracker();
    f.markTried("g1", "a");
    f.markTried("g1", "b");
    f.reset("g1");
    expect(f.count("g1")).toBe(0);
    expect(f.next("g1", ["a", "b"])).toBe("a");
  });

  test("servers are independent", () => {
    const f = new FailoverTracker();
    f.markTried("g1", "a");
    expect(f.next("g2", ["a", "b"])).toBe("a");
    f.reset("g2");
    expect(f.next("g1", ["a", "b"])).toBe("b");
  });

  test("always terminates: at most one move per node", () => {
    const f = new FailoverTracker();
    const nodes = ["a", "b", "c"];
    let moves = 0;
    let at = "a";
    // every node fails the song
    for (;;) {
      f.markTried("g1", at);
      const to = f.next("g1", nodes);
      if (!to) break;
      f.markTried("g1", to);
      at = to;
      moves++;
    }
    expect(moves).toBe(2);
  });
});

describe("failoverStartMs", () => {
  test("a song that never began restarts from 0", () => {
    expect(failoverStartMs(0)).toBe(0);
    expect(failoverStartMs(1200)).toBe(0);
    expect(failoverStartMs(2999)).toBe(0);
  });

  test("a stream that broke mid-song resumes near where it died", () => {
    expect(failoverStartMs(3000)).toBe(3000);
    expect(failoverStartMs(130_450.7)).toBe(130_450);
  });

  test("missing or garbage positions restart from 0", () => {
    expect(failoverStartMs(undefined)).toBe(0);
    expect(failoverStartMs(null)).toBe(0);
    expect(failoverStartMs("abc")).toBe(0);
    expect(failoverStartMs(Number.NaN)).toBe(0);
    expect(failoverStartMs(-5000)).toBe(0);
    expect(failoverStartMs(Infinity)).toBe(0);
  });

  test("a numeric string works (the REST/WS payload can carry one)", () => {
    expect(failoverStartMs("45000")).toBe(45_000);
  });
});

describe("steadiestFirst", () => {
  const now = 1_000_000_000;
  const min = 60_000;

  test("keeps priority order when nothing has dropped", () => {
    expect(steadiestFirst(["a", "b", "c"], new Map(), now)).toEqual(["a", "b", "c"]);
  });

  test("a node that dropped in the last 5 min goes last", () => {
    const lastClose = new Map([["b", now - 2 * min]]);
    expect(steadiestFirst(["a", "b", "c"], lastClose, now)).toEqual(["a", "c", "b"]);
  });

  test("the primary itself can be flaky; order inside each group stays by priority", () => {
    const lastClose = new Map([
      ["a", now - 1 * min],
      ["c", now - 4 * min],
    ]);
    expect(steadiestFirst(["a", "b", "c", "d"], lastClose, now)).toEqual(["b", "d", "a", "c"]);
  });

  test("an old drop no longer counts", () => {
    const lastClose = new Map([["a", now - 6 * min]]);
    expect(steadiestFirst(["a", "b"], lastClose, now)).toEqual(["a", "b"]);
  });

  test("every node flaky → plain priority order", () => {
    const lastClose = new Map([
      ["a", now - 1 * min],
      ["b", now - 1 * min],
    ]);
    expect(steadiestFirst(["a", "b"], lastClose, now)).toEqual(["a", "b"]);
  });

  test("does not modify its input", () => {
    const names = ["a", "b"];
    steadiestFirst(names, new Map([["a", now]]), now);
    expect(names).toEqual(["a", "b"]);
  });
});
