import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'

export type NativeComponent = 'divert' | 'service' | 'run'

interface BundledNativeManifestEntry {
  version: string
  commit?: string
  commitTime?: string
  buildTime: string
  exeSha256: string
}

interface BundledNativeManifest {
  updatedAt: string
  components: Partial<Record<NativeComponent, BundledNativeManifestEntry>>
}

function readComponentGitMeta(component: NativeComponent): {
  version: string
  commit?: string
  commitTime?: string
} {
  try {
    const targetDir = path.join('native', component)
    const out = execFileSync('git', ['log', '-1', '--format=%h|%cI', '--', targetDir], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (out) {
      const [commit, commitTime] = out.split('|')
      if (commit) {
        const datePart = commitTime ? commitTime.slice(0, 10).replace(/-/g, '.') : ''
        return {
          version: datePart ? `${datePart}-${commit}` : commit,
          commit,
          commitTime
        }
      }
    }
  } catch {
    // ignore git metadata failures in non-git build environments
  }
  return { version: 'bundled' }
}

export function updateBundledNativeManifest(
  outFilesDir: string,
  component: NativeComponent,
  exePath: string
): void {
  const manifestPath = path.join(outFilesDir, 'bundled-native-manifest.json')
  let manifest: BundledNativeManifest = {
    updatedAt: new Date().toISOString(),
    components: {}
  }

  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as BundledNativeManifest
      manifest = {
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        components: parsed.components ?? {}
      }
    } catch {
      // ignore corrupted manifest and recreate
    }
  }

  const exeSha256 = createHash('sha256').update(fs.readFileSync(exePath)).digest('hex').toLowerCase()
  const now = new Date().toISOString()
  const gitMeta = readComponentGitMeta(component)
  manifest.updatedAt = now
  manifest.components[component] = {
    version: gitMeta.version,
    commit: gitMeta.commit,
    commitTime: gitMeta.commitTime,
    buildTime: now,
    exeSha256
  }

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8')
}
