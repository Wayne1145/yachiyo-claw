package io.github.yachiyoclaw.media;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Handler;
import android.os.Looper;
import androidx.core.content.ContextCompat;
import com.k2fsa.sherpa.onnx.OnlineModelConfig;
import com.k2fsa.sherpa.onnx.OnlineRecognizer;
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig;
import com.k2fsa.sherpa.onnx.OnlineStream;
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/** Owns the on-device streaming ASR runtime (on-demand filesDir/asr first, bundled assets fallback).
 * Model output is returned only to the active Capacitor call and never leaves the device. */
final class YachiyoOfflineAsrEngine {
    static final String EXTERNAL_ASR_DIR_NAME = "asr";
    static final String MODEL_NAME = "sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16";
    static final String MODEL_DIR = EXTERNAL_ASR_DIR_NAME + "/" + MODEL_NAME;
    static final String ENCODER_FILE = "encoder-epoch-99-avg-1.int8.onnx";
    static final String DECODER_FILE = "decoder-epoch-99-avg-1.int8.onnx";
    static final String JOINER_FILE = "joiner-epoch-99-avg-1.int8.onnx";
    static final String TOKENS_FILE = "tokens.txt";
    static final String ENCODER = MODEL_DIR + "/" + ENCODER_FILE;
    static final String DECODER = MODEL_DIR + "/" + DECODER_FILE;
    static final String JOINER = MODEL_DIR + "/" + JOINER_FILE;
    static final String TOKENS = MODEL_DIR + "/" + TOKENS_FILE;
    static final List<String> REQUIRED_FILES = Collections.unmodifiableList(Arrays.asList(
        ENCODER_FILE,
        DECODER_FILE,
        JOINER_FILE,
        TOKENS_FILE
    ));

    static final String SOURCE_DOWNLOADED = "downloaded";
    static final String SOURCE_BUNDLED = "bundled";
    static final String SOURCE_MISSING = "missing";

    static final String ERROR_CODE_MODEL_MISSING = "offline_asr_model_missing";
    static final String ERROR_CODE_INSTALL_INVALID_PATH = "offline_asr_install_invalid_path";
    static final String ERROR_CODE_INSTALL_PATH_TRAVERSAL = "offline_asr_install_path_traversal";
    static final String ERROR_CODE_INSTALL_SYMLINK_REJECTED = "offline_asr_install_symlink_rejected";
    static final String ERROR_CODE_INSTALL_OUTSIDE_ALLOWED_ROOTS = "offline_asr_install_outside_allowed_roots";
    static final String ERROR_CODE_INSTALL_SAME_DIRECTORY = "offline_asr_install_same_directory";
    static final String ERROR_CODE_INSTALL_MISSING_FILES = "offline_asr_install_missing_files";
    static final String ERROR_CODE_INSTALL_FAILED = "offline_asr_install_failed";

    private static final int SAMPLE_RATE = 16_000;
    private static final int CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO;
    private static final int AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT;
    private static final int MAX_PATH_LENGTH = 4096;
    private static final int COPY_BUFFER_BYTES = 64 * 1024;
    private static final Object INSTALL_LOCK = new Object();

    @FunctionalInterface
    interface AssetLookup {
        boolean exists(String assetPath);
    }

    static final class ModelStatus {
        final boolean available;
        final String source;
        final String directory;
        final List<String> missingFiles;
        final File externalModelDir;

        ModelStatus(
            boolean available,
            String source,
            String directory,
            List<String> missingFiles,
            File externalModelDir
        ) {
            this.available = available;
            this.source = source;
            this.directory = directory == null ? "" : directory;
            this.missingFiles = Collections.unmodifiableList(new ArrayList<>(missingFiles));
            this.externalModelDir = externalModelDir;
        }

        boolean isDownloaded() {
            return available && SOURCE_DOWNLOADED.equals(source) && externalModelDir != null;
        }

        boolean isBundled() {
            return available && SOURCE_BUNDLED.equals(source);
        }

        String encoderPath() {
            return isDownloaded() ? new File(externalModelDir, ENCODER_FILE).getAbsolutePath() : ENCODER;
        }

        String decoderPath() {
            return isDownloaded() ? new File(externalModelDir, DECODER_FILE).getAbsolutePath() : DECODER;
        }

