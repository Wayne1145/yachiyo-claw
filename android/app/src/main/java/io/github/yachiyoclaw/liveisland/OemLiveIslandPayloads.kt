package io.github.yachiyoclaw.liveisland

import android.content.Context
import android.os.Bundle
import java.util.concurrent.ConcurrentHashMap

enum class LiveIslandOperation {
    INSERT,
    UPDATE,
    END,
}

/**
 * Pure-JVM stateful lifecycle tracker so OEM capsule protocols distinguish insert, update,
 * and terminal removal operations accurately per activity ID.
 */
class LiveIslandOperationTracker {
    private val activeIds = ConcurrentHashMap<String, Boolean>()

    fun nextOperation(id: String, ongoing: Boolean): LiveIslandOperation {
        val key = id.trim().ifEmpty { "active" }
        if (!ongoing) {
            activeIds.remove(key)
            return LiveIslandOperation.END
        }
        return if (activeIds.putIfAbsent(key, true) == null) {
            LiveIslandOperation.INSERT
        } else {
            LiveIslandOperation.UPDATE
        }
    }

    fun isActive(id: String): Boolean {
        val key = id.trim().ifEmpty { "active" }
        return activeIds.containsKey(key)
    }

    fun removeIfActive(id: String): Boolean {
        val key = id.trim().ifEmpty { "active" }
        return activeIds.remove(key) != null
    }

    fun markDismissed(id: String) {
        val key = id.trim().ifEmpty { "active" }
        activeIds.remove(key)
    }

    fun clear() {
        activeIds.clear()
    }
}

data class VivoSuperXSpec(
    val operation: Int,
    val showNotify: Boolean,
    val template: Int,
    val scene: String,
    val clickResp: String,
    val title: String,
    val content: String,
    val shortText: String,
    val progress: Int?,
)

data class HuaweiLiveWindowSpec(
    val operation: Int,
    val event: String,
    val type: Int,
    val feature: Int,
    val capsuleStatus: Int,
    val capsuleTitle: String,
    val capsuleContent: String,
    val capsuleBgColor: Int,
)

data class MeizuFlymeLiveSpec(
    val isLive: Boolean,
    val operation: Int,
    val type: Int,
    val capsuleStatus: Int,
    val capsuleType: Int,
    val capsuleContent: String,
    val capsuleBgColor: Int,
    val capsuleContentColor: Int,
)

/**
 * Real OEM capsule protocol builders for:
 * - vivo / iQOO OriginOS Atomic Island (`notification.superx.*`)
 * - Huawei HarmonyOS / EMUI Live Window (`notification.live.*`)
 * - Meizu Flyme Live Capsule (`is_live` + `notification.live.*`, with proper 0=insert / 2=update / 1=end)
 *
 * All specification mappers are pure-JVM testable; Android `Bundle` writers fail closed cleanly.
 */
object OemLiveIslandPayloads {
    // vivo OriginOS Atomic Island (`notification.superx.*`)
    const val VIVO_EXTRA_OPERATION = "notification.superx.operation"
    const val VIVO_EXTRA_SHOW_NOTIFY = "notification.superx.showNotify"
    const val VIVO_EXTRA_TEMPLATE = "notification.superx.template"
    const val VIVO_EXTRA_SCENE = "notification.superx.scene"
    const val VIVO_EXTRA_CLICK_RESP = "notification.superx.clickResp"
    const val VIVO_EXTRA_BASE_INFOS = "notification.superx.baseInfos"
    const val VIVO_BASE_ICON = "icon"
    const val VIVO_BASE_TITLE = "title"
    const val VIVO_BASE_CONTENT = "content"
    const val VIVO_BASE_SHORT_TEXT = "shortText"
    const val VIVO_BASE_PROGRESS = "progress"

    // Huawei HarmonyOS / EMUI Live Window (`notification.live.*`)
    const val HUAWEI_EXTRA_OPERATION = "notification.live.operation"
    const val HUAWEI_EXTRA_EVENT = "notification.live.event"
    const val HUAWEI_EXTRA_TYPE = "notification.live.type"
    const val HUAWEI_EXTRA_FEATURE = "notification.live.feature"
    const val HUAWEI_EXTRA_CAPSULE = "notification.live.capsule"
    const val HUAWEI_CAPSULE_STATUS = "capsuleStatus"
    const val HUAWEI_CAPSULE_TITLE = "capsuleTitle"
    const val HUAWEI_CAPSULE_CONTENT = "capsuleContent"
    const val HUAWEI_CAPSULE_ICON = "capsuleIcon"
    const val HUAWEI_CAPSULE_BG_COLOR = "capsuleBgColor"

