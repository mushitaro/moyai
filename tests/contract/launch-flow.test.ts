// MOYAI の起動の流れは 1 つ（docs/launch.md。2026-12-04）：Claude は intake_survey（show: true）だけで起動・表示し、
// moyai start・スクリプト・フォルダ探し・自分で URL を開くことはしない。Claude に渡す文がこの流れだけを書いているかを確認する。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RELAY_TEXT } from "../../src/cli/relay";
import { ERRORS } from "../../src/shared/errors";
import { MCP_INSTRUCTIONS } from "../../src/shared/instructions";
import { CHAT_INSTALL_SECTION, skillMoyaiMarkdown } from "../../src/shared/skill-moyai";
import { SCREEN_NOT_CONNECTED_NOTE, toolDef } from "../../src/shared/tools";

const AI_TEXTS: Record<string, string> = {
  instructions: MCP_INSTRUCTIONS,
  skill: skillMoyaiMarkdown(),
  skillFile: readFileSync("skills/moyai/SKILL.md", "utf8"),
  intake_survey: toolDef("intake_survey").description,
  relayReplaced: RELAY_TEXT.replaced("http://127.0.0.1:43110/"),
  ...Object.fromEntries(Object.entries(ERRORS).map(([k, e]) => [`error:${k}`, e.text])),
};

// 以前の文にあった、別の起動・表示の方法を勧める言い回し
const OTHER_WAYS = [
  /open it yourself if you have a shell/i,
  /Claude opens it if it has a shell/i,
  /run `moyai start`/i,
  /run `node dist\/cli\.js start`/i,
  /in the background in the repository folder/i,
  /use the client's built-in browser/i,
  /open (that|the work screen) URL again/i,
];

describe("起動の流れは 1 つ", () => {
  it.each(Object.keys(AI_TEXTS))("%s は、別の起動・表示の方法を勧めない", (name) => {
    for (const re of OTHER_WAYS) expect(AI_TEXTS[name], String(re)).not.toMatch(re);
  });

  it("1 段目の Skill は「Start and show MOYAI」の節で、intake_survey（show: true）だけの流れと、しないことを書く", () => {
    expect(CHAT_INSTALL_SECTION).toContain("### Start and show MOYAI");
    expect(CHAT_INSTALL_SECTION).toContain("There is one way to start MOYAI and show the work screen");
    expect(CHAT_INSTALL_SECTION).toContain("1. Call intake_survey with show: true.");
    expect(CHAT_INSTALL_SECTION).toContain("Claude does not start or open MOYAI any other way");
    expect(CHAT_INSTALL_SECTION).toContain("8. Start MOYAI as in \"Start and show MOYAI\" below.");
  });

  it("instructions の 6 番と intake_survey の説明は、show: true だけを起動の方法とする", () => {
    expect(MCP_INSTRUCTIONS).toContain("6. Start MOYAI and show the work screen (127.0.0.1) only with intake_survey show: true");
    expect(toolDef("intake_survey").description).toContain("show: true is the only way to start MOYAI and show the work screen");
  });

  it("作業画面が開かない・接続しないときの文は、もう一度 show: true で呼ぶことと、自分で開かないことを書く", () => {
    expect(ERRORS.work_screen_not_open.text).toContain("Call intake_survey with show: true");
    expect(ERRORS.work_screen_not_open.text).toContain("Do not open it yourself");
    expect(ERRORS.work_screen_not_connected.text).toContain(SCREEN_NOT_CONNECTED_NOTE);
    expect(ERRORS.work_screen_not_connected.text).toContain("Do not open the work screen yourself");
    expect(ERRORS.bridge_not_running.text).toContain("Do not start MOYAI another way");
  });
});
