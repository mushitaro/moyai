// 中継（moyai mcp）：標準入出力の MCP。つなぐだけで、判断も保存もしない。
// 橋渡しの居場所と鍵は、状態フォルダの鍵ファイルから毎回読む。
// 橋渡しが起きていなければ（鍵ファイルが無いか、接続を拒まれた）、起こす手（launch。moyai mcp は moyai start --no-open を切り離して起こす）で起こし、
// 新しい鍵ファイルができるまで待ってから 1 回だけ送る（拒まれたものは送れていないので、送り直しではない）。同時に 2 つ起こさないよう、
// 鍵ファイルのそばに起動中の印（bridge.starting）を置く。起こせなければ「先に moyai start を」と返す。
// 起こした直後の答えには、作業画面の URL を workScreenUrl として添える（--no-open なので、画面は開いていない）。
// 古い版の橋渡しを替える（運営者 11-07「こういうのを全部自動でやってくれないと」）：鍵ファイルの橋渡しの版（ビルドの commit）が中継の版と違えば、
// 鍵を添えて止める合図（経路 relayStop）を送り、鍵ファイルが消えるのを待って（上限 REPLACE_WAIT_MS）、新しい版の橋渡しを起こす。
// 替えた直後の答えには、workScreenUrl と替えた知らせを添える（開いている作業画面は、橋渡しと版が違えば自分で読み込み直す。src/app/bridge-client.ts）。
// 版が片方でも分からなければ替えない。
// 鍵が合わない・止まらないときは止めずに bridge_port_taken を返す。起こせなかったとき、起こすポートが使われていれば同じく bridge_port_taken。
// 標準出力は MCP だけに使い、記録は標準エラーへ出す（作業データ・キー・行の値は出さない）。
// 結果は JSON の文字と structuredContent。写真の receive だけは、橋渡しが添えた画像を MCP の画像の中身（type: image）で渡す。
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ERRORS, errorBody, errorBodySchema, type ErrorBody } from "../shared/errors";
import { MCP_INSTRUCTIONS } from "../shared/instructions";
import { HEADER_RELAY_KEY, ROUTES } from "../shared/routes";
import { CONNECT_TOOL_NAMES, EXPOSED_TOOL_NAMES, RELAY_MARGIN_MS, TOOL_TIMEOUTS, photoImageSchema, toolDef, type PhotoImage, type ToolKind, type ToolName } from "../shared/tools";
import { readKeyFile, type KeyFile } from "../bridge/state";
import { readSettings } from "../bridge/places";
import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";

/** 設定の「連携」がオンか（状態フォルダの settings.json を読むだけ。読めなければオフ） */
export function connectOn(stateDir: string): boolean {
  try {
    return readSettings(stateDir).connect === true;
  } catch {
    return false;
  }
}

/** 起こした橋渡しの手がかり。exited は子プロセスが終わったら解ける（起きずに終わったら、待つのをやめる） */
export interface LaunchHandle {
  exited?: Promise<unknown>;
}

/** 鍵ファイルができるまで待つ上限 */
export const LAUNCH_WAIT_MS = 20_000;
/** 古い版の橋渡しに止める合図を送ってから、鍵ファイルが消えてポートが空くまで待つ上限 */
export const REPLACE_WAIT_MS = 5_000;
/** 起動中の印のファイル（鍵ファイルのそば） */
export const STARTING_MARK = "bridge.starting";
/** 起動中の印が古いと見なす時間（待つ上限より長く。起こした中継が落ちて印だけが残ったとき） */
export const STARTING_STALE_MS = 30_000;
const POLL_MS = 100;

export interface RelayOptions {
  stateDir: string;
  /** 試験で 1 回の HTTP の待ちの上限と送り直しを変えるときだけ使う（既定は TOOL_TIMEOUTS＋RELAY_MARGIN_MS） */
  timeouts?: Partial<Record<ToolKind, { ms: number; retries: number }>>;
  version?: string;
  /** 会話の印。中継の 1 つの接続を 1 つの会話と数える（行を読む上限はこの単位）。無ければ作る */
  conversation?: string;
  /**
   * 橋渡しを起こす手。moyai mcp は moyai start --no-open を切り離した子プロセスで起こす（src/cli/main.ts）。
   * 無ければ起こさない（試験の既定）。試験は差し替える。
   */
  launch?: () => LaunchHandle | void | Promise<LaunchHandle | void>;
  /** 鍵ファイルができるまで待つ上限（既定 LAUNCH_WAIT_MS） */
  launchWaitMs?: number;
  /**
   * 起こす橋渡しのポート（moyai mcp は既定の 43110）。起こせなかったとき、このポートが使われていれば bridge_port_taken を返す。
   * 無ければ確かめない（試験の既定）。
   */
  launchPort?: number;
  /** 古い版の橋渡しが止まるのを待つ上限（既定 REPLACE_WAIT_MS） */
  replaceWaitMs?: number;
  /** 中継が起きた時刻（ミリ秒）。これより後に起きた橋渡しは替えない（既定は createRelayServer を呼んだ時刻） */
  startedAt?: number;
}

