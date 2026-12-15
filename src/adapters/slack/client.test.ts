import { ErrorCode } from "@slack/web-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSlackClient, SlackApiError } from "@/adapters/slack/client";
import type { SlackUploadFileInput } from "@/adapters/slack/types";
import { toSlackChannelId, toSlackTs } from "@/adapters/slack/types";

// DUMMY 値（実 token・実 ID・実本文を含まない / CON-002・CON-005）。
const DUMMY_BOT_TOKEN = "xoxb-dummy-0000-0000-dummytoken";
const DUMMY_CHANNEL_ID = toSlackChannelId("C0DUMMYCHANNEL");
const DUMMY_TS = "1700000000.000100";
const DUMMY_TEXT = "dummy formatted text";

// 1×1px の透過 PNG（ダミーバイナリ / CON-002: 実バイナリは使わない）。
const DUMMY_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

// @slack/web-api をアダプタ境界でモックする（ネットワーク非依存 / coding-rules SHOULD）。
// postMessage / files.uploadV2 の振る舞いは各テストでモックに差し替える。
const postMessageMock = vi.fn();
const updateMock = vi.fn();
const uploadV2Mock = vi.fn();
const webClientConstructorMock = vi.fn();

vi.mock("@slack/web-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@slack/web-api")>()),
  WebClient: class {
    public chat: { postMessage: typeof postMessageMock; update: typeof updateMock };
    public files: { uploadV2: typeof uploadV2Mock };
    constructor(
      public token: string,
      options?: unknown,
    ) {
      webClientConstructorMock(token, options);
      this.chat = { postMessage: postMessageMock, update: updateMock };
      this.files = { uploadV2: uploadV2Mock };
    }
  },
}));

/**
 * uploadFile に渡す入力（DUMMY のみ / CON-002）。テストごとに差分が要れば override する。
 */
function makeUploadInput(override: Partial<SlackUploadFileInput> = {}): SlackUploadFileInput {
  return {
    channelId: DUMMY_CHANNEL_ID,
    threadTs: toSlackTs(DUMMY_TS),
    filename: "dummy.png",
    mimeType: "image/png",
    bytes: DUMMY_PNG_BYTES,
    ...override,
  };
}

