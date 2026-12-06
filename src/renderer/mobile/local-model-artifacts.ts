import {
  type DeviceCompatibilityProfile,
  type ModelArtifact,
  type RemoteModel,
  socTokenMatches,
} from '@shared/models/model-catalog'

const GGUF_SHARD_RE = /^(.*?)-(\d{5})-of-(\d{5})\.gguf$/i
const NON_PRIMARY_GGUF_RE = /(?:^|[._-])(mmproj|projector|vision|draft|speculative)(?:[._-]|$)/i
const WEB_ONLY_LITERTLM_RE = /(?:^|[._-])web(?:[._-]|$)/i
const MOBILE_QUANT_RE = /(?:^|[._-])(q4[_-]?k[_-]?m|int4|q4)(?:[._-]|$)/i

export function isNpuOnlyLocalModelArtifact(artifact: ModelArtifact): boolean {
  return Boolean(
    artifact.backendTargets?.includes('npu') && !artifact.backendTargets.some((backend) => backend !== 'npu'),
  )
}

export function matchesDeviceNpuArtifact(artifact: ModelArtifact, device?: DeviceCompatibilityProfile): boolean {
  if (!device?.npu || !artifact.backendTargets?.includes('npu') || !artifact.socModels?.length) return false
  return artifact.socModels.some((soc) => socTokenMatches(device.soc, soc))
}

export function isRunnableLocalModelArtifact(artifact: ModelArtifact, maxBytes: number): boolean {
  if (!artifact.sha256 || !artifact.sizeBytes || artifact.sizeBytes <= 0 || artifact.sizeBytes > maxBytes) return false
  if (artifact.format === 'litertlm') return !WEB_ONLY_LITERTLM_RE.test(artifact.filename || artifact.path)
  if (artifact.format === 'tflite') return true
  if (artifact.format !== 'gguf') return false
  return !NON_PRIMARY_GGUF_RE.test(artifact.filename || artifact.path)
}

function artifactPreferenceRank(artifact: ModelArtifact, device?: DeviceCompatibilityProfile): number {
  const name = artifact.filename || artifact.path
  if (artifact.format === 'litertlm') {
    if (matchesDeviceNpuArtifact(artifact, device)) return 0
    if (isNpuOnlyLocalModelArtifact(artifact)) return 5
    return MOBILE_QUANT_RE.test(name) ? 1 : 2
  }
  if (artifact.format === 'gguf') {
    return /q4[_-]?k[_-]?m/i.test(name) ? 3 : 4
  }
  return 6
}

export function listRunnableLocalModelArtifacts(
  artifacts: ModelArtifact[],
  maxBytes: number,
  device?: DeviceCompatibilityProfile,
): ModelArtifact[] {
  return artifacts
    .filter((artifact) => isRunnableLocalModelArtifact(artifact, maxBytes))
    .filter((artifact) => {
      // Never offer an NPU artifact compiled for a different SoC when the device profile is known.
      if (!device || !isNpuOnlyLocalModelArtifact(artifact)) return true
      return matchesDeviceNpuArtifact(artifact, device)
    })
    .filter((artifact) => {
      const match = (artifact.filename || artifact.path).match(GGUF_SHARD_RE)
      return !match || match[2] === '00001'
    })
    .filter((artifact) => resolveLocalModelArtifactGroup(artifact, artifacts, maxBytes, device).length > 0)
    .sort((left, right) => {
      const leftRank = artifactPreferenceRank(left, device)
      const rightRank = artifactPreferenceRank(right, device)
      return leftRank - rightRank || (left.sizeBytes || Infinity) - (right.sizeBytes || Infinity)
    })
}

