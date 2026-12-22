/**
 * 一个假的企微 `WSClient`（`@wecom/aibot-node-sdk` 的那一层）。
 *
 * 为什么只有一份：router 与 platform 两套测试原来各自手写了一个「差不多的」假
 * 客户端，并且已经漂移了（一边记 `frame`、一边记 `downloadFile`）。同一份 SDK
 * 契约被两份假货分别验证，等于改坏一边另一边也绿。这里只假**传输**：记录适配器
 * 真的调了什么（文本回复、上传、媒体消息、主动推送），适配器的逻辑一行都不假。
 */
export function fakeWecomClient() {
  /** @type {Map<string, Function[]>} */
  const handlers = new Map()
  return {
    replies: [],
    /** 每一次 `uploadMedia` 的记录（buffer + 选项）。 */
    uploads: [],
    /** 走**被动回复**发出去的媒体消息（replyMedia）。 */
    mediaReplies: [],
    /** 走**主动推送**发出去的媒体消息（sendMediaMessage）。 */
    pushes: [],
    /** `sendMessage`（n8n 网口）的记录。 */
    sent: [],
    connects: 0,
    disconnects: 0,
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return this
    },
    /** 让测试能像真的 socket 一样推一条帧进来。 */
    emit(event, payload) {
      for (const handler of handlers.get(event) || []) handler(payload)
    },
    connect() {
      this.connects += 1
    },
    disconnect() {
      this.disconnects += 1
      handlers.clear()
    },
    async replyStream(frame, streamId, content, finish) {
      this.replies.push({ frame, streamId, content, finish })
    },
    async uploadMedia(buffer, options) {
      this.uploads.push({ buffer, options })
      // 与 SDK 同形状：`{ type, media_id, created_at }`。
      return { type: options.type, media_id: `media-${this.uploads.length}`, created_at: '0' }
    },
    async replyMedia(frame, mediaType, mediaId) {
      this.mediaReplies.push({ frame, mediaType, mediaId })
    },
    async sendMediaMessage(chatId, mediaType, mediaId) {
      this.pushes.push({ chatId, mediaType, mediaId })
    },
    async sendMessage(chatId, body) {
      this.sent.push({ chatId, body })
      return { body: {} }
    },
    async downloadFile() {
      return { buffer: Buffer.from('file-bytes'), filename: 'a.png' }
    },
  }
}