/** 替えた直後の答えに添える字（Claude が読む） */
export const RELAY_TEXT = {
  replaced: (url: string) =>
    `Stopped the MOYAI bridge of another version and started this version's bridge (${url}). An open work screen reloads itself into this version; if none is open, intake_survey with show: true opens it. Do not open it another way.`,
};

/** ビルドの commit として比べられる形か（"unknown" や試験の名前は分からないものとする） */
export function knownBuild(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-f]{7,40}\+?$/.test(v);
}

/**
 * 鍵ファイルの橋渡しを替えるか：両方の版が分かり、違うときに替える。ただし、ほかの中継が中継より後に起こした橋渡しは替えない
 * （Claude Desktop と Claude Code の中継の版が違うとき、互いに替え合わない）。手で起こした橋渡し（moyai start。by が無い）は、
 * いつ起きたものでも替える（中継と違う版の橋渡しに、ツールが届かないまま残らないように。2026-12-04）。
 */
export function bridgeIsOld(key: KeyFile, relayBuild: string | undefined, relayStartedAt: number): boolean {
  if (!knownBuild(key.build) || !knownBuild(relayBuild) || key.build === relayBuild) return false;
  if (key.by !== "relay") return true;
  const at = Date.parse(key.startedAt);
  return Number.isFinite(at) && at <= relayStartedAt;
}