beforeEach(() => {
  webClientConstructorMock.mockReset();
  postMessageMock.mockReset();
  updateMock.mockReset();
  uploadV2Mock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createSlackClient.postMessage", () => {
  it("returns { ts } and calls chat.postMessage with the channel and text on success", async () => {
    // Arrange
    postMessageMock.mockResolvedValue({ ok: true, ts: DUMMY_TS });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    const result = await client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT });

    // Assert
    expect(result).toEqual({ ts: DUMMY_TS });
    expect(postMessageMock).toHaveBeenCalledTimes(1);
    expect(postMessageMock).toHaveBeenCalledWith({
      channel: DUMMY_CHANNEL_ID,
      text: DUMMY_TEXT,
    });
  });

  it("throws SlackApiError exposing the Slack error code when the SDK throws an error with data.error", async () => {
    // Arrange: SDK は API エラーで例外を送出し data.error にコードを載せる。
    postMessageMock.mockRejectedValue({
      data: { error: "channel_not_found" },
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })).rejects.toBeInstanceOf(
      SlackApiError,
    );
    await expect(client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })).rejects.toMatchObject({
      op: "slack.postMessage",
      channelId: DUMMY_CHANNEL_ID,
      slackError: "channel_not_found",
    });
  });

  it("throws SlackApiError when the SDK throws an error without a recognizable data.error code", async () => {
    // Arrange: ネットワーク失敗等、コードを抽出できない例外。
    postMessageMock.mockRejectedValue(new Error("network down"));
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })).rejects.toBeInstanceOf(
      SlackApiError,
    );
    await expect(client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })).rejects.toMatchObject({
      op: "slack.postMessage",
      channelId: DUMMY_CHANNEL_ID,
      slackError: undefined,
    });
  });

  it("throws SlackApiError when the response is ok: false", async () => {
    // Arrange: SDK が例外化せず ok:false を返すケース。
    postMessageMock.mockResolvedValue({ ok: false, error: "not_in_channel" });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })).rejects.toBeInstanceOf(
      SlackApiError,
    );
    await expect(client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })).rejects.toMatchObject({
      op: "slack.postMessage",
      slackError: "not_in_channel",
    });
  });

  it("throws SlackApiError when the response is ok but ts is missing", async () => {
    // Arrange: ok:true だが ts が無いケース。
    postMessageMock.mockResolvedValue({ ok: true });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })).rejects.toBeInstanceOf(
      SlackApiError,
    );
  });

  it("never leaks the bot token or message body in the thrown error message or its serialization", async () => {
    // Arrange: token・本文を含む可能性のある経路（例外にダミー秘密を載せる）を組む。
    const leakBaitBody = "leak-bait-message-body";
    postMessageMock.mockRejectedValue({
      data: { error: "rate_limited" },
      // 生エラーに token / 本文が紛れ込むことを模した汚染フィールド。
      token: DUMMY_BOT_TOKEN,
      requestBody: leakBaitBody,
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    let caught: unknown;
    try {
      await client.postMessage(DUMMY_CHANNEL_ID, { text: leakBaitBody });
    } catch (err) {
      caught = err;
    }

    // Assert: メッセージ・JSON シリアライズ・全列挙プロパティのいずれにも token・本文を含まない。
    expect(caught).toBeInstanceOf(SlackApiError);
    const error = caught as SlackApiError;
    const serialized = `${error.message} ${JSON.stringify({ ...error })} ${JSON.stringify({
      name: error.name,
      message: error.message,
      op: error.op,
      channelId: error.channelId,
      slackError: error.slackError,
    })}`;
    expect(serialized).not.toContain(DUMMY_BOT_TOKEN);
    expect(serialized).not.toContain(leakBaitBody);
    // 安全なエラーコード（識別子）は伝わってよい。
    expect(error.slackError).toBe("rate_limited");
  });

  it("passes thread_ts and blocks (plus text fallback) through to chat.postMessage", async () => {
    // Arrange: スレッド返信 + Block Kit 投稿（確認 UI）。
    postMessageMock.mockResolvedValue({ ok: true, ts: DUMMY_TS });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: DUMMY_TEXT } }];

    // Act
    const result = await client.postMessage(
      DUMMY_CHANNEL_ID,
      { text: DUMMY_TEXT, blocks },
      { threadTs: toSlackTs(DUMMY_TS) },
    );

    // Assert
    expect(result).toEqual({ ts: DUMMY_TS });
    expect(postMessageMock).toHaveBeenCalledTimes(1);
    expect(postMessageMock).toHaveBeenCalledWith({
      channel: DUMMY_CHANNEL_ID,
      text: DUMMY_TEXT,
      thread_ts: DUMMY_TS,
      blocks,
    });
  });

  it("passes reply_broadcast: true alongside thread_ts when replyBroadcast is true", async () => {
    // Arrange: スレッド返信をチャンネルにも同時表示する。
    postMessageMock.mockResolvedValue({ ok: true, ts: DUMMY_TS });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    await client.postMessage(
      DUMMY_CHANNEL_ID,
      { text: DUMMY_TEXT },
      { threadTs: toSlackTs(DUMMY_TS), replyBroadcast: true },
    );

    // Assert
    expect(postMessageMock).toHaveBeenCalledWith({
      channel: DUMMY_CHANNEL_ID,
      text: DUMMY_TEXT,
      thread_ts: DUMMY_TS,
      reply_broadcast: true,
    });
  });

  it("omits reply_broadcast when replyBroadcast is false or threadTs is omitted", async () => {
    // Arrange: false 指定時・トップレベル投稿時は reply_broadcast キーを送出しない。
    postMessageMock.mockResolvedValue({ ok: true, ts: DUMMY_TS });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    await client.postMessage(
      DUMMY_CHANNEL_ID,
      { text: DUMMY_TEXT },
      { threadTs: toSlackTs(DUMMY_TS), replyBroadcast: false },
    );
    await client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT }, { replyBroadcast: true });

    // Assert
    const falseArg = postMessageMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(falseArg).toEqual({
      channel: DUMMY_CHANNEL_ID,
      text: DUMMY_TEXT,
      thread_ts: DUMMY_TS,
    });
    expect(falseArg).not.toHaveProperty("reply_broadcast");

    const topLevelArg = postMessageMock.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(topLevelArg).toEqual({
      channel: DUMMY_CHANNEL_ID,
      text: DUMMY_TEXT,
    });
    expect(topLevelArg).not.toHaveProperty("thread_ts");
    expect(topLevelArg).not.toHaveProperty("reply_broadcast");
  });

  it("omits thread_ts and blocks keys entirely for a plain top-level post (backward compat)", async () => {
    // Arrange: 既存の 2 引数呼び出しでは undefined キーを混ぜない（exactOptionalPropertyTypes）。
    postMessageMock.mockResolvedValue({ ok: true, ts: DUMMY_TS });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    await client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT });

    // Assert: 余計なキーが付かない（thread_ts / reply_broadcast / blocks を持たない）。
    const callArg = postMessageMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(callArg).toEqual({ channel: DUMMY_CHANNEL_ID, text: DUMMY_TEXT });
    expect(callArg).not.toHaveProperty("thread_ts");
    expect(callArg).not.toHaveProperty("reply_broadcast");
    expect(callArg).not.toHaveProperty("blocks");
  });
});

