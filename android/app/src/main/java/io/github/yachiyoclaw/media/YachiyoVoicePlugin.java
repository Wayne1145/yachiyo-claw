package io.github.yachiyoclaw.media;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognitionService;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import androidx.annotation.RequiresApi;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

@CapacitorPlugin(name = "YachiyoVoice", permissions = {
    @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
})
public class YachiyoVoicePlugin extends Plugin {
    private ActiveRecognition activeRecognition;
    private YachiyoOfflineAsrEngine offlineAsr;
    private TextToSpeech tts;
    private boolean ttsReady;
    private boolean ttsInitializing;
    private String activeTtsLanguageTag = "";
    private final java.util.List<PendingTtsRequest> pendingTtsInitQueue = new ArrayList<>();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService offlineAsrExecutor = Executors.newSingleThreadExecutor();
    private final Map<String, PluginCall> pendingSpeakCalls = new ConcurrentHashMap<>();
    private AudioManager voiceAudioManager;
    private AudioFocusRequest recognitionFocusRequest;
    private AudioFocusRequest ttsFocusRequest;

    private static final class PendingTtsRequest {
        private final PluginCall call;
        private final String text;
        private final String language;
        private final String utteranceId;

        private PendingTtsRequest(PluginCall call, String text, String language, String utteranceId) {
            this.call = call;
            this.text = text;
            this.language = language;
            this.utteranceId = utteranceId;
        }
    }

    private static final class ActiveRecognition {
        private final long id;
        private final PluginCall call;
        private final SpeechRecognizer recognizer;
        private final boolean offline;
        private YachiyoOfflineAsrEngine.Session offlineSession;
        private String latestText = "";
        private boolean stopRequested;
        private boolean settled;

        private ActiveRecognition(long id, PluginCall call, SpeechRecognizer recognizer, boolean offline) {
            this.id = id;
            this.call = call;
            this.recognizer = recognizer;
            this.offline = offline;
        }
    }

    private long nextRecognitionId = 1;

    @Override
    public void load() {
        offlineAsr = new YachiyoOfflineAsrEngine(getContext());
    }

