import { constants, createWriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const MAX_SOURCE_BYTES = 128 * 1024 * 1024

export async function stageVideo(source: string, destination: string, bytesLeft: number, signal: AbortSignal): Promise<number> {
  const handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 1 || stat.size > bytesLeft) {
      throw new Error('视频素材必须是普通文件，且单次拼接的素材总大小不得超过 128 MiB')
    }
    let copied = 0
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          copied += chunk.length
          if (copied > stat.size) callback(new Error('视频素材大小在复制期间发生变化'))
          else callback(null, chunk)
        }
      }),
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
      { signal }
    )
    if (copied !== stat.size) throw new Error('视频素材大小在复制期间发生变化')
    return copied
  } finally {
    await handle.close()
  }
}