    // Meizu Flyme Live Capsule (`is_live` + `notification.live.*`)
    const val FLYME_EXTRA_IS_LIVE = "is_live"
    const val FLYME_EXTRA_OPERATION = "notification.live.operation"
    const val FLYME_EXTRA_TYPE = "notification.live.type"
    const val FLYME_EXTRA_CAPSULE = "notification.live.capsule"
    const val FLYME_CAPSULE_STATUS = "notification.live.capsule.status"
    const val FLYME_CAPSULE_TYPE = "notification.live.capsule.type"
    const val FLYME_CAPSULE_CONTENT = "notification.live.capsule.content"
    const val FLYME_CAPSULE_BG_COLOR = "notification.live.capsule.bgColor"
    const val FLYME_CAPSULE_CONTENT_COLOR = "notification.live.capsule.contentColor"
    const val FLYME_CAPSULE_ICON = "notification.live.capsule.icon"

    @JvmStatic
    fun vivoOperationCode(op: LiveIslandOperation): Int = when (op) {
        LiveIslandOperation.INSERT -> 0
        LiveIslandOperation.UPDATE -> 1
        LiveIslandOperation.END -> 2
    }

    @JvmStatic
    fun vivoSceneTag(scene: LiveIslandScene): String = when (scene) {
        LiveIslandScene.CHAT -> "AI_CHAT"
        LiveIslandScene.AGENT -> "AI_AGENT"
        LiveIslandScene.LOCAL_MODEL -> "LOCAL_MODEL"
        LiveIslandScene.DOWNLOAD -> "DOWNLOAD"
        LiveIslandScene.REALTIME -> "VOICE_SESSION"
        LiveIslandScene.BUILD -> "APP_BUILD"
        LiveIslandScene.TEST -> "LIVE_TEST"
    }

    @JvmStatic
    fun buildVivoSuperXSpec(
        op: LiveIslandOperation,
        scene: LiveIslandScene,
        title: String,
        content: String,
        shortText: String,
        progress: Int?,
    ): VivoSuperXSpec = VivoSuperXSpec(
        operation = vivoOperationCode(op),
        showNotify = op != LiveIslandOperation.END,
        template = 1,
        scene = vivoSceneTag(scene),
        clickResp = "open_app",
        title = title,
        content = content.ifEmpty { scene.defaultSubText },
        shortText = shortText,
        progress = progress?.coerceIn(0, 100),
    )

    @JvmStatic
    fun applyVivoSuperXExtras(
        context: Context,
        extras: Bundle,
        spec: VivoSuperXSpec,
    ) {
        try {
            extras.putInt(VIVO_EXTRA_OPERATION, spec.operation)
            extras.putBoolean(VIVO_EXTRA_SHOW_NOTIFY, spec.showNotify)
            extras.putInt(VIVO_EXTRA_TEMPLATE, spec.template)
            extras.putString(VIVO_EXTRA_SCENE, spec.scene)
            extras.putString(VIVO_EXTRA_CLICK_RESP, spec.clickResp)

            val baseInfos = Bundle().apply {
                val icon = XiaomiHyperIslandPayload.resolveIslandAppIcon(context, darkSurface = true)
                if (icon != null) {
                    putParcelable(VIVO_BASE_ICON, icon)
                }
                putString(VIVO_BASE_TITLE, spec.title)
                putString(VIVO_BASE_CONTENT, spec.content)
                putString(VIVO_BASE_SHORT_TEXT, spec.shortText)
                if (spec.progress != null) {
                    putInt(VIVO_BASE_PROGRESS, spec.progress)
                }
            }
            extras.putBundle(VIVO_EXTRA_BASE_INFOS, baseInfos)
        } catch (_: Throwable) {
            // Never let vendor extras fail standard notification delivery.
        }
    }

