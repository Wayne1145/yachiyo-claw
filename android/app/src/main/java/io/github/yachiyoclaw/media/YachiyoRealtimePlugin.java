package io.github.yachiyoclaw.media;

import android.Manifest;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONObject;

/** Authenticated WSS + native PCM. Long-lived keys are never put in a URL or WebView subprotocol. */
@CapacitorPlugin(name = "YachiyoRealtime", permissions = @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }))
public final class YachiyoRealtimePlugin extends Plugin {
    private static final int MAX_RMS_QUEUE_SIZE = 128;
    private static final long RMS_POLL_INTERVAL_MS = 33L;
    /** Up to ~5.8 minutes of 24kHz mono PCM16 buffered before dropping oldest packets instead of disconnecting. */
    static final int MAX_QUEUED_AUDIO_BYTES = 16 * 1024 * 1024;

    private static final class PcmPacket {
        final byte[] pcm;
        final String item;
        final int active;
        final int epoch;

        PcmPacket(byte[] pcm, String item, int active, int epoch) {
            this.pcm = pcm;
            this.item = item;
            this.active = active;
            this.epoch = epoch;
        }
    }

    private static final class RmsFrame {
        final long startFrame;
        final long endFrame;
        final double level;

        RmsFrame(long startFrame, long endFrame, double level) {
            this.startFrame = startFrame;
            this.endFrame = endFrame;
            this.level = level;
        }
    }

