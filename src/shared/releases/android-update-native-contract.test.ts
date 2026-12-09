import { readFileSync } from 'node:fs'
import { XMLParser } from 'fast-xml-parser'
import { describe, expect, it } from 'vitest'

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' })

describe('Android in-app update native contract', () => {
  it('declares package installation permission and a private FileProvider', () => {
    const manifest = parser.parse(readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8')).manifest
    const permissions = Array.isArray(manifest['uses-permission'])
      ? manifest['uses-permission']
      : [manifest['uses-permission']]
    expect(permissions.map((permission: { 'android:name': string }) => permission['android:name'])).toContain(
      'android.permission.REQUEST_INSTALL_PACKAGES'
    )
    expect(permissions.map((permission: { 'android:name': string }) => permission['android:name'])).not.toContain(
      'android.permission.FOREGROUND_SERVICE_MICROPHONE'
    )

    const providers = Array.isArray(manifest.application.provider)
      ? manifest.application.provider
      : [manifest.application.provider]
    const fileProvider = providers.find(
      (provider: { 'android:name': string }) => provider['android:name'] === 'androidx.core.content.FileProvider'
    )
    expect(fileProvider).toMatchObject({
      'android:authorities': '$' + '{applicationId}.fileprovider',
      'android:exported': 'false',
      'android:grantUriPermissions': 'true',
    })
    expect(fileProvider['meta-data']).toMatchObject({
      'android:name': 'android.support.FILE_PROVIDER_PATHS',
      'android:resource': '@xml/file_paths',
    })
  })

  it('exposes verified updates from filesDir and exports from cacheDir', () => {
    const paths = parser.parse(readFileSync('android/app/src/main/res/xml/file_paths.xml', 'utf8')).paths
    const cachePaths = Array.isArray(paths['cache-path']) ? paths['cache-path'] : [paths['cache-path']]
    expect(cachePaths).toEqual([
      { name: 'workspace_exports', path: 'workspace-exports/' },
      { name: 'workspace_artifacts', path: 'workspace-artifacts/' },
      { name: 'diagnostic_exports', path: 'diagnostic-exports/' },
    ])
    expect(paths['files-path']).toEqual({ name: 'verified_updates', path: 'verified-updates/' })
    const updater = readFileSync(
      'android/app/src/main/java/io/github/yachiyoclaw/update/YachiyoUpdatePlugin.java',
      'utf8'
    )
    expect(updater).toContain('new File(getContext().getFilesDir(), UPDATE_DIR)')
    expect(JSON.stringify(paths)).not.toContain('path":"."')
  })

  it('registers the updater and delegates installation to Android PackageManager', () => {
    const activity = readFileSync('android/app/src/main/java/io/github/yachiyoclaw/MainActivity.java', 'utf8')
    const plugin = readFileSync(
      'android/app/src/main/java/io/github/yachiyoclaw/update/YachiyoUpdatePlugin.java',
      'utf8'
    )
    const verifier = readFileSync(
      'android/app/src/main/java/io/github/yachiyoclaw/update/UpdatePackageVerifier.java',
      'utf8'
    )
    expect(activity).toContain('registerPlugin(YachiyoUpdatePlugin.class)')
    expect(plugin).toContain('Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES')
    expect(plugin).toContain('new Intent(Intent.ACTION_VIEW)')
    expect(plugin).toContain('ActivityNotFoundException')
    expect(plugin).toContain('FileProvider.getUriForFile')
    expect(plugin).toContain('ClipData.newRawUri')
    expect(plugin).toContain('grantUriPermission')
    expect(plugin).toContain('UpdatePackageVerifier.requireTrusted')
    expect(verifier).toContain('PackageManager.GET_SIGNING_CERTIFICATES')

    const manifest = parser.parse(readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8')).manifest
    const intents = Array.isArray(manifest.queries?.intent) ? manifest.queries.intent : [manifest.queries?.intent]
    expect(
      intents.some(
        (intent: { action?: { 'android:name': string }; data?: { 'android:mimeType': string } }) =>
          intent?.action?.['android:name'] === 'android.intent.action.VIEW' &&
          intent?.data?.['android:mimeType'] === 'application/vnd.android.package-archive'
      )
    ).toBe(true)
  })

  it('allows WorkManager to run model downloads as data-sync foreground work', () => {
    const manifest = parser.parse(readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8')).manifest
    const services = Array.isArray(manifest.application.service)
      ? manifest.application.service
      : [manifest.application.service]
    const workManagerService = services.find(
      (service: { 'android:name': string }) =>
        service['android:name'] === 'androidx.work.impl.foreground.SystemForegroundService'
    )
    const notification = readFileSync(
      'android/app/src/main/java/io/github/yachiyoclaw/download/DownloadNotifications.java',
      'utf8'
    )
    const worker = readFileSync(
      'android/app/src/main/java/io/github/yachiyoclaw/model/YachiyoModelDownloadWorker.java',
      'utf8'
    )

    expect(workManagerService['android:foregroundServiceType'].split('|')).toContain('dataSync')
    expect(notification).toContain('ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC')
    expect(worker).toContain('DownloadNotifications.promoteForeground(')
  })

  it('accelerates CN update downloads with multi-mirror failover while keeping strict verification', () => {
    const policy = readFileSync(
      'android/app/src/main/java/io/github/yachiyoclaw/update/UpdateDownloadPolicy.java',
      'utf8'
    )
    const plugin = readFileSync(
      'android/app/src/main/java/io/github/yachiyoclaw/update/YachiyoUpdatePlugin.java',
      'utf8'
    )
    const updateWorker = readFileSync(
      'android/app/src/main/java/io/github/yachiyoclaw/update/YachiyoUpdateWorker.java',
      'utf8'
    )
    const dialog = readFileSync('src/renderer/components/yachiyo/MobileUpdateDialog.tsx', 'utf8')

    expect(policy).toContain('ghfast.top')
    expect(policy).toContain('gh-proxy.com')
    expect(policy).toContain('ghproxy.net')
    expect(policy).toContain('objects.githubusercontent.com')
    expect(policy).toContain('canonicalGithubReleaseUrl')
    expect(policy).toContain('selectVerifiedApkAssets')
    expect(policy).toContain('sanitizeReleasePageUrl')
    expect(policy).toContain('manifestCandidateUrls')
    expect(policy).toContain('LATEST_MANIFEST_URL')
    expect(policy).toContain('isTagBoundReleaseAssetUrl')
    expect(policy).toContain('requireAllowedManifestRedirect')
    expect(policy).toContain('requirePublicHost')

    expect(plugin).toContain('public void checkLatestRelease(')
    expect(plugin).toContain('public void getDownloadSource(')
    expect(plugin).toContain('public void setDownloadSource(')
    expect(plugin).toContain('tryFetchLatestManifestJson(')
    expect(plugin).toContain('raceManifestEndpoints(')
    expect(plugin).toContain('needsOfficialCrossCheck')
    expect(plugin).toContain('requireAllowedManifestRedirect(')
    expect(plugin).toContain('buildManifestReleaseCheckResponse(')
    expect(plugin).toContain('UpdatePackageVerifier.requireTrusted')
    expect(plugin.match(/UpdatePackageVerifier\.requireTrusted/g)?.length).toBe(1)
    expect(plugin).toContain('UpdateDownloadPolicy.sanitizeReleasePageUrl(')

    expect(updateWorker).toContain('rankCandidates(')
    expect(updateWorker).toContain('downloadWithFailover(')
    expect(updateWorker).toContain('DownloadTransfer.reconcileStalePart(')
    expect(updateWorker).toContain('DownloadTransfer.mergePeakBytes(')
    expect(updateWorker).toContain('DownloadTransfer.download(')
    expect(updateWorker).toContain('UpdatePackageVerifier.requireTrusted')
    expect(updateWorker).toContain('DownloadNotifications.promoteForeground(')
    expect(updateWorker).toContain('DownloadTaskStore.shouldRetrySystemStop(')

    const workflow = readFileSync('.github/workflows/android.yml', 'utf8')
    expect(workflow).toContain('scripts/generate-android-update-manifest.mjs')
    expect(workflow).toContain('scripts/verify-android-update-release.mjs')

    expect(dialog).toContain('switchUpdateDownloadSource')
    expect(dialog).toContain('formatUpdateSpeed')
    expect(dialog).toContain('formatUpdateRouteSummary')
    expect(dialog).toContain('sanitizeUpdateExternalHref')
    expect(dialog).toContain('parseUntrustedHttpsHref')
  })
})
