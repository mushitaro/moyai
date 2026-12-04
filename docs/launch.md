# MOYAI の起動の流れ

MOYAI を起動して作業画面を表示する方法は 1 つだけです。Claude Desktop、claude.ai、Claude Code のどれから使っても同じ流れになります。

## 流れ

1. Claude が `intake_survey` を `show: true` で呼ぶ。
2. 中継（Claude のクライアントが設定の moyai の行から起動した `moyai mcp`）が、自分と同じ版のブリッジが動いているかを確認する。
   - 動いていなければ、`moyai start --no-open --by-relay` を子プロセスで起動する。
   - 別の版のブリッジが動いていれば、停止の合図を送り、自分の版のブリッジに置き換える（下の「置き換えの規則」）。
3. ブリッジは、作業画面が接続していないときだけ、作業画面を専用のブラウザウィンドウで開く（`src/cli/open-browser.ts`）。
   - Windows：既定のブラウザが Chrome か Edge ならそれを、それ以外なら Edge を `--new-window` で起動する。どちらも無ければ既定のブラウザに渡す。
   - macOS・Linux：既定のブラウザに渡す。
4. 作業画面はブリッジに WebSocket で接続する。作業画面のビルドがブリッジと違えば、作業画面は自分で再読み込みしてブリッジの版になる（`src/app/bridge-client.ts` の `reloadsForBuild`。同じタブで同じ版への再読み込みは 1 回だけ）。
5. Claude は答えの `screen`（`opened`・`connected`）を読み、利用者に 1 行で伝える。`connected` が false なら、`note` の 1 文を伝え、利用者が確認したあとでもう一度 `show: true` で呼ぶ。

## Claude がしないこと

次の操作は MOYAI を 2 つ起動したり、MOYAI のツールが届かないタブを作ったりして、利用者の再起動が必要になります。Claude はしません。利用者にも頼みません。

- `moyai start`、`node dist/cli.js start`、npm のスクリプト、.cmd や .bat を実行する。
- MOYAI のフォルダを探す。
- `workScreenUrl` を、シェル、ブラウザのツール（Claude in Chrome、内蔵ブラウザ）、コンピューター操作で開く。

MOYAI のツールが一覧に無いときは、少し待って一覧を見直し、それでも無ければ Claude の再起動を 1 行で頼みます（中継が起動し直します）。

これらの規則は、1 段目の Skill の「Start and show MOYAI」（`src/shared/skill-moyai.ts`）、MCP の instructions の 6 番、`intake_survey` の説明、エラーの文（`bridge_not_running`・`work_screen_not_open`・`work_screen_not_connected`）にあり、`tests/contract/launch-flow.test.ts` が確認します。

## 置き換えの規則

中継は、鍵ファイル（状態フォルダの `bridge.json`）の `build` と自分のビルドの commit を比べます（`src/cli/relay.ts` の `bridgeIsOld`）。

| 鍵ファイルのブリッジ | 置き換えるか |
|---|---|
| 版が同じ、またはどちらかの版が分からない | 置き換えない |
| 手で起動したもの（`by` が無い）で、版が違う | 置き換える（起動した時刻によらない） |
| 中継が起動したもの（`by: "relay"`）で、版が違い、この中継より前に起動した | 置き換える |
| 中継が起動したもので、版が違い、この中継より後に起動した | 置き換えない（Claude Desktop と Claude Code の中継の版が違うとき、互いに置き換え合わないため） |

停止の合図に応じない、または鍵が合わないときは置き換えず、`bridge_port_taken`（「ポート 43110 を別のツールが使っています」）を返します。

## 以前のばらつきの原因（2026-12-04）

| 起きていたこと | 原因 |
|---|---|
| 今のブラウザのタブで、Claude の操作グループとして開く | 文が「シェルがあれば自分で開く」「デモでは内蔵ブラウザで開く」と書いていたため、Claude in Chrome のある Claude が自分のタブグループで開いていた |
| 別ウィンドウで開く | ブリッジが既定のブラウザ（Chrome・Edge）を `--new-window` で開く、本来の動き |
| フォルダを探し、start-moyai.cmd を実行する | `bridge_not_running` の文と Skill が「`moyai start` をバックグラウンドで実行する」と書いていたため、Claude が古い clone とその中の古い起動用スクリプトを探して実行していた |
| 起動したが Claude が操作できず、再起動が必要 | 上の方法で手で起動した古い版のブリッジは、中継より後に起動したため置き換えの対象外だった。また、置き換えたあとも前の版の作業画面が新しいブリッジに再接続して残っていた |