    @PluginMethod
    public void getRecognitionStatus(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            boolean systemRecognitionAvailable = SpeechRecognizer.isRecognitionAvailable(getContext());
            YachiyoOfflineAsrEngine.ModelStatus offlineStatus = resolveOfflineStatus();
            boolean offlineAvailable = offlineStatus.available;
            boolean onDeviceAvailable = isOnDeviceRecognitionAvailable();
            Intent serviceIntent = new Intent(RecognitionService.SERVICE_INTERFACE);
            int serviceCount = getContext().getPackageManager().queryIntentServices(serviceIntent, 0).size();
            JSObject result = new JSObject();
            result.put("recognitionAvailable", offlineAvailable || systemRecognitionAvailable);
            result.put("offlineAvailable", offlineAvailable);
            result.put("offlineSource", offlineStatus.source);
            result.put("offlineDirectory", offlineStatus.directory);
            result.put("offlineMissingFiles", toJsArray(offlineStatus.missingFiles));
            result.put("systemRecognitionAvailable", systemRecognitionAvailable);
            result.put("onDeviceAvailable", onDeviceAvailable);
            result.put("serviceCount", serviceCount);
            result.put("listening", activeRecognition != null && !activeRecognition.settled);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void getOfflineAsrStatus(PluginCall call) {
        runOfflineIoTask(() -> call.resolve(toOfflineStatusJsObject(resolveOfflineStatus())));
    }

    @PluginMethod
    public void installOfflineAsrModel(PluginCall call) {
        String sourceDir = call.getString("sourceDir");
        runOfflineIoTask(() -> {
            YachiyoOfflineAsrEngine engine = offlineAsr;
            if (engine == null) {
                call.reject("离线语音识别引擎尚未初始化。", "offline_asr_unavailable");
                return;
            }
            try {
                YachiyoOfflineAsrEngine.ModelStatus installed = engine.installModel(sourceDir);
                call.resolve(toOfflineStatusJsObject(installed));
            } catch (YachiyoOfflineAsrEngine.InstallException error) {
                call.reject(error.getMessage(), error.code, buildInstallErrorData(error));
            } catch (RuntimeException error) {
                call.reject("离线语音模型安装失败。", YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_FAILED);
            }
        });
    }

    @PluginMethod
    public void startListening(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "microphonePermissionCallback");
            return;
        }
        beginListening(call);
    }

    @PermissionCallback
    private void microphonePermissionCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) beginListening(call);
        else call.reject("请授予麦克风权限后再使用语音输入。", "microphone_permission_denied");
    }

    private void beginListening(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if ("offline".equals(call.getString("engine", "offline"))) {
                beginOfflineListening(call);
                return;
            }
            if (!SpeechRecognizer.isRecognitionAvailable(getContext())) {
                call.reject("系统未安装或未启用语音识别服务，请安装语音服务或在语音设置中配置 ASR API。", "speech_service_unavailable");
                return;
            }
            cancelActiveRecognition("已开始新的语音识别。", "speech_recognition_replaced");
            boolean preferOnDevice = call.getBoolean("preferOnDevice", true);
            boolean canUseOnDevice = preferOnDevice && isOnDeviceRecognitionAvailable();
            final SpeechRecognizer recognizer;
            try {
                recognizer = canUseOnDevice
                    ? Api31SpeechRecognizer.createOnDevice(getContext())
                    : SpeechRecognizer.createSpeechRecognizer(getContext());
            } catch (RuntimeException error) {
                call.reject("无法启动系统语音识别服务。", "speech_recognizer_start_failed", error);
                return;
            }
            ActiveRecognition recognition = new ActiveRecognition(nextRecognitionId++, call, recognizer, false);
            activeRecognition = recognition;
            recognizer.setRecognitionListener(new RecognitionListener() {
                @Override public void onReadyForSpeech(Bundle params) { notifyRecognitionState(recognition, "listening"); }
                @Override public void onBeginningOfSpeech() { notifyRecognitionState(recognition, "speech"); }
                @Override public void onRmsChanged(float rmsdB) {}
                @Override public void onBufferReceived(byte[] buffer) {}
                @Override public void onEndOfSpeech() { notifyRecognitionState(recognition, "processing"); }
                @Override public void onPartialResults(Bundle partialResults) {
                    String text = firstRecognitionText(partialResults);
                    if (text.isEmpty() || !isCurrent(recognition)) return;
                    recognition.latestText = text;
                    JSObject value = new JSObject();
                    value.put("sessionId", recognition.id);
                    value.put("text", text);
                    notifyListeners("speechPartialResult", value);
                }
                @Override public void onEvent(int eventType, Bundle params) {}
                @Override public void onError(int error) {
                    if (!isCurrent(recognition)) return;
                    if ((recognition.stopRequested && error == SpeechRecognizer.ERROR_CLIENT)
                        || (error == SpeechRecognizer.ERROR_NO_MATCH && !recognition.latestText.isEmpty())) {
                        resolveRecognition(recognition, recognition.latestText);
                        return;
                    }
                    rejectRecognition(recognition, speechErrorMessage(error), speechErrorCode(error));
                }
                @Override public void onResults(Bundle results) {
                    String text = firstRecognitionText(results);
                    resolveRecognition(recognition, text.isEmpty() ? recognition.latestText : text);
                }
            });
            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, call.getString("language", "zh-CN"));
            intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
            intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3);
            intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, preferOnDevice);
            try {
                requestRecognitionAudioFocus();
                notifyRecognitionState(recognition, "starting");
                recognizer.startListening(intent);
            } catch (RuntimeException error) {
                rejectRecognition(recognition, "无法启动系统语音识别服务。", "speech_recognizer_start_failed");
            }
        });
    }

    private void beginOfflineListening(PluginCall call) {
        YachiyoOfflineAsrEngine.ModelStatus status = resolveOfflineStatus();
        if (offlineAsr == null || !status.available) {
            call.reject(
                YachiyoOfflineAsrEngine.formatMissingModelMessage(status),
                YachiyoOfflineAsrEngine.ERROR_CODE_MODEL_MISSING,
                buildMissingModelErrorData(status)
            );
            return;
        }
        cancelActiveRecognition("已开始新的语音识别。", "speech_recognition_replaced");
        requestRecognitionAudioFocus();
        ActiveRecognition recognition = new ActiveRecognition(nextRecognitionId++, call, null, true);
        activeRecognition = recognition;
        recognition.offlineSession = offlineAsr.start(new YachiyoOfflineAsrEngine.Listener() {
            @Override public void onState(String state) {
                notifyRecognitionState(recognition, state);
            }

            @Override public void onPartial(String text) {
                if (!isCurrent(recognition) || text.isEmpty()) return;
                recognition.latestText = text;
                JSObject value = new JSObject();
                value.put("sessionId", recognition.id);
                value.put("text", text);
                notifyListeners("speechPartialResult", value);
            }

            @Override public void onComplete(String text) {
                resolveRecognition(recognition, text.isEmpty() ? recognition.latestText : text);
            }

            @Override public void onError(String message, String code) {
                rejectRecognition(recognition, message, code);
            }

            @Override public void onMissingModel(
                String message,
                String code,
                YachiyoOfflineAsrEngine.ModelStatus missingStatus
            ) {
                rejectRecognition(recognition, message, code, buildMissingModelErrorData(missingStatus));
            }
        });
    }

    private YachiyoOfflineAsrEngine.ModelStatus resolveOfflineStatus() {
        YachiyoOfflineAsrEngine engine = offlineAsr;
        if (engine != null) return engine.getModelStatus();
        File filesDir = getContext() != null ? getContext().getFilesDir() : null;
        return YachiyoOfflineAsrEngine.resolveModelStatus(filesDir, path -> false);
    }

    private void runOfflineIoTask(Runnable task) {
        try {
            offlineAsrExecutor.execute(task);
        } catch (RejectedExecutionException ignored) {
            task.run();
        }
    }

    private static JSArray toJsArray(List<String> values) {
        JSArray array = new JSArray();
        if (values != null) {
            for (String item : values) array.put(item);
        }
        return array;
    }

    private static JSObject toOfflineStatusJsObject(YachiyoOfflineAsrEngine.ModelStatus status) {
        JSObject result = new JSObject();
        result.put("available", status.available);
        result.put("source", status.source);
        result.put("directory", status.directory);
        result.put("missingFiles", toJsArray(status.missingFiles));
        return result;
    }

    private static JSObject buildMissingModelErrorData(YachiyoOfflineAsrEngine.ModelStatus status) {
        JSObject data = new JSObject();
        data.put("code", YachiyoOfflineAsrEngine.ERROR_CODE_MODEL_MISSING);
        data.put("source", status != null ? status.source : YachiyoOfflineAsrEngine.SOURCE_MISSING);
        data.put("directory", status != null ? status.directory : "");
        data.put("modelId", YachiyoOfflineAsrEngine.MODEL_NAME);
        data.put("requiredFiles", toJsArray(YachiyoOfflineAsrEngine.REQUIRED_FILES));
        data.put(
            "missingFiles",
            toJsArray(status != null ? status.missingFiles : YachiyoOfflineAsrEngine.REQUIRED_FILES)
        );
        return data;
    }

    private static JSObject buildInstallErrorData(YachiyoOfflineAsrEngine.InstallException error) {
        JSObject data = new JSObject();
        data.put("code", error.code);
        data.put("directory", error.directory);
        data.put("modelId", YachiyoOfflineAsrEngine.MODEL_NAME);
        data.put("requiredFiles", toJsArray(YachiyoOfflineAsrEngine.REQUIRED_FILES));
        data.put("missingFiles", toJsArray(error.missingFiles));
        return data;
    }

    @PluginMethod public void stopListening(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            ActiveRecognition recognition = activeRecognition;
            if (recognition != null && !recognition.settled) {
                recognition.stopRequested = true;
                if (recognition.offline) {
                    if (recognition.offlineSession != null) recognition.offlineSession.stop();
                    notifyRecognitionState(recognition, "processing");
                    call.resolve();
                    return;
                }
                try {
                    recognition.recognizer.stopListening();
                    notifyRecognitionState(recognition, "processing");
                    mainHandler.postDelayed(() -> {
                        if (isCurrent(recognition) && recognition.stopRequested) {
                            resolveRecognition(recognition, recognition.latestText);
                        }
                    }, 2000);
                } catch (RuntimeException error) {
                    resolveRecognition(recognition, recognition.latestText);
                }
            }
            call.resolve();
        });
    }

    private boolean isCurrent(ActiveRecognition recognition) {
        return activeRecognition == recognition && !recognition.settled;
    }

    private boolean isOnDeviceRecognitionAvailable() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false;
        try {
            return Api31SpeechRecognizer.isOnDeviceAvailable(getContext());
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private static final class Api31SpeechRecognizer {
        private static boolean isOnDeviceAvailable(android.content.Context context) {
            return SpeechRecognizer.isOnDeviceRecognitionAvailable(context);
        }

        private static SpeechRecognizer createOnDevice(android.content.Context context) {
            return SpeechRecognizer.createOnDeviceSpeechRecognizer(context);
        }
    }

    private static String firstRecognitionText(Bundle results) {
        if (results == null) return "";
        ArrayList<String> matches = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        return matches == null || matches.isEmpty() || matches.get(0) == null ? "" : matches.get(0).trim();
    }

    private void notifyRecognitionState(ActiveRecognition recognition, String state) {
        if (!isCurrent(recognition)) return;
        JSObject value = new JSObject();
        value.put("sessionId", recognition.id);
        value.put("active", !"finished".equals(state));
        value.put("state", state);
        notifyListeners("speechRecognitionStateChanged", value);
    }

    private void resolveRecognition(ActiveRecognition recognition, String text) {
        if (!isCurrent(recognition)) return;
        recognition.settled = true;
        JSObject value = new JSObject();
        value.put("text", text == null ? "" : text.trim());
        recognition.call.resolve(value);
        disposeRecognition(recognition);
    }

    private void rejectRecognition(ActiveRecognition recognition, String message, String code) {
        rejectRecognition(recognition, message, code, null);
    }

    private void rejectRecognition(ActiveRecognition recognition, String message, String code, JSObject data) {
        if (!isCurrent(recognition)) return;
        recognition.settled = true;
        if (data != null) recognition.call.reject(message, code, data);
        else recognition.call.reject(message, code);
        disposeRecognition(recognition);
    }

    private void disposeRecognition(ActiveRecognition recognition) {
        if (activeRecognition == recognition) {
            activeRecognition = null;
            abandonRecognitionAudioFocus();
        }
        if (recognition.offline) {
            if (recognition.offlineSession != null) recognition.offlineSession.cancel();
            recognition.offlineSession = null;
            notifyFinished(recognition);
            return;
        }
        try {
            recognition.recognizer.cancel();
        } catch (RuntimeException ignored) {
            // Some vendor recognizers throw while already shutting down.
        }
        recognition.recognizer.destroy();
        notifyFinished(recognition);
    }

    private void notifyFinished(ActiveRecognition recognition) {
        JSObject state = new JSObject();
        state.put("sessionId", recognition.id);
        state.put("active", false);
        state.put("state", "finished");
        notifyListeners("speechRecognitionStateChanged", state);
    }

    private void cancelActiveRecognition(String message, String code) {
        ActiveRecognition recognition = activeRecognition;
        if (recognition == null || recognition.settled) return;
        recognition.settled = true;
        recognition.call.reject(message, code);
        disposeRecognition(recognition);
    }

    static String speechErrorCode(int error) {
        switch (error) {
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT: return "speech_network_timeout";
            case SpeechRecognizer.ERROR_NETWORK: return "speech_network_error";
            case SpeechRecognizer.ERROR_AUDIO: return "speech_audio_error";
            case SpeechRecognizer.ERROR_SERVER: return "speech_server_error";
            case SpeechRecognizer.ERROR_CLIENT: return "speech_client_error";
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: return "speech_timeout";
            case SpeechRecognizer.ERROR_NO_MATCH: return "speech_no_match";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY: return "speech_recognizer_busy";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS: return "speech_permission_denied";
            case 10: return "speech_too_many_requests";
            case 11: return "speech_server_disconnected";
            case 12: return "speech_language_not_supported";
            case 13: return "speech_language_unavailable";
            default: return "speech_recognition_error_" + error;
        }
    }

    static String speechErrorMessage(int error) {
        switch (error) {
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT: return "语音识别网络连接超时。";
            case SpeechRecognizer.ERROR_NETWORK: return "语音识别服务无法连接网络。";
            case SpeechRecognizer.ERROR_AUDIO: return "无法读取麦克风音频。";
            case SpeechRecognizer.ERROR_SERVER: return "语音识别服务暂时不可用。";
            case SpeechRecognizer.ERROR_CLIENT: return "语音识别被系统中断，请重试。";
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: return "没有检测到语音，请重试。";
            case SpeechRecognizer.ERROR_NO_MATCH: return "没有识别出清晰的语音。";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY: return "语音识别服务正忙，请稍后重试。";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS: return "请授予麦克风权限后再使用语音输入。";
            case 10: return "语音识别请求过于频繁，请稍后重试。";
            case 11: return "语音识别服务连接已断开。";
            case 12: return "当前语音识别服务不支持所选语言。";
            case 13: return "所选语言的离线识别模型尚未下载。";
            default: return "语音识别失败（错误 " + error + "）。";
        }
    }

    static Locale resolveTtsLocale(String languageTag) {
        if (languageTag != null) {
            String trimmed = languageTag.trim().replace('_', '-');
            if (!trimmed.isEmpty()) {
                Locale parsed = Locale.forLanguageTag(trimmed);
                if (parsed != null && !parsed.getLanguage().isEmpty() && !"und".equals(parsed.getLanguage())) {
                    return parsed;
                }
            }
        }
        Locale deviceLocale = Locale.getDefault();
        return deviceLocale != null ? deviceLocale : Locale.SIMPLIFIED_CHINESE;
    }

    @PluginMethod public void speak(PluginCall call) {
        String text = call.getString("text", "").trim();
        if (text.isEmpty()) { call.resolve(); return; }
        String language = call.getString("language", "");
        String requestedId = call.getString("utteranceId", "");
        String utteranceId = requestedId != null && !requestedId.trim().isEmpty()
            ? requestedId.trim()
            : "yachiyo-" + System.nanoTime();
        android.app.Activity activity = getActivity();
        if (activity == null) {
            call.reject("tts_activity_unavailable");
            return;
        }
        activity.runOnUiThread(() -> ensureTts(call, text, language, utteranceId));
    }

    private void ensureTts(PluginCall call, String text, String language, String utteranceId) {
        if (tts != null && ttsReady) {
            speakNow(call, text, language, utteranceId);
            return;
        }
        pendingTtsInitQueue.add(new PendingTtsRequest(call, text, language, utteranceId));
        if (ttsInitializing) {
            return;
        }
        ttsInitializing = true;
        ttsReady = false;
        activeTtsLanguageTag = "";
        final TextToSpeech[] holder = new TextToSpeech[1];
        TextToSpeech created = new TextToSpeech(getContext(), status -> mainHandler.post(() -> {
            TextToSpeech engine = holder[0];
            if (tts != engine) {
                if (engine != null) {
                    try { engine.shutdown(); } catch (RuntimeException ignored) {}
                }
                return;
            }
            ttsInitializing = false;
            ArrayList<PendingTtsRequest> queued = new ArrayList<>(pendingTtsInitQueue);
            pendingTtsInitQueue.clear();
            if (status != TextToSpeech.SUCCESS) {
                ttsReady = false;
                tts = null;
                if (engine != null) {
                    try { engine.shutdown(); } catch (RuntimeException ignored) {}
                }
                for (PendingTtsRequest item : queued) {
                    item.call.reject("tts_initialization_failed");
                }
                return;
            }
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) {
                    JSObject state = new JSObject();
                    state.put("active", true);
                    state.put("utteranceId", id);
                    notifyListeners("ttsStateChanged", state);
                }

                @Override public void onRangeStart(String id, int start, int end, int frame) {
                    JSObject range = new JSObject();
                    range.put("utteranceId", id);
                    range.put("start", start);
                    range.put("end", end);
                    range.put("frame", frame);
                    notifyListeners("ttsRangeStart", range);
                }

                @Override public void onDone(String id) {
                    finishSpeaking(id, null);
                }

                @Override public void onError(String id) {
                    finishSpeaking(id, "tts_playback_failed");
                }

                @Override public void onError(String id, int errorCode) {
                    finishSpeaking(id, "tts_playback_failed_" + errorCode);
                }

                @Override public void onStop(String id, boolean interrupted) {
                    finishSpeaking(id, null);
                }
            });
            ttsReady = true;
            for (PendingTtsRequest item : queued) {
                speakNow(item.call, item.text, item.language, item.utteranceId);
            }
        }));
        holder[0] = created;
        tts = created;
    }

    private static boolean isTtsLanguageAvailable(int status) {
        return status != TextToSpeech.LANG_MISSING_DATA && status != TextToSpeech.LANG_NOT_SUPPORTED;
    }

    private void applyTtsLanguage(String language) {
        Locale target = resolveTtsLocale(language);
        String tag = target.toLanguageTag();
        if (tag.equals(activeTtsLanguageTag)) return;
        int status = tts.setLanguage(target);
        if (isTtsLanguageAvailable(status)) {
            activeTtsLanguageTag = tag;
            return;
        }
        // Never cache a failed requested tag; record only the fallback locale that actually succeeded.
        Locale fallback = Locale.getDefault();
        if (fallback != null && !fallback.equals(target)) {
            status = tts.setLanguage(fallback);
            if (isTtsLanguageAvailable(status)) {
                activeTtsLanguageTag = fallback.toLanguageTag();
                return;
            }
        }
        status = tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
        activeTtsLanguageTag = isTtsLanguageAvailable(status) ? Locale.SIMPLIFIED_CHINESE.toLanguageTag() : "";
    }

    private void speakNow(PluginCall call, String text, String language, String utteranceId) {
        applyTtsLanguage(language);
        requestTtsAudioFocus();
        pendingSpeakCalls.put(utteranceId, call);
        int result = tts.speak(text, TextToSpeech.QUEUE_ADD, null, utteranceId);
        if (result == TextToSpeech.ERROR) finishSpeaking(utteranceId, "tts_enqueue_failed");
    }

    private void finishSpeaking(String utteranceId, String error) {
        PluginCall pendingCall = pendingSpeakCalls.remove(utteranceId);
        if (pendingCall != null) {
            if (error == null) pendingCall.resolve();
            else pendingCall.reject(error);
        }
        if (pendingSpeakCalls.isEmpty() && pendingTtsInitQueue.isEmpty()) {
            abandonTtsAudioFocus();
        }
        JSObject state = new JSObject();
        state.put("active", false);
        state.put("utteranceId", utteranceId);
        notifyListeners("ttsStateChanged", state);
    }

    private AudioManager resolveAudioManager() {
        if (voiceAudioManager == null && getContext() != null) {
            voiceAudioManager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        }
        return voiceAudioManager;
    }

    private void requestRecognitionAudioFocus() {
        AudioManager manager = resolveAudioManager();
        if (manager == null) return;
        abandonRecognitionAudioFocus();
        try {
            AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
            AudioFocusRequest request = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                .setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener(focusChange -> {
                    if (focusChange == AudioManager.AUDIOFOCUS_LOSS
                        || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                        cancelActiveRecognition("语音识别被其他音频中断。", "speech_audio_focus_lost");
                    }
                }, mainHandler)
                .build();
            int granted = manager.requestAudioFocus(request);
            if (granted == AudioManager.AUDIOFOCUS_REQUEST_GRANTED || granted == AudioManager.AUDIOFOCUS_REQUEST_DELAYED) {
                recognitionFocusRequest = request;
            }
        } catch (RuntimeException ignored) {
            // AudioFocus is best-effort on restricted OEM builds.
        }
    }

    private void abandonRecognitionAudioFocus() {
        AudioManager manager = voiceAudioManager;
        AudioFocusRequest request = recognitionFocusRequest;
        recognitionFocusRequest = null;
        if (manager != null && request != null) {
            try { manager.abandonAudioFocusRequest(request); } catch (RuntimeException ignored) {}
        }
    }

    private void requestTtsAudioFocus() {
        AudioManager manager = resolveAudioManager();
        if (manager == null || ttsFocusRequest != null) return;
        try {
            AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
            AudioFocusRequest request = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener(focusChange -> {
                    if (focusChange == AudioManager.AUDIOFOCUS_LOSS
                        || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                        if (tts != null && ttsReady) {
                            try { tts.stop(); } catch (RuntimeException ignored) {}
                        }
                        resolvePendingSpeech();
                        abandonTtsAudioFocus();
                        JSObject state = new JSObject();
                        state.put("active", false);
                        notifyListeners("ttsStateChanged", state);
                    }
                }, mainHandler)
                .build();
            int granted = manager.requestAudioFocus(request);
            if (granted == AudioManager.AUDIOFOCUS_REQUEST_GRANTED || granted == AudioManager.AUDIOFOCUS_REQUEST_DELAYED) {
                ttsFocusRequest = request;
            }
        } catch (RuntimeException ignored) {
            // Best-effort AudioFocus acquisition.
        }
    }

    private void abandonTtsAudioFocus() {
        AudioManager manager = voiceAudioManager;
        AudioFocusRequest request = ttsFocusRequest;
        ttsFocusRequest = null;
        if (manager != null && request != null) {
            try { manager.abandonAudioFocusRequest(request); } catch (RuntimeException ignored) {}
        }
    }

    private void resolvePendingSpeech() {
        for (PendingTtsRequest item : new ArrayList<>(pendingTtsInitQueue)) {
            item.call.resolve();
        }
        pendingTtsInitQueue.clear();
        for (Map.Entry<String, PluginCall> entry : pendingSpeakCalls.entrySet()) {
            PluginCall pendingCall = pendingSpeakCalls.remove(entry.getKey());
            if (pendingCall != null) pendingCall.resolve();
        }
    }

    @PluginMethod public void stopSpeaking(PluginCall call) {
        mainHandler.post(() -> {
            if (tts != null && ttsReady) tts.stop();
            resolvePendingSpeech();
            abandonTtsAudioFocus();
            JSObject state = new JSObject();
            state.put("active", false);
            notifyListeners("ttsStateChanged", state);
            call.resolve();
        });
    }
    @Override protected void handleOnDestroy() {
        cancelActiveRecognition("语音识别已停止。", "speech_recognition_cancelled");
        abandonRecognitionAudioFocus();
        abandonTtsAudioFocus();
        offlineAsrExecutor.shutdownNow();
        if (offlineAsr != null) { offlineAsr.close(); offlineAsr = null; }
        resolvePendingSpeech();
        ttsReady = false;
        ttsInitializing = false;
        if (tts != null) { tts.stop(); tts.shutdown(); tts = null; }
        super.handleOnDestroy();
    }
}
