/**
 * V1.5 交付落盘统一规则回归（真机 2026-12-26 缺陷）：
 * DSH 作为 agentic CLI 会把答案直接写进 Run 目录（project_intro.txt，内容正确），
 * 旧的一次性车道「见预写即拒绝」把正确交付挡在门外。修复后两条车道共用同一套信任规则：
 * 预写文件只有内容与本轮模型声明完全一致才登记；符号链接/非常规文件/内容不一致一律拒绝；
 * 宿主绝不覆盖已有文件（新文件仍以 wx 独占创建）。
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeOrVerifyDeliveryFile } from '../executor/generic-agent'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function newRunDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-delivery-'))
  dirs.push(dir)
  return dir
}

const textFile = (filePath: string, body: string) => ({
  key: 'project_intro',
  filePath,
  text: `${body}\n`,
  body,
  json: null,
  csv: null
})

describe('交付文件落盘：预写内容一致才登记，宿主绝不覆盖', () => {
  it('全新路径：以 wx 独占创建并写入文本', () => {
    const runDir = newRunDir()
    const filePath = join(runDir, 'project_intro.txt')
    writeOrVerifyDeliveryFile(textFile(filePath, '简介正文'), runDir)
    expect(readFileSync(filePath, 'utf8')).toBe('简介正文\n')
  })

  it('预写文件内容与模型声明一致（真机形态：agentic CLI 自己写出的答案）→ 登记且不覆盖', () => {
    const runDir = newRunDir()
    const filePath = join(runDir, 'project_intro.txt')
    const body = '2026 Q4东南亚解压玩具出海，覆盖S级猫咪捏捏乐等三类SKU。'
    writeFileSync(filePath, `${body}\n`, 'utf8')
    writeOrVerifyDeliveryFile(textFile(filePath, body), runDir)
    expect(readFileSync(filePath, 'utf8')).toBe(`${body}\n`)
  })

  it('预写文件无换行但与 body 逐字一致 → 同样登记', () => {
    const runDir = newRunDir()
    const filePath = join(runDir, 'project_intro.txt')
    const body = '无换行的简介正文'
    writeFileSync(filePath, body, 'utf8')
    writeOrVerifyDeliveryFile(textFile(filePath, body), runDir)
    expect(readFileSync(filePath, 'utf8')).toBe(body)
  })

  it('预写文件内容与本轮声明不一致 → 拒绝，不覆盖', () => {
    const runDir = newRunDir()
    const filePath = join(runDir, 'project_intro.txt')
    writeFileSync(filePath, '陈旧的其它内容', 'utf8')
    expect(() => writeOrVerifyDeliveryFile(textFile(filePath, '本轮正文'), runDir)).toThrowError(/不一致/)
    expect(readFileSync(filePath, 'utf8')).toBe('陈旧的其它内容')
  })

  it('预写路径是非普通文件（目录）→ 拒绝', () => {
    const runDir = newRunDir()
    const filePath = join(runDir, 'project_intro.txt')
    mkdirSync(filePath)
    expect(() => writeOrVerifyDeliveryFile(textFile(filePath, '任意'), runDir)).toThrowError(/不是普通文件/)
    expect(lstatSync(filePath).isDirectory()).toBe(true)
  })

  it('预写路径是符号链接或 Windows junction → 拒绝', ({ skip }) => {
    const runDir = newRunDir()
    const filePath = join(runDir, 'project_intro.txt')
    try {
      symlinkSync(join(runDir, 'elsewhere.txt'), filePath)
    } catch (err) {
      if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err
      // 无文件符号链接权限时用真实 junction；若执行环境连 junction 也禁止，显式标记跳过。
      const junctionTarget = join(runDir, 'elsewhere-dir')
      mkdirSync(junctionTarget)
      try {
        symlinkSync(junctionTarget, filePath, 'junction')
      } catch (junctionErr) {
        if ((junctionErr as NodeJS.ErrnoException).code === 'EPERM') skip('Windows environment forbids symlinks and junctions')
        throw junctionErr
      }
    }
    expect(lstatSync(filePath).isSymbolicLink()).toBe(true)
    expect(() => writeOrVerifyDeliveryFile(textFile(filePath, '任意'), runDir)).toThrowError(/符号链接/)
    expect(lstatSync(filePath).isSymbolicLink()).toBe(true)
  })

  it('text 为 null（如视频取帧）→ 助手不落盘', () => {
    const runDir = newRunDir()
    writeOrVerifyDeliveryFile(
      { key: 'frame', filePath: join(runDir, 'f.jpg'), text: null, body: null, json: null, csv: null },
      runDir
    )
    expect(existsSync(join(runDir, 'f.jpg'))).toBe(false)
  })
})
