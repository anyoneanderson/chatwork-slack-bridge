import { ErrorCode, WebClient } from "@slack/web-api";
import { z } from "zod";
import type {
  SlackBlock,
  SlackChannelId,
  SlackFailureKind,
  SlackMessage,
  SlackTs,
  SlackUploadFileInput,
} from "@/adapters/slack/types";
import { toSlackTs } from "@/adapters/slack/types";

// 成否を断定できる Slack の既知コードだけを外へ渡す。未登録コードは成否不明とする。
const REJECTED_SLACK_ERRORS = [
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "missing_scope",
  "no_permission",
  "restricted_action",
  "invalid_arguments",
  "invalid_arg_name",
  "invalid_array_arg",
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_too_long",
  "no_text",
  "too_many_attachments",
  "message_not_found",
  "cant_update_message",
  "edit_window_closed",
] as const;
const RATE_LIMIT_ERRORS = ["rate_limited", "ratelimited"] as const;
const SAFE_SLACK_ERRORS: readonly string[] = [...REJECTED_SLACK_ERRORS, ...RATE_LIMIT_ERRORS];

/**
 * Slack API 呼び出しの失敗を表す（REQ-008）。
 *
 * bot token・メッセージ本文・送信者名は **保持しない**。操作名・対象チャンネル ID・（あれば）
 * Slack のエラーコードのみを持ち、`serializeError` 経由で構造化ログに載せても秘密・本文が漏れない
 * ようにする（NFR-003 / coding-rules ログへの秘密情報出力禁止）。
 */
export class SlackApiError extends Error {
  /** 失敗した操作名（構造化ログの `op` に対応）。 */
  public readonly op: string;
  /** 対象チャンネル ID（識別子。秘密ではない）。 */
  public readonly channelId: SlackChannelId;
  /** Slack が返したエラーコード（`ok: false` の `error` フィールド等）。取得できない場合は undefined。 */
  public readonly slackError: string | undefined;
  /** 確定拒否・レート制限・成否不明の区別。 */
  public readonly kind: SlackFailureKind;
  /** Slack が返した、再試行までの待ち秒数。 */
  public readonly retryAfterSeconds: number | undefined;

  /**
   * 失敗した操作名・チャンネル ID・Slack エラーコードを保持する。
   *
   * @param op 失敗した操作名（例: `slack.postMessage`）
   * @param channelId 対象チャンネル ID
   * @param slackError Slack のエラーコード（取得できない場合は省略）
   * @param options 固定の失敗分類と Retry-After 秒数
   * @returns SlackApiError インスタンス
   */
  constructor(
    op: string,
    channelId: SlackChannelId,
    slackError?: string,
    options: { kind?: SlackFailureKind; retryAfterSeconds?: number } = {},
  ) {
    const safeError = safeSlackError(slackError);
    super(
      safeError === undefined
        ? `Slack API call failed: ${op}`
        : `Slack API call failed: ${op} (${safeError})`,
    );
    this.name = "SlackApiError";
    this.op = op;
    this.channelId = channelId;
    this.slackError = safeError;
    this.kind = options.kind ?? classifyPlatformError(safeError);
    this.retryAfterSeconds =
      typeof options.retryAfterSeconds === "number" &&
      Number.isFinite(options.retryAfterSeconds) &&
      options.retryAfterSeconds >= 0
        ? options.retryAfterSeconds
        : undefined;
  }
}

/** Slack API の薄い client。外部 SDK（`@slack/web-api`）依存は adapter 内に閉じる（NFR-004）。 */
export interface SlackClient {
  /**
   * 指定チャンネルにメッセージを投稿する（`chat.postMessage`）。
   *
   * 既存のトップレベル投稿（forwarding / attachment-mirror）に加え、`options.threadTs` 指定で
   * スレッド返信、`options.replyBroadcast` 指定でスレッド返信のチャンネル同時投稿、`message.blocks`
   * 指定で Block Kit 投稿（送信確認 UI）に対応する。第 3 引数 `options` は**任意**で、既存の
   * 2 引数呼び出しと後方互換（CON-001）。`blocks` 併用時も `text` はフォールバック表示として常に送る。
   *
   * @param channelId 投稿先チャンネル ID
   * @param message 投稿ペイロード（`{ text }` ＋任意 `blocks`）
   * @param options 任意。`threadTs` 指定でそのスレッドに返信投稿し、`replyBroadcast: true` 併用でチャンネルにも同時表示する
   * @returns 投稿された Slack メッセージの `ts`（ブランド型 `SlackTs`。実行時は文字列）
   * @throws SlackApiError API 失敗（`ok: false`）・例外送出・`ts` 欠落時。エラーには
   *   bot token・本文を含めない（操作名／チャンネル ID／Slack エラーコードのみ）
   */
  postMessage(
    channelId: SlackChannelId,
    message: SlackMessage,
    options?: { threadTs?: SlackTs; replyBroadcast?: boolean },
  ): Promise<{ ts: SlackTs }>;