    private final OkHttpClient client = new OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS).pingInterval(20, TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).build();
    private final ExecutorService playback = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicInteger queuedAudio = new AtomicInteger();
    private final Object audioQueueLock = new Object();
    private final ArrayDeque<PcmPacket> audioQueue = new ArrayDeque<>();
    private boolean playbackDraining;
    private final Object trackLock = new Object();
    private final ArrayDeque<RmsFrame> rmsQueue = new ArrayDeque<>();
    private volatile WebSocket socket;
    private volatile AudioRecord recorder;
    private volatile AudioTrack track;
    private volatile boolean listening;
    private volatile boolean muted;
    private volatile boolean microphoneMuted;
    private volatile boolean focusInterrupted;
    private volatile boolean ducked;
    private volatile boolean bluetoothScoStarted;
    private volatile int generation;
    private final AtomicInteger playbackGeneration = new AtomicInteger();
    private volatile String connectionId = "";
    private PluginCall pendingConnect;
    private int inputRate = 24000;
    private int outputRate = 24000;
    private long framesWritten;
    private boolean playbackSpeaking;
    private boolean rmsPolling;
    private Runnable activeRmsPoller;
    private volatile String audioItem = "";
    private volatile long itemStartFrames;
    private volatile AcousticEchoCanceler echo;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private AudioDeviceCallback audioDeviceCallback;
    private int previousAudioMode;
    private boolean previousSpeakerphone;

    @PluginMethod public void connect(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) { requestPermissionForAlias("microphone", call, "permissionResult"); return; }
        connectAuthorized(call);
    }

    @PermissionCallback private void permissionResult(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) call.reject("realtime_microphone_permission_denied");
        else connectAuthorized(call);
    }

    private synchronized void connectAuthorized(PluginCall call) {
        String endpoint = call.getString("endpoint", "");
        String key = call.getString("apiKey", "");
        String id = call.getString("connectionId", "");
        JSObject update = call.getObject("sessionUpdate");
        try {
            java.net.URI uri = new java.net.URI(endpoint);
            if (!"wss".equals(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null || uri.getFragment() != null || key.isBlank() || id.isBlank() || update == null) { call.reject("realtime_configuration_invalid"); return; }
        } catch (Exception error) { call.reject("realtime_configuration_invalid"); return; }
        disconnectInternal();
        connectionId = id;
        inputRate = call.getInt("inputRate", 24000);
        outputRate = call.getInt("outputRate", 24000);
        if ((inputRate != 16000 && inputRate != 24000) || outputRate != 24000) { call.reject("realtime_sample_rate_unsupported"); return; }
        int active = generation;
        pendingConnect = call;
        Request.Builder request = new Request.Builder().url(endpoint).header("Authorization", "Bearer " + key);
        if (call.getBoolean("betaHeader", false)) request.header("OpenAI-Beta", "realtime=v1");
        muted = call.getBoolean("muted", false);
        microphoneMuted = call.getBoolean("microphoneMuted", false);
        socket = client.newWebSocket(request.build(), new WebSocketListener() {
            private boolean opened;
            @Override public void onOpen(WebSocket ws, Response response) {
                PluginCall toResolve;
                synchronized (YachiyoRealtimePlugin.this) {
                    if (active != generation) { ws.cancel(); return; }
                    opened = true;
                    toResolve = pendingConnect;
                    pendingConnect = null;
                }
                ws.send(update.toString());
                if (toResolve != null) toResolve.resolve(new JSObject().put("connected", true));
            }
            @Override public void onMessage(WebSocket ws, String text) {
                if (active != generation) return;
                try {
                    if (text.length() > 2 * 1024 * 1024) throw new IllegalStateException("event_too_large");
                    JSONObject event = new JSONObject(text);
                    String type = event.optString("type");
                    if ("response.audio.delta".equals(type) || "response.output_audio.delta".equals(type)) {
                        String item = event.optString("item_id");
                        playAudio(event.optString("delta"), item, active);
                        return;
                    }
                    if ("input_audio_buffer.speech_started".equals(type)) {
                        AudioTrack output = track;
                        if (output != null && !audioItem.isEmpty()) {
                            try {
                                long heard = Integer.toUnsignedLong(output.getPlaybackHeadPosition());
                                long totalWritten;
                                synchronized (rmsQueue) { totalWritten = framesWritten; }
                                if (heard < totalWritten) {
                                    ws.send(new JSONObject().put("type", "conversation.item.truncate").put("item_id", audioItem).put("content_index", 0).put("audio_end_ms", Math.max(0, heard - itemStartFrames) * 1000 / outputRate).toString());
                                }
                            } catch (RuntimeException ignored) {
                                // Ignore concurrent AudioTrack release races during interruption truncation.
                            }
                        }
                        interruptPlayback();
                    }
                    notifyListeners("realtimeEvent", new JSObject().put("connectionId", id).put("event", new JSObject(text)));
                } catch (Exception error) { emitState("error", "realtime_event_invalid"); }
            }
            @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
                PluginCall toReject = null;
                String message = "realtime_connection_failed" + (response == null ? "" : ": HTTP " + response.code());
                synchronized (YachiyoRealtimePlugin.this) {
                    if (active != generation) return;
                    if (!opened && pendingConnect != null) {
                        toReject = pendingConnect;
                        pendingConnect = null;
                    }
                }
                if (toReject != null) toReject.reject(message);
                emitState("error", message);
                disconnectInternal();
            }
            @Override public void onClosed(WebSocket ws, int code, String reason) {
                if (active != generation) return;
                emitState("disconnected", "");
                disconnectInternal();
            }
        });
    }

    private static boolean isExternalCommunicationOutput(int type) {
        return type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
            type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
            type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
            type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
            type == AudioDeviceInfo.TYPE_USB_HEADSET ||
            type == AudioDeviceInfo.TYPE_USB_DEVICE ||
            type == AudioDeviceInfo.TYPE_HEARING_AID ||
            (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                (type == AudioDeviceInfo.TYPE_BLE_HEADSET || type == AudioDeviceInfo.TYPE_BLE_SPEAKER));
    }

    private void applyCommunicationRoute(AudioManager manager) {
        if (manager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            AudioDeviceInfo preferredExternal = null;
            AudioDeviceInfo builtinSpeaker = null;
            for (AudioDeviceInfo device : manager.getAvailableCommunicationDevices()) {
                int type = device.getType();
                if (isExternalCommunicationOutput(type) && preferredExternal == null) {
                    preferredExternal = device;
                } else if (type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER && builtinSpeaker == null) {
                    builtinSpeaker = device;
                }
            }
            AudioDeviceInfo target = preferredExternal != null ? preferredExternal : builtinSpeaker;
            if (target != null) {
                try { manager.setCommunicationDevice(target); } catch (RuntimeException ignored) {}
            }
            return;
        }
        boolean hasBluetoothSco = false;
        boolean hasExternalNonSco = false;
        for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            int type = device.getType();
            if (type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) {
                hasBluetoothSco = true;
            } else if (isExternalCommunicationOutput(type)) {
                hasExternalNonSco = true;
            }
        }
        if (hasBluetoothSco && !hasExternalNonSco && manager.isBluetoothScoAvailableOffCall()) {
            manager.setSpeakerphoneOn(false);
            if (!bluetoothScoStarted) {
                try {
                    manager.startBluetoothSco();
                    manager.setBluetoothScoOn(true);
                    bluetoothScoStarted = true;
                } catch (RuntimeException ignored) {}
            }
        } else {
            if (bluetoothScoStarted) {
                try {
                    manager.setBluetoothScoOn(false);
                    manager.stopBluetoothSco();
                } catch (RuntimeException ignored) {}
                bluetoothScoStarted = false;
            }
            manager.setSpeakerphoneOn(!hasExternalNonSco && !hasBluetoothSco);
        }
    }

    @PluginMethod public synchronized void startMicrophone(PluginCall call) {
        if (!matches(call) || socket == null) { call.reject("realtime_not_connected"); return; }
        if (listening) { call.resolve(); return; }
        if (getPermissionState("microphone") != PermissionState.GRANTED) { call.reject("realtime_microphone_permission_denied"); return; }
        AudioRecord createdRecorder = null;
        AcousticEchoCanceler createdEcho = null;
        boolean micThreadStarted = false;
        try {
            int minimum = AudioRecord.getMinBufferSize(inputRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (minimum <= 0) throw new IllegalStateException();
            createdRecorder = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, inputRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(minimum * 2, inputRate / 5));
            if (createdRecorder.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException();
            recorder = createdRecorder;
            focusInterrupted = false;
            ducked = false;
            audioManager = (AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
            if (audioManager != null) {
                previousAudioMode = audioManager.getMode();
                previousSpeakerphone = audioManager.isSpeakerphoneOn();
                AudioAttributes focusAttrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build();
                final int focusGeneration = generation;
                AudioManager.OnAudioFocusChangeListener focusListener = focusChange -> {
                    if (focusGeneration != generation) return;
                    if (focusChange == AudioManager.AUDIOFOCUS_LOSS) {
                        focusInterrupted = true;
                        ducked = false;
                        emitState("disconnected", "realtime_audio_focus_lost");
                        disconnectInternal(false);
                    } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                        focusInterrupted = true;
                        ducked = false;
                        interruptPlayback();
                    } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
                        // Notification ding: gently duck output volume without killing AI speech or muting microphone.
                        ducked = true;
                        applyTrackVolume(track, 0.25f);
                    } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
                        focusInterrupted = false;
                        ducked = false;
                        applyTrackVolume(track, 1.0f);
                        applyCommunicationRoute(audioManager);
                    }
                };
                audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                    .setAudioAttributes(focusAttrs)
                    .setOnAudioFocusChangeListener(focusListener, main)
                    .setWillPauseWhenDucked(false)
                    .build();
                int focusResult = audioManager.requestAudioFocus(audioFocusRequest);
                if (focusResult == AudioManager.AUDIOFOCUS_REQUEST_DELAYED) {
                    focusInterrupted = true;
                } else if (focusResult != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                    if (createdRecorder != null) {
                        try { createdRecorder.release(); } catch (RuntimeException ignored) {}
                        if (recorder == createdRecorder) recorder = null;
                    }
                    audioFocusRequest = null;
                    audioManager = null;
                    call.reject("realtime_audio_focus_denied");
                    return;
                }
                audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                applyCommunicationRoute(audioManager);
                audioDeviceCallback = new AudioDeviceCallback() {
                    @Override public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {
                        if (focusGeneration == generation) applyCommunicationRoute(audioManager);
                    }
                    @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {
                        if (focusGeneration == generation) applyCommunicationRoute(audioManager);
                    }
                };
                audioManager.registerAudioDeviceCallback(audioDeviceCallback, main);
            }
            if (AcousticEchoCanceler.isAvailable()) {
                createdEcho = AcousticEchoCanceler.create(createdRecorder.getAudioSessionId());
                if (createdEcho != null) {
                    createdEcho.setEnabled(true);
                    echo = createdEcho;
                }
            }
            createdRecorder.startRecording();
            listening = true;
            final int active = generation;
            final AudioRecord owned = createdRecorder;
            final AcousticEchoCanceler ownedEcho = createdEcho;
            Thread micThread = new Thread(() -> {
                byte[] buffer = new byte[inputRate / 25]; // 20 ms mono PCM16.
                long lastLevelAt = 0;
                try {
                    while (listening && active == generation) {
                        int n = owned.read(buffer, 0, buffer.length);
                        if (n <= 0) {
                            if (!listening || active != generation) break;
                            throw new IllegalStateException();
                        }
                        // Muting or transient audio-focus interruption drops captured audio without uploading zero PCM16.
                        if (microphoneMuted || focusInterrupted) {
                            continue;
                        }
                        long now = android.os.SystemClock.elapsedRealtime();
                        if (now - lastLevelAt >= 100) {
                            double squares = 0;
                            for (int i = 0; i + 1 < n; i += 2) {
                                double sample = (short) ((buffer[i] & 255) | (buffer[i + 1] << 8)) / 32768.0;
                                squares += sample * sample;
                            }
                            double rms = Math.sqrt(squares / Math.max(1, n / 2));
                            double level = Math.max(0, Math.min(1, (20 * Math.log10(Math.max(rms, 0.000001)) + 60) / 60));
                            notifyListeners("realtimeLevel", new JSObject().put("connectionId", connectionId).put("level", level));
                            lastLevelAt = now;
                        }
                        WebSocket ws = socket;
                        if (ws == null || ws.queueSize() > 1024 * 1024) throw new IllegalStateException();
                        ws.send(new JSONObject().put("type", "input_audio_buffer.append").put("audio", Base64.encodeToString(Arrays.copyOf(buffer, n), Base64.NO_WRAP)).toString());
                    }
                } catch (Exception error) {
                    if (listening && active == generation) {
                        emitState("error", "realtime_audio_input_failed");
                        disconnectInternal(false);
                    }
                } finally {
                    // Release AudioRecord & AEC exclusively from the reader thread after read() exits to avoid HAL crashes.
                    try { owned.stop(); } catch (RuntimeException ignored) {}
                    try { owned.release(); } catch (RuntimeException ignored) {}
                    if (ownedEcho != null) {
                        try { ownedEcho.release(); } catch (RuntimeException ignored) {}
                    }
                    if (recorder == owned) recorder = null;
                    if (echo == ownedEcho) echo = null;
                }
            }, "yachiyo-realtime-mic");
            micThread.start();
            micThreadStarted = true;
            call.resolve();
        } catch (RuntimeException error) {
            if (!micThreadStarted) {
                if (createdRecorder != null) {
                    try { createdRecorder.stop(); } catch (RuntimeException ignored) {}
                    try { createdRecorder.release(); } catch (RuntimeException ignored) {}
                    if (recorder == createdRecorder) recorder = null;
                }
                if (createdEcho != null) {
                    try { createdEcho.release(); } catch (RuntimeException ignored) {}
                    if (echo == createdEcho) echo = null;
                }
            }
            disconnectInternal(false);
            call.reject("realtime_microphone_unavailable");
        }
    }

    @PluginMethod public void sendEvent(PluginCall call) {
        JSObject event = call.getObject("event");
        WebSocket ws = socket;
        if (!matches(call) || ws == null || ws.queueSize() > 2 * 1024 * 1024 || event == null || event.toString().length() > 2 * 1024 * 1024 || !ws.send(event.toString())) { call.reject("realtime_send_failed"); return; }
        call.resolve();
    }

    @PluginMethod public void setMuted(PluginCall call) { if (matches(call)) { muted = call.getBoolean("muted", false); if (muted) interruptPlayback(); } call.resolve(); }
    @PluginMethod public void setMicrophoneMuted(PluginCall call) {
        if (matches(call)) {
            microphoneMuted = call.getBoolean("muted", false);
            if (microphoneMuted) {
                WebSocket ws = socket;
                if (ws != null) ws.send("{\"type\":\"input_audio_buffer.clear\"}");
                notifyListeners("realtimeLevel", new JSObject().put("connectionId", connectionId).put("level", 0));
            }
        }
        call.resolve();
    }
    @PluginMethod public void disconnect(PluginCall call) { if (matches(call)) disconnectInternal(); call.resolve(); }
    @PluginMethod public void interrupt(PluginCall call) { if (matches(call)) interruptPlayback(); call.resolve(); }
    private boolean matches(PluginCall call) { return connectionId.equals(call.getString("connectionId", "")); }

    private static void applyTrackVolume(AudioTrack target, float gain) {
        if (target == null) return;
        try {
            target.setVolume(gain);
        } catch (RuntimeException ignored) {
            // AudioTrack may be released concurrently on the playback thread.
        }
    }

    private void playAudio(String encoded, String item, int active) {
        if (muted || focusInterrupted || encoded.isEmpty()) return;
        byte[] pcm = Base64.decode(encoded, Base64.DEFAULT);
        if (pcm.length % 2 != 0) { emitState("error", "realtime_audio_format_invalid"); return; }
        int epoch = playbackGeneration.get();
        boolean scheduleDrain = false;
        synchronized (audioQueueLock) {
            if (active != generation || epoch != playbackGeneration.get()) return;
            while (!audioQueue.isEmpty() && queuedAudio.get() + pcm.length > MAX_QUEUED_AUDIO_BYTES) {
                PcmPacket dropped = audioQueue.pollFirst();
                if (dropped != null) queuedAudio.addAndGet(-dropped.pcm.length);
            }
            if (pcm.length > MAX_QUEUED_AUDIO_BYTES) return;
            audioQueue.addLast(new PcmPacket(pcm, item, active, epoch));
            queuedAudio.addAndGet(pcm.length);
            if (!playbackDraining) {
                playbackDraining = true;
                scheduleDrain = true;
            }
        }
        if (scheduleDrain) {
            playback.execute(this::drainAudioQueue);
        }
    }

    private void drainAudioQueue() {
        while (true) {
            PcmPacket packet;
            synchronized (audioQueueLock) {
                packet = audioQueue.pollFirst();
                if (packet == null) {
                    playbackDraining = false;
                    return;
                }
            }
            try {
                if (muted || focusInterrupted || packet.active != generation || packet.epoch != playbackGeneration.get()) {
                    continue;
                }
                AudioTrack activeTrack = ensurePlaybackTrackLocked();
                if (activeTrack == null) continue;
                // Record item start offset on the playback thread so conversation.item.truncate audio_end_ms stays exact.
                if (packet.item != null && !packet.item.isEmpty() && !packet.item.equals(audioItem)) {
                    audioItem = packet.item;
                    synchronized (rmsQueue) { itemStartFrames = framesWritten; }
                }
                int chunkLimit = Math.max(960, (outputRate * 2) / 25); // ~40 ms mono PCM16 per RMS frame.
                int offset = 0;
                byte[] pcm = packet.pcm;
                while (offset < pcm.length && packet.active == generation && packet.epoch == playbackGeneration.get()) {
                    int remaining = pcm.length - offset;
                    int toWrite = Math.min(remaining, chunkLimit);
                    if ((toWrite & 1) != 0 && toWrite > 1) toWrite -= 1;
                    int written = activeTrack.write(pcm, offset, toWrite, AudioTrack.WRITE_BLOCKING);
                    if (written <= 0) {
                        if (packet.active != generation || packet.epoch != playbackGeneration.get()) break;
                        throw new IllegalStateException();
                    }
                    double chunkLevel = computePcm16Level(pcm, offset, written);
                    boolean becameSpeaking = false;
                    Runnable pollerToPost = null;
                    synchronized (rmsQueue) {
                        if (packet.active != generation || packet.epoch != playbackGeneration.get()) break;
                        long chunkStart = framesWritten;
                        long chunkEnd = chunkStart + (written / 2);
                        framesWritten = chunkEnd;
                        while (rmsQueue.size() >= MAX_RMS_QUEUE_SIZE) rmsQueue.pollFirst();
                        rmsQueue.addLast(new RmsFrame(chunkStart, chunkEnd, chunkLevel));
                        if (!playbackSpeaking) {
                            playbackSpeaking = true;
                            becameSpeaking = true;
                        }
                        if (!rmsPolling) {
                            rmsPolling = true;
                            final int activeGen = packet.active;
                            final int activeEpoch = packet.epoch;
                            pollerToPost = () -> pollPlaybackHead(activeGen, activeEpoch);
                            activeRmsPoller = pollerToPost;
                        }
                    }
                    offset += written;
                    if (becameSpeaking) emitState("speaking", "");
                    if (pollerToPost != null) main.post(pollerToPost);
                }
            } catch (RuntimeException error) {
                if (packet.active == generation && packet.epoch == playbackGeneration.get()) {
                    emitState("error", "realtime_audio_output_failed");
                }
            } finally {
                queuedAudio.addAndGet(-packet.pcm.length);
            }
        }
    }

    private AudioTrack ensurePlaybackTrackLocked() {
        synchronized (trackLock) {
            if (track == null) {
                int size = Math.max(AudioTrack.getMinBufferSize(outputRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT), outputRate / 2);
                AudioTrack createdTrack = new AudioTrack.Builder()
                    .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                    .setAudioFormat(new AudioFormat.Builder().setSampleRate(outputRate).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                    .setBufferSizeInBytes(size)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build();
                applyTrackVolume(createdTrack, ducked ? 0.25f : 1.0f);
                track = createdTrack;
                synchronized (rmsQueue) {
                    framesWritten = 0;
                    rmsQueue.clear();
                }
                createdTrack.play();
            } else if (track.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
                try { track.play(); } catch (RuntimeException ignored) {}
            }
            return track;
        }
    }

    private void pollPlaybackHead(int active, int epoch) {
        AudioTrack current = track;
        if (active != generation || epoch != playbackGeneration.get() || current == null) {
            synchronized (rmsQueue) {
                if (active == generation && epoch == playbackGeneration.get()) {
                    rmsPolling = false;
                    activeRmsPoller = null;
                }
            }
            return;
        }
        try {
            long head = Integer.toUnsignedLong(current.getPlaybackHeadPosition());
            boolean playStopped = current.getPlayState() != AudioTrack.PLAYSTATE_PLAYING;
            double level = 0;
            boolean finished = false;
            Runnable nextPoller = null;
            synchronized (rmsQueue) {
                if (active != generation || epoch != playbackGeneration.get()) {
                    // Never let an expired epoch clobber a newer epoch's rmsPolling flag.
                    return;
                }
                while (!rmsQueue.isEmpty() && rmsQueue.peekFirst().endFrame <= head) {
                    rmsQueue.pollFirst();
                }
                RmsFrame front = rmsQueue.peekFirst();
                if (front != null && front.startFrame <= head) {
                    level = front.level;
                } else if (front != null && head == 0 && front.startFrame == 0) {
                    level = front.level;
                }
                if (playStopped || (queuedAudio.get() <= 0 && head >= framesWritten)) {
                    rmsPolling = false;
                    activeRmsPoller = null;
                    playbackSpeaking = false;
                    rmsQueue.clear();
                    finished = true;
                } else {
                    nextPoller = () -> pollPlaybackHead(active, epoch);
                    activeRmsPoller = nextPoller;
                }
            }
            if (finished) {
                emitOutputLevel(connectionId, 0);
                emitState("silent", "");
                return;
            }
            emitOutputLevel(connectionId, level);
            if (nextPoller != null) main.postDelayed(nextPoller, RMS_POLL_INTERVAL_MS);
        } catch (RuntimeException ignored) {
            synchronized (rmsQueue) {
                if (active == generation && epoch == playbackGeneration.get()) {
                    rmsPolling = false;
                    activeRmsPoller = null;
                }
            }
        }
    }

    private void interruptPlayback() {
        int interruptedEpoch = playbackGeneration.incrementAndGet();
        synchronized (audioQueueLock) {
            while (!audioQueue.isEmpty()) {
                PcmPacket dropped = audioQueue.pollFirst();
                if (dropped != null) queuedAudio.addAndGet(-dropped.pcm.length);
            }
        }
        // Immediately pause + flush under trackLock to unblock any in-flight WRITE_BLOCKING call with <5ms latency.
        synchronized (trackLock) {
            AudioTrack activeTrack = track;
            if (activeTrack != null) {
                try {
                    activeTrack.pause();
                    activeTrack.flush();
                } catch (RuntimeException ignored) {}
            }
        }
        Runnable stalePoller;
        synchronized (rmsQueue) {
            stalePoller = activeRmsPoller;
            activeRmsPoller = null;
            rmsPolling = false;
            playbackSpeaking = false;
            rmsQueue.clear();
        }
        if (stalePoller != null) {
            main.removeCallbacks(stalePoller);
        }
        String interruptedConnection = connectionId;
        playback.execute(() -> {
            if (interruptedEpoch != playbackGeneration.get()) return;
            AudioTrack previous;
            synchronized (trackLock) {
                previous = track;
                track = null;
            }
            if (previous != null) {
                try { previous.pause(); previous.flush(); previous.release(); } catch (RuntimeException ignored) {}
            }
            synchronized (rmsQueue) {
                playbackSpeaking = false;
                framesWritten = 0;
                rmsQueue.clear();
            }
            audioItem = "";
            itemStartFrames = 0;
            emitOutputLevel(interruptedConnection, 0);
            notifyListeners("realtimeState", new JSObject().put("connectionId", interruptedConnection).put("state", "silent"));
        });
    }

    private static double computePcm16Level(byte[] pcm, int offset, int length) {
        if (length < 2) return 0;
        double squares = 0;
        int samples = 0;
        int end = Math.min(pcm.length, offset + length);
        for (int i = offset; i + 1 < end; i += 2) {
            double sample = (short) ((pcm[i] & 255) | (pcm[i + 1] << 8)) / 32768.0;
            squares += sample * sample;
            samples++;
        }
        if (samples == 0) return 0;
        double rms = Math.sqrt(squares / samples);
        return Math.max(0, Math.min(1, (20 * Math.log10(Math.max(rms, 0.000001)) + 54) / 54));
    }

    private void emitOutputLevel(String targetConnectionId, double level) {
        notifyListeners("realtimeOutputLevel", new JSObject().put("connectionId", targetConnectionId).put("level", level));
    }

    private void emitState(String state, String error) { notifyListeners("realtimeState", new JSObject().put("connectionId", connectionId).put("state", state).put("error", error)); }

    private void disconnectInternal() {
        disconnectInternal(false);
    }

    private synchronized void disconnectInternal(boolean forceCancelSocket) {
        generation++;
        if (pendingConnect != null) { pendingConnect.reject("realtime_call_cancelled"); pendingConnect = null; }
        listening = false;
        WebSocket previous = socket;
        socket = null;
        if (previous != null) {
            boolean closing = previous.close(1000, "Client ended call");
            if (forceCancelSocket || !closing) {
                previous.cancel();
            } else {
                // Allow the RFC 6455 Close frame to flush before hard-canceling the underlying socket.
                main.postDelayed(previous::cancel, 400);
            }
        }
        AudioRecord mic = recorder;
        if (mic != null) {
            // Only stop() here to unblock owned.read(); the mic thread's finally block owns release().
            try { mic.stop(); } catch (RuntimeException ignored) {}
        }
        if (audioManager != null) {
            if (audioDeviceCallback != null) {
                try { audioManager.unregisterAudioDeviceCallback(audioDeviceCallback); } catch (RuntimeException ignored) {}
                audioDeviceCallback = null;
            }
            if (audioFocusRequest != null) {
                try { audioManager.abandonAudioFocusRequest(audioFocusRequest); } catch (RuntimeException ignored) {}
                audioFocusRequest = null;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                try { audioManager.clearCommunicationDevice(); } catch (RuntimeException ignored) {}
            } else {
                if (bluetoothScoStarted) {
                    try {
                        audioManager.setBluetoothScoOn(false);
                        audioManager.stopBluetoothSco();
                    } catch (RuntimeException ignored) {}
                    bluetoothScoStarted = false;
                }
                audioManager.setSpeakerphoneOn(previousSpeakerphone);
            }
            audioManager.setMode(previousAudioMode);
            audioManager = null;
        }
        focusInterrupted = false;
        ducked = false;
        interruptPlayback();
    }

    /**
     * System permission dialogs (e.g. camera prompt during live call) trigger onPause while the Activity
     * stays visible; only disconnect when the Activity actually stops (goes to background).
     */
    @Override protected void handleOnStop() {
        android.app.Activity activity = getActivity();
        if (activity == null || !activity.isChangingConfigurations()) {
            if (socket != null || listening) {
                emitState("disconnected", "");
                disconnectInternal(false);
            }
        }
        super.handleOnStop();
    }
    @Override protected void handleOnDestroy() {
        disconnectInternal(true);
        main.removeCallbacksAndMessages(null);
        playback.shutdownNow();
        client.dispatcher().executorService().shutdown();
        super.handleOnDestroy();
    }
}
