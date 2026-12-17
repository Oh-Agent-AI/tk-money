#!/usr/bin/env node
/**
 * TK-Money ADE 数据库维护脚本（REL-09 / WP-08：升级、备份、恢复、回滚取证）。
 *
 * 只使用 Node 内置 node:sqlite 与 fs；不改写应用代码、不自动升级/迁移。
 *
 * 子命令：
 *   backup  --db <dbPath> --out <backupPath>
 *       使用 SQLite `VACUUM INTO` 生成一致性快照（包含 WAL 中已提交内容）；不覆盖已有文件。
 *   verify  --db <dbPath>
 *       只读检查 integrity_check / foreign_key_check / schema_migrations 最高版本。
 *   restore --db <dbPath> --from <backupPath> --yes
 *       先校验备份；若目标库存在先自动生成 pre-restore 安全备份；
 *       关闭连接后清理 -wal/-shm 边车文件，再用备份原子替换目标库；恢复后再校验一次。
 *       执行前必须关闭 TK-Money ADE（文件锁/并发写入不在本脚本控制范围）。
 */

import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function openForVerify(dbPath) {
  try {
    return new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return new DatabaseSync(dbPath)
  }
}

function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

/** 备份当前数据库到 outPath（不覆盖已有文件）。 */
export function backupDatabase({ dbPath, outPath, now = new Date() }) {
  const source = resolve(dbPath)
  const target = resolve(outPath)
  if (!existsSync(source)) throw new Error(`数据库不存在：${source}`)
  if (existsSync(target)) throw new Error(`备份目标已存在（不覆盖）：${target}`)
  mkdirSync(dirname(target), { recursive: true })
  const db = new DatabaseSync(source)
  try {
    db.exec('PRAGMA busy_timeout = 5000;')
    db.prepare('VACUUM INTO ?').run(target)
  } finally {
    db.close()
  }
  const bytes = statSync(target).size
  const sha256 = sha256File(target)
  return { dbPath: source, outPath: target, bytes, sha256, createdAt: now.toISOString() }
}