  /**
   * 既存メッセージを更新する（`chat.update` / REQ-008）。送信確認 UI を結果表示（✅/❌/🚫/⛔）へ
   * 差し替えるために使う。`message.blocks` を指定すればボタン除去などブロックの差し替えもできる。
   *
   * @param channelId 対象メッセージのチャンネル ID
   * @param ts 更新対象メッセージの `ts`（確認メッセージの `ts`）
   * @param message 差し替え後のペイロード（`{ text }` ＋任意 `blocks`）
   * @throws SlackApiError API 失敗（`ok: false`）・例外送出時。エラーには bot token・本文を
   *   含めない（操作名／チャンネル ID／Slack エラーコードのみ / NFR-002）
   */
  updateMessage(channelId: SlackChannelId, ts: SlackTs, message: SlackMessage): Promise<void>;

  /**
   * 指定スレッドにファイルをアップロードする（`files.uploadV2` / REQ-003）。
   *
   * `input.bytes`（`Uint8Array`）は adapter 内部で `Buffer.from` に変換してから SDK に渡す
   * （`@slack/web-api` の `file` 引数型は `Buffer | Stream | string` / ASM-003）。本文投稿の
   * `threadTs` を `thread_ts` に渡し、本文と添付の対応をスレッドで明示する（REQ-005）。
   *
   * @param input アップロード入力（チャンネル ID／スレッド `ts`／ファイル名／MIME／バイト列）
   * @returns Slack 側で採番された `file.id`（`{ slackFileId }`）
   * @throws SlackApiError API 失敗（`ok: false`）・例外送出・`file.id` 欠落時。エラーには
   *   bot token・ファイル名・バイトを含めない（操作名／チャンネル ID／Slack エラーコードのみ）
   */
  uploadFile(input: SlackUploadFileInput): Promise<{ slackFileId: string }>;
}

/**
 * `@slack/web-api` の `WebClient` を使った Slack client を生成する（REQ-008）。
 *
 * `botToken`（`SLACK_BOT_TOKEN`。secret adapter 経由）で `WebClient` を初期化する。token は
 * ログ・エラーに出さない。`chat.postMessage` は失敗時に例外を送出する（`WebAPIPlatformError`
 * 等）うえ、成功扱いでも `ok: false` を返しうるため、両方を `SlackApiError` に正規化する。
 *
 * @param deps `botToken`（`SLACK_BOT_TOKEN`。secret adapter 経由）
 * @returns `SlackClient` 実装
 */
