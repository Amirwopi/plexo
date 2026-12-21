import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const nativeDir = join(root, 'native')
const outputDir = join(root, 'resources', 'native')
const platform =
  process.platform === 'win32' ? 'win' : process.platform === 'linux' ? 'linux' : null
const targets = {
  win: {
    x64: 'x86_64-pc-windows-msvc',
    library: 'plexo_core_native.dll'
  },
  linux: {
    x64: 'x86_64-unknown-linux-gnu',
    library: 'libplexo_core_native.so'
  }
}[platform]
if (!targets) throw new Error('Plexo native builds support Windows x64 and Linux x64 only')
const architectures = [process.arch]
const installedTargets = new Set(
  execFileSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean)
)

mkdirSync(outputDir, { recursive: true })

for (const arch of architectures) {
  const target = targets[arch]
  if (!target) throw new Error(`Unsupported native target architecture: ${platform}/${arch}`)
  if (!installedTargets.has(target)) {
    execFileSync('rustup', ['target', 'add', target], { stdio: 'inherit' })
  }

  const env = { ...process.env }
  execFileSync('cargo', ['build', '--release', '-p', 'plexo-napi', '--target', target], {
    cwd: nativeDir,
    env,
    stdio: 'inherit'
  })

  const source = join(nativeDir, 'target', target, 'release', targets.library)
  const output = join(outputDir, `plexo_core_native-${platform}-${arch}.node`)
  copyFileSync(source, output)
  process.stdout.write(`Built ${output}\n`)
}
