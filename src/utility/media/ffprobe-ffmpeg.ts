import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { VideoProbeMeta } from '../../shared/contracts'

const execFileAsync = promisify(execFile)

const LOCAL_VIDEO_FORMATS = 'mov,matroska,webm'

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp'])

interface FfprobeStream {
  codec_type?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
}

interface FfprobeJson {
  streams?: FfprobeStream[]
  format?: {
    duration?: string
  }
}

export interface RenderSlotClipOptions {
  sourcePath?: string | null
  durationSec: number
  outPath: string
  label: string
  isImage?: boolean
}

function parseFrameRate(raw?: string): number {
  if (!raw) return 0
  if (raw.includes('/')) {
    const [numStr, denStr] = raw.split('/')
    const num = Number(numStr)
    const den = Number(denStr)
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return num / den
    }
    return 0
  }
  const value = Number(raw)
  return Number.isFinite(value) ? value : 0
}

function isImagePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase())
}

function normalizeDurationSec(durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return 1.0
  }
  return Math.max(0.3, Math.round(durationSec * 10) / 10)
}

function formatSec(sec: number): string {
  return sec.toFixed(3)
}

function toConcatFileLine(filePath: string): string {
  const normalized = resolve(filePath).replace(/\\/g, '/')
  const escaped = normalized.replace(/'/g, "'\\''")
  return `file '${escaped}'`
}

async function runFfmpeg(args: string[], timeoutMs = 120_000, signal?: AbortSignal): Promise<void> {
  try {
    await execFileAsync('ffmpeg', args, {
      timeout: timeoutMs,
      signal,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true
    })
  } catch (err) {
    const detail =
      err && typeof err === 'object' && 'stderr' in err && typeof err.stderr === 'string'
        ? err.stderr.trim().slice(-600)
        : err instanceof Error
          ? err.message
          : String(err)
    throw new Error(`ffmpeg failed: ${detail}`)
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (err) => rejectHash(err))
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

export async function probeVideo(filePath: string, formats?: string, signal?: AbortSignal): Promise<VideoProbeMeta> {
  if (!existsSync(filePath)) {
    throw new Error(`Video file not found: ${filePath}`)
  }

  let stdout: string
  try {
    const res = await execFileAsync(
      'ffprobe',
      ['-v', 'error', ...(formats ? ['-protocol_whitelist', 'file', '-format_whitelist', formats] : []),
        '-print_format', 'json', '-show_format', '-show_streams', filePath],
      {
        timeout: 30_000,
        signal,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      }
    )
    stdout = res.stdout
  } catch (err) {
    const detail =
      err && typeof err === 'object' && 'stderr' in err && typeof err.stderr === 'string'
        ? err.stderr.trim()
        : err instanceof Error
          ? err.message
          : String(err)
    throw new Error(`ffprobe failed for ${filePath}: ${detail}`)
  }

  let parsed: FfprobeJson
  try {
    parsed = JSON.parse(stdout) as FfprobeJson
  } catch {
    throw new Error(`ffprobe returned invalid JSON for ${filePath}`)
  }

  const streams = parsed.streams ?? []
  const videoStream = streams.find((s) => s.codec_type === 'video')
  const audioStream = streams.find((s) => s.codec_type === 'audio')

  // Prefer the video stream duration: container duration is stretched by a
  // longer audio track and must not make a short clip look long enough.
  const streamDuration = Number(videoStream?.duration ?? NaN)
  const rawDuration = Number.isFinite(streamDuration) && streamDuration > 0
    ? streamDuration
    : Number(parsed.format?.duration ?? 0)
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration * 1000) / 1000 : 0

  const rawFps =
    parseFrameRate(videoStream?.avg_frame_rate) || parseFrameRate(videoStream?.r_frame_rate) || 30
  const fps = Math.round(rawFps * 100) / 100

  return {
    durationSec,
    width: Number(videoStream?.width ?? 0),
    height: Number(videoStream?.height ?? 0),
    fps,
    hasAudio: Boolean(audioStream)
  }
}

export async function extractKeyframes1fps(
  videoPath: string,
  outDir: string,
  maxFrames = 12
): Promise<string[]> {
  if (!existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`)
  }

  mkdirSync(outDir, { recursive: true })

  // Remove any stale extracted frames from earlier runs
  for (const name of readdirSync(outDir)) {
    if (/^frame_\d+\.jpg$/i.test(name)) {
      try {
        unlinkSync(join(outDir, name))
      } catch {
        // ignore cleanup failure
      }
    }
  }

  const safeMaxFrames = Math.max(1, Math.min(60, Math.floor(maxFrames)))
  const outPattern = join(outDir, 'frame_%03d.jpg')

  await runFfmpeg([
    '-y',
    '-i',
    videoPath,
    '-vf',
    'fps=1,scale=480:-2',
    '-vframes',
    String(safeMaxFrames),
    outPattern
  ])

  const frames = readdirSync(outDir)
    .filter((name) => /^frame_\d+\.jpg$/i.test(name))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => join(outDir, name))

  // Fallback for very short (<1s) clips where fps=1 might emit 0 frames
  if (frames.length === 0) {
    const firstFrame = join(outDir, 'frame_001.jpg')
    await runFfmpeg([
      '-y',
      '-i',
      videoPath,
      '-vf',
      'scale=480:-2',
      '-vframes',
      '1',
      firstFrame
    ])
    if (existsSync(firstFrame)) {
      frames.push(firstFrame)
    }
  }

  return frames
}

export async function renderSlotClip(options: RenderSlotClipOptions): Promise<void> {
  const dur = normalizeDurationSec(options.durationSec)
  const durStr = formatSec(dur)
  const outPath = options.outPath
  const label = options.label || 'slot'

  mkdirSync(dirname(outPath), { recursive: true })

  const hasValidSource = Boolean(options.sourcePath && existsSync(options.sourcePath))
  if (!hasValidSource) {
    // AI placeholder slate: crisp 1080x1920 30fps dark slate + silent stereo AAC
    await runFfmpeg([
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=#0f172a:s=1080x1920:r=30:d=${durStr}`,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-t',
      durStr,
      '-r',
      '30',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-b:a',
      '128k',
      '-metadata',
      `comment=${label}`,
      '-movflags',
      '+faststart',
      outPath
    ])
    return
  }

  const sourcePath = options.sourcePath!
  const treatAsImage = options.isImage ?? isImagePath(sourcePath)

  if (treatAsImage) {
    const totalFrames = Math.max(9, Math.round(dur * 30))
    const kenBurnsFilter = [
      'scale=1200:2134:force_original_aspect_ratio=increase',
      'crop=1200:2134',
      `zoompan=z='min(zoom+0.0012,1.10)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${totalFrames}:s=1080x1920:fps=30`,
      'setsar=1',
      'format=yuv420p'
    ].join(',')

    try {
      await runFfmpeg([
        '-y',
        '-i',
        sourcePath,
        '-f',
        'lavfi',
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=48000',
        '-vf',
        kenBurnsFilter,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-t',
        durStr,
        '-r',
        '30',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-b:a',
        '128k',
        '-metadata',
        `comment=${label}`,
        '-movflags',
        '+faststart',
        outPath
      ])
    } catch {
      // Fallback to static image loop if zoompan fails on unusual image formats
      await runFfmpeg([
        '-y',
        '-loop',
        '1',
        '-i',
        sourcePath,
        '-f',
        'lavfi',
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=48000',
        '-vf',
        'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,setsar=1,format=yuv420p',
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-t',
        durStr,
        '-r',
        '30',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-b:a',
        '128k',
        '-metadata',
        `comment=${label}`,
        '-movflags',
        '+faststart',
        outPath
      ])
    }
    return
  }

  // Video source (e.g. bound factory_footage_slot): trim or loop to durationSec, normalize to 1080x1920 30fps
  const sourceMeta = await probeVideo(sourcePath)
  const needsLoop = sourceMeta.durationSec > 0 && sourceMeta.durationSec + 0.05 < dur

  const args: string[] = ['-y']
  if (needsLoop) {
    args.push('-stream_loop', '-1')
  }
  args.push('-i', sourcePath)

  const videoFilter =
    'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,setsar=1,format=yuv420p'

  if (sourceMeta.hasAudio) {
    args.push(
      '-vf',
      videoFilter,
      '-af',
      'apad',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0',
      '-t',
      durStr,
      '-r',
      '30',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-b:a',
      '128k',
      '-metadata',
      `comment=${label}`,
      '-movflags',
      '+faststart',
      outPath
    )
  } else {
    args.push(
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-vf',
      videoFilter,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-t',
      durStr,
      '-r',
      '30',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-b:a',
      '128k',
      '-metadata',
      `comment=${label}`,
      '-movflags',
      '+faststart',
      outPath
    )
  }

  await runFfmpeg(args)
}