export function createSlackClient(deps: {
  botToken: string;
  retryDisabled?: boolean;
}): SlackClient {
  // Google Chat の配送は永続状態で再開するため、SDK 内部で曖昧な投稿を再送しない。
  const web = new WebClient(
    deps.botToken,
    deps.retryDisabled
      ? { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 15000 }
      : {},
  );

  return {
    async postMessage(
      channelId: SlackChannelId,
      message: SlackMessage,
      options?: { threadTs?: SlackTs; replyBroadcast?: boolean },
    ): Promise<{ ts: SlackTs }> {
      const op = "slack.postMessage";

      let response: Awaited<ReturnType<typeof web.chat.postMessage>>;
      try {
        response = await web.chat.postMessage(
          // exactOptionalPropertyTypes 対応: undefined を持つキーを混ぜないよう条件付きで組み立てる。
          // `blocks` の SDK 型（KnownBlock | Block）と内部の構造型 SlackBlock の差は境界でのみ吸収する。
          buildChatArgs(channelId, message, options),
        );
      } catch (error) {
        // SDK は API エラー（platform / rate-limit / network）で例外を送出する。
        // 生エラーには token が載らない設計だが、念のため Slack のエラーコードのみ抽出して伝える。
        throw fromCaughtError(op, channelId, error);
      }

      if (!response.ok || typeof response.ts !== "string") {
        // ok: false（または ts 欠落）は SDK が例外化しないケースもあるため明示的に弾く。
        throw new SlackApiError(op, channelId, response.error, {
          kind: response.ok === false ? classifyPlatformError(response.error) : "unknown",
        });
      }

      return { ts: toSlackTs(response.ts) };
    },

    async updateMessage(
      channelId: SlackChannelId,
      ts: SlackTs,
      message: SlackMessage,
    ): Promise<void> {
      const op = "slack.updateMessage";

      let response: Awaited<ReturnType<typeof web.chat.update>>;
      try {
        response = await web.chat.update(buildChatUpdateArgs(channelId, ts, message));
      } catch (error) {
        // SDK は API エラー（platform / rate-limit / network）で例外を送出する。
        // 生エラーには token が載らない設計だが、念のため Slack のエラーコードのみ抽出して伝える。
        throw fromCaughtError(op, channelId, error);
      }

      if (!response.ok) {
        // ok: false は SDK が例外化しないケースもあるため明示的に弾く。
        throw new SlackApiError(op, channelId, response.error);
      }
    },

    async uploadFile(input: SlackUploadFileInput): Promise<{ slackFileId: string }> {
      const op = "slack.uploadFile";

      let response: Awaited<ReturnType<typeof web.files.uploadV2>>;
      try {
        response = await web.files.uploadV2({
          channel_id: input.channelId,
          thread_ts: input.threadTs,
          filename: input.filename,
          // ASM-003: SDK の `file` 型は `Buffer | Stream | string`。`Uint8Array` は
          // 直接渡せないため必ず Buffer 化する（Codex 重大指摘）。
          file: Buffer.from(input.bytes),
        });
      } catch (error) {
        // SDK は API エラー（platform / rate-limit / network）で例外を送出する。
        // 生エラーには token・ファイル名・バイトを載せず、Slack のエラーコードのみ抽出する。
        throw fromCaughtError(op, input.channelId, error);
      }

      if (response.ok === false) {
        // ok: false は SDK が例外化しないケースもあるため明示的に弾く。
        throw new SlackApiError(op, input.channelId, response.error);
      }

      const slackFileId = extractSlackFileId(response);
      if (slackFileId === undefined) {
        // 成功扱いでも file.id が取れない（レスポンス形ブレ・欠落）場合は失敗とする。
        throw new SlackApiError(op, input.channelId, response.error, { kind: "unknown" });
      }

      return { slackFileId };
    },
  };
}

/** `chat.postMessage` の引数型（SDK と完全に同期させる）。 */
type ChatPostMessageArgs = Parameters<WebClient["chat"]["postMessage"]>[0];
/** `chat.update` の引数型（SDK と完全に同期させる）。 */
type ChatUpdateArgs = Parameters<WebClient["chat"]["update"]>[0];

/**
 * SDK の chat 引数は `ChannelAndText | ChannelAndBlocks | …` のユニオンで、特定バリアントに
 * `blocks` を後付け代入できない。`text` と `blocks` を同時に持つ中間形をいったん構築し、SDK
 * 境界で目的の引数型へキャストする（内部の構造型 `SlackBlock` ↔ SDK の `KnownBlock | Block`
 * もここで吸収する / design §4.3「型安全と SDK 互換のバランス」）。
 */
interface ChatArgsBase {
  channel: string;
  text: string;
  thread_ts?: string;
  reply_broadcast?: boolean;
  blocks?: SlackBlock[];
}

/**
 * `chat.postMessage` の引数を組み立てる（`thread_ts` / `reply_broadcast` / `blocks` を任意で付与）。
 *
 * `exactOptionalPropertyTypes` 下では `undefined` を持つキーを混ぜると不要キー送出になるため、
 * 値があるときだけキーを足す。`reply_broadcast` は `thread_ts` と併用するパラメータのため、
 * `threadTs` が指定されかつ `replyBroadcast` が `true` の場合のみ付与する。`text` はブロック併用時の
 * フォールバック表示として常に渡す（NFR-002 で本文はログには出さないが、Slack 投稿先＝信頼境界内には載る）。
 *
 * @param channelId 投稿先チャンネル ID
 * @param message 投稿ペイロード（`{ text }` ＋任意 `blocks`）
 * @param options 任意のスレッド返信・チャンネル同時投稿オプション
 * @returns SDK にそのまま渡せる `chat.postMessage` 引数
 */
function buildChatArgs(
  channelId: SlackChannelId,
  message: SlackMessage,
  options?: { threadTs?: SlackTs; replyBroadcast?: boolean },
): ChatPostMessageArgs {
  const args: ChatArgsBase = { channel: channelId, text: message.text };
  if (options?.threadTs !== undefined) {
    args.thread_ts = options.threadTs;
    if (options.replyBroadcast) {
      args.reply_broadcast = true;
    }
  }
  if (message.blocks !== undefined) {
    args.blocks = message.blocks;
  }
  return args as unknown as ChatPostMessageArgs;
}

