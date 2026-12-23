import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'

export type NativeComponent = 'divert' | 'service' | 'run'

interface BundledNativeManifestEntry {
  buildTime: string
  exeSha256: string
}

interface BundledNativeManifest {
  updatedAt: string
  components: Partial<Record<NativeComponent, BundledNativeManifestEntry>>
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
  manifest.updatedAt = now
  manifest.components[component] = {
    buildTime: now,
    exeSha256
  }

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8')
}
