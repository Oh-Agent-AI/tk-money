const { DatabaseSync } = require('node:sqlite')
const path = require('node:path')
const dbPath = path.join(process.cwd(), '.verify', 'real-machine', 'user-data', 'ade-data', 'ade.sqlite')
const oldBase = path.join(process.env.APPDATA, 'tk-money-ade', 'ade-data')
const newBase = path.join(process.cwd(), '.verify', 'real-machine', 'user-data', 'ade-data')
const db = new DatabaseSync(dbPath)
const tables = db.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%'").all().map((r) => r.name)
let updated = 0
let hits = 0
for (const table of tables) {
  const cols = db.prepare(`pragma table_info("${table}")`).all().map((c) => c.name)
  for (const col of cols) {
    const count = db
      .prepare(`select count(*) c from "${table}" where typeof("${col}")='text' and instr("${col}", ?) > 0`)
      .get(oldBase).c
    if (count === 0) continue
    hits += count
    db.prepare(`update "${table}" set "${col}" = replace("${col}", ?, ?) where typeof("${col}")='text' and instr("${col}", ?) > 0`).run(oldBase, newBase, oldBase)
    updated += count
    console.log('rewrote', table, col, count)
  }
}
console.log(JSON.stringify({ tables: tables.length, hits, updated, oldBase, newBase }))
db.close()
