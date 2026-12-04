# 2026-12-04 MOYAI の起動の流れを 1 つにする

運営者の指摘：Claude.ai から MOYAI を起動すると、振る舞いが次の 4 通りにばらつく。

1. 今のブラウザのタブで、Claude の操作グループとして開く
2. 別ウィンドウで開く
3. フォルダを探し、start-moyai.cmd を実行して起動する
4. 起動したが Claude が操作できず、利用者が再起動しなければならない

## 原因

- 1：1 段目の Skill とエラーの文が「シェルがあれば自分で workScreenUrl を開く」「デモではクライアントの内蔵ブラウザで開く」と書いていた。Claude in Chrome のある Claude は、自分のタブグループで開いていた。
- 2：ブリッジが既定のブラウザ（Chrome・Edge）を `--new-window` で開く、本来の動き。
- 3：`bridge_not_running` の文と Skill の Install 8 が「`moyai start` をバックグラウンドで実行する」と書いていた。運営者の PC では、`~/Moyai`（main より 223 コミット古い開発用の clone）の `.cache/start-moyai.cmd`（11-06 に作られた起動用スクリプト。古い clone をビルドして `moyai start` を実行する）を Claude が見つけて実行していた。
- 4：3 で手で起動した古い版のブリッジは、中継より後に起動したので、中継の置き換えの対象外だった（`bridgeIsOld` は中継より前に起動したブリッジだけを置き換えていた）。中継と別の版のブリッジにツールが届き、操作できなかった。また、置き換えたあとも前の版の作業画面が新しいブリッジに再接続して残っていた。

## したこと

起動の流れを 1 つに決め、`docs/launch.md` に書いた：Claude は `intake_survey`（`show: true`）だけで起動・表示する → 中継が自分の版のブリッジを起動するか置き換える → ブリッジが作業画面を専用のウィンドウで開く → 版の違う作業画面は自分で再読み込みする。

- 中継：手で起動したブリッジ（鍵ファイルに `by: "relay"` が無いもの）は、版が違えば起動した時刻によらず置き換える。中継が起動するブリッジは `moyai start --no-open --by-relay` で起動し、鍵ファイルに `by: "relay"` を書く。中継どうしが互いに置き換え合わない規則はそのまま。
- 作業画面：ブリッジの歓迎で受けた版が自分と違えば再読み込みする（`reloadsForBuild`。同じタブで同じ版へは 1 回だけ）。
- ブラウザの開き方：Windows では、既定のブラウザが Chrome か Edge ならそれ、それ以外なら Edge を `--new-window` で開く。
- Claude に渡す文：1 段目の Skill に「Start and show MOYAI」の節を新設し、Install 8・Update 5・前の版の段落・作業画面とブラウザの節からは起動の手順を外して、この節を指すようにした。MCP の instructions の 6 番、`intake_survey` の説明、`bridge_not_running`・`work_screen_not_open`・`work_screen_not_connected` の文、中継の置き換えの知らせ、`moyai update` の再読み込みの文を、この流れだけを書く形にした。自分で URL を開く・`moyai start` を実行する・フォルダを探す、という言い回しは削除した。

## 5 つの分け方の報告

- 試験とビルドが通った：型検査と check-publish は通った。試験の全体とビルドの結果は PR に書く。新しい試験は `tests/contract/launch-flow.test.ts`（文が 1 つの流れだけを書いているか）、`tests/unit/tab-build-reload.test.ts`（版の違う作業画面の再読み込み）、`tests/unit/relay-replace.test.ts` の「中継より後に手で起動した別の版のブリッジも置き換える」、`tests/unit/open-browser.test.ts` の Edge への切り替え。
- 画面で動いた：未確認。
- Claude Code で端から端まで通った：未確認。
- Windows の実機で動いた：未確認（Edge への切り替え、手で起動した古いブリッジの置き換え、作業画面の再読み込み）。
- Excel で開いて見やすかった：対象外。

## 使用量の残り

未確認（このセッションからは見えない）。

## 次の一手

- マージしたあと、運営者の PC で `moyai_update` を実行し、Claude Desktop を 1 回再起動して、「MOYAI を起動して」で専用のウィンドウが 1 つだけ開くことを確認する。
- `~/Moyai/.cache/start-moyai.cmd` は古い clone を起動するので、削除するか、`~/Moyai` を main に合わせる（運営者の判断）。