    @JvmStatic
    fun huaweiOperationCode(op: LiveIslandOperation): Int = when (op) {
        LiveIslandOperation.INSERT -> 0
        LiveIslandOperation.UPDATE -> 1
        LiveIslandOperation.END -> 2
    }

    @JvmStatic
    fun buildHuaweiLiveWindowSpec(
        op: LiveIslandOperation,
        shortText: String,
        content: String,
        accentArgb: Int,
    ): HuaweiLiveWindowSpec = HuaweiLiveWindowSpec(
        operation = huaweiOperationCode(op),
        event = "PROGRESS",
        type = 1,
        feature = 1,
        capsuleStatus = if (op != LiveIslandOperation.END) 1 else 0,
        capsuleTitle = shortText,
        capsuleContent = content,
        capsuleBgColor = accentArgb,
    )

    @JvmStatic
    fun applyHuaweiLiveWindowExtras(
        context: Context,
        extras: Bundle,
        spec: HuaweiLiveWindowSpec,
    ) {
        try {
            extras.putInt(HUAWEI_EXTRA_OPERATION, spec.operation)
            extras.putString(HUAWEI_EXTRA_EVENT, spec.event)
            extras.putInt(HUAWEI_EXTRA_TYPE, spec.type)
            extras.putInt(HUAWEI_EXTRA_FEATURE, spec.feature)

            val capsule = Bundle().apply {
                putInt(HUAWEI_CAPSULE_STATUS, spec.capsuleStatus)
                putString(HUAWEI_CAPSULE_TITLE, spec.capsuleTitle)
                putString(HUAWEI_CAPSULE_CONTENT, spec.capsuleContent)
                putInt(HUAWEI_CAPSULE_BG_COLOR, spec.capsuleBgColor)
                val icon = XiaomiHyperIslandPayload.resolveIslandAppIcon(context, darkSurface = true)
                if (icon != null) {
                    putParcelable(HUAWEI_CAPSULE_ICON, icon)
                }
            }
            extras.putBundle(HUAWEI_EXTRA_CAPSULE, capsule)
        } catch (_: Throwable) {
            // Never let vendor extras fail standard notification delivery.
        }
    }

    @JvmStatic
    fun flymeOperationCode(op: LiveIslandOperation): Int = when (op) {
        LiveIslandOperation.INSERT -> 0
        LiveIslandOperation.UPDATE -> 2
        LiveIslandOperation.END -> 1
    }

    @JvmStatic
    fun buildMeizuFlymeSpec(
        op: LiveIslandOperation,
        shortText: String,
        accentArgb: Int,
    ): MeizuFlymeLiveSpec = MeizuFlymeLiveSpec(
        isLive = op != LiveIslandOperation.END,
        operation = flymeOperationCode(op),
        type = 1,
        capsuleStatus = if (op != LiveIslandOperation.END) 1 else 0,
        capsuleType = 1,
        capsuleContent = shortText,
        capsuleBgColor = accentArgb,
        capsuleContentColor = 0xFFFFFFFF.toInt(),
    )

    @JvmStatic
    fun applyMeizuFlymeExtras(
        context: Context,
        extras: Bundle,
        spec: MeizuFlymeLiveSpec,
    ) {
        try {
            extras.putBoolean(FLYME_EXTRA_IS_LIVE, spec.isLive)
            extras.putInt(FLYME_EXTRA_OPERATION, spec.operation)
            extras.putInt(FLYME_EXTRA_TYPE, spec.type)

            val capsule = Bundle().apply {
                putInt(FLYME_CAPSULE_STATUS, spec.capsuleStatus)
                putInt(FLYME_CAPSULE_TYPE, spec.capsuleType)
                putString(FLYME_CAPSULE_CONTENT, spec.capsuleContent)
                putInt(FLYME_CAPSULE_BG_COLOR, spec.capsuleBgColor)
                putInt(FLYME_CAPSULE_CONTENT_COLOR, spec.capsuleContentColor)
                val icon = XiaomiHyperIslandPayload.resolveIslandAppIcon(context, darkSurface = true)
                if (icon != null) {
                    putParcelable(FLYME_CAPSULE_ICON, icon)
                }
            }
            extras.putBundle(FLYME_EXTRA_CAPSULE, capsule)
        } catch (_: Throwable) {
            // Never let Flyme capsule extras fail standard notification delivery.
        }
    }
}