/** 127.0.0.1 のポートで、何かが待ち受けているか（つなげたら true。拒まれた・時間切れは false） */
export function portInUse(port: number, ms = 1_000): Promise<boolean> {
  return new Promise((res) => {
    const s = netConnect({ host: "127.0.0.1", port });
    const done = (v: boolean) => {
      s.destroy();
      res(v);
    };
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

export type StopOutcome = "stopped" | "not_running" | "failed";

/**
 * 鍵ファイルの居場所に止める合図を送り、鍵ファイルが消えるまで待つ（上限 waitMs）。
 * 合図を拒まれた（鍵が違う・ほかの道具）・上限までに消えなければ failed、接続を拒まれたら not_running（起きていない）。
 * moyai uninstall と、古い版の橋渡しを替える中継が使う。
 */
export async function stopBridgeAt(stateDir: string, key: KeyFile, waitMs = 5_000): Promise<StopOutcome> {
  try {
    const res = await fetch(`http://127.0.0.1:${key.port}${ROUTES.relayStop.path}`, {
      method: "POST",
      headers: { "content-type": "application/json", [HEADER_RELAY_KEY]: key.key },
      body: "{}",
      signal: AbortSignal.timeout(5_000),
    });
    await res.arrayBuffer().catch(() => null);
    if (!res.ok) return "failed";
  } catch (e) {
    return refused((e as { cause?: unknown }).cause) ? "not_running" : "failed";
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    const k = readKeyFile(stateDir);
    if (!k || k.key !== key.key) return "stopped";
    if (Date.now() >= deadline) return "failed";
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** ポートが空くまで待つ（上限 ms）。空いたら true */
async function waitPortFree(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!(await portInUse(port, 500))) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** 起動中の印を取る。取れたら印の中身（自分のものと見分ける）、ほかの中継が起こしている最中なら null */
function takeStartingMark(stateDir: string, now = Date.now()): string | null {
  const file = join(stateDir, STARTING_MARK);
  const id = randomUUID();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(file, JSON.stringify({ id, pid: process.pid, at: now }), { flag: "wx", mode: 0o600 });
      return id;
    } catch {
      // あれば、古いものだけを除いてもう 1 度
      let at = 0;
      try {
        at = Number((JSON.parse(readFileSync(file, "utf8")) as { at?: unknown }).at) || 0;
      } catch {
        at = 0;
      }
      if (now - at < STARTING_STALE_MS) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

/** 自分の起動中の印だけを消す */
function dropStartingMark(stateDir: string, id: string): void {
  const file = join(stateDir, STARTING_MARK);
  try {
    if ((JSON.parse(readFileSync(file, "utf8")) as { id?: unknown }).id === id) rmSync(file, { force: true });
  } catch {
    /* 無い・読めない */
  }
}

/** 拒まれた鍵（stale）とは違う、新しい鍵ファイルができるまで待つ。子プロセスが先に終わったら、もう 1 度だけ見てやめる */
async function waitForKey(stateDir: string, stale: string | null, ms: number, exited?: Promise<unknown>): Promise<KeyFile | null> {
  let gone = false;
  void exited?.then(
    () => (gone = true),
    () => (gone = true),
  );
  const deadline = Date.now() + ms;
  for (;;) {
    const k = readKeyFile(stateDir);
    if (k && k.key !== stale) return k;
    if (gone || Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/**
 * 橋渡しを起こして、新しい鍵ファイルを待つ。起動中の印が取れたときだけ起こし、取れなければ（ほかの中継が起こしている）待つだけ。
 * 起きれば鍵ファイル、起こせなければ null。
 */
export async function ensureBridge(opts: RelayOptions, stale: string | null): Promise<KeyFile | null> {
  if (!opts.launch) return null;
  const wait = opts.launchWaitMs ?? LAUNCH_WAIT_MS;
  // ほかの中継が起こし終えていれば（拒まれた鍵と違う鍵ファイルがある）、起こさない
  const now = readKeyFile(opts.stateDir);
  if (now && now.key !== stale) return now;
  let mark: string | null;
  try {
    mark = takeStartingMark(opts.stateDir);
  } catch {
    return null;
  }
  if (!mark) return waitForKey(opts.stateDir, stale, wait);
  try {
    let handle: LaunchHandle | void;
    try {
      handle = await opts.launch();
    } catch {
      return null;
    }
    return await waitForKey(opts.stateDir, stale, wait, handle?.exited);
  } finally {
    dropStartingMark(opts.stateDir, mark);
  }
}

/** 接続を拒まれた誤りか（AggregateError の中に入っている形も見る）。 */
export function refused(cause: unknown): boolean {
  const c = cause as { code?: unknown; errors?: unknown } | undefined;
  if (!c) return false;
  if (c.code === "ECONNREFUSED") return true;
  return Array.isArray(c.errors) && c.errors.some((e) => (e as { code?: unknown })?.code === "ECONNREFUSED");
}

/** image は photo_transcribe の receive だけ（人が許した写真 1 枚。橋渡しが許しと照らしたもの） */
type BridgeAnswer = { ok: true; data: Record<string, unknown>; image?: PhotoImage } | ErrorBody;

/**
 * 橋渡しに 1 回送る。接続を拒まれたら bridge_not_running（送れていない）。
 * 時間切れは "timeout"、送ったあとに切れたなどは "lost"（どちらも、書けたかどうか分からない）。
 */
async function postOnce(stateDir: string, name: ToolName, args: unknown, conversation: string, ms: number): Promise<BridgeAnswer | "timeout" | "lost"> {
  const key = readKeyFile(stateDir);
  if (!key) return errorBody("bridge_not_running");
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${key.port}${ROUTES.relayTool.path}`, {
      method: "POST",
      headers: { "content-type": "application/json", [HEADER_RELAY_KEY]: key.key },
      body: JSON.stringify({ name, args, conversation }),
      signal: AbortSignal.timeout(ms),
    });
  } catch (e) {
    const err = e as { name?: string; cause?: { code?: string } };
    if (err.name === "TimeoutError" || err.name === "AbortError") return "timeout";
    if (refused(err.cause)) return errorBody("bridge_not_running");
    return "lost";
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return errorBody("result_unknown");
  }
  const asError = errorBodySchema.safeParse(body);
  if (asError.success) return asError.data;
  const ok = body as { ok?: unknown; data?: unknown; image?: unknown };
  if (ok.ok === true && ok.data && typeof ok.data === "object") {
    if (ok.image === undefined) return { ok: true, data: ok.data as Record<string, unknown> };
    // 画像は型を確かめてから添える（読めない画像は渡さない）
    const image = photoImageSchema.safeParse(ok.image);
    if (image.success) return { ok: true, data: ok.data as Record<string, unknown>, image: image.data };
  }
  return errorBody("result_unknown");
}

const notRunning = (r: BridgeAnswer | "timeout" | "lost") => typeof r === "object" && "error" in r && r.error.code === "bridge_not_running";

/**
 * 種類ごとの待ちの上限と送り直しで橋渡しを呼ぶ。読むものは 1 回だけ送り直し、書くものは送り直さない。
 * 橋渡しが起きていなければ、ensure で起こしてから 1 回だけ送る（拒まれたものは送れていない）。
 */
export async function callBridge(
  opts: RelayOptions,
  name: ToolName,
  args: unknown,
  conversation = "none",
  ensure?: (stale: string | null) => Promise<boolean>,
): Promise<BridgeAnswer> {
  const kind = toolDef(name).kind;
  // 橋渡しは作業画面を TOOL_TIMEOUTS だけ待ち、来なければ tab_no_answer を返す。中継はその答えを受けられるよう少し長く待つ
  const t = { ms: TOOL_TIMEOUTS[kind].ms + RELAY_MARGIN_MS, retries: TOOL_TIMEOUTS[kind].retries, ...(opts.timeouts?.[kind] ?? {}) };
  let last: "timeout" | "lost" = "timeout";
  for (let attempt = 0; attempt <= t.retries; attempt++) {
    // 送る前の鍵（拒まれたら、これと違う新しい鍵ファイルを待つ）
    const used = readKeyFile(opts.stateDir)?.key ?? null;
    let r = await postOnce(opts.stateDir, name, args, conversation, t.ms);
    if (notRunning(r) && ensure && (await ensure(used))) r = await postOnce(opts.stateDir, name, args, conversation, t.ms);
    // 作業画面から答えが来なかったのは、時間切れと同じに扱う（読むものだけ送り直す）
    if (r !== "timeout" && r !== "lost" && !("error" in r && r.error.code === "tab_no_answer")) return r;
    last = r === "lost" ? "lost" : "timeout";
  }
  // 書くもの・始めるものは、送れたかどうか分からないので「結果不明」。読むものは送り直しても来なかった理由を返す
  if (kind !== "read") return errorBody("result_unknown");
  return errorBody(last === "timeout" ? "bridge_timeout" : "bridge_connection_lost");
}

/** 作業画面の URL（鍵ファイルのポート） */
export function workScreenUrl(key: Pick<KeyFile, "port">): string {
  return `http://127.0.0.1:${key.port}/`;
}

/**
 * workScreenUrl を添えるときは、結果の JSON に、誤りなら文の横に JSON の 1 つの文として添える。
 * notice（古い版の橋渡しを替えた知らせ）は、最後に文として添える（structuredContent には入れない。出力の型に無い欄なので）。
 */
export function toToolResult(answer: BridgeAnswer, url: string | null = null, notice: string | null = null): CallToolResult {
  const tail = notice ? [{ type: "text" as const, text: notice }] : [];
  if ("ok" in answer) {
    const data = url ? { ...answer.data, workScreenUrl: url } : answer.data;
    const text = { type: "text" as const, text: JSON.stringify(data) };
    // 写真は文字にせず、MCP の画像の中身（type: image）として JSON の横に添える。AI クライアントが画像として読む
    if (answer.image) {
      return { content: [text, { type: "image", data: answer.image.data, mimeType: answer.image.mimeType }, ...tail], structuredContent: data };
    }
    return { content: [text, ...tail], structuredContent: data };
  }
  // 誤りのときは structuredContent を付けない（出力の型で検証するクライアントが、誤りの形を型違いとして落とすため）。
  // 文は ERRORS の文だけで、内部の名前（誤りの型の名前）は出さない。
  const extra = url ? [{ type: "text" as const, text: JSON.stringify({ workScreenUrl: url }) }] : [];
  return { isError: true, content: [{ type: "text", text: answer.error.message }, ...extra, ...tail] };
}

/**
 * 古い版の橋渡しを替える。替えなくてよい・替えられない理由がほかの道で分かるときは null（今の道で送る）。
 * - 止める合図が通って鍵ファイルが消えたら、ポートが空くのを待ち、ensure で新しい版を起こす。起きれば鍵ファイル。
 * - 接続を拒まれた（鍵ファイルだけが残っている）ときは null。今の道で起こす。
 * - 鍵が合わない・上限までに止まらない・止めたあと起こせないときは誤り（止めない。端末の操作は頼まない字）。
 */
async function replaceOldBridge(
  opts: RelayOptions,
  key: KeyFile,
  ensure: (stale: string | null) => Promise<KeyFile | null>,
): Promise<KeyFile | ErrorBody | null> {
  const wait = opts.replaceWaitMs ?? REPLACE_WAIT_MS;
  const stop = await stopBridgeAt(opts.stateDir, key, wait);
  if (stop === "not_running") return null;
  if (stop === "failed") return errorBody("bridge_port_taken", { port: key.port });
  await waitPortFree(key.port, wait);
  const k = await ensure(key.key);
  if (k) return k;
  return errorBody(opts.launchPort !== undefined && (await portInUse(opts.launchPort)) ? "bridge_port_taken" : "bridge_not_running", {
    port: opts.launchPort ?? key.port,
  });
}

export function createRelayServer(opts: RelayOptions): McpServer {
  const conversation = opts.conversation ?? randomUUID();
  const relayStartedAt = opts.startedAt ?? Date.now();
  // 同じ中継の中で、同時に起こさない（並んだ呼び出しは同じ起こしを待つ）
  let starting: Promise<KeyFile | null> | null = null;
  // 起こした（か、ほかの中継が起こすのを待った）あと、まだ URL を添えていない
  let announce: KeyFile | null = null;
  // 古い版の橋渡しを替えたあと、まだ「作業画面を読み込み直す」を添えていない
  let reload = false;
  const start = async (stale: string | null): Promise<KeyFile | null> => {
    starting ??= ensureBridge(opts, stale).finally(() => (starting = null));
    const k = await starting;
    if (k) announce = k;
    return k;
  };
  const ensure = async (stale: string | null): Promise<boolean> => (await start(stale)) !== null;
  // 同じ中継の中で、同時に替えない（並んだ呼び出しは同じ替えを待つ）
  let replacing: Promise<KeyFile | ErrorBody | null> | null = null;
  const replaceIfOld = async (): Promise<ErrorBody | null> => {
    const key = readKeyFile(opts.stateDir);
    if (!opts.launch || !key || !bridgeIsOld(key, opts.version, relayStartedAt)) return null;
    replacing ??= replaceOldBridge(opts, key, start).finally(() => (replacing = null));
    const r = await replacing;
    if (r === null) return null;
    if ("error" in r) return r;
    reload = true;
    return null;
  };
  // 起こせなかったとき、起こすポートが使われていれば（鍵ファイルの無い前の橋渡しか、ほかの道具）、そう返す
  const explain = async (answer: BridgeAnswer): Promise<BridgeAnswer> => {
    if (!("error" in answer) || answer.error.code !== "bridge_not_running" || !opts.launch || opts.launchPort === undefined) return answer;
    return (await portInUse(opts.launchPort)) ? errorBody("bridge_port_taken", { port: opts.launchPort }) : answer;
  };
  const server = new McpServer(
    { name: "moyai", version: opts.version ?? "0.0.0" },
    { instructions: MCP_INSTRUCTIONS, capabilities: { tools: {} } },
  );
  // 業務システムとの連携の道具は、設定の「連携」がオンのときだけ一覧に出す（オフなら出さない。呼ぶたびに設定を読み直し、変われば一覧の変わりを知らせる）
  const connectTools: RegisteredTool[] = [];
  const syncConnect = () => {
    const on = connectOn(opts.stateDir);
    for (const t of connectTools) if (t.enabled !== on) (on ? t.enable() : t.disable());
  };
  for (const name of EXPOSED_TOOL_NAMES) {
    const d = toolDef(name);
    const registered = server.registerTool(
      name,
      {
        title: d.title,
        description: d.description,
        inputSchema: d.input,
        outputSchema: d.output,
        annotations: {
          title: d.title,
          readOnlyHint: d.kind === "read",
          destructiveHint: false,
          idempotentHint: d.kind === "read",
          openWorldHint: false,
        },
      },
      async (args: unknown) => {
        // 送る前に、古い版の橋渡しを替える（替えられなければ、送らずに理由を返す）
        const blocked = await replaceIfOld();
        if (blocked) return toToolResult(blocked);
        const answer = await explain(await callBridge(opts, name, args, conversation, ensure));
        // 橋渡しが答えたものには、いつも作業画面の URL を添える（利用者が「画面を出して」と言ったとき、Claude が開けるように。11-07、
        // Claude Desktop のチャットが作業画面の窓を探して見つけられなかった）。替えた直後の最初の答えには、替えた知らせも添える
        const fromBridge = "ok" in answer || ERRORS[answer.error.code].from !== "relay";
        const k = fromBridge ? announce : null;
        if (k) announce = null;
        // 起こした直後でなければ、結果が返ったときと「作業画面が開いていません」「まだつながっていません」のときだけ添える（ほかの誤りには足さない）
        const wants = "ok" in answer || answer.error.code === "work_screen_not_open" || answer.error.code === "work_screen_not_connected";
        const current = fromBridge ? (k ?? (wants ? readKeyFile(opts.stateDir) : null)) : null;
        const url = current ? workScreenUrl(current) : null;
        const notice = k && reload ? RELAY_TEXT.replaced(workScreenUrl(k)) : null;
        if (notice) reload = false;
        syncConnect();
        return toToolResult(answer, url, notice);
      },
    );
    if ((CONNECT_TOOL_NAMES as readonly string[]).includes(name)) connectTools.push(registered);
  }
  syncConnect();
  return server;
}