        String joinerPath() {
            return isDownloaded() ? new File(externalModelDir, JOINER_FILE).getAbsolutePath() : JOINER;
        }

        String tokensPath() {
            return isDownloaded() ? new File(externalModelDir, TOKENS_FILE).getAbsolutePath() : TOKENS;
        }

        String cacheKey() {
            return source + "|" + directory;
        }
    }

    static final class InstallException extends IOException {
        final String code;
        final List<String> missingFiles;
        final String directory;

        InstallException(String code, String message) {
            this(code, message, Collections.emptyList(), "");
        }

        InstallException(String code, String message, List<String> missingFiles, String directory) {
            super(message);
            this.code = code;
            this.missingFiles = Collections.unmodifiableList(new ArrayList<>(missingFiles));
            this.directory = directory == null ? "" : directory;
        }
    }

    interface Listener {
        void onState(String state);
        void onPartial(String text);
        void onComplete(String text);
        void onError(String message, String code);
        default void onMissingModel(String message, String code, ModelStatus status) {
            onError(message, code);
        }
    }

    final class Session {
        private final Listener listener;
        private final AtomicBoolean stopRequested = new AtomicBoolean();
        private final AtomicBoolean cancelled = new AtomicBoolean();
        private volatile AudioRecord audioRecord;

        private Session(Listener listener) {
            this.listener = listener;
        }

        void stop() {
            stopRequested.set(true);
        }

        void cancel() {
            cancelled.set(true);
            stopRequested.set(true);
            AudioRecord recorder = audioRecord;
            if (recorder != null) {
                try {
                    recorder.stop();
                } catch (IllegalStateException ignored) {
                    // The worker may already be closing the recorder.
                }
            }
        }
    }

    private static final long IDLE_RELEASE_DELAY_MS = 60_000L;

    private final Context context;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Object recognizerLock = new Object();
    private final AtomicLong modelGeneration = new AtomicLong();
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final Runnable idleReleaseTask = this::releaseRecognizerIfIdle;
    private volatile OnlineRecognizer recognizer;
    private volatile String loadedRecognizerKey;
    private volatile Session activeSession;

    YachiyoOfflineAsrEngine(Context context) {
        this.context = context.getApplicationContext();
    }

    ModelStatus getModelStatus() {
        return resolveModelStatus(context.getFilesDir(), this::assetExists);
    }

    boolean isModelAvailable() {
        return getModelStatus().available;
    }

    boolean isBundledModelPresent() {
        return hasAllBundledAssets(this::assetExists);
    }

    ModelStatus installModel(String sourceDirPath) throws InstallException {
        ModelStatus installed = installExternalModel(
            context.getFilesDir(),
            sourceDirPath,
            allowedInstallRoots(context)
        );
        invalidateRecognizer();
        return installed;
    }

    void invalidateRecognizer() {
        modelGeneration.incrementAndGet();
        try {
            executor.execute(() -> {
                synchronized (recognizerLock) {
                    if (recognizer != null) {
                        recognizer.release();
                        recognizer = null;
                        loadedRecognizerKey = null;
                    }
                }
            });
        } catch (RejectedExecutionException ignored) {
            // Engine is already shutting down; close() handles cleanup.
        }
    }

    Session start(Listener listener) {
        mainHandler.removeCallbacks(idleReleaseTask);
        Session previous = activeSession;
        if (previous != null) previous.cancel();
        Session session = new Session(listener);
        if (closed.get()) {
            session.cancel();
            return session;
        }
        activeSession = session;
        try {
            executor.execute(() -> runSession(session));
        } catch (RejectedExecutionException ignored) {
            session.cancel();
            if (activeSession == session) activeSession = null;
        }
        return session;
    }