export function resolveLocalModelArtifactGroup(
  selected: ModelArtifact,
  allArtifacts: ModelArtifact[],
  maxTotalBytes: number,
  device?: DeviceCompatibilityProfile,
): ModelArtifact[] {
  if (selected.format === 'litertlm' && isNpuOnlyLocalModelArtifact(selected)) {
    const genericFallback = allArtifacts
      .filter(
        (artifact) =>
          artifact.id !== selected.id &&
          artifact.format === 'litertlm' &&
          isRunnableLocalModelArtifact(artifact, maxTotalBytes) &&
          !isNpuOnlyLocalModelArtifact(artifact),
      )
      .sort(
        (left, right) =>
          artifactPreferenceRank(left, device) - artifactPreferenceRank(right, device) ||
          (left.sizeBytes || Infinity) - (right.sizeBytes || Infinity),
      )[0]
    if (genericFallback && (selected.sizeBytes || 0) + (genericFallback.sizeBytes || 0) <= maxTotalBytes) {
      return [{ ...selected, fallbackArtifactId: genericFallback.id }, genericFallback]
    }
    return [selected]
  }
  if (selected.format !== 'gguf') return [selected]
  const selectedName = selected.filename || selected.path
  const match = selectedName.match(GGUF_SHARD_RE)
  if (!match) return [selected]

  const expectedCount = Number(match[3])
  const group = allArtifacts
    .filter((artifact) => {
      if (artifact.format !== 'gguf' || !artifact.sha256 || !artifact.sizeBytes) return false
      const candidate = (artifact.filename || artifact.path).match(GGUF_SHARD_RE)
      return Boolean(candidate && candidate[1] === match[1] && candidate[3] === match[3])
    })
    .sort((left, right) => (left.filename || left.path).localeCompare(right.filename || right.path))

  const total = group.reduce((sum, artifact) => sum + (artifact.sizeBytes || 0), 0)
  if (group.length !== expectedCount || total > maxTotalBytes) return []
  return group
}

export function preferredRunnableLocalModelArtifactGroup(
  artifacts: ModelArtifact[],
  maxTotalBytes: number,
  device?: DeviceCompatibilityProfile,
): ModelArtifact[] {
  const preferred = listRunnableLocalModelArtifacts(artifacts, maxTotalBytes, device)[0]
  return preferred ? resolveLocalModelArtifactGroup(preferred, artifacts, maxTotalBytes, device) : []
}

/** Exact bytes for the artifact choice shown first in the model detail screen. */
export function preferredRunnableLocalModelDownloadBytes(
  artifacts: ModelArtifact[],
  maxTotalBytes: number,
  device?: DeviceCompatibilityProfile,
): number | undefined {
  const group = preferredRunnableLocalModelArtifactGroup(artifacts, maxTotalBytes, device)
  if (group.length === 0) return undefined
  const bytes = group.reduce((total, artifact) => total + (artifact.sizeBytes || 0), 0)
  return bytes > 0 ? bytes : undefined
}

export function localModelRuntimeForArtifact(artifact: ModelArtifact) {
  if (artifact.format === 'gguf') return 'llama.cpp' as const
  if (artifact.format === 'tflite') return 'mediapipe-text' as const
  return 'litert-lm' as const
}

export function buildSelectedLocalModel(model: RemoteModel, artifacts: ModelArtifact[]): RemoteModel {
  if (artifacts.length === 0) return model
  const storageSizeBytes = artifacts.reduce((total, artifact) => total + (artifact.sizeBytes || 0), 0)
  const formats = [...new Set(artifacts.map((artifact) => artifact.format))]
  const runtimeCandidates = [
    ...new Set(artifacts.map((artifact) => artifact.runtime || localModelRuntimeForArtifact(artifact)).filter(Boolean)),
  ]
  const ramMultiplier = artifacts.some((artifact) => artifact.format === 'gguf') ? 1.35 : 1.25
  return {
    ...model,
    artifacts: artifacts.map((artifact) => ({ ...artifact, required: true })),
    formats,
    runtimeCandidates,
    storageSizeBytes,
    estimatedRamBytes: storageSizeBytes > 0 ? Math.ceil(storageSizeBytes * ramMultiplier) : undefined,
    requiredStorageBytes: storageSizeBytes > 0 ? Math.ceil(storageSizeBytes * 1.1) : undefined,
  }
}
