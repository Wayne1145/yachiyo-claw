#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_APK_BYTES = 512 * 1024 * 1024
const OWNER = 'Wayne1145'
const REPO = 'yachiyo-claw'
const GITHUB_RELEASES_BASE = `https://github.com/${OWNER}/${REPO}/releases`

function fail(message) {
  throw new Error(message)
}

function parseArgs(argv) {
  const result = { apks: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (!key.startsWith('--')) fail(`Unexpected argument: ${key}`)
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) fail(`Missing value for ${key}`)
    if (key === '--apk') {
      result.apks.push(value)
    } else if (key === '--apks') {
      for (const item of value.split(',')) {
        const trimmed = item.trim()
        if (trimmed) result.apks.push(trimmed)
      }
    } else {
      result[key.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value
    }
    index += 1
  }
  return result
}

function sha256File(file) {
  const digest = createHash('sha256')
  const descriptor = openSync(file, 'r')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let bytesRead
    while ((bytesRead = readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      digest.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    closeSync(descriptor)
  }
  return digest.digest('hex')
}

function parseSidecar(file) {
  const value = readFileSync(file, 'utf8')
  const match = /^\s*([0-9a-f]{64})(?:\s+[*]?.+)?\s*$/i.exec(value)
  if (!match) fail(`Invalid SHA-256 sidecar: ${file}`)
  return match[1].toLowerCase()
}

function detectAbi(apkName) {
  const lower = apkName.toLowerCase()
  if (lower.includes('universal')) return 'universal'
  if (lower.includes('arm64') || lower.includes('aarch64')) return 'arm64-v8a'
  if (lower.includes('x86_64') || lower.includes('amd64')) return 'x86_64'
  if (lower.includes('armeabi') || lower.includes('armv7')) return 'armeabi-v7a'
  return 'universal'
}

function detectVariant(apkName) {
  const lower = apkName.toLowerCase()
  return lower.includes('slim') || lower.includes('lite') ? 'slim' : 'standard'
}

function findAapt(projectRoot) {
  const executable = process.platform === 'win32' ? 'aapt.exe' : 'aapt'
  const roots = [
    join(projectRoot, '.tools', 'android-sdk'),
    join(process.cwd(), '.tools', 'android-sdk'),
    process.env.ANDROID_SDK_ROOT,
    process.env.ANDROID_HOME,
  ].filter((value, index, list) => value && list.indexOf(value) === index)

  for (const sdkRoot of roots) {
    const buildTools = join(sdkRoot, 'build-tools')
    if (!existsSync(buildTools)) continue
    const versions = readdirSync(buildTools).sort((left, right) =>
      right.localeCompare(left, undefined, { numeric: true })
    )
    for (const version of versions) {
      const candidate = join(buildTools, version, executable)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function inspectApkManifest(aapt, apk) {
  const result = spawnSync(aapt, ['dump', 'badging', apk], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.status !== 0) fail(`Could not inspect APK manifest: ${(result.stderr || result.stdout).trim()}`)
  const packageLine = result.stdout.split(/\r?\n/).find((line) => line.startsWith('package:'))
  const applicationId = /\bname='([^']+)'/.exec(packageLine || '')?.[1]
  const versionCode = Number(/\bversionCode='(\d+)'/.exec(packageLine || '')?.[1])
  const versionName = /\bversionName='([^']+)'/.exec(packageLine || '')?.[1]
  if (!applicationId || !versionName || !Number.isInteger(versionCode)) {
    fail(`Could not read APK package metadata: ${apk}`)
  }
  return { applicationId, versionName, versionCode }
}