    void close() {
        closed.set(true);
        mainHandler.removeCallbacks(idleReleaseTask);
        Session session = activeSession;
        if (session != null) session.cancel();
        activeSession = null;
        executor.shutdownNow();
        boolean terminated = false;
        try {
            // Wait for any active JNI decode/getResult call on the single worker thread to exit before freeing C++ OnlineRecognizer.
            terminated = executor.awaitTermination(3, TimeUnit.SECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
        if (terminated) {
            releaseRecognizerLocked();
        }
    }

    private void releaseRecognizerLocked() {
        synchronized (recognizerLock) {
            if (recognizer != null) {
                recognizer.release();
                recognizer = null;
                loadedRecognizerKey = null;
            }
        }
    }

    private void releaseRecognizerIfIdle() {
        if (closed.get() || activeSession != null) return;
        try {
            executor.execute(() -> {
                if (closed.get() || activeSession != null) return;
                releaseRecognizerLocked();
            });
        } catch (RejectedExecutionException ignored) {
            // Engine is already shutting down.
        }
    }

    private void runSession(Session session) {
        AudioRecord recorder = null;
        OnlineStream stream = null;
        try {
            postState(session, "starting");
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
                postError(session, "请授予麦克风权限后再使用语音输入。", "microphone_permission_denied");
                return;
            }
            ModelStatus status = getModelStatus();
            if (!status.available) {
                postMissingModelError(session, status);
                return;
            }

            if (closed.get() || session.cancelled.get()) return;
            OnlineRecognizer runtime = getOrCreateRecognizer(status);
            int minimumBuffer = AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL_CONFIG, AUDIO_FORMAT);
            if (minimumBuffer <= 0) throw new IllegalStateException("offline_asr_invalid_audio_buffer");
            recorder = new AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                SAMPLE_RATE,
                CHANNEL_CONFIG,
                AUDIO_FORMAT,
                Math.max(minimumBuffer * 2, SAMPLE_RATE / 2)
            );
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED) {
                throw new IllegalStateException("offline_asr_audio_initialization_failed");
            }
            session.audioRecord = recorder;
            stream = runtime.createStream("");
            recorder.startRecording();
            postState(session, "listening");

            short[] buffer = new short[SAMPLE_RATE / 10];
            String committed = "";
            String latest = "";
            boolean speechStarted = false;
            while (!session.stopRequested.get() && !closed.get() && !Thread.currentThread().isInterrupted()) {
                int count = recorder.read(buffer, 0, buffer.length);
                if (count == AudioRecord.ERROR_INVALID_OPERATION || count == AudioRecord.ERROR_BAD_VALUE) {
                    throw new IllegalStateException("offline_asr_audio_read_failed");
                }
                if (count <= 0) continue;
                float[] samples = new float[count];
                float peak = 0f;
                for (int index = 0; index < count; index++) {
                    samples[index] = buffer[index] / 32768.0f;
                    peak = Math.max(peak, Math.abs(samples[index]));
                }
                if (!speechStarted && peak > 0.015f) {
                    speechStarted = true;
                    postState(session, "speech");
                }
                stream.acceptWaveform(samples, SAMPLE_RATE);
                while (runtime.isReady(stream)) runtime.decode(stream);

                String current = runtime.getResult(stream).getText().trim();
                String combined = combineTranscript(committed, current);
                if (!combined.isEmpty() && !combined.equals(latest)) {
                    latest = combined;
                    postPartial(session, latest);
                }
                if (runtime.isEndpoint(stream)) {
                    committed = combined;
                    runtime.reset(stream);
                }
            }