describe("createSlackClient.updateMessage", () => {
  it("calls chat.update with channel, ts, text and blocks on success", async () => {
    // Arrange
    updateMock.mockResolvedValue({ ok: true, ts: DUMMY_TS });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "✅ done" } }];

    // Act
    await client.updateMessage(DUMMY_CHANNEL_ID, toSlackTs(DUMMY_TS), { text: DUMMY_TEXT, blocks });

    // Assert
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledWith({
      channel: DUMMY_CHANNEL_ID,
      ts: DUMMY_TS,
      text: DUMMY_TEXT,
      blocks,
    });
  });

  it("omits the blocks key when message has no blocks", async () => {
    // Arrange
    updateMock.mockResolvedValue({ ok: true, ts: DUMMY_TS });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    await client.updateMessage(DUMMY_CHANNEL_ID, toSlackTs(DUMMY_TS), { text: DUMMY_TEXT });

    // Assert
    const callArg = updateMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(callArg).toEqual({ channel: DUMMY_CHANNEL_ID, ts: DUMMY_TS, text: DUMMY_TEXT });
    expect(callArg).not.toHaveProperty("blocks");
  });

  it("throws SlackApiError when the response is ok: false", async () => {
    // Arrange: SDK が例外化せず ok:false を返すケース。
    updateMock.mockResolvedValue({ ok: false, error: "message_not_found" });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(
      client.updateMessage(DUMMY_CHANNEL_ID, toSlackTs(DUMMY_TS), { text: DUMMY_TEXT }),
    ).rejects.toBeInstanceOf(SlackApiError);
    await expect(
      client.updateMessage(DUMMY_CHANNEL_ID, toSlackTs(DUMMY_TS), { text: DUMMY_TEXT }),
    ).rejects.toMatchObject({
      op: "slack.updateMessage",
      channelId: DUMMY_CHANNEL_ID,
      slackError: "message_not_found",
    });
  });

  it("throws SlackApiError exposing the Slack error code when the SDK throws", async () => {
    // Arrange: SDK は API エラーで例外を送出し data.error にコードを載せる。
    updateMock.mockRejectedValue({ data: { error: "rate_limited" } });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(
      client.updateMessage(DUMMY_CHANNEL_ID, toSlackTs(DUMMY_TS), { text: DUMMY_TEXT }),
    ).rejects.toMatchObject({
      op: "slack.updateMessage",
      channelId: DUMMY_CHANNEL_ID,
      slackError: "rate_limited",
    });
  });

  it("throws SlackApiError when the SDK throws without a recognizable data.error code", async () => {
    // Arrange: ネットワーク失敗等、コードを抽出できない例外。
    updateMock.mockRejectedValue(new Error("network down"));
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(
      client.updateMessage(DUMMY_CHANNEL_ID, toSlackTs(DUMMY_TS), { text: DUMMY_TEXT }),
    ).rejects.toMatchObject({
      op: "slack.updateMessage",
      slackError: undefined,
    });
  });

  it("never leaks the bot token or message body in the thrown error or its serialization", async () => {
    // Arrange: token・本文を含む可能性のある経路（汚染フィールド）を組む。
    const leakBaitBody = "leak-bait-update-body";
    updateMock.mockRejectedValue({
      data: { error: "rate_limited" },
      token: DUMMY_BOT_TOKEN,
      requestBody: leakBaitBody,
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    let caught: unknown;
    try {
      await client.updateMessage(DUMMY_CHANNEL_ID, toSlackTs(DUMMY_TS), { text: leakBaitBody });
    } catch (err) {
      caught = err;
    }

    // Assert
    expect(caught).toBeInstanceOf(SlackApiError);
    const error = caught as SlackApiError;
    const serialized = `${error.message} ${JSON.stringify({ ...error })} ${JSON.stringify({
      name: error.name,
      message: error.message,
      op: error.op,
      channelId: error.channelId,
      slackError: error.slackError,
    })}`;
    expect(serialized).not.toContain(DUMMY_BOT_TOKEN);
    expect(serialized).not.toContain(leakBaitBody);
    expect(error.slackError).toBe("rate_limited");
  });
});