export function generateAndroidUpdateManifest(options) {
  const projectRoot = resolve(options.projectRoot || process.cwd())
  const apkInputs = Array.isArray(options.apks)
    ? options.apks
    : options.apk
      ? [options.apk]
      : []
  if (apkInputs.length === 0) fail('At least one --apk path is required')

  const packageJson = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'))
  const gradle = readFileSync(join(projectRoot, 'android', 'app', 'build.gradle'), 'utf8')
  const applicationId = /applicationId\s+["']([^"']+)["']/.exec(gradle)?.[1]
  const versionName = /versionName\s+["']([^"']+)["']/.exec(gradle)?.[1]
  const versionCode = Number(/versionCode\s+(\d+)/.exec(gradle)?.[1])
  if (!applicationId || !versionName || !Number.isInteger(versionCode)) {
    fail('Could not read Android applicationId/versionName/versionCode')
  }
  if (packageJson.version !== versionName) {
    fail('package.json version and Android versionName must match')
  }

  const tagName = (options.tag || `v${versionName}`).trim()
  if (!/^[0-9A-Za-z._-]{1,64}$/.test(tagName)) fail(`Invalid release tag: ${tagName}`)
  if (tagName !== versionName && tagName !== `v${versionName}`) {
    fail(`Release tag ${tagName} does not match project version ${versionName}`)
  }

  const publishedAt = (options.publishedAt || new Date().toISOString()).trim()
  if (Number.isNaN(Date.parse(publishedAt))) fail(`Invalid publishedAt timestamp: ${publishedAt}`)

  const notes = options.notesFile
    ? readFileSync(resolve(projectRoot, options.notesFile), 'utf8').trim()
    : String(options.notes || '').trim()

  const aapt = findAapt(projectRoot)
  const seenNames = new Set()
  const assets = []

  for (const rawApk of apkInputs) {
    const apkPath = resolve(projectRoot, rawApk)
    if (!existsSync(apkPath)) fail(`APK not found: ${apkPath}`)
    const name = basename(apkPath)
    if (!/\.apk$/i.test(name) || /debug/i.test(name)) {
      fail(`Release manifest asset must be a non-debug APK: ${name}`)
    }
    if (seenNames.has(name.toLowerCase())) fail(`Duplicate APK asset name in manifest: ${name}`)
    seenNames.add(name.toLowerCase())

    const size = statSync(apkPath).size
    if (size <= 0 || size > MAX_APK_BYTES) fail(`APK size out of bounds for ${name}: ${size}`)

    if (aapt) {
      const inspected = inspectApkManifest(aapt, apkPath)
      if (inspected.applicationId !== applicationId) {
        fail(`APK applicationId ${inspected.applicationId} does not match ${applicationId}`)
      }
      if (inspected.versionName !== versionName) {
        fail(`APK versionName ${inspected.versionName} does not match ${versionName}`)
      }
      if (inspected.versionCode !== versionCode) {
        fail(`APK versionCode ${inspected.versionCode} does not match ${versionCode}`)
      }
    }

    const sha256 = sha256File(apkPath)
    const sidecarPath = `${apkPath}.sha256`
    let sha256SidecarUrl
    if (existsSync(sidecarPath)) {
      if (parseSidecar(sidecarPath) !== sha256) {
        fail(`SHA-256 sidecar does not match ${name}`)
      }
      sha256SidecarUrl = `${GITHUB_RELEASES_BASE}/download/${tagName}/${name}.sha256`
    }

    const entry = {
      name,
      size,
      sha256,
      canonicalUrl: `${GITHUB_RELEASES_BASE}/download/${tagName}/${name}`,
      abi: detectAbi(name),
      variant: detectVariant(name),
    }
    if (sha256SidecarUrl) entry.sha256SidecarUrl = sha256SidecarUrl
    assets.push(entry)
  }

  const manifest = {
    schemaVersion: 1,
    tagName,
    version: versionName,
    versionCode,
    publishedAt,
    releasePageUrl: `${GITHUB_RELEASES_BASE}/tag/${tagName}`,
    notes,
    assets,
  }

  if (options.output) {
    const outPath = resolve(projectRoot, options.output)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  }

  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    const manifest = generateAndroidUpdateManifest(parseArgs(process.argv.slice(2)))
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`)
  } catch (error) {
    process.stderr.write(`Android update manifest generation failed: ${error.message}\n`)
    process.exitCode = 1
  }
}