            if (closed.get() || session.cancelled.get()) return;
            postState(session, "processing");
            float[] tailPadding = new float[SAMPLE_RATE / 2];
            stream.acceptWaveform(tailPadding, SAMPLE_RATE);
            while (runtime.isReady(stream)) runtime.decode(stream);
            String finalText = combineTranscript(committed, runtime.getResult(stream).getText().trim());
            if (finalText.isEmpty()) finalText = latest;
            postComplete(session, finalText);
        } catch (Throwable error) {
            if (!session.cancelled.get() && !closed.get()) {
                String code = error instanceof UnsatisfiedLinkError
                    ? "offline_asr_runtime_unavailable"
                    : "offline_asr_failed";
                postError(session, "应用内置语音识别启动失败，请重试。", code);
            }
        } finally {
            session.audioRecord = null;
            if (activeSession == session) activeSession = null;
            if (recorder != null) {
                try {
                    if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) recorder.stop();
                } catch (IllegalStateException ignored) {
                    // Cancellation can stop it before this cleanup runs.
                }
                recorder.release();
            }
            if (stream != null) stream.release();
            if (closed.get()) {
                releaseRecognizerLocked();
            } else {
                mainHandler.removeCallbacks(idleReleaseTask);
                mainHandler.postDelayed(idleReleaseTask, IDLE_RELEASE_DELAY_MS);
            }
        }
    }

    private OnlineRecognizer getOrCreateRecognizer(ModelStatus status) {
        String targetKey = status.cacheKey() + "#" + modelGeneration.get();
        OnlineRecognizer current = recognizer;
        if (current != null && targetKey.equals(loadedRecognizerKey)) return current;
        synchronized (recognizerLock) {
            if (recognizer != null && targetKey.equals(loadedRecognizerKey)) return recognizer;
            if (recognizer != null) {
                recognizer.release();
                recognizer = null;
                loadedRecognizerKey = null;
            }
            OnlineTransducerModelConfig transducer = new OnlineTransducerModelConfig();
            transducer.setEncoder(status.encoderPath());
            transducer.setDecoder(status.decoderPath());
            transducer.setJoiner(status.joinerPath());

            OnlineModelConfig model = new OnlineModelConfig();
            model.setTransducer(transducer);
            model.setTokens(status.tokensPath());
            // This 2023 model predates Zipformer2 metadata such as
            // query_head_dims; declaring the newer architecture aborts JNI.
            model.setModelType(modelType());
            model.setNumThreads(Math.max(2, Math.min(4, Runtime.getRuntime().availableProcessors() / 2)));
            model.setDebug(false);

            OnlineRecognizerConfig config = new OnlineRecognizerConfig();
            config.setModelConfig(model);
            config.setEnableEndpoint(true);
            config.setDecodingMethod("greedy_search");
            // Passing null AssetManager instructs sherpa-onnx to load directly from filesystem paths.
            recognizer = status.isDownloaded()
                ? new OnlineRecognizer(null, config)
                : new OnlineRecognizer(context.getAssets(), config);
            loadedRecognizerKey = targetKey;
            return recognizer;
        }
    }

    static File externalAsrDirectory(File filesDir) {
        return filesDir == null ? null : new File(filesDir, EXTERNAL_ASR_DIR_NAME);
    }

    static List<String> findMissingModelFiles(File directory) {
        if (directory == null || !directory.exists() || !directory.isDirectory()) {
            return REQUIRED_FILES;
        }
        try {
            if (Files.isSymbolicLink(directory.toPath())) {
                return REQUIRED_FILES;
            }
            File canonicalDir = directory.getCanonicalFile();
            List<String> missing = new ArrayList<>();
            for (String filename : REQUIRED_FILES) {
                File candidate = new File(canonicalDir, filename);
                if (!isValidRegularModelFile(canonicalDir, candidate)) {
                    missing.add(filename);
                }
            }
            return Collections.unmodifiableList(missing);
        } catch (IOException | SecurityException ignored) {
            return REQUIRED_FILES;
        }
    }

    static ModelStatus resolveModelStatus(File filesDir, AssetLookup bundledAssets) {
        File externalDir = externalAsrDirectory(filesDir);
        List<String> missingInPrimary = findMissingModelFiles(externalDir);
        if (externalDir != null && missingInPrimary.isEmpty()) {
            return new ModelStatus(
                true,
                SOURCE_DOWNLOADED,
                externalDir.getAbsolutePath(),
                Collections.emptyList(),
                externalDir
            );
        }

        if (externalDir != null && externalDir.isDirectory() && !isSymbolicLinkSafe(externalDir)) {
            File nestedExternalDir = new File(externalDir, MODEL_NAME);
            if (nestedExternalDir.isDirectory()
                && !isSymbolicLinkSafe(nestedExternalDir)
                && findMissingModelFiles(nestedExternalDir).isEmpty()) {
                return new ModelStatus(
                    true,
                    SOURCE_DOWNLOADED,
                    nestedExternalDir.getAbsolutePath(),
                    Collections.emptyList(),
                    nestedExternalDir
                );
            }
        }

        if (hasAllBundledAssets(bundledAssets)) {
            return new ModelStatus(
                true,
                SOURCE_BUNDLED,
                "assets/" + MODEL_DIR,
                Collections.emptyList(),
                null
            );
        }

        return new ModelStatus(
            false,
            SOURCE_MISSING,
            externalDir == null ? "" : externalDir.getAbsolutePath(),
            missingInPrimary,
            null
        );
    }

    static String formatMissingModelMessage(ModelStatus status) {
        List<String> missing = status == null || status.missingFiles.isEmpty()
            ? REQUIRED_FILES
            : status.missingFiles;
        return "离线语音模型未安装或不完整（缺少: " + String.join(", ", missing) + "），请先下载离线语音模型或切换其他语音识别方式。";
    }

    static ModelStatus installExternalModel(
        File filesDir,
        String sourceDirPath,
        List<File> allowedRoots
    ) throws InstallException {
        if (filesDir == null) {
            throw new InstallException(ERROR_CODE_INSTALL_FAILED, "应用内部存储目录不可用。");
        }
        final File canonicalFilesDir;
        try {
            if (!filesDir.exists() && !filesDir.mkdirs()) {
                throw new InstallException(ERROR_CODE_INSTALL_FAILED, "无法创建应用内部存储目录。");
            }
            canonicalFilesDir = filesDir.getCanonicalFile();
        } catch (InstallException error) {
            throw error;
        } catch (IOException error) {
            throw new InstallException(ERROR_CODE_INSTALL_FAILED, "无法解析应用内部存储目录。");
        }

        File targetDir = new File(canonicalFilesDir, EXTERNAL_ASR_DIR_NAME);
        File validatedSourceDir = validateAndResolveSourceDir(canonicalFilesDir, targetDir, sourceDirPath, allowedRoots);

        synchronized (INSTALL_LOCK) {
            File stagingDir = new File(canonicalFilesDir, ".asr-staging-" + UUID.randomUUID());
            File backupDir = new File(canonicalFilesDir, ".asr-backup-" + UUID.randomUUID());
            boolean movedTargetToBackup = false;
            try {
                if (!stagingDir.mkdirs()) {
                    throw new InstallException(
                        ERROR_CODE_INSTALL_FAILED,
                        "无法创建离线语音模型临时安装目录。",
                        Collections.emptyList(),
                        targetDir.getAbsolutePath()
                    );
                }

                for (String filename : REQUIRED_FILES) {
                    File src = new File(validatedSourceDir, filename);
                    if (isSymbolicLinkSafe(src)) {
                        throw new InstallException(
                            ERROR_CODE_INSTALL_SYMLINK_REJECTED,
                            "离线语音模型文件不能为符号链接：" + filename,
                            Collections.singletonList(filename),
                            validatedSourceDir.getAbsolutePath()
                        );
                    }
                    if (!isValidRegularModelFile(validatedSourceDir, src)) {
                        throw new InstallException(
                            ERROR_CODE_INSTALL_MISSING_FILES,
                            "离线语音模型文件缺失或为空：" + filename,
                            Collections.singletonList(filename),
                            validatedSourceDir.getAbsolutePath()
                        );
                    }
                    File dst = new File(stagingDir, filename);
                    copyFileAtomically(src, dst);
                }

                if (targetDir.exists()) {
                    moveDirectoryAtomically(targetDir.toPath(), backupDir.toPath());
                    movedTargetToBackup = true;
                }

                try {
                    moveDirectoryAtomically(stagingDir.toPath(), targetDir.toPath());
                } catch (IOException moveError) {
                    if (movedTargetToBackup && backupDir.exists() && !targetDir.exists()) {
                        try {
                            moveDirectoryAtomically(backupDir.toPath(), targetDir.toPath());
                            movedTargetToBackup = false;
                        } catch (IOException ignored) {
                            // Best-effort rollback before reporting failure.
                        }
                    }
                    throw new InstallException(
                        ERROR_CODE_INSTALL_FAILED,
                        "离线语音模型写入目标目录失败。",
                        Collections.emptyList(),
                        targetDir.getAbsolutePath()
                    );
                }

                if (movedTargetToBackup) {
                    deleteRecursively(backupDir);
                    movedTargetToBackup = false;
                }

                ModelStatus installed = resolveModelStatus(canonicalFilesDir, path -> false);
                if (!installed.isDownloaded()) {
                    throw new InstallException(
                        ERROR_CODE_INSTALL_FAILED,
                        "离线语音模型安装校验失败。",
                        installed.missingFiles,
                        targetDir.getAbsolutePath()
                    );
                }
                return installed;
            } catch (InstallException error) {
                throw error;
            } catch (IOException error) {
                throw new InstallException(
                    ERROR_CODE_INSTALL_FAILED,
                    "离线语音模型复制失败。",
                    Collections.emptyList(),
                    targetDir.getAbsolutePath()
                );
            } finally {
                if (stagingDir.exists()) deleteRecursively(stagingDir);
                if (!movedTargetToBackup && backupDir.exists()) deleteRecursively(backupDir);
            }
        }
    }

    private static File validateAndResolveSourceDir(
        File canonicalFilesDir,
        File targetDir,
        String sourceDirPath,
        List<File> allowedRoots
    ) throws InstallException {
        if (sourceDirPath == null) {
            throw new InstallException(ERROR_CODE_INSTALL_INVALID_PATH, "离线语音模型源目录不能为空。");
        }
        String trimmed = sourceDirPath.trim();
        if (trimmed.isEmpty()
            || trimmed.length() > MAX_PATH_LENGTH
            || trimmed.indexOf('\0') >= 0
            || trimmed.indexOf('\r') >= 0
            || trimmed.indexOf('\n') >= 0) {
            throw new InstallException(ERROR_CODE_INSTALL_INVALID_PATH, "离线语音模型源目录路径无效。");
        }

        String slashNormalized = trimmed.replace('\\', '/');
        for (String segment : slashNormalized.split("/")) {
            if ("..".equals(segment)) {
                throw new InstallException(ERROR_CODE_INSTALL_PATH_TRAVERSAL, "离线语音模型源目录路径不能包含上级目录跳转。");
            }
        }

        File rawSource = new File(trimmed);
        if (!rawSource.isAbsolute()) {
            throw new InstallException(ERROR_CODE_INSTALL_INVALID_PATH, "离线语音模型源目录必须是绝对路径。");
        }
        if (isSymbolicLinkSafe(rawSource)) {
            throw new InstallException(ERROR_CODE_INSTALL_SYMLINK_REJECTED, "离线语音模型源目录不能为符号链接。");
        }
        if (!rawSource.exists() || !rawSource.isDirectory()) {
            throw new InstallException(ERROR_CODE_INSTALL_INVALID_PATH, "离线语音模型源目录不存在或不是有效目录。");
        }

        final File canonicalSource;
        final File canonicalTarget;
        try {
            canonicalSource = rawSource.getCanonicalFile();
            canonicalTarget = targetDir.getCanonicalFile();
        } catch (IOException error) {
            throw new InstallException(ERROR_CODE_INSTALL_INVALID_PATH, "无法解析离线语音模型源目录路径。");
        }

        if (allowedRoots != null && !allowedRoots.isEmpty()) {
            File matchedRoot = findContainingAllowedRoot(canonicalSource, allowedRoots);
            if (matchedRoot == null) {
                throw new InstallException(
                    ERROR_CODE_INSTALL_OUTSIDE_ALLOWED_ROOTS,
                    "离线语音模型源目录不在应用允许的存储目录内。",
                    Collections.emptyList(),
                    canonicalSource.getAbsolutePath()
                );
            }
            verifyNoSymlinkBetween(matchedRoot, rawSource);
        }

        if (canonicalSource.equals(canonicalFilesDir)
            || isSameOrChild(canonicalTarget, canonicalSource)
            || isSameOrChild(canonicalSource, canonicalTarget)) {
            throw new InstallException(
                ERROR_CODE_INSTALL_SAME_DIRECTORY,
                "离线语音模型源目录不能与应用目标模型目录重叠。",
                Collections.emptyList(),
                canonicalTarget.getAbsolutePath()
            );
        }

        return resolveSourceModelDirectory(canonicalSource);
    }

    private static File resolveSourceModelDirectory(File canonicalSource) throws InstallException {
        checkRequiredFileSymlinks(canonicalSource);
        List<String> directMissing = findMissingModelFiles(canonicalSource);
        if (directMissing.isEmpty()) {
            return canonicalSource;
        }

        File nested = new File(canonicalSource, MODEL_NAME);
        if (nested.exists()) {
            if (isSymbolicLinkSafe(nested)) {
                throw new InstallException(
                    ERROR_CODE_INSTALL_SYMLINK_REJECTED,
                    "离线语音模型子目录不能为符号链接。",
                    Collections.emptyList(),
                    nested.getAbsolutePath()
                );
            }
            if (nested.isDirectory()) {
                try {
                    File canonicalNested = nested.getCanonicalFile();
                    if (!canonicalSource.equals(canonicalNested.getParentFile())) {
                        throw new InstallException(
                            ERROR_CODE_INSTALL_SYMLINK_REJECTED,
                            "离线语音模型子目录路径异常。",
                            Collections.emptyList(),
                            canonicalSource.getAbsolutePath()
                        );
                    }
                    checkRequiredFileSymlinks(canonicalNested);
                    List<String> nestedMissing = findMissingModelFiles(canonicalNested);
                    if (nestedMissing.isEmpty()) {
                        return canonicalNested;
                    }
                    throw new InstallException(
                        ERROR_CODE_INSTALL_MISSING_FILES,
                        "离线语音模型文件不完整（缺少: " + String.join(", ", nestedMissing) + "）。",
                        nestedMissing,
                        canonicalNested.getAbsolutePath()
                    );
                } catch (InstallException error) {
                    throw error;
                } catch (IOException error) {
                    throw new InstallException(ERROR_CODE_INSTALL_INVALID_PATH, "无法读取离线语音模型子目录。");
                }
            }
        }

        throw new InstallException(
            ERROR_CODE_INSTALL_MISSING_FILES,
            "离线语音模型文件不完整（缺少: " + String.join(", ", directMissing) + "）。",
            directMissing,
            canonicalSource.getAbsolutePath()
        );
    }

    private static void checkRequiredFileSymlinks(File directory) throws InstallException {
        for (String filename : REQUIRED_FILES) {
            File candidate = new File(directory, filename);
            if (isSymbolicLinkSafe(candidate)) {
                throw new InstallException(
                    ERROR_CODE_INSTALL_SYMLINK_REJECTED,
                    "离线语音模型文件不能为符号链接：" + filename,
                    Collections.singletonList(filename),
                    directory.getAbsolutePath()
                );
            }
        }
    }

    private static void verifyNoSymlinkBetween(File canonicalRoot, File rawDescendant) throws InstallException {
        Path normalizedRoot = canonicalRoot.toPath().toAbsolutePath().normalize();
        Path current = rawDescendant.toPath().toAbsolutePath().normalize();
        while (current != null && !current.equals(normalizedRoot)) {
            if (Files.isSymbolicLink(current)) {
                throw new InstallException(
                    ERROR_CODE_INSTALL_SYMLINK_REJECTED,
                    "离线语音模型源目录路径包含符号链接。",
                    Collections.emptyList(),
                    current.toString()
                );
            }
            Path parent = current.getParent();
            if (parent == null || parent.equals(current)) break;
            try {
                if (current.toFile().getCanonicalFile().equals(canonicalRoot)) break;
            } catch (IOException ignored) {
                break;
            }
            current = parent;
        }
    }

    private static File findContainingAllowedRoot(File canonicalCandidate, List<File> allowedRoots) {
        for (File root : allowedRoots) {
            if (root == null) continue;
            try {
                File canonicalRoot = root.getCanonicalFile();
                if (isSameOrChild(canonicalRoot, canonicalCandidate)) {
                    return canonicalRoot;
                }
            } catch (IOException ignored) {
                // Ignore unresolvable root entry.
            }
        }
        return null;
    }

    private static List<File> allowedInstallRoots(Context context) {
        List<File> roots = new ArrayList<>();
        if (context == null) return roots;
        addNonNull(roots, context.getFilesDir());
        addNonNull(roots, context.getCacheDir());
        addNonNull(roots, context.getNoBackupFilesDir());
        addNonNull(roots, context.getExternalFilesDir(null));
        addNonNull(roots, context.getExternalCacheDir());
        return roots;
    }

    private static void addNonNull(List<File> list, File candidate) {
        if (candidate != null) list.add(candidate);
    }

    private static boolean hasAllBundledAssets(AssetLookup bundledAssets) {
        if (bundledAssets == null) return false;
        for (String filename : REQUIRED_FILES) {
            try {
                if (!bundledAssets.exists(MODEL_DIR + "/" + filename)) return false;
            } catch (RuntimeException ignored) {
                return false;
            }
        }
        return true;
    }

    private static boolean isValidRegularModelFile(File canonicalParent, File candidate) {
        if (candidate == null || !candidate.exists() || !candidate.isFile() || candidate.length() <= 0L) {
            return false;
        }
        if (isSymbolicLinkSafe(candidate)) {
            return false;
        }
        try {
            File canonicalCandidate = candidate.getCanonicalFile();
            return canonicalParent.equals(canonicalCandidate.getParentFile());
        } catch (IOException | SecurityException ignored) {
            return false;
        }
    }

    private static boolean isSymbolicLinkSafe(File file) {
        try {
            return file != null && Files.isSymbolicLink(file.toPath());
        } catch (RuntimeException ignored) {
            return true;
        }
    }

    private static boolean isSameOrChild(File canonicalRoot, File canonicalCandidate) {
        if (canonicalRoot == null || canonicalCandidate == null) return false;
        String rootPath = canonicalRoot.getPath();
        String candidatePath = canonicalCandidate.getPath();
        if (candidatePath.equals(rootPath)) return true;
        String prefix = rootPath.endsWith(File.separator) ? rootPath : rootPath + File.separator;
        return candidatePath.startsWith(prefix);
    }

    private static void copyFileAtomically(File source, File destination) throws IOException {
        long expectedBytes = source.length();
        long copiedBytes = 0L;
        byte[] buffer = new byte[COPY_BUFFER_BYTES];
        try (
            FileInputStream input = new FileInputStream(source);
            FileOutputStream output = new FileOutputStream(destination)
        ) {
            int read;
            while ((read = input.read(buffer)) != -1) {
                output.write(buffer, 0, read);
                copiedBytes += read;
            }
            output.flush();
            output.getFD().sync();
        }
        if (copiedBytes != expectedBytes || destination.length() != expectedBytes) {
            throw new IOException("Copied size mismatch for " + destination.getName());
        }
    }

    private static void moveDirectoryAtomically(Path source, Path target) throws IOException {
        try {
            Files.move(source, target, StandardCopyOption.ATOMIC_MOVE);
        } catch (AtomicMoveNotSupportedException fallback) {
            Files.move(source, target);
        }
    }

    private static void deleteRecursively(File target) {
        if (target == null || !target.exists()) return;
        if (target.isDirectory() && !isSymbolicLinkSafe(target)) {
            File[] children = target.listFiles();
            if (children != null) {
                for (File child : children) deleteRecursively(child);
            }
        }
        target.delete();
    }

    static String combineTranscript(String committed, String current) {
        String left = committed == null ? "" : committed.trim();
        String right = current == null ? "" : current.trim();
        if (left.isEmpty()) return right;
        if (right.isEmpty()) return left;
        if (left.endsWith(right)) return left;
        if (right.startsWith(left)) return right;
        boolean latinBoundary = Character.isLetterOrDigit(left.charAt(left.length() - 1))
            && Character.isLetterOrDigit(right.charAt(0))
            && left.charAt(left.length() - 1) < 128
            && right.charAt(0) < 128;
        return left + (latinBoundary ? " " : "") + right;
    }

    static String modelType() {
        return "zipformer";
    }

    private boolean assetExists(String path) {
        if (path == null) return false;
        int slash = path.lastIndexOf('/');
        if (slash <= 0 || slash >= path.length() - 1) return false;
        AssetManager assets = context.getAssets();
        if (assets == null) return false;
        String directory = path.substring(0, slash);
        String filename = path.substring(slash + 1);
        try {
            String[] children = assets.list(directory);
            if (children == null) return false;
            for (String child : children) if (filename.equals(child)) return true;
            return false;
        } catch (IOException | RuntimeException ignored) {
            return false;
        }
    }

    private boolean isActive(Session session) {
        return activeSession == session && !session.cancelled.get();
    }

    private void postState(Session session, String state) {
        mainHandler.post(() -> {
            if (isActive(session)) session.listener.onState(state);
        });
    }

    private void postPartial(Session session, String text) {
        mainHandler.post(() -> {
            if (isActive(session)) session.listener.onPartial(text);
        });
    }

    private void postComplete(Session session, String text) {
        mainHandler.post(() -> {
            if (isActive(session)) {
                session.listener.onComplete(text);
                if (activeSession == session) activeSession = null;
            }
        });
    }

    private void postError(Session session, String message, String code) {
        mainHandler.post(() -> {
            if (isActive(session)) {
                session.listener.onError(message, code);
                if (activeSession == session) activeSession = null;
            }
        });
    }

    private void postMissingModelError(Session session, ModelStatus status) {
        String message = formatMissingModelMessage(status);
        mainHandler.post(() -> {
            if (isActive(session)) {
                session.listener.onMissingModel(message, ERROR_CODE_MODEL_MISSING, status);
                if (activeSession == session) activeSession = null;
            }
        });
    }
}
