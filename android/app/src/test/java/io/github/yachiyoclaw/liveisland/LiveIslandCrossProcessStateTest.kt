package io.github.yachiyoclaw.liveisland

import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveIslandCrossProcessStateTest {

    @Test
    fun writesAndReadsAtomicCrossProcessStateWithoutStaleCacheOrTempLeaks() {
        val tempDir = Files.createTempDirectory("yachiyo-live-island-state").toFile()
        try {
            val stateFile = File(tempDir, LiveIslandNotificationEnhancer.STATE_FILE_NAME)
            assertNull(LiveIslandNotificationEnhancer.readStateFile(stateFile))

            val combinations = listOf(
                LiveIslandNotificationEnhancer.LiveIslandPreferencesState(enabled = true, backgroundOnly = true),
                LiveIslandNotificationEnhancer.LiveIslandPreferencesState(enabled = false, backgroundOnly = true),
                LiveIslandNotificationEnhancer.LiveIslandPreferencesState(enabled = false, backgroundOnly = false),
                LiveIslandNotificationEnhancer.LiveIslandPreferencesState(enabled = true, backgroundOnly = false),
                LiveIslandNotificationEnhancer.LiveIslandPreferencesState(enabled = false, backgroundOnly = false),
            )
            for (expected in combinations) {
                assertTrue(LiveIslandNotificationEnhancer.writeStateFileAtomically(stateFile, expected))
                val actual = LiveIslandNotificationEnhancer.readStateFile(stateFile)
                assertNotNull(actual)
                assertEquals(expected, actual)
            }

            val leftoverTemps = tempDir.listFiles()?.filter { it.name.endsWith(".tmp") } ?: emptyList()
            assertTrue("No temp files may remain after atomic rename", leftoverTemps.isEmpty())
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun handlesCorruptOrOversizedStateFilesSafely() {
        val tempDir = Files.createTempDirectory("yachiyo-live-island-corrupt").toFile()
        try {
            val stateFile = File(tempDir, LiveIslandNotificationEnhancer.STATE_FILE_NAME)

            Files.write(stateFile.toPath(), ByteArray(0))
            assertNull(LiveIslandNotificationEnhancer.readStateFile(stateFile))

            Files.write(stateFile.toPath(), "not-a-valid-state".toByteArray(StandardCharsets.UTF_8))
            assertNull(LiveIslandNotificationEnhancer.readStateFile(stateFile))

            Files.write(stateFile.toPath(), ("enabled=0\n" + "x".repeat(512)).toByteArray(StandardCharsets.UTF_8))
            assertNull(LiveIslandNotificationEnhancer.readStateFile(stateFile))

            Files.write(stateFile.toPath(), "enabled=0\n".toByteArray(StandardCharsets.UTF_8))
            val partial = LiveIslandNotificationEnhancer.readStateFile(stateFile)
            assertNotNull(partial)
            assertFalse(partial!!.enabled)
            assertTrue(partial.backgroundOnly)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun blocksPostingWhenNotificationsDisabledOrApi33RuntimePermissionDenied() {
        // Android 11-12 (API 30-32): only app-level notification toggle matters.
        assertTrue(
            YachiyoLiveIslandPlugin.canPostLiveIslandNotifications(
                apiLevel = 32,
                notificationsEnabled = true,
                postNotificationsGranted = false,
            ),
        )
        assertFalse(
            YachiyoLiveIslandPlugin.canPostLiveIslandNotifications(
                apiLevel = 32,
                notificationsEnabled = false,
                postNotificationsGranted = true,
            ),
        )
        // Android 13+ (API 33+): requires BOTH notificationsEnabled AND POST_NOTIFICATIONS permission.
        assertFalse(
            YachiyoLiveIslandPlugin.canPostLiveIslandNotifications(
                apiLevel = 33,
                notificationsEnabled = true,
                postNotificationsGranted = false,
            ),
        )
        assertTrue(
            YachiyoLiveIslandPlugin.canPostLiveIslandNotifications(
                apiLevel = 33,
                notificationsEnabled = true,
                postNotificationsGranted = true,
            ),
        )
        assertFalse(
            YachiyoLiveIslandPlugin.canPostLiveIslandNotifications(
                apiLevel = 35,
                notificationsEnabled = false,
                postNotificationsGranted = true,
            ),
        )
    }
}
