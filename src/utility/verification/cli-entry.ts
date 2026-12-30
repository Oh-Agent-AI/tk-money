/**
 * CLI entrypoint for controlled local loopback Project Feature Map verification
 * (invoked via `node scripts/run-feature-verification.mjs`).
 */

import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadProjectFeatureMapsFromDir } from './feature-map'
import { runPlaywrightFeatureVerification } from './playwright-adapter'
import { startSyntheticVerificationSite } from './synthetic-site'

interface CliArgs {
  projectDir: string
  mapId?: string
  checkIds?: string[]
  outputDir: string
  baseUrl?: string
  synthetic: boolean
  executablePath?: string
  candidateRef?: string
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    projectDir: resolve(process.cwd(), 'docs/examples'),
    outputDir: join(tmpdir(), `tk-money-feature-verify-${Date.now()}`),
    synthetic: false
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const next = argv[i + 1]
    if (flag === '--synthetic') {
      args.synthetic = true
    } else if (flag === '--project-dir' && next) {
      args.projectDir = resolve(next)
      i += 1
    } else if (flag === '--map-id' && next) {
      args.mapId = next.trim()
      i += 1
    } else if (flag === '--check-ids' && next) {
      args.checkIds = next.split(',').map((item) => item.trim()).filter(Boolean)
      i += 1
    } else if (flag === '--output-dir' && next) {
      args.outputDir = resolve(next)
      i += 1
    } else if (flag === '--base-url' && next) {
      args.baseUrl = next.trim()
      i += 1
    } else if (flag === '--executable-path' && next) {
      args.executablePath = resolve(next)
      i += 1
    } else if (flag === '--candidate-ref' && next) {
      args.candidateRef = next.trim()
      i += 1
    }
  }
  if (!args.baseUrl && !args.synthetic) {
    args.synthetic = true
  }
  return args
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2))
  const loaded = loadProjectFeatureMapsFromDir(cli.projectDir)
  if (!loaded.available || loaded.maps.length === 0) {
    console.error(JSON.stringify({ ok: false, error: loaded.reason ?? 'No valid feature map found', diagnostics: loaded.diagnostics }, null, 2))
    process.exitCode = 1
    return
  }

  const featureMap = cli.mapId
    ? loaded.maps.find((m) => m.mapId === cli.mapId)
    : loaded.maps[0]
  if (!featureMap) {
    console.error(JSON.stringify({ ok: false, error: `Feature map not found: ${cli.mapId}`, availableMaps: loaded.maps.map((m) => m.mapId) }, null, 2))
    process.exitCode = 1
    return
  }

  const syntheticSite = cli.synthetic ? await startSyntheticVerificationSite() : null
  try {
    const baseUrl = syntheticSite ? syntheticSite.baseUrl : cli.baseUrl!
    const result = await runPlaywrightFeatureVerification({
      featureMap,
      checkIds: cli.checkIds,
      baseUrl,
      outputDir: cli.outputDir,
      candidateRef: cli.candidateRef ?? null,
      targetKind: syntheticSite ? 'synthetic_fixture' : 'app_candidate',
      repoRoot: cli.projectDir,
      executablePath: cli.executablePath,
      beforeEachCheck: syntheticSite ? () => syntheticSite.reset() : undefined
    })

    console.log(JSON.stringify({
      ok: result.verdict === 'pass',
      verdict: result.verdict,
      mapId: featureMap.mapId,
      version: featureMap.version,
      definitionHash: featureMap.definitionHash,
      commitSha: result.manifest.commitSha,
      environment: result.environment,
      manifestPath: result.manifestPath,
      manifestSha256: result.manifestSha256,
      reportPath: result.reportPath,
      reportSha256: result.reportSha256,
      artifactCount: result.manifest.artifacts.length
    }, null, 2))

    if (result.verdict !== 'pass') {
      process.exitCode = 1
    }
  } finally {
    if (syntheticSite) await syntheticSite.close()
  }
}

void main()