/** 校验数据库文件（integrity_check、外键、最高迁移版本）。 */
export function verifyDatabase(dbPath) {
  const file = resolve(dbPath)
  if (!existsSync(file)) {
    return { ok: false, dbPath: file, problems: [`数据库文件不存在：${file}`], schemaVersion: null }
  }
  const problems = []
  let schemaVersion = null
  let integrity = []
  let foreignKeyViolations = []
  let db = null
  try {
    db = openForVerify(file)
    integrity = db.prepare('PRAGMA integrity_check').all().map((row) => String(Object.values(row)[0]))
    if (!(integrity.length === 1 && integrity[0] === 'ok')) {
      problems.push(`integrity_check 未通过：${integrity.slice(0, 3).join('; ')}`)
    }
    try {
      foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all().map((row) => ({ ...row }))
      if (foreignKeyViolations.length > 0) {
        problems.push(`foreign_key_check 发现 ${foreignKeyViolations.length} 条违规`)
      }
    } catch (error) {
      problems.push(`foreign_key_check 失败：${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()
      schemaVersion = row && row.version !== null && row.version !== undefined ? Number(row.version) : null
      if (schemaVersion === null) problems.push('缺少 schema_migrations 记录')
    } catch (error) {
      problems.push(`读取 schema_migrations 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  } catch (error) {
    problems.push(`无法打开数据库：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    try {
      db?.close()
    } catch {
      // 关闭失败不覆盖主错误
    }
  }
  let bytes = 0
  let sha256 = null
  try {
    bytes = statSync(file).size
    sha256 = sha256File(file)
  } catch {
    // ignore
  }
  return {
    ok: problems.length === 0,
    dbPath: file,
    problems,
    schemaVersion,
    integrity,
    foreignKeyViolations,
    bytes,
    sha256
  }
}

/**
 * 从备份恢复数据库。
 * - 先 verify 备份；
 * - 目标库存在则先生成 <db>.before-restore-<timestamp>.sqlite 安全备份并校验；
 * - 清理 -wal/-shm 后用临时文件 + rename 原子替换；
 * - 恢复后再 verify 一次。
 */
export function restoreDatabase({ dbPath, fromPath, now = new Date() }) {
  const target = resolve(dbPath)
  const backup = resolve(fromPath)
  if (!existsSync(backup)) throw new Error(`备份文件不存在：${backup}`)
  if (target === backup) throw new Error('恢复源与目标不能是同一个文件')
  const backupCheck = verifyDatabase(backup)
  if (!backupCheck.ok) {
    throw new Error(`备份校验失败，拒绝恢复：${backupCheck.problems.join('; ')}`)
  }
  let safetyBackupPath = null
  let safetyBackup = null
  if (existsSync(target)) {
    safetyBackupPath = `${target}.before-restore-${timestampForFile(now)}.sqlite`
    safetyBackup = backupDatabase({ dbPath: target, outPath: safetyBackupPath, now })
    const safetyCheck = verifyDatabase(safetyBackupPath)
    if (!safetyCheck.ok) {
      throw new Error(`恢复前安全备份校验失败，中止恢复：${safetyCheck.problems.join('; ')}`)
    }
  } else {
    mkdirSync(dirname(target), { recursive: true })
  }
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = target + suffix
    if (existsSync(sidecar)) {
      try {
        unlinkSync(sidecar)
      } catch (error) {
        throw new Error(
          `无法清理 ${sidecar}（请确认 TK-Money ADE 已关闭）：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }
  const tempTarget = `${target}.restore-tmp-${process.pid}`
  copyFileSync(backup, tempTarget)
  try {
    renameSync(tempTarget, target)
  } catch {
    copyFileSync(tempTarget, target)
    try {
      unlinkSync(tempTarget)
    } catch {
      // ignore
    }
  }
  const restoredCheck = verifyDatabase(target)
  if (!restoredCheck.ok) {
    throw new Error(`恢复后的数据库校验失败：${restoredCheck.problems.join('; ')}`)
  }
  return {
    dbPath: target,
    restoredFrom: backup,
    restoredFromSha256: backupCheck.sha256,
    safetyBackupPath,
    safetyBackup,
    verified: restoredCheck
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = { command, flags: new Set(), values: {} }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      if (key === 'yes' || key === 'help') {
        options.flags.add(key)
        continue
      }
      const value = rest[i + 1]
      if (!value || value.startsWith('--')) throw new Error(`${arg} 需要参数值`)
      options.values[key] = value
      i += 1
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

function usage() {
  return [
    '用法:',
    '  node scripts/ade-db-maintenance.mjs backup --db <dbPath> --out <backupPath>',
    '  node scripts/ade-db-maintenance.mjs verify --db <dbPath>',
    '  node scripts/ade-db-maintenance.mjs restore --db <dbPath> --from <backupPath> --yes'
  ].join('\n')
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[ade-db-maintenance] ${error instanceof Error ? error.message : String(error)}`)
    console.error(usage())
    process.exit(1)
  }
  if (!options.command || options.flags.has('help')) {
    console.log(usage())
    return
  }
  try {
    if (options.command === 'backup') {
      const dbPath = options.values.db
      const outPath = options.values.out
      if (!dbPath || !outPath) throw new Error('backup 需要 --db 与 --out')
      const result = backupDatabase({ dbPath, outPath })
      console.log(
        `[ade-db-maintenance] 备份完成：${result.outPath}（${result.bytes} bytes，SHA256=${result.sha256}）`
      )
      return
    }
    if (options.command === 'verify') {
      const dbPath = options.values.db
      if (!dbPath) throw new Error('verify 需要 --db')
      const result = verifyDatabase(dbPath)
      if (!result.ok) {
        for (const problem of result.problems) console.error(`[ade-db-maintenance] 校验失败：${problem}`)
        process.exit(1)
      }
      console.log(
        `[ade-db-maintenance] 校验通过：${result.dbPath}（schema v${result.schemaVersion ?? '?'}，${result.bytes} bytes，SHA256=${result.sha256}）`
      )
      return
    }
    if (options.command === 'restore') {
      const dbPath = options.values.db
      const fromPath = options.values.from
      if (!dbPath || !fromPath) throw new Error('restore 需要 --db 与 --from')
      if (!options.flags.has('yes')) {
        throw new Error('restore 会覆盖目标数据库，必须显式加 --yes，并确认 TK-Money ADE 已关闭')
      }
      const result = restoreDatabase({ dbPath, fromPath })
      console.log(`[ade-db-maintenance] 恢复完成：${result.dbPath} ← ${result.restoredFrom}`)
      if (result.safetyBackupPath) {
        console.log(
          `[ade-db-maintenance] 恢复前安全备份：${result.safetyBackupPath}（SHA256=${result.safetyBackup?.sha256}）`
        )
      }
      console.log(
        `[ade-db-maintenance] 恢复后校验通过：schema v${result.verified.schemaVersion ?? '?'}，SHA256=${result.verified.sha256}`
      )
      return
    }
    throw new Error(`未知子命令：${options.command}`)
  } catch (error) {
    console.error(`[ade-db-maintenance] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

if (process.argv[1]?.endsWith('ade-db-maintenance.mjs')) {
  main()
}
