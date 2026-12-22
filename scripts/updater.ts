import yaml from 'yaml'
import { readFileSync, writeFileSync } from 'fs'

const pkg = readFileSync('package.json', 'utf-8')
let changelog = readFileSync('changelog.md', 'utf-8')
const { version } = JSON.parse(pkg)
const tag = process.env.RELEASE_TAG || version
const downloadUrl = `https://github.com/darkbfly/PrismClash/releases/download/${tag}`
const latest = {
  version,
  tag,
  changelog
}

const downloadSectionHeader = '### 下载地址：'
if (process.env.SKIP_CHANGELOG !== '1' && !changelog.includes(downloadSectionHeader)) {
  changelog += `\n${downloadSectionHeader}\n\n#### Windows 10/11：\n\n`
  changelog += `- 安装版：[64 位](${downloadUrl}/prismclash-windows-${version}-x64-setup.exe)\n`
  changelog += `- 便携版：[64 位](${downloadUrl}/prismclash-windows-${version}-x64-portable.7z)\n`
}
writeFileSync('latest.yml', yaml.stringify(latest))
writeFileSync('changelog.md', changelog)
