package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.io.File;
import java.net.URL;
import org.junit.Test;

public class ModelDownloadPolicyTest {
    @Test
    public void acceptsOnlyOfficialCatalogDownloadOrigins() throws Exception {
        assertEquals("huggingface.co", ModelDownloadPolicy.requireInitialUrl("https://huggingface.co/org/model/resolve/abc/model.litertlm").getHost());
        assertEquals("hf-mirror.com", ModelDownloadPolicy.requireInitialUrl("https://hf-mirror.com/org/model/resolve/abc/model.gguf").getHost());
        assertEquals("www.modelscope.cn", ModelDownloadPolicy.requireInitialUrl("https://www.modelscope.cn/api/v1/models/org/model/repo").getHost());
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireInitialUrl("https://example.com/model.litertlm"));
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireInitialUrl("http://huggingface.co/model.litertlm"));
    }

    @Test
    public void restrictsRedirectsAndArtifactPaths() throws Exception {
        ModelDownloadPolicy.requireAllowedRedirect(new URL("https://cdn-lfs-us-1.hf.co/file"));
        ModelDownloadPolicy.requireAllowedRedirect(new URL("https://modelscope.oss-cn-beijing.aliyuncs.com/file"));
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireAllowedRedirect(new URL("https://attacker.example/file")));
        File root = new File(System.getProperty("java.io.tmpdir"), "model-policy-root").getCanonicalFile();
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.resolveArtifact(root, "../escape"));
    }

    @Test
    public void enforcesHashAndFifteenGigabyteLimit() {
        assertEquals("a".repeat(64), ModelDownloadPolicy.requireSha256("A".repeat(64)));
        assertEquals(ModelDownloadPolicy.MAX_MODEL_BYTES, ModelDownloadPolicy.requireSize(ModelDownloadPolicy.MAX_MODEL_BYTES));
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireSize(ModelDownloadPolicy.MAX_MODEL_BYTES + 1));
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireSha256("not-a-hash"));
    }

    @Test
    public void acceptsExplicitPort443MirrorSubdomainsAndRegionalModelScopeOssBuckets() throws Exception {
        assertEquals("huggingface.co", ModelDownloadPolicy.requireInitialUrl("https://huggingface.co:443/org/model/resolve/main/model.litertlm").getHost());
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireInitialUrl("https://huggingface.co:8443/org/model/model.litertlm"));

        ModelDownloadPolicy.requireAllowedRedirect(new URL("https://cdn-lfs-us-1.hf.co:443/file"));
        ModelDownloadPolicy.requireAllowedRedirect(new URL("https://cas-bridge.hf-mirror.com/file"));
        ModelDownloadPolicy.requireAllowedRedirect(new URL("https://modelscope.oss-cn-shanghai.aliyuncs.com/file"));
        ModelDownloadPolicy.requireAllowedRedirect(new URL("https://ms-models-cdn.oss-cn-shenzhen.aliyuncs.com/file"));

        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireAllowedRedirect(new URL("https://cdn-lfs-us-1.hf.co:8443/file")));
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireAllowedRedirect(new URL("https://evilhf-mirror.com/file")));
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireAllowedRedirect(new URL("https://evil.oss-cn-hangzhou.aliyuncs.com/file")));
        assertThrows(IllegalArgumentException.class, () -> ModelDownloadPolicy.requireAllowedRedirect(new URL("https://modelscope.evil.aliyuncs.com/file")));

        ModelDownloadPolicy.requireAllowedRedirect(new URL("https://hf.co/org/model/file"));
        ModelDownloadPolicy.requireAllowedRedirect(new URL("https://damo-modelscope.oss-cn-hangzhou.aliyuncs.com/file"));
        assertEquals(
            "https://huggingface.co/org/model/resolve/main/a.gguf",
            YachiyoModelDownloadWorker.alternateHuggingFaceUrl("https://hf-mirror.com/org/model/resolve/main/a.gguf")
        );
        assertEquals(
            "https://hf-mirror.com/org/model/resolve/main/a.gguf",
            YachiyoModelDownloadWorker.alternateHuggingFaceUrl("https://huggingface.co/org/model/resolve/main/a.gguf")
        );
    }
}
