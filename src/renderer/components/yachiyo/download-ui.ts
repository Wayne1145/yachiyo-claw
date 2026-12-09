const EXACT_DOWNLOAD_ERRORS: Record<string, string> = {
  download_failed: '下载失败，请检查网络连接后重试',
  model_download_failed: '模型下载失败，请检查网络连接和剩余存储空间',
  sandbox_download_failed: 'Linux 沙箱下载失败，请检查网络连接后重试',
  update_download_failed: '更新包下载失败，请稍后重试',
  download_paused: '下载已暂停',
  download_cancelled: '下载已取消',
  download_size_required: '下载源没有提供有效的文件大小',
  download_size_invalid: '下载文件大小无效或超出限制',
  update_size_invalid: '更新包大小无效或超出限制',
  download_size_mismatch: '下载文件大小与服务器声明不一致',
  download_integrity_failed: '文件完整性校验失败，请重新下载',
  download_storage_unavailable: '无法写入应用存储，请检查剩余空间',
  download_segment_storage_unavailable: '无法创建分段下载缓存，请检查剩余空间',
  download_segment_reset_failed: '无法重置损坏的下载分段',
  sandbox_download_storage_unavailable: '无法写入 Linux 沙箱安装包，请检查剩余空间',
  update_storage_unavailable: '无法写入更新包，请检查剩余空间',
  download_range_unsupported: '下载服务器不支持断点续传，已无法继续当前任务',
  download_range_mismatch: '下载服务器返回了错误的分段范围，请更换下载源或代理',
  feature_disabled: '对应功能已关闭，请先在功能管理中启用后重试',
  download_action_not_accepted: '下载器未接受该操作，请刷新状态后重试',
  download_task_not_found: '下载记录不存在或已被移除',
  download_redirect_invalid: '下载地址返回了无效的跳转',
  sandbox_redirect_invalid: 'Linux 沙箱下载地址返回了无效的跳转',
  update_redirect_invalid: '更新地址返回了无效的跳转',
  model_redirect_invalid: '模型下载地址返回了无效的跳转',
  model_redirect_not_allowed: '模型下载跳转到了未受信任的域名，已阻止下载',
  model_url_not_allowed: '模型下载地址不在允许的官方或镜像域名列表中',
  model_hash_required: '模型文件缺少 SHA-256 校验值，无法安全下载',
  model_auth_required: '该模型仓库需要授权访问（Gated / 401-403），请改选公开仓库或镜像版本',
  model_gated_repo: '该模型仓库受访问权限保护，无法匿名下载，请改选社区公开版本',
  model_insufficient_storage: '设备可用存储空间不足，请清理空间后重试',
  download_redirect_limit: '下载地址跳转次数过多',
  sandbox_redirect_limit: 'Linux 沙箱下载地址跳转次数过多',
  update_redirect_limit: '更新地址跳转次数过多',
  model_redirect_limit: '模型下载地址跳转次数过多',
  download_host_unresolved: '无法解析下载服务器地址',
  download_host_private: '为保护设备安全，下载器拒绝访问局域网地址',
  download_url_rejected: '下载地址无效或不符合安全要求',
  download_url_port_rejected: '下载地址使用了不受支持的端口',
  sandbox_download_url_rejected: 'Linux 沙箱下载地址无效或不符合安全要求',
  update_sidecar_too_large: '更新校验文件大小异常',
  update_sidecar_invalid: '更新校验文件无效',
  update_redirect_not_allowed: '更新跳转地址不在允许的安全范围内，已阻止下载',
  update_url_not_allowed: '更新包地址不在官方受信任范围内，已阻止下载',
  update_source_stalled: '当前下载线路长时间无数据响应，请切换线路或检查网络后重试',
  update_source_slow: '当前下载线路速度过慢，请切换其他线路后重试',
  update_digest_mismatch: '更新包完整性校验失败，请重新下载',
  update_signature_mismatch: '更新包签名与当前应用不一致，安装已阻止',
  update_package_invalid: '更新包不是有效的 Yachiyo Claw 安装包',
  update_version_not_newer: '更新包版本不高于当前版本，已清理旧安装包',
  update_metadata_missing: '更新下载信息已失效，请重新检查更新',
  download_probe_size_invalid: '下载源返回的文件大小异常，请更换下载源或代理后重试',
  download_proxy_unsupported: '暂不支持 https:// 代理协议，请改用 http:// 或 socks5:// 代理',
}

export function humanizeDownloadError(error: string | undefined): string {
  const code = error?.trim()
  if (!code) return ''
  const exact = EXACT_DOWNLOAD_ERRORS[code]
  if (exact) return exact
  const httpMatch = code.match(/(?:download|model|sandbox|update)_http_(\d{3})$/)
  if (httpMatch) return `下载服务器返回错误（HTTP ${httpMatch[1]}）`
  if (/timeout|timed_out/i.test(code)) return '下载连接超时，请检查网络或代理设置'
  if (/unknownhost|unresolved|dns/i.test(code)) return '无法解析下载服务器地址，请检查网络或代理设置'
  if (/connection|network|socket/i.test(code)) return '网络连接中断，请稍后继续下载'
  if (/space|storage|enospc/i.test(code)) return '设备存储空间不足或无法写入'
  return `下载失败（${code.slice(0, 80)}）`
}

/** Feature-gated Capacitor proxies resolve a sentinel instead of rejecting; never treat it as success. */
export function requireAcceptedDownloadAction(result: unknown): void {
  if (!result || typeof result !== 'object') return
  const value = result as Record<string, unknown>
  if (value.available === false) throw new Error(typeof value.reason === 'string' ? value.reason : 'feature_disabled')
  if (value.accepted === false || value.success === false) {
    throw new Error(typeof value.reason === 'string' ? value.reason : 'download_action_not_accepted')
  }
}

export function downloadProgress(downloaded: number, total: number): number {
  if (!Number.isFinite(downloaded) || !Number.isFinite(total) || total <= 0) return 0
  return Math.max(0, Math.min(100, (downloaded / total) * 100))
}