export async function concatNormalizedClips(clipPaths: string[], outMp4Path: string): Promise<void> {
  if (clipPaths.length === 0) {
    throw new Error('concatNormalizedClips requires at least one clip path')
  }

  const outDir = dirname(outMp4Path)
  mkdirSync(outDir, { recursive: true })

  const listPath = join(outDir, `_concat_${Date.now()}_${process.pid}.txt`)
  writeFileSync(listPath, `${clipPaths.map(toConcatFileLine).join('\n')}\n`, 'utf-8')

  try {
    try {
      await runFfmpeg([
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        outMp4Path
      ])
    } catch {
      // Fallback to re-encoding if stream copy encounters parameter mismatch
      await runFfmpeg([
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-vf',
        'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,setsar=1,format=yuv420p',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        outMp4Path
      ])
    }
  } finally {
    if (existsSync(listPath)) {
      try {
        unlinkSync(listPath)
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export async function assembleLocalVideo(
  sourceFiles: string[],
  outputFile: string,
  signal: AbortSignal
): Promise<VideoProbeMeta> {
  const outDir = dirname(outputFile)
  const clips = []
  let totalDuration = 0
  for (const source of sourceFiles) {
    const meta = await probeVideo(source, LOCAL_VIDEO_FORMATS, signal)
    if (meta.durationSec < 0.3 || meta.width <= 0 || meta.height <= 0 || meta.width * meta.height > 3840 * 2160) {
      throw new Error('视频素材缺少有效画面、短于 0.3 秒或超过本地拼接分辨率上限')
    }
    totalDuration += meta.durationSec
    if (totalDuration > 180) throw new Error('本地视频拼接合计时长不能超过 180 秒')
    clips.push({ source, meta })
  }
  const [width, height] = clips[0].meta.width >= clips[0].meta.height ? [1280, 720] : [720, 1280]
  const normalized: string[] = []
  for (const { source, meta } of clips) {
    // Decode using the local file protocol and allowlisted containers. The canvas
    // follows the first clip; padding keeps the full screen recording visible.
    const clip = `normalized-${normalized.length}.mkv`
    const canvas = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=30,setsar=1`
    await runFfmpeg([
      '-nostdin', '-n', '-v', 'error', '-xerror', '-filter_threads', '1',
      '-protocol_whitelist', 'file', '-format_whitelist', LOCAL_VIDEO_FORMATS, '-threads', '2', '-i', source,
      ...(meta.hasAudio ? [] : ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000']),
      '-map', '0:v:0', '-map', meta.hasAudio ? '0:a:0' : '1:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
      '-vf', canvas, '-af', 'apad', '-t', formatSec(meta.durationSec),
      '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', join(outDir, clip)
    ], 60_000, signal)
    normalized.push(clip)
  }
  const manifest = join(outDir, 'video-segments.txt')
  writeFileSync(manifest, `${normalized.map((name) => `file '${name}'`).join('\n')}\n`, { flag: 'wx' })
  await runFfmpeg([
    '-nostdin', '-n', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
    '-f', 'concat', '-safe', '1', '-i', manifest, '-c:v', 'copy', '-c:a', 'aac',
    '-af', 'aresample=async=1:first_pts=0', '-movflags', '+faststart', outputFile
  ], 30_000, signal)
  const verified = await verifyPackageMedia(outputFile, false, signal)
  if (!verified || verified.width !== width || verified.height !== height ||
      Math.abs(verified.durationSec - totalDuration) > 0.08 * clips.length + 0.1) {
    throw new Error('拼接成片的尺寸或时长与已核验素材不符')
  }
  return verified
}

export async function captureLocalVideoFrame(
  source: string,
  seconds: number,
  outputFile: string,
  signal: AbortSignal
): Promise<void> {
  const video = await probeVideo(source, LOCAL_VIDEO_FORMATS, signal)
  if (seconds < 0 || !Number.isFinite(seconds) || seconds >= video.durationSec ||
      video.width <= 0 || video.height <= 0 || video.width * video.height > 3840 * 2160) {
    throw new Error('取帧时间超出素材范围，或视频尺寸不受支持')
  }
  await runFfmpeg([
    '-nostdin', '-n', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
    '-format_whitelist', LOCAL_VIDEO_FORMATS, '-threads', '2',
    '-ss', formatSec(seconds), '-i', source, '-map', '0:v:0', '-map_metadata', '-1',
    '-frames:v', '1', '-vf', 'scale=1280:1280:force_original_aspect_ratio=decrease:force_divisible_by=2',
    '-c:v', 'png', '-threads', '1', '-f', 'image2', '-update', '1', outputFile
  ], 30_000, signal)
  await verifyPackageMedia(outputFile, true, signal)
}

/** Bounded decode for local content packages. Never open playlists or network sources. */
export async function verifyPackageMedia(filePath: string, image: boolean, signal?: AbortSignal): Promise<VideoProbeMeta | null> {
  const path = resolve(filePath)
  const formats = image ? 'png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,gif' : LOCAL_VIDEO_FORMATS
  const opts = { timeout: 30_000, signal, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
  const input = ['-protocol_whitelist', 'file', '-format_whitelist', formats, '-threads', '1', '-i', path]
  const result = await execFileAsync('ffmpeg', [
    '-nostdin', '-v', image ? 'error' : 'info', '-xerror', ...input, '-map', '0:v:0', '-an',
    ...(image ? ['-frames:v', '1'] : ['-vf', 'blackframe']),
    '-progress', 'pipe:1', '-nostats', '-f', 'null', '-'
  ], opts)
  if (!/^frame=[1-9]\d*\r?$/m.test(result.stdout)) throw new Error('媒体没有可解码画面')
  if (image) return null

  const video = await probeVideo(path, formats, signal)
  const frames = [...result.stdout.matchAll(/^frame=(\d+)\r?$/gm)]
  const totalFrames = Number(frames.at(-1)?.[1] ?? 0)
  const blackFrames = (result.stderr.match(/\[Parsed_blackframe_\d+[^\]]*\] frame:\d+/g) ?? []).length
  const tolerance = Math.min(0.1, video.durationSec / 10)
  if (video.durationSec <= 0 || totalFrames <= 0 ||
      blackFrames / totalFrames >= 1 - tolerance / video.durationSec) {
    throw new Error('成片无有效画面或接近全黑')
  }
  return video
}
