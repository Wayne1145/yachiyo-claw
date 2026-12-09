package io.github.yachiyoclaw.liveisland

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OemLiveIslandPayloadsTest {

    @Test
    fun tracksInsertUpdateEndLifecyclePerActivityId() {
        val tracker = LiveIslandOperationTracker()

        assertEquals(LiveIslandOperation.INSERT, tracker.nextOperation("chat:1", ongoing = true))
        assertEquals(LiveIslandOperation.UPDATE, tracker.nextOperation("chat:1", ongoing = true))
        assertEquals(LiveIslandOperation.INSERT, tracker.nextOperation("download:2", ongoing = true))
        assertEquals(LiveIslandOperation.END, tracker.nextOperation("chat:1", ongoing = false))
        // Re-starting the same ID after END begins cleanly with INSERT again.
        assertEquals(LiveIslandOperation.INSERT, tracker.nextOperation("chat:1", ongoing = true))

        tracker.markDismissed("chat:1")
        assertEquals(LiveIslandOperation.INSERT, tracker.nextOperation("chat:1", ongoing = true))
        assertEquals(LiveIslandOperation.UPDATE, tracker.nextOperation("download:2", ongoing = true))

        tracker.clear()
        assertEquals(LiveIslandOperation.INSERT, tracker.nextOperation("download:2", ongoing = true))
        assertTrue(tracker.isActive("download:2"))
        assertTrue(tracker.removeIfActive("download:2"))
        assertFalse(tracker.isActive("download:2"))
        assertFalse(tracker.removeIfActive("download:2"))
    }

    @Test
    fun identifiesStatefulOemProtocolsRequiringEndFrameOnDisable() {
        assertTrue(LiveIslandNotificationEnhancer.requiresOemEndFrameOnDisable(LiveIslandProtocol.VIVO_ATOMIC_ISLAND))
        assertTrue(LiveIslandNotificationEnhancer.requiresOemEndFrameOnDisable(LiveIslandProtocol.HUAWEI_LIVE_VIEW))
        assertTrue(LiveIslandNotificationEnhancer.requiresOemEndFrameOnDisable(LiveIslandProtocol.MEIZU_FLYME_LIVE))

        assertFalse(LiveIslandNotificationEnhancer.requiresOemEndFrameOnDisable(LiveIslandProtocol.XIAOMI_HYPER_ISLAND))
        assertFalse(LiveIslandNotificationEnhancer.requiresOemEndFrameOnDisable(LiveIslandProtocol.ANDROID_LIVE_UPDATES))
        assertFalse(LiveIslandNotificationEnhancer.requiresOemEndFrameOnDisable(LiveIslandProtocol.OPPO_FLUID_CLOUD))
        assertFalse(LiveIslandNotificationEnhancer.requiresOemEndFrameOnDisable(LiveIslandProtocol.HONOR_MAGIC_CAPSULE))
        assertFalse(LiveIslandNotificationEnhancer.requiresOemEndFrameOnDisable(LiveIslandProtocol.SAMSUNG_NOW_BAR))
        assertFalse(LiveIslandNotificationEnhancer.requiresOemEndFrameOnDisable(LiveIslandProtocol.STANDARD_ONGOING))
    }

    @Test
    fun mapsMeizuFlymeOperationsCorrectlyToInsert0Update2End1() {
        val insert = OemLiveIslandPayloads.buildMeizuFlymeSpec(LiveIslandOperation.INSERT, "35%", 0xFF007AFF.toInt())
        assertTrue(insert.isLive)
        assertEquals(0, insert.operation)
        assertEquals(1, insert.capsuleStatus)
        assertEquals("35%", insert.capsuleContent)

        val update = OemLiveIslandPayloads.buildMeizuFlymeSpec(LiveIslandOperation.UPDATE, "75%", 0xFF007AFF.toInt())
        assertTrue(update.isLive)
        assertEquals(2, update.operation)
        assertEquals(1, update.capsuleStatus)

        val end = OemLiveIslandPayloads.buildMeizuFlymeSpec(LiveIslandOperation.END, "完成", 0xFF10B981.toInt())
        assertFalse(end.isLive)
        assertEquals(1, end.operation)
        assertEquals(0, end.capsuleStatus)
    }

    @Test
    fun buildsVivoOriginOsSuperXSpecAcrossLifecycle() {
        val insert = OemLiveIslandPayloads.buildVivoSuperXSpec(
            op = LiveIslandOperation.INSERT,
            scene = LiveIslandScene.DOWNLOAD,
            title = "Gemma 4 E4B",
            content = "45% · 12 MB/s",
            shortText = "45%",
            progress = 45,
        )
        assertEquals(0, insert.operation)
        assertTrue(insert.showNotify)
        assertEquals(1, insert.template)
        assertEquals("DOWNLOAD", insert.scene)
        assertEquals("open_app", insert.clickResp)
        assertEquals(45, insert.progress)

        val update = OemLiveIslandPayloads.buildVivoSuperXSpec(
            op = LiveIslandOperation.UPDATE,
            scene = LiveIslandScene.CHAT,
            title = "Yachiyo",
            content = "48 tok/s",
            shortText = "48t/s",
            progress = null,
        )
        assertEquals(1, update.operation)
        assertTrue(update.showNotify)
        assertEquals("AI_CHAT", update.scene)

        val end = OemLiveIslandPayloads.buildVivoSuperXSpec(
            op = LiveIslandOperation.END,
            scene = LiveIslandScene.DOWNLOAD,
            title = "Gemma 4 E4B",
            content = "下载完成",
            shortText = "完成",
            progress = 120,
        )
        assertEquals(2, end.operation)
        assertFalse(end.showNotify)
        assertEquals(100, end.progress)
    }

    @Test
    fun buildsHuaweiHarmonyOsLiveWindowSpecAcrossLifecycle() {
        val insert = OemLiveIslandPayloads.buildHuaweiLiveWindowSpec(
            op = LiveIslandOperation.INSERT,
            shortText = "加载中",
            content = "本地模型正在加载",
            accentArgb = 0xFF0EA5A4.toInt(),
        )
        assertEquals(0, insert.operation)
        assertEquals("PROGRESS", insert.event)
        assertEquals(1, insert.type)
        assertEquals(1, insert.feature)
        assertEquals(1, insert.capsuleStatus)
        assertEquals("加载中", insert.capsuleTitle)

        val update = OemLiveIslandPayloads.buildHuaweiLiveWindowSpec(
            op = LiveIslandOperation.UPDATE,
            shortText = "42t/s",
            content = "正在推理",
            accentArgb = 0xFF0EA5A4.toInt(),
        )
        assertEquals(1, update.operation)
        assertEquals(1, update.capsuleStatus)

        val end = OemLiveIslandPayloads.buildHuaweiLiveWindowSpec(
            op = LiveIslandOperation.END,
            shortText = "完成",
            content = "推理完成",
            accentArgb = 0xFF10B981.toInt(),
        )
        assertEquals(2, end.operation)
        assertEquals(0, end.capsuleStatus)
    }
}
