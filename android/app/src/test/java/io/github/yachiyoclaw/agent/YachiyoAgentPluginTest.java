package io.github.yachiyoclaw.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

public class YachiyoAgentPluginTest {

    @Test
    public void resolvesPrimaryStorageDirectory() {
        assertEquals(
            "/storage/emulated/0/Yachiyo Claw/projects",
            YachiyoAgentPlugin.resolveDocumentIdToPath("primary:Yachiyo Claw/projects")
        );
    }

    @Test
    public void resolvesRemovableStorageDirectory() {
        assertEquals(
            "/storage/1234-ABCD/agents",
            YachiyoAgentPlugin.resolveDocumentIdToPath("1234-ABCD:agents")
        );
    }

    @Test
    public void rejectsTraversalAndUnsupportedIds() {
        assertNull(YachiyoAgentPlugin.resolveDocumentIdToPath("primary:projects/../private"));
        assertNull(YachiyoAgentPlugin.resolveDocumentIdToPath("downloads"));
    }

    @Test
    public void streamCollectorDrainsEntirePipeBeyondOutputCap() throws Exception {
        byte[] payload = "0123456789abcdef".repeat(32).getBytes(StandardCharsets.UTF_8);
        AtomicInteger totalRead = new AtomicInteger();
        InputStream counting = new InputStream() {
            private final ByteArrayInputStream delegate = new ByteArrayInputStream(payload);

            @Override
            public int read() {
                int b = delegate.read();
                if (b >= 0) totalRead.incrementAndGet();
                return b;
            }

            @Override
            public int read(byte[] b, int off, int len) {
                int n = delegate.read(b, off, len);
                if (n > 0) totalRead.addAndGet(n);
                return n;
            }
        };

        YachiyoAgentPlugin.StreamCollector collector = new YachiyoAgentPlugin.StreamCollector(counting, 16);
        collector.run();

        assertEquals(payload.length, totalRead.get());
        assertEquals("0123456789abcdef", collector.getText());
    }

    @Test
    public void shizukuCollectorDrainsEntirePipeBeyondOutputCap() throws IOException {
        byte[] payload = "abcdefghij".repeat(20).getBytes(StandardCharsets.UTF_8);
        AtomicInteger totalRead = new AtomicInteger();
        InputStream counting = new InputStream() {
            private final ByteArrayInputStream delegate = new ByteArrayInputStream(payload);

            @Override
            public int read() {
                int b = delegate.read();
                if (b >= 0) totalRead.incrementAndGet();
                return b;
            }

            @Override
            public int read(byte[] b, int off, int len) {
                int n = delegate.read(b, off, len);
                if (n > 0) totalRead.addAndGet(n);
                return n;
            }
        };

        String captured = YachiyoDeviceAccessPlugin.drainBoundedUtf8(counting, 10);

        assertEquals(payload.length, totalRead.get());
        assertEquals("abcdefghij", captured);
        assertTrue(totalRead.get() > captured.length());
    }
}
