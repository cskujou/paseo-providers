import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { afterEach, describe, it, vi } from "vitest";
import {
  stopGroup,
  stopProcessGroup,
  windowsSignal,
} from "../providers/antigravity-provider/server/internal/process-group.js";

const err = (code: string) => Object.assign(new Error(code), { code });
const win = process.platform === "win32";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("process-group cleanup", () => {
  for (const jump of [-60_000, 60_000]) {
    it(`owned process cleanup ignores wall-clock jump ${jump}`, async () => {
      let clockReads = 0;
      let ticks = 0;
      let probes = 0;
      let treeChecks = 0;
      const signals: Array<NodeJS.Signals | number | undefined> = [];
      vi.spyOn(Date, "now").mockImplementation(
        () => 100_000 + (clockReads++ ? jump : 0),
      );
      vi.spyOn(performance, "now").mockImplementation(() => ticks++ * 20);
      vi.spyOn(process, "kill").mockImplementation(((
        pid: number,
        signal?: NodeJS.Signals | number,
      ) => {
        assert.equal(pid, win ? 12345 : -12345);
        signals.push(signal);
        if (signal === 0 && ++probes > 10) throw err("EIO");
        return true;
      }) as typeof process.kill);

      assert.equal(
        await stopProcessGroup(12345, 60, () => (treeChecks++, false)),
        undefined,
      );
      if (win) {
        assert.deepEqual(signals, ["SIGKILL", "SIGKILL"]);
        assert.equal(treeChecks, 4);
      } else {
        assert.deepEqual(signals, ["SIGTERM", 0, 0, "SIGKILL"]);
      }
    });
  }

  it("Windows signal: a dead helper is not a gone tree until the CLI exits", () => {
    let treeExited = false;
    vi.spyOn(process, "kill").mockImplementation((() => {
      throw err("ESRCH");
    }) as typeof process.kill);
    const signal = windowsSignal(12345, () => treeExited);
    signal("SIGTERM");
    signal(0);
    treeExited = true;
    assert.throws(() => signal(0), { code: "ESRCH" });
    assert.throws(() => signal("SIGKILL"), { code: "ESRCH" });
  });

  it("Windows signal: denial is reported, not mistaken for exit", () => {
    vi.spyOn(process, "kill").mockImplementation((() => {
      throw err("EPERM");
    }) as typeof process.kill);
    assert.throws(() => windowsSignal(12345, () => false)("SIGTERM"), {
      code: "EPERM",
    });
  });

  it("ESRCH after EPERM retry is success, never signals a vanished group again", async () => {
    let calls = 0;
    let now = 0;
    const result = await stopGroup({
      signal() {
        calls++;
        throw err(calls === 1 ? "EPERM" : "ESRCH");
      },
      sleep: async (ms) => {
        now += ms;
      },
      now: () => now,
    });
    assert.equal(result, undefined);
    assert.equal(calls, 2);
  });

  it("persistent EPERM is bounded, tries force-stop and reports failure", async () => {
    const calls: Array<string | number> = [];
    let now = 0;
    const result = await stopGroup({
      signal(s) {
        calls.push(s);
        throw err("EPERM");
      },
      sleep: async (ms) => {
        now += ms;
      },
      now: () => now,
    });
    assert.ok(result);
    assert.ok(calls.includes("SIGKILL"));
    assert.ok(now < 1500);
  });

  it("graceful failure still attempts SIGKILL; successful termination stops probing", async () => {
    const calls: Array<string | number> = [];
    let now = 0;
    const result = await stopGroup(
      {
        signal(s) {
          calls.push(s);
          if (s === "SIGTERM") throw err("EIO");
          if (s === "SIGKILL") throw err("ESRCH");
        },
        sleep: async (ms) => {
          now += ms;
        },
        now: () => now,
      },
      100,
    );
    assert.equal(result, undefined);
    assert.ok(calls.includes("SIGKILL"));
  });
});
