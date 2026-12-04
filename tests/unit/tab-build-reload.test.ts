// 作業画面のビルドがブリッジと違えば、作業画面は自分で再読み込みしてブリッジの版になる（docs/launch.md。2026-12-04）。
// 中継が別の版のブリッジを置き換えたあと、前の版の作業画面が新しいブリッジに再接続して残り、ツールが届かなかったため。
import { describe, expect, it } from "vitest";
import { BridgeClient, reloadsForBuild } from "../../src/app/bridge-client";

const A = "aaaaaaa";
const B = "bbbbbbb";

describe("ビルドが違う作業画面の再読み込み", () => {
  it("両方の版が分かり、違い、まだその版へ再読み込みしていないときだけ再読み込みする", () => {
    expect(reloadsForBuild(A, B, null)).toBe(true);
    expect(reloadsForBuild(A, B, A)).toBe(true);
    // 同じタブで同じ版への再読み込みは 1 回だけ（繰り返さない）
    expect(reloadsForBuild(A, B, B)).toBe(false);
    expect(reloadsForBuild(A, A, null)).toBe(false);
    expect(reloadsForBuild(A, undefined, null)).toBe(false);
    for (const unknown of ["unknown", "test", "dev"]) {
      expect(reloadsForBuild(unknown, B, null), unknown).toBe(false);
      expect(reloadsForBuild(A, unknown, null), unknown).toBe(false);
    }
  });

  it("接続の歓迎でブリッジの版を受けたら再読み込みし、つながった状態にしない", () => {
    const asked: string[] = [];
    const c = new BridgeClient("ws://unused", (b) => (asked.push(b), true));
    c.onWelcome({ heartbeatMs: 15_000, deadMs: 45_000, tokenTtlMs: 60_000, build: B });
    expect(asked).toEqual([B]);
    expect(c.connection.kind).toBe("connecting");
  });

  it("再読み込みしないときは、今までどおりつながった状態になる", () => {
    const c = new BridgeClient("ws://unused", () => false);
    c.onWelcome({ heartbeatMs: 15_000, deadMs: 45_000, tokenTtlMs: 60_000, build: B });
    expect(c.connection.kind).toBe("open");
  });
});