describe("createSlackClient.uploadFile", () => {
  const DUMMY_FILE_ID = "F0DUMMYFILEID";

  it("extracts file.id from the current SDK nested shape ({ files: [{ files: [{ id }] }] })", async () => {
    // Arrange: 現行 SDK 主形（入れ子）。
    uploadV2Mock.mockResolvedValue({
      ok: true,
      files: [{ files: [{ id: DUMMY_FILE_ID }] }],
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    const result = await client.uploadFile(makeUploadInput());

    // Assert
    expect(result).toEqual({ slackFileId: DUMMY_FILE_ID });
    expect(uploadV2Mock).toHaveBeenCalledTimes(1);
  });

  it("extracts file.id from legacy flat shape a ({ files: [{ id }] })", async () => {
    // Arrange: 旧形 a（フラット）。
    uploadV2Mock.mockResolvedValue({
      ok: true,
      files: [{ id: DUMMY_FILE_ID }],
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    const result = await client.uploadFile(makeUploadInput());

    // Assert
    expect(result).toEqual({ slackFileId: DUMMY_FILE_ID });
  });

  it("extracts file.id from legacy single-file shape b ({ file: { id } })", async () => {
    // Arrange: 旧形 b（単一 file）。
    uploadV2Mock.mockResolvedValue({
      ok: true,
      file: { id: DUMMY_FILE_ID },
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    const result = await client.uploadFile(makeUploadInput());

    // Assert
    expect(result).toEqual({ slackFileId: DUMMY_FILE_ID });
  });

  it("throws SlackApiError when the response has no recognizable file id", async () => {
    // Arrange: ok:true だがどの形にも id が無い（レスポンス形ブレ・欠落）。
    uploadV2Mock.mockResolvedValue({
      ok: true,
      files: [{ files: [{}] }],
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(client.uploadFile(makeUploadInput())).rejects.toBeInstanceOf(SlackApiError);
    await expect(client.uploadFile(makeUploadInput())).rejects.toMatchObject({
      op: "slack.uploadFile",
      channelId: DUMMY_CHANNEL_ID,
    });
  });

  it("throws SlackApiError when the response is ok: false", async () => {
    // Arrange: SDK が例外化せず ok:false を返すケース。
    uploadV2Mock.mockResolvedValue({ ok: false, error: "not_in_channel" });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(client.uploadFile(makeUploadInput())).rejects.toBeInstanceOf(SlackApiError);
    await expect(client.uploadFile(makeUploadInput())).rejects.toMatchObject({
      op: "slack.uploadFile",
      channelId: DUMMY_CHANNEL_ID,
      slackError: "not_in_channel",
    });
  });

  it("throws SlackApiError exposing the Slack error code when the SDK throws", async () => {
    // Arrange: SDK は API エラーで例外を送出し data.error にコードを載せる。
    uploadV2Mock.mockRejectedValue({ data: { error: "rate_limited" } });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(client.uploadFile(makeUploadInput())).rejects.toBeInstanceOf(SlackApiError);
    await expect(client.uploadFile(makeUploadInput())).rejects.toMatchObject({
      op: "slack.uploadFile",
      channelId: DUMMY_CHANNEL_ID,
      slackError: "rate_limited",
    });
  });

  it("throws SlackApiError when the SDK throws without a recognizable data.error code", async () => {
    // Arrange: ネットワーク失敗等、コードを抽出できない例外。
    uploadV2Mock.mockRejectedValue(new Error("network down"));
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act & Assert
    await expect(client.uploadFile(makeUploadInput())).rejects.toBeInstanceOf(SlackApiError);
    await expect(client.uploadFile(makeUploadInput())).rejects.toMatchObject({
      op: "slack.uploadFile",
      slackError: undefined,
    });
  });

  it("passes thread_ts (and channel_id / filename) through to files.uploadV2", async () => {
    // Arrange
    uploadV2Mock.mockResolvedValue({ ok: true, files: [{ files: [{ id: DUMMY_FILE_ID }] }] });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });
    const input = makeUploadInput();

    // Act
    await client.uploadFile(input);

    // Assert: thread_ts が確実に uploadV2 へ渡る（REQ-005）。
    expect(uploadV2Mock).toHaveBeenCalledTimes(1);
    const callArg = uploadV2Mock.mock.calls[0]?.[0];
    expect(callArg).toMatchObject({
      channel_id: DUMMY_CHANNEL_ID,
      thread_ts: DUMMY_TS,
      filename: "dummy.png",
    });
    // MIME は uploadV2 へ渡さない（uploadV2 に MIME 引数は無く、filetype は MIME でなく非推奨）。
    // この設計判断（input.mimeType を SDK に渡さない）を将来のリグレッションから守るガード。
    expect(callArg).not.toHaveProperty("content_type");
    expect(callArg).not.toHaveProperty("filetype");
  });

  it("converts the Uint8Array bytes to a Buffer before passing to files.uploadV2 (ASM-003)", async () => {
    // Arrange
    uploadV2Mock.mockResolvedValue({ ok: true, files: [{ files: [{ id: DUMMY_FILE_ID }] }] });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    await client.uploadFile(makeUploadInput());

    // Assert: file は Buffer で、中身は元のバイト列と一致する。
    const callArg = uploadV2Mock.mock.calls[0]?.[0] as { file: unknown };
    expect(Buffer.isBuffer(callArg.file)).toBe(true);
    expect(Buffer.from(DUMMY_PNG_BYTES).equals(callArg.file as Buffer)).toBe(true);
  });

  it("never leaks the bot token, filename, or bytes in the thrown error or its serialization", async () => {
    // Arrange: token・ファイル名・バイトを含む可能性のある経路（汚染フィールド）を組む。
    const secretFilename = "leak-bait-filename.png";
    uploadV2Mock.mockRejectedValue({
      data: { error: "rate_limited" },
      // 生エラーに token / filename / bytes が紛れ込むことを模した汚染フィールド。
      token: DUMMY_BOT_TOKEN,
      filename: secretFilename,
      bytes: DUMMY_PNG_BYTES,
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });

    // Act
    let caught: unknown;
    try {
      await client.uploadFile(makeUploadInput({ filename: secretFilename }));
    } catch (err) {
      caught = err;
    }

    // Assert: メッセージ・全列挙プロパティのいずれにも token・filename・bytes を含まない。
    expect(caught).toBeInstanceOf(SlackApiError);
    const error = caught as SlackApiError;
    const serialized = `${error.message} ${JSON.stringify({ ...error })} ${JSON.stringify({
      name: error.name,
      message: error.message,
      op: error.op,
      channelId: error.channelId,
      slackError: error.slackError,
    })}`;
    expect(serialized).not.toContain(DUMMY_BOT_TOKEN);
    expect(serialized).not.toContain(secretFilename);
    expect(serialized).not.toContain(Buffer.from(DUMMY_PNG_BYTES).toString("base64"));
    // 安全なエラーコード（識別子）は伝わってよい。
    expect(error.slackError).toBe("rate_limited");
  });
});

describe("Slack SDK retry configuration", () => {
  it("disables automatic retries and rate-limit waits only for an explicit retryDisabled client", () => {
    createSlackClient({ botToken: DUMMY_BOT_TOKEN, retryDisabled: true });
    expect(webClientConstructorMock).toHaveBeenCalledWith(DUMMY_BOT_TOKEN, {
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      timeout: 15000,
    });
  });
  it.each([
    undefined,
    false,
  ])("keeps legacy Chatwork SDK defaults when retryDisabled=%s", (retryDisabled) => {
    createSlackClient({
      botToken: DUMMY_BOT_TOKEN,
      ...(retryDisabled === undefined ? {} : { retryDisabled }),
    });
    expect(webClientConstructorMock).toHaveBeenCalledWith(DUMMY_BOT_TOKEN, {});
  });
});

describe("Slack posting error classification", () => {
  it("preserves retry-after for a rate-limited call without retaining the SDK error", async () => {
    postMessageMock.mockRejectedValue({
      code: ErrorCode.RateLimitedError,
      retryAfter: 17,
      message: `raw-response-bait ${DUMMY_BOT_TOKEN}`,
      data: { text: DUMMY_TEXT },
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN, retryDisabled: true });
    const error = await client
      .postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(SlackApiError);
    expect(error).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 17 });
    const serialized = JSON.stringify({
      ...(error as object),
      message: (error as Error).message,
      cause: (error as Error).cause,
    });
    expect(serialized).not.toContain("raw-response-bait");
    expect(serialized).not.toContain(DUMMY_BOT_TOKEN);
    expect(serialized).not.toContain(DUMMY_TEXT);
    expect((error as Error).cause).toBeUndefined();
    expect(postMessageMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    "channel_not_found",
    "not_in_channel",
    "invalid_auth",
  ])("classifies explicit platform rejection %s as rejected", async (code) => {
    postMessageMock.mockRejectedValue({
      code: ErrorCode.PlatformError,
      data: { ok: false, error: code },
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN });
    await expect(client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })).rejects.toMatchObject({
      kind: "rejected",
      slackError: code,
    });
  });

  it("classifies transport failure as unknown instead of assuming Slack rejected the message", async () => {
    postMessageMock.mockRejectedValue({
      code: ErrorCode.RequestError,
      original: new Error("network raw-response-bait"),
    });
    const client = createSlackClient({ botToken: DUMMY_BOT_TOKEN, retryDisabled: true });
    await expect(client.postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })).rejects.toMatchObject({
      kind: "unknown",
    });
    expect(postMessageMock).toHaveBeenCalledTimes(1);
  });

  it("keeps missing success ts unknown because the message may have been accepted", async () => {
    postMessageMock.mockResolvedValue({ ok: true });
    await expect(
      createSlackClient({ botToken: DUMMY_BOT_TOKEN }).postMessage(DUMMY_CHANNEL_ID, {
        text: DUMMY_TEXT,
      }),
    ).rejects.toMatchObject({ kind: "unknown" });
  });
});

describe("Slack ambiguous failures remain unknown", () => {
  it.each([
    { code: ErrorCode.HTTPError, statusCode: 503 },
    { code: ErrorCode.PlatformError, data: { error: "unrecognized-private-code" } },
    { data: { error: "channel_not_found" } },
  ])("does not infer a safe retry from incomplete or unknown SDK evidence", async (sdkError) => {
    postMessageMock.mockRejectedValue(sdkError);
    await expect(
      createSlackClient({ botToken: DUMMY_BOT_TOKEN }).postMessage(DUMMY_CHANNEL_ID, {
        text: DUMMY_TEXT,
      }),
    ).rejects.toMatchObject({ kind: "unknown" });
  });

  it("drops an unrecognized external error string", async () => {
    postMessageMock.mockRejectedValue({
      code: ErrorCode.PlatformError,
      data: { error: DUMMY_BOT_TOKEN },
    });
    const error = await createSlackClient({ botToken: DUMMY_BOT_TOKEN })
      .postMessage(DUMMY_CHANNEL_ID, { text: DUMMY_TEXT })
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ kind: "unknown", slackError: undefined });
    expect(JSON.stringify(error)).not.toContain(DUMMY_BOT_TOKEN);
    expect(String(error)).not.toContain(DUMMY_BOT_TOKEN);
  });
});

it.each([
  -1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  "17",
  undefined,
])("keeps a 429 classified as rate-limited while ignoring invalid retry-after %s", async (retryAfter) => {
  postMessageMock.mockRejectedValue({ code: ErrorCode.RateLimitedError, retryAfter });
  await expect(
    createSlackClient({ botToken: DUMMY_BOT_TOKEN }).postMessage(DUMMY_CHANNEL_ID, {
      text: DUMMY_TEXT,
    }),
  ).rejects.toMatchObject({ kind: "rate_limited", retryAfterSeconds: undefined });
});