/**
 * `chat.update` の引数を組み立てる（`blocks` を任意で付与）。
 *
 * `buildChatArgs` と同じく `exactOptionalPropertyTypes` 対応で値があるときだけキーを足す。
 *
 * @param channelId 対象チャンネル ID
 * @param ts 更新対象メッセージの `ts`
 * @param message 差し替え後ペイロード（`{ text }` ＋任意 `blocks`）
 * @returns SDK にそのまま渡せる `chat.update` 引数
 */
function buildChatUpdateArgs(
  channelId: SlackChannelId,
  ts: SlackTs,
  message: SlackMessage,
): ChatUpdateArgs {
  const args: ChatArgsBase & { ts: string } = { channel: channelId, ts, text: message.text };
  if (message.blocks !== undefined) {
    args.blocks = message.blocks;
  }
  return args as unknown as ChatUpdateArgs;
}

/**
 * `files.uploadV2` のレスポンスから Slack の `file.id` を取り出す。
 *
 * 現行 SDK（`@slack/web-api ^7.16.0`）は `{ ok, files: FilesCompleteUploadExternalResponse[] }`
 * を返し、各要素が `files?: [{ id }]` を持つ **入れ子**構造になる（ASM-003）。過渡期の旧 SDK 形
 * （`{ files: [{ id }] }` / `{ file: { id } }`）も保険としてフォールバックで吸収する。
 *
 * バイト・ファイル名・token は参照せず、`id`（識別子）のみを抽出する（NFR-002）。
 *
 * @param response `files.uploadV2` の戻り値（型は緩いため `unknown` 扱いで解析）
 * @returns Slack の `file.id`。どの形にもマッチしなければ undefined
 */
function extractSlackFileId(response: unknown): string | undefined {
  if (typeof response !== "object" || response === null) {
    return undefined;
  }

  const files = (response as { files?: unknown }).files;
  if (Array.isArray(files) && files.length > 0) {
    const first = files[0];
    if (typeof first === "object" && first !== null) {
      // 1. 主: 現行 SDK の入れ子形 response.files[0].files[0].id
      const nested = (first as { files?: unknown }).files;
      if (Array.isArray(nested) && nested.length > 0) {
        const nestedId = extractId(nested[0]);
        if (nestedId !== undefined) {
          return nestedId;
        }
      }
      // 2. 旧形 a: response.files[0].id
      const flatId = extractId(first);
      if (flatId !== undefined) {
        return flatId;
      }
    }
  }

  // 3. 旧形 b: response.file.id
  return extractId((response as { file?: unknown }).file);
}

/**
 * 任意の値から `id`（文字列）フィールドを安全に取り出す。
 *
 * @param value 検査対象（オブジェクト以外・id 欠落・非文字列は undefined）
 * @returns `id` の文字列値。取得できなければ undefined
 */
function extractId(value: unknown): string | undefined {
  if (typeof value === "object" && value !== null) {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "string") {
      return id;
    }
  }
  return undefined;
}

/** 値そのものをログへ伝えず、既知の固定コードだけを採用する。 */
function safeSlackError(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_SLACK_ERRORS.includes(value) ? value : undefined;
}

function classifyPlatformError(value: unknown): SlackFailureKind {
  const code = safeSlackError(value);
  if (code && (RATE_LIMIT_ERRORS as readonly string[]).includes(code)) return "rate_limited";
  if (code && (REJECTED_SLACK_ERRORS as readonly string[]).includes(code)) return "rejected";
  return "unknown";
}

/** SDK の code で種類を識別し、本文・headers・生エラーを保持しない。 */
function fromCaughtError(op: string, channelId: SlackChannelId, error: unknown): SlackApiError {
  const parsed = z
    .object({
      code: z.string().optional(),
      retryAfter: z.unknown().optional(),
      data: z.object({ error: z.unknown().optional() }).optional(),
    })
    .safeParse(error);
  if (!parsed.success) return new SlackApiError(op, channelId, undefined, { kind: "unknown" });
  if (parsed.data.code === ErrorCode.RateLimitedError) {
    const delay = z.number().finite().nonnegative().safeParse(parsed.data.retryAfter);
    return new SlackApiError(op, channelId, "rate_limited", {
      kind: "rate_limited",
      ...(delay.success ? { retryAfterSeconds: delay.data } : {}),
    });
  }
  const code = safeSlackError(parsed.data.data?.error);
  return new SlackApiError(op, channelId, code, {
    kind: parsed.data.code === ErrorCode.PlatformError ? classifyPlatformError(code) : "unknown",
  });
}
