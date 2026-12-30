import type { ArticleCandidateManifest, ContentPackageManifest } from '@shared/contracts'

export function isArticleManifest(manifest: ContentPackageManifest): manifest is ArticleCandidateManifest {
  return manifest.schemaVersion === 2 && manifest.type === 'article'
}
